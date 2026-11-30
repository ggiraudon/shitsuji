import { z } from 'zod/v4';
import { asId, type SessionId } from '../../domain/model/ids.js';
import type {
  BrowserCapability,
  BrowserFindQuery,
  BrowserFindResult,
  BrowserPageSnapshot,
  BrowserPageText,
  SandboxFiles,
} from '../../ports/SandboxDriver.js';
import type { ToolObservation } from '../../domain/model/Message.js';
import {
  BaseTool,
  type Tool,
  type ToolContext,
  type ToolEffect,
  type ToolOutput,
} from '../../ports/Tool.js';

const offset = z.number().int().min(0).max(100_000_000);
const snapshotId = z
  .string()
  .regex(/^s\d{1,6}$/)
  .describe('The snapshot id the previous page reported, e.g. "s12"');

const openSchema = z.object({}).strict();

const navigateSchema = z
  .object({
    /** An absolute web address. file:, chrome: and javascript: are refused by the sandbox. */
    url: z.string().min(1).max(8_192),
    /** `load` waits for the whole document; `domcontentloaded` answers sooner. */
    waitUntil: z.enum(['load', 'domcontentloaded']).optional(),
  })
  .strict();

const snapshotSchema = z
  .object({
    /** Skip this many lines; use the nextOffset the previous page reported. */
    offset: offset.optional(),
    /** The snapshot the offset belongs to; omit it to continue the current one. */
    snapshot: snapshotId.optional(),
  })
  .strict();

const readSchema = z
  .object({
    /** Skip this many characters; use the nextOffset the previous read reported. */
    offset: offset.optional(),
  })
  .strict();

const findSchema = z
  .object({
    /** A substring of the accessible name. */
    name: z.string().min(1).max(500).optional(),
    /** A substring of the role, e.g. `button`, `link` or `textbox`. */
    role: z.string().min(1).max(200).optional(),
    /** Match the whole name and role instead of a substring. */
    exact: z.boolean().optional(),
  })
  .strict()
  .refine((query) => query.name !== undefined || query.role !== undefined, {
    message: 'give a name or a role',
  });

const screenshotSchema = z
  .object({
    /** 0.05..1; omitted fits a 1920x1080 viewport within 1280 px. */
    scale: z.number().min(0.05).max(1).optional(),
  })
  .strict();

const backSchema = z.object({}).strict();

type NavigateArgs = z.infer<typeof navigateSchema>;
type SnapshotArgs = z.infer<typeof snapshotSchema>;
type ReadArgs = z.infer<typeof readSchema>;
type FindArgs = z.infer<typeof findSchema>;
type ScreenshotArgs = z.infer<typeof screenshotSchema>;

/**
 * The browser tools (F09, S57–S58). They are all `read`: opening, navigating, reading a snapshot or
 * the visible text, finding an element, a screenshot and going back change nothing outside. Their
 * output is untrusted data because every page can say anything.
 */

/** `browser.open`: opens (or returns) this session's browser. */
export class BrowserOpenTool extends BaseTool<typeof openSchema> {
  readonly name = 'browser.open';
  readonly description =
    'Open the browser for this session. It is not needed before the other browser tools, but it ' +
    'reports the current page, and the first call starts Chromium on the desktop.';
  readonly input = openSchema;
  override readonly target = 'desktop' as const;
  override readonly untrustedOutput = true;
  readonly effect: ToolEffect = 'read';

  constructor(private readonly browser: BrowserCapability) {
    super();
  }

  async run(_args: z.infer<typeof openSchema>, ctx: ToolContext): Promise<ToolOutput> {
    try {
      await this.browser.open(asId<SessionId>(ctx.sessionId));
      return {
        content:
          'The browser is open for this session. Use browser.navigate to go to a page, then ' +
          'browser.read to read it (or browser.snapshot when you need refs).',
        data: { open: true },
      };
    } catch (error) {
      return browserError('The browser could not be opened', error);
    }
  }
}

/** `browser.navigate`: goes to a page and reports the new state; a snapshot is a separate call. */
export class BrowserNavigateTool extends BaseTool<typeof navigateSchema> {
  readonly name = 'browser.navigate';
  readonly description =
    'Navigate the session browser to an absolute http(s) or data: URL. The result is the new URL, ' +
    'title and revision; call browser.read to read the page or browser.snapshot to act on it. Only ' +
    'public addresses are reachable.';
  readonly input = navigateSchema;
  override readonly target = 'desktop' as const;
  override readonly untrustedOutput = true;
  readonly effect: ToolEffect = 'read';

  constructor(private readonly browser: BrowserCapability) {
    super();
  }

  async run(args: NavigateArgs, ctx: ToolContext): Promise<ToolOutput> {
    try {
      const session = await this.browser.open(asId<SessionId>(ctx.sessionId));
      const page = await session.navigate(args.url, {
        ...(args.waitUntil && { waitUntil: args.waitUntil }),
      });
      return {
        content:
          `Navigated to ${page.url}${page.title ? ` — "${page.title}"` : ''} ` +
          `(revision ${page.revision}). ` +
          'Read it with browser.read, or take a snapshot only if you need refs to act.',
        data: { url: page.url, title: page.title, revision: page.revision },
        observation: observationFor(ctx, `page ${labelOf(page)} at revision ${page.revision}`),
      };
    } catch (error) {
      return browserError('The page could not be opened', error, args.url);
    }
  }
}

/** `browser.snapshot`: one budgeted page of elements and text, with refs. */
export class BrowserSnapshotTool extends BaseTool<typeof snapshotSchema> {
  readonly name = 'browser.snapshot';
  readonly description =
    'Read the page as a compact accessibility snapshot with @eN refs, one budgeted page at a time ' +
    '(about 24,000 characters). It lists viewport elements first, then other interactive elements, ' +
    'then headings and text. Continue with the reported offset and snapshot id. Use browser.read ' +
    'instead when the task is only to read the page.';
  readonly input = snapshotSchema;
  override readonly target = 'desktop' as const;
  override readonly untrustedOutput = true;
  readonly effect: ToolEffect = 'read';

  constructor(private readonly browser: BrowserCapability) {
    super();
  }

  async run(args: SnapshotArgs, ctx: ToolContext): Promise<ToolOutput> {
    try {
      const session = await this.browser.open(asId<SessionId>(ctx.sessionId));
      const snapshot = await session.snapshot({
        ...(args.offset !== undefined && { offset: args.offset }),
        ...(args.snapshot && { snapshot: args.snapshot }),
      });
      return {
        content: formatSnapshot(snapshot),
        data: {
          url: snapshot.url,
          title: snapshot.title,
          snapshot: snapshot.snapshot,
          revision: snapshot.revision,
          lines: snapshot.lines.length,
          total: snapshot.total,
          interactive: snapshot.interactive,
          offset: snapshot.offset,
          ...(snapshot.nextOffset !== undefined && { nextOffset: snapshot.nextOffset }),
          truncated: snapshot.truncated,
        },
        observation: observationFor(ctx, `snapshot ${snapshot.snapshot} of ${labelOf(snapshot)}`),
      };
    } catch (error) {
      return browserError('The page snapshot could not be read', error);
    }
  }
}

/** `browser.read`: the visible main-content text, with no tree and no refs. */
export class BrowserReadTool extends BaseTool<typeof readSchema> {
  readonly name = 'browser.read';
  readonly description =
    'Read the visible text of the page’s main content, budgeted and paged. Prefer this to a ' +
    'snapshot whenever the task is to read something (hours, prices, an article): it has no tree ' +
    'and no refs, so it is smaller and answers a lookup in one call.';
  readonly input = readSchema;
  override readonly target = 'desktop' as const;
  override readonly untrustedOutput = true;
  readonly effect: ToolEffect = 'read';

  constructor(private readonly browser: BrowserCapability) {
    super();
  }

  async run(args: ReadArgs, ctx: ToolContext): Promise<ToolOutput> {
    try {
      const session = await this.browser.open(asId<SessionId>(ctx.sessionId));
      const page = await session.read({
        ...(args.offset !== undefined && { offset: args.offset }),
      });
      return {
        content: formatRead(page),
        data: {
          url: page.url,
          title: page.title,
          total: page.total,
          offset: page.offset,
          ...(page.nextOffset !== undefined && { nextOffset: page.nextOffset }),
          truncated: page.truncated,
        },
        observation: observationFor(ctx, `page text of ${labelOf(page)}`),
      };
    } catch (error) {
      return browserError('The page text could not be read', error);
    }
  }
}

/** `browser.find`: a name or role answered from the current snapshot, without sending a page. */
export class BrowserFindTool extends BaseTool<typeof findSchema> {
  readonly name = 'browser.find';
  readonly description =
    'Find elements on the current page by name and/or role and return their lines with refs. ' +
    'Use it when you know what you are looking for; it answers without sending a whole snapshot.';
  readonly input = findSchema;
  override readonly target = 'desktop' as const;
  override readonly untrustedOutput = true;
  readonly effect: ToolEffect = 'read';

  constructor(private readonly browser: BrowserCapability) {
    super();
  }

  async run(args: FindArgs, ctx: ToolContext): Promise<ToolOutput> {
    try {
      const session = await this.browser.open(asId<SessionId>(ctx.sessionId));
      const found = await session.find(toFindQuery(args));
      return {
        content: formatFind(found, args),
        data: {
          url: found.url,
          title: found.title,
          snapshot: found.snapshot,
          revision: found.revision,
          matches: found.lines.length,
          total: found.total,
          truncated: found.truncated,
        },
        observation: observationFor(
          ctx,
          `find ${queryLabel(args)} on ${labelOf(found)} (snapshot ${found.snapshot})`,
        ),
      };
    } catch (error) {
      return browserError('The page could not be searched', error);
    }
  }
}

/** `browser.screenshot`: one scaled PNG of the viewport, saved for the model to see. */
export class BrowserScreenshotTool extends BaseTool<typeof screenshotSchema> {
  readonly name = 'browser.screenshot';
  readonly description =
    'Take a scaled screenshot of the page viewport. Use it only when the text or snapshot does not ' +
    'answer (a canvas, a map, an unlabelled control); the text snapshot is the default.';
  readonly input = screenshotSchema;
  override readonly target = 'desktop' as const;
  override readonly untrustedOutput = true;
  readonly effect: ToolEffect = 'read';
  /** How many screenshots this process has written, so two in one turn get different names. */
  private shots = 0;

  constructor(
    private readonly browser: BrowserCapability,
    /** Where the PNG is written, under this session's images folder. */
    private readonly files?: SandboxFiles,
  ) {
    super();
  }

  async run(args: ScreenshotArgs, ctx: ToolContext): Promise<ToolOutput> {
    if (!this.files) {
      return browserError('A screenshot cannot be saved', new Error('this sandbox has no files'));
    }
    try {
      const session = await this.browser.open(asId<SessionId>(ctx.sessionId));
      const shot = await session.screenshot({
        ...(args.scale !== undefined && { scale: args.scale }),
      });
      const shotNumber = ++this.shots;
      const name = `browser-${ctx.turnId}-${shotNumber}.png`;
      const ref = `sessions/${ctx.sessionId}/images/${name}`;
      await this.files.writeBytes(await this.files.resolve(ref), shot.data);
      return {
        content:
          `Screenshot ${shot.width}x${shot.height} px (scale ${shot.scale.toFixed(2)} from ` +
          `${shot.originalWidth}x${shot.originalHeight}) of the current page.`,
        data: {
          screenshot: {
            ref,
            width: shot.width,
            height: shot.height,
            scale: shot.scale,
            originalWidth: shot.originalWidth,
            originalHeight: shot.originalHeight,
          },
          frameHash: shot.frameHash,
        },
        images: [{ mediaType: 'image/png', ref, name }],
        observation: { target: observationTarget(ctx), label: `screenshot of the page` },
      };
    } catch (error) {
      return browserError('The screenshot could not be taken', error);
    }
  }
}

/** `browser.back`: the previous history entry, with the new page state. */
export class BrowserBackTool extends BaseTool<typeof backSchema> {
  readonly name = 'browser.back';
  readonly description =
    'Go back to the previous page in this session’s browser history. The result is the new URL, ' +
    'title and revision. If there is no earlier page, the current one is unchanged.';
  readonly input = backSchema;
  override readonly target = 'desktop' as const;
  override readonly untrustedOutput = true;
  readonly effect: ToolEffect = 'read';

  constructor(private readonly browser: BrowserCapability) {
    super();
  }

  async run(_args: z.infer<typeof backSchema>, ctx: ToolContext): Promise<ToolOutput> {
    try {
      const session = await this.browser.open(asId<SessionId>(ctx.sessionId));
      const page = await session.back();
      if (!page.wentBack) {
        return {
          content:
            `There is no earlier page; still at ${page.url}` +
            `${page.title ? ` — "${page.title}"` : ''} (revision ${page.revision}).`,
          data: { wentBack: false, url: page.url, revision: page.revision },
        };
      }
      return {
        content:
          `Went back to ${page.url}${page.title ? ` — "${page.title}"` : ''} ` +
          `(revision ${page.revision}). The previous snapshot no longer applies; take a new one ` +
          'if you need refs.',
        data: { wentBack: true, url: page.url, title: page.title, revision: page.revision },
        observation: observationFor(
          ctx,
          `page ${labelOf(page)} after going back (revision ${page.revision})`,
        ),
      };
    } catch (error) {
      return browserError('The browser could not go back', error);
    }
  }
}

/** The browser tools, registered only when the driver advertises a browser (F09). */
export function browserTools(browser: BrowserCapability, files?: SandboxFiles): Tool[] {
  return [
    new BrowserOpenTool(browser),
    new BrowserNavigateTool(browser),
    new BrowserSnapshotTool(browser),
    new BrowserReadTool(browser),
    new BrowserFindTool(browser),
    new BrowserScreenshotTool(browser, files),
    new BrowserBackTool(browser),
  ];
}

/** One target per core session: a new look replaces the previous body in the model's history. */
function observationTarget(ctx: ToolContext): string {
  return `browser:${ctx.sessionId}`;
}

function observationFor(ctx: ToolContext, label: string): ToolObservation {
  return { target: observationTarget(ctx), label };
}

function labelOf(page: { url?: string; title?: string } | undefined): string {
  if (!page) return 'the page';
  return page.title?.trim() || page.url || 'the page';
}

function formatSnapshot(snapshot: BrowserPageSnapshot): string {
  const range =
    snapshot.lines.length === 0
      ? `no lines at offset ${snapshot.offset} (${snapshot.total} total)`
      : `showing lines ${snapshot.offset + 1}–${snapshot.offset + snapshot.lines.length} of ${snapshot.total}`;
  const header = [
    `URL: ${snapshot.url}`,
    `Title: ${snapshot.title}`,
    `snapshot ${snapshot.snapshot} — ${snapshot.interactive} interactive element` +
      `${snapshot.interactive === 1 ? '' : 's'}, ${range}`,
  ];
  if (snapshot.lines.length === 0) header.push('(The page has no readable elements or text.)');
  const more =
    snapshot.nextOffset !== undefined
      ? `More: browser.snapshot({ offset: ${snapshot.nextOffset}, snapshot: "${snapshot.snapshot}" })`
      : undefined;
  return [...header, ...snapshot.lines, ...(more ? [more] : [])].join('\n');
}

function formatRead(page: BrowserPageText): string {
  const header = [`URL: ${page.url}`, `Title: ${page.title}`];
  const more =
    page.nextOffset !== undefined
      ? `More text: browser.read({ offset: ${page.nextOffset} })`
      : undefined;
  const body = page.text.trim() === '' ? '(No visible text.)' : page.text;
  return [...header, body, ...(more ? [more] : [])].join('\n');
}

function formatFind(found: BrowserFindResult, args: FindArgs): string {
  const header =
    `Matches for ${queryLabel(args)} on ${found.url}` +
    `${found.title ? ` — "${found.title}"` : ''} — snapshot ${found.snapshot} ` +
    `(${found.total} match${found.total === 1 ? '' : 'es'})`;
  const note = found.truncated
    ? 'More matches exist; narrow the name or role, or take a snapshot for the page.'
    : undefined;
  return [
    header,
    ...(found.lines.length ? found.lines : ['(No element matches.)']),
    ...(note ? [note] : []),
  ].join('\n');
}

function toFindQuery(args: FindArgs): BrowserFindQuery {
  return {
    ...(args.name && { name: args.name }),
    ...(args.role && { role: args.role }),
    ...(args.exact !== undefined && { exact: args.exact }),
  };
}

function queryLabel(args: FindArgs): string {
  return [
    args.name && `name "${args.name}"`,
    args.role && `role "${args.role}"`,
    args.exact && 'exact',
  ]
    .filter(Boolean)
    .join(' and ');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Every browser tool error is two lines: what failed, then the remedy (#151 pattern). */
function browserError(what: string, error: unknown, url?: string): ToolOutput {
  const detail = messageOf(error);
  const remedy = /stale, take a new snapshot|take a new snapshot/i.test(detail)
    ? 'take a new snapshot and use the refs and offset it reports.'
    : /refused|must be http|not available/i.test(detail)
      ? 'use an absolute http(s) or data: URL, or check that the sandbox has a browser.'
      : 'try browser.navigate again, then browser.read or browser.snapshot.';
  return {
    content: `${what}: ${detail}${url ? ` (${url})` : ''}\nRemedy: ${remedy}`,
    isError: true,
  };
}

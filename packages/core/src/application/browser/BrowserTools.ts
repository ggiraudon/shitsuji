import { z } from 'zod/v4';
import { BROWSER_KEYS } from '@shitsuji/sandbox-protocol';
import { asId, type SessionId } from '../../domain/model/ids.js';
import type {
  BrowserCapability,
  BrowserFindQuery,
  BrowserFindResult,
  BrowserPageText,
  BrowserStep,
  SandboxFiles,
} from '../../ports/SandboxDriver.js';
import type { ToolObservation } from '../../domain/model/Message.js';
import type { ApprovalService } from '../trust/ApprovalService.js';
import type { TrustPolicy } from '../trust/TrustPolicy.js';
import {
  BaseTool,
  type Tool,
  type ToolContext,
  type ToolEffect,
  type ToolOutput,
} from '../../ports/Tool.js';
import { BrowserActions } from './BrowserActions.js';
import { browserBatchProblem } from './BrowserBatch.js';
import type { BrowserEffectClassifier } from './BrowserEffectClassifier.js';
import { BrowserStepBarrier } from './BrowserStepBarrier.js';
import { browserError, formatSnapshot } from './BrowserOutput.js';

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

const elementRef = z.string().regex(/^e\d{1,6}$/);

const typeSchema = z
  .object({
    /** The snapshot the ref came from. */
    snapshot: snapshotId,
    /** The field to fill, from that snapshot. */
    ref: elementRef,
    /** The text to put there; an empty string clears it. Typing never submits. */
    text: z.string().max(10_000),
  })
  .strict();

const clickSchema = z.object({ snapshot: snapshotId, ref: elementRef }).strict();

const pressSchema = z
  .object({
    /** The snapshot the ref belongs to; required when a ref is given. */
    snapshot: snapshotId.optional(),
    /** Focus this element first; omitted presses on whatever has focus. */
    ref: elementRef.optional(),
    /** An allow-listed key or chord; Enter and Space can commit. */
    key: z.enum(BROWSER_KEYS),
  })
  .strict()
  .refine((args) => args.ref === undefined || args.snapshot !== undefined, {
    message: 'snapshot is required when a ref is given',
  });

const selectSchema = z
  .object({
    snapshot: snapshotId,
    ref: elementRef,
    /** The option's value or visible label. */
    option: z.string().min(1).max(2_000),
  })
  .strict();

const checkSchema = z
  .object({
    snapshot: snapshotId,
    ref: elementRef,
    /** True (the default) ticks the box, false unticks it. */
    checked: z.boolean().optional(),
  })
  .strict();

const uploadSchema = z
  .object({
    snapshot: snapshotId,
    ref: elementRef,
    /** A file in the sandbox's folders: `notes/cv.pdf` or `/workspace/notes/cv.pdf`. */
    path: z.string().min(1).max(4_096),
  })
  .strict();

const dialogSchema = z
  .object({
    /** True accepts the open dialog, false dismisses it. */
    accept: z.boolean(),
    /** The answer for a prompt; only with accept. */
    text: z.string().max(10_000).optional(),
  })
  .strict()
  .refine((args) => args.text === undefined || args.accept, {
    message: 'text is only used when accepting a prompt',
  });

/** One step of a batch; the same shape the wire protocol takes. */
const stepSchema = z
  .object({
    kind: z.enum(['type', 'select', 'check', 'upload', 'press', 'click', 'dialog']),
    ref: elementRef.optional(),
    text: z.string().max(10_000).optional(),
    option: z.string().min(1).max(2_000).optional(),
    key: z.enum(BROWSER_KEYS).optional(),
    path: z.string().min(1).max(4_096).optional(),
    accept: z.boolean().optional(),
    checked: z.boolean().optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    const require = (field: 'ref' | 'text' | 'option' | 'key' | 'path' | 'accept') => {
      if (step[field] === undefined) {
        ctx.addIssue({ code: 'custom', path: [field], message: `is required for ${step.kind}` });
      }
    };
    switch (step.kind) {
      case 'type':
        require('ref');
        require('text');
        break;
      case 'select':
        require('ref');
        require('option');
        break;
      case 'check':
        require('ref');
        break;
      case 'upload':
        require('ref');
        require('path');
        break;
      case 'press':
        require('key');
        break;
      case 'click':
        require('ref');
        break;
      case 'dialog':
        require('accept');
        break;
    }
    const allowed: Record<string, readonly string[]> = {
      type: ['ref', 'text'],
      select: ['ref', 'option'],
      check: ['ref', 'checked'],
      upload: ['ref', 'path'],
      press: ['ref', 'key'],
      click: ['ref'],
      dialog: ['accept', 'text'],
    };
    for (const field of ['ref', 'text', 'option', 'key', 'path', 'accept', 'checked'] as const) {
      if (step[field] !== undefined && !allowed[step.kind]!.includes(field)) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `is not used by a ${step.kind} step`,
        });
      }
    }
  });

const actSchema = z
  .object({
    /** The snapshot every ref in the steps comes from; not needed for a dialog or a bare key. */
    snapshot: snapshotId.optional(),
    /** One to ten steps; at most one may commit and it must be last. */
    steps: z.array(stepSchema).min(1).max(10),
    /** How long the last step may wait for a navigation; 300 ms by default. */
    settleMs: z.number().int().min(0).max(5_000).optional(),
  })
  .strict()
  .superRefine((args, ctx) => {
    const problem = browserBatchProblem(args.steps as unknown as BrowserStep[]);
    if (problem) ctx.addIssue({ code: 'custom', path: ['steps'], message: problem });
    if (args.steps.some((step) => step.ref !== undefined) && args.snapshot === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['snapshot'],
        message: 'is required when a step uses a ref',
      });
    }
  });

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
export interface BrowserToolsOptions {
  /** The S60 write barrier; a test's default lets every step run. */
  barrier?: BrowserStepBarrier;
  /** The trust policy for a committing step; a bare policy engine refuses outside steps. */
  trust?: TrustPolicy;
  /** Records the end of an approved step. */
  approvals?: ApprovalService;
  /** The F09 classifier; one instance is stateless. */
  classifier?: BrowserEffectClassifier;
}

/** The acting tools share one runner, one barrier and one classifier (F09, S59). */
abstract class BrowserActingTool<S extends z.ZodType> extends BaseTool<S> {
  override readonly target = 'desktop' as const;
  override readonly untrustedOutput = true;
  readonly effect: ToolEffect = 'write_local';

  constructor(protected readonly actions: BrowserActions) {
    super();
  }
}

/** `browser.type`: fills a field without submitting it. */
export class BrowserTypeTool extends BrowserActingTool<typeof typeSchema> {
  readonly name = 'browser.type';
  readonly description =
    'Put text into a field, replacing what is there, without submitting its form. Use browser.act ' +
    'to fill several fields and submit in one call.';
  readonly input = typeSchema;

  async run(args: z.infer<typeof typeSchema>, ctx: ToolContext): Promise<ToolOutput> {
    return this.actions.run({
      tool: this.name,
      sessionId: ctx.sessionId,
      snapshot: args.snapshot,
      steps: [{ kind: 'type', ref: args.ref, text: args.text }],
      ctx,
    });
  }
}

/** `browser.click`: one classified click, judged before it runs. */
export class BrowserClickTool extends BrowserActingTool<typeof clickSchema> {
  readonly name = 'browser.click';
  readonly description =
    'Click one element from a snapshot. A same-site link or a GET search runs without a card; a ' +
    'form submission, a purchase/send/delete/confirm/publish button or an unknown target is ' +
    'classified and may pause the turn for approval. The result is the change, not a new snapshot.';
  readonly input = clickSchema;

  async run(args: z.infer<typeof clickSchema>, ctx: ToolContext): Promise<ToolOutput> {
    return this.actions.run({
      tool: this.name,
      sessionId: ctx.sessionId,
      snapshot: args.snapshot,
      steps: [{ kind: 'click', ref: args.ref }],
      ctx,
    });
  }
}

/** `browser.press`: a key or chord, optionally focused on one element. */
export class BrowserPressTool extends BrowserActingTool<typeof pressSchema> {
  readonly name = 'browser.press';
  readonly description =
    'Press an allow-listed key or chord, optionally focusing an element first. Tab and the arrow ' +
    'keys are local; Enter and Space can submit or activate, so they are classified and may ask.';
  readonly input = pressSchema;

  async run(args: z.infer<typeof pressSchema>, ctx: ToolContext): Promise<ToolOutput> {
    return this.actions.run({
      tool: this.name,
      sessionId: ctx.sessionId,
      ...(args.snapshot && { snapshot: args.snapshot }),
      steps: [{ kind: 'press', ...(args.ref !== undefined && { ref: args.ref }), key: args.key }],
      ctx,
    });
  }
}

/** `browser.select`: chooses an option without submitting. */
export class BrowserSelectTool extends BrowserActingTool<typeof selectSchema> {
  readonly name = 'browser.select';
  readonly description =
    'Choose an option in a select by its value or visible label. Choosing does not submit the form.';
  readonly input = selectSchema;

  async run(args: z.infer<typeof selectSchema>, ctx: ToolContext): Promise<ToolOutput> {
    return this.actions.run({
      tool: this.name,
      sessionId: ctx.sessionId,
      snapshot: args.snapshot,
      steps: [{ kind: 'select', ref: args.ref, option: args.option }],
      ctx,
    });
  }
}

/** `browser.check`: ticks or unticks a box without submitting. */
export class BrowserCheckTool extends BrowserActingTool<typeof checkSchema> {
  readonly name = 'browser.check';
  readonly description =
    'Tick or untick a checkbox (checked defaults to true). The box itself does not submit the form.';
  readonly input = checkSchema;

  async run(args: z.infer<typeof checkSchema>, ctx: ToolContext): Promise<ToolOutput> {
    return this.actions.run({
      tool: this.name,
      sessionId: ctx.sessionId,
      snapshot: args.snapshot,
      steps: [
        {
          kind: 'check',
          ref: args.ref,
          ...(args.checked !== undefined && { checked: args.checked }),
        },
      ],
      ctx,
    });
  }
}

/** `browser.upload`: gives a file to a file input; the form submits later. */
export class BrowserUploadTool extends BrowserActingTool<typeof uploadSchema> {
  readonly name = 'browser.upload';
  readonly description =
    'Put a file from the sandbox into a file input, without submitting its form. Give a path such ' +
    'as notes/cv.pdf; Chromium reads only the workspace and handoff folders.';
  readonly input = uploadSchema;

  async run(args: z.infer<typeof uploadSchema>, ctx: ToolContext): Promise<ToolOutput> {
    return this.actions.run({
      tool: this.name,
      sessionId: ctx.sessionId,
      snapshot: args.snapshot,
      steps: [{ kind: 'upload', ref: args.ref, path: args.path }],
      ctx,
    });
  }
}

/** `browser.dialog`: answers the alert/confirm/prompt an action opened. */
export class BrowserDialogTool extends BrowserActingTool<typeof dialogSchema> {
  readonly name = 'browser.dialog';
  readonly description =
    'Answer the dialog an action opened: accept true (with text for a prompt) or false to dismiss ' +
    'it. Accepting can commit, so it is classified and may pause the turn for approval.';
  readonly input = dialogSchema;

  async run(args: z.infer<typeof dialogSchema>, ctx: ToolContext): Promise<ToolOutput> {
    return this.actions.run({
      tool: this.name,
      sessionId: ctx.sessionId,
      steps: [
        {
          kind: 'dialog',
          accept: args.accept,
          ...(args.text !== undefined && { text: args.text }),
        },
      ],
      ctx,
    });
  }
}

/** `browser.act`: fills a form and submits it in one call, with one trust decision. */
export class BrowserActTool extends BrowserActingTool<typeof actSchema> {
  readonly name = 'browser.act';
  readonly description =
    'Run one to ten browser steps after one snapshot: type, select, check, press, click, upload ' +
    'or dialog. Filling, selecting, checking, uploading and Tab are local; the batch may have at ' +
    'most ONE committing step (a click, Enter/Space, or an accepted dialog) and it must be last, ' +
    'so one call cannot hide several outside actions. That step is classified and may pause the ' +
    'turn for approval; the earlier fills stay. The result is one status and the change report.';
  readonly input = actSchema;

  async run(args: z.infer<typeof actSchema>, ctx: ToolContext): Promise<ToolOutput> {
    return this.actions.run({
      tool: this.name,
      sessionId: ctx.sessionId,
      ...(args.snapshot && { snapshot: args.snapshot }),
      steps: args.steps as BrowserStep[],
      ...(args.settleMs !== undefined && { settleMs: args.settleMs }),
      ctx,
    });
  }
}

/** The browser tools, registered only when the driver advertises a browser (F09). */
export function browserTools(
  browser: BrowserCapability,
  files?: SandboxFiles,
  options: BrowserToolsOptions = {},
): Tool[] {
  const actions = new BrowserActions({
    browser,
    barrier: options.barrier ?? new BrowserStepBarrier(() => 'agent'),
    ...(options.trust && { trust: options.trust }),
    ...(options.approvals && { approvals: options.approvals }),
    ...(options.classifier && { classifier: options.classifier }),
  });
  return [
    new BrowserOpenTool(browser),
    new BrowserNavigateTool(browser),
    new BrowserSnapshotTool(browser),
    new BrowserReadTool(browser),
    new BrowserFindTool(browser),
    new BrowserScreenshotTool(browser, files),
    new BrowserBackTool(browser),
    new BrowserTypeTool(actions),
    new BrowserClickTool(actions),
    new BrowserPressTool(actions),
    new BrowserSelectTool(actions),
    new BrowserCheckTool(actions),
    new BrowserUploadTool(actions),
    new BrowserDialogTool(actions),
    new BrowserActTool(actions),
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

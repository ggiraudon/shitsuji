import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type CDPSession, type Page } from 'playwright-core';
import { DESKTOP_MAX_LONG_SIDE } from '@shitsuji/sandbox-protocol';
import type {
  BrowserBackReply,
  BrowserFindReply,
  BrowserReadReply,
  BrowserSnapshotReply,
} from '@shitsuji/sandbox-protocol';
import { SandboxHttpError } from './errors.js';
import {
  assignSnapshotRefs,
  findInSnapshot,
  nodesFromAxTree,
  pageSnapshot,
  pageText,
  type AxNodeLike,
  type CapturedSnapshot,
  type SnapshotBox,
  type SnapshotQuery,
} from './browserSnapshot.js';

/**
 * Serializes work on one browser session (S57): a navigation, action, snapshot or screenshot at a
 * time, so a batch and a stray observation can never interleave. Sessions still run in parallel.
 */
export class SerialQueue {
  /** The last queued job; the next one waits for it whatever its outcome. */
  private tail: Promise<unknown> = Promise.resolve();

  /** Runs `work` after everything queued before it, returning its result or throwing its error. */
  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** One open browser context and the page the daemon drives. */
interface SessionSlot {
  /** The core session that owns this context. */
  sessionId: string;
  /** The persistent profile directory, under the browser-profiles volume. */
  profileDir: string;
  /** Playwright's context; absent until the first call or after a timeout killed it. */
  context?: BrowserContext;
  /** The page every call drives. */
  page?: Page;
  /** The raw CDP session on that page, for the calls Playwright does not expose (S58). */
  cdp?: CDPSession;
  /** Bumped on every navigation, so a ref can be bound to the page it came from (S58). */
  revision: number;
  /** The last URL, so a reopened browser returns to it rather than to a blank page. */
  url: string;
  /** The last title, kept for a browser that has to be reopened. */
  title: string;
  /** True after a deadline killed the browser; the next call launches a fresh one. */
  dead: boolean;
  /** Bumped by every call, so an abandoned launch cannot install over a newer call. */
  generation: number;
  /** The registered snapshot (S58); its refs are usable until its revision goes stale. */
  snapshot?: CapturedSnapshot;
  /** How many snapshots this session has taken, for `s1`, `s2`… ids. */
  snapshotCount: number;
  /** Serializes every call on this session. */
  readonly queue: SerialQueue;
}

/** What the browser service needs: where the profiles and downloads live, and its limits. */
export interface BrowserServiceOptions {
  /** The browser-profiles volume root; uid 1001, mode 0700. */
  profilesRoot: string;
  /** Where a download lands; `/workspace/downloads` in Compose. */
  downloadsDir: string;
  /** The capability-dropping Chromium wrapper, `/usr/local/bin/chromium-capped` in the image. */
  chromiumPath: string;
  /** The X display Chromium draws on; Xvfb runs with `-ac`, so uid 1001 may connect. */
  display: string;
  /** One call's deadline; a missed call kills the browser and is never retried. */
  timeoutMs: number;
  /** How long a timed-out call may take to settle before the queue moves on; 5 s by default. */
  deadlineSettleMs?: number;
  /** Structured log; only warnings and lifecycle lines are written. */
  log: (level: 'info' | 'warn', message: string) => void;
}

/** Starts a persistent context; injectable so the deadline path can be tested without Chromium. */
export type BrowserLauncher = (
  profileDir: string,
  options: Parameters<typeof chromium.launchPersistentContext>[1],
) => Promise<BrowserContext>;

/** The profile directory for a session, refusing anything that resolves outside the volume. */
export function profileDirFor(root: string, sessionId: string, profile?: string): string {
  const base = path.resolve(root);
  const dir = path.resolve(base, profile ?? sessionId);
  if (dir === base || !dir.startsWith(`${base}${path.sep}`)) {
    throw new SandboxHttpError(400, 'invalid_request', 'That profile is outside the volume.');
  }
  return dir;
}

/** A page state as the daemon reports it. */
export interface BrowserPageStateReply {
  /** The current URL. */
  url: string;
  /** The document title. */
  title: string;
  /** The page revision; it changes on every navigation or reload. */
  revision: number;
}

/** One PNG, its size and a hash of its bytes. */
export interface BrowserScreenshotReply {
  /** The PNG, base64. */
  content: string;
  /** The returned width. */
  width: number;
  /** The returned height. */
  height: number;
  /** The viewport width before scaling. */
  originalWidth: number;
  /** The viewport height before scaling. */
  originalHeight: number;
  /** The scale applied to the capture. */
  scale: number;
  /** SHA-256 of the PNG bytes, for dropping an identical frame. */
  frameHash: string;
}

/**
 * The browser side of the shitsuji sandbox (F09, S57): Playwright launches Chromium on the
 * desktop's display over `--remote-debugging-pipe` (no TCP port) and drives each session in its own
 * persistent context under the browser-profiles volume. A raw CDP session on the same page is kept
 * for the ref and screenshot calls later steps make. One call at a time per session, a deadline on
 * every call, and a browser that misses it is killed and reopened on the next call, never retried.
 */
export class BrowserService {
  /** The open contexts, by core session id. */
  private readonly sessions = new Map<string, SessionSlot>();
  /** Chromium's HOME: on a read-only root, so under /tmp; uid 1001 owns it. */
  private readonly homeDir = '/tmp/sandboxd-home';
  /** Chromium's XDG_RUNTIME_DIR; created 0700, as Chromium insists. */
  private readonly runtimeDir = '/tmp/runtime-sandboxd';

  constructor(
    private readonly options: BrowserServiceOptions,
    /** How a context is started; a test injects a fake one. */
    private readonly launcher: BrowserLauncher = (dir, options) =>
      chromium.launchPersistentContext(dir, options),
  ) {}

  /** True when the image has the Chromium binary; the base image does not. */
  get available(): boolean {
    return fs.existsSync(this.options.chromiumPath);
  }

  /**
   * Creates the folders Chromium writes to. False, with one warning, when the profiles folder is not
   * writable (no volume on a read-only image), so the daemon starts and only the browser is missing.
   */
  start(): boolean {
    try {
      fs.mkdirSync(this.options.profilesRoot, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.options.profilesRoot, 0o700);
      fs.mkdirSync(this.options.downloadsDir, { recursive: true });
      fs.mkdirSync(this.homeDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 });
      return true;
    } catch (error) {
      this.options.log(
        'warn',
        `The browser folders are not writable (${
          error instanceof Error ? error.message : 'unknown error'
        }); the browser is unavailable.`,
      );
      return false;
    }
  }

  /** Opens (or returns) the session's context; idempotent while it is alive. */
  async open(
    sessionId: string,
    profile?: string,
  ): Promise<BrowserPageStateReply & { persistent: boolean }> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      await this.run(existing, async () => undefined, false);
      return { ...this.stateOf(existing), persistent: true };
    }
    const slot: SessionSlot = {
      sessionId,
      profileDir: profileDirFor(this.options.profilesRoot, sessionId, profile),
      revision: 0,
      url: 'about:blank',
      title: '',
      dead: true,
      generation: 0,
      snapshotCount: 0,
      queue: new SerialQueue(),
    };
    this.sessions.set(sessionId, slot);
    try {
      await this.run(slot, async () => undefined, true);
    } catch (error) {
      this.sessions.delete(sessionId);
      throw error;
    }
    return { ...this.stateOf(slot), persistent: true };
  }

  /** Navigates and returns the new page state; the revision moves even for a reload. */
  async navigate(
    sessionId: string,
    url: string,
    waitUntil: 'load' | 'domcontentloaded' = 'load',
  ): Promise<BrowserPageStateReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      await slot.page!.goto(url, { waitUntil, timeout: this.options.timeoutMs });
      slot.revision += 1;
      slot.url = slot.page!.url();
      slot.title = await slot.page!.title();
      return this.stateOf(slot);
    });
  }

  /**
   * Reads the page as a budgeted snapshot (S58). The first call captures and registers one; a later
   * page names its offset (and optionally its snapshot id) and reuses the registered body, so refs stay
   * stable between pages. A page whose revision moved is refused as stale instead of mixed.
   */
  async snapshot(
    sessionId: string,
    options: { offset?: number; snapshot?: string } = {},
  ): Promise<BrowserSnapshotReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const offset = options.offset ?? 0;
      if (offset > 0) {
        const captured = this.registeredSnapshot(slot, options.snapshot);
        return pageSnapshot(captured, { offset });
      }
      if (
        options.snapshot !== undefined &&
        slot.snapshot !== undefined &&
        slot.snapshot.snapshot !== options.snapshot
      ) {
        throw this.stale(slot, options.snapshot);
      }
      const captured = await this.capture(slot);
      return pageSnapshot(captured, { offset: 0 });
    });
  }

  /**
   * The visible text of the page's main content, with no tree and no refs (S58). A lookup is one
   * call; the text is paged by character offset with the same budget as a snapshot.
   */
  async read(sessionId: string, options: { offset?: number } = {}): Promise<BrowserReadReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const page = slot.page!;
      const extracted = (await page.evaluate(EXTRACT_TEXT_SCRIPT)) as {
        url: string;
        title: string;
        text: string;
      };
      slot.url = extracted.url;
      slot.title = extracted.title;
      return {
        url: extracted.url,
        title: extracted.title,
        ...pageText(normaliseText(extracted.text), { offset: options.offset }),
      };
    });
  }

  /**
   * Answers a name/role question from the registered snapshot, or captures one when the page moved
   * (S58). The answer is small; the model does not pay for a page it did not need.
   */
  async find(sessionId: string, query: SnapshotQuery): Promise<BrowserFindReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const captured =
        slot.snapshot &&
        slot.snapshot.revision === slot.revision &&
        slot.snapshot.url === slot.page!.url()
          ? slot.snapshot
          : await this.capture(slot);
      return findInSnapshot(captured, query);
    });
  }

  /** Goes back one history entry and returns the previous page state (S58). */
  async back(sessionId: string): Promise<BrowserBackReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const page = slot.page!;
      const response = await page.goBack({
        waitUntil: 'domcontentloaded',
        timeout: this.options.timeoutMs,
      });
      if (response) {
        slot.revision += 1;
        // A snapshot from the page we left can never be used: its refs are for another document.
        slot.snapshot = undefined;
      }
      slot.url = page.url();
      slot.title = await page.title();
      return { ...this.stateOf(slot), wentBack: response !== null };
    });
  }

  /**
   * Resolves a snapshot ref to the DOM node it meant (S59 will act on it). A ref from another
   * snapshot, or one whose page revision moved, is refused as stale rather than guessed.
   */
  async resolveRef(
    sessionId: string,
    request: { snapshot: string; revision: number; ref: string },
  ): Promise<{ backendNodeId: number; role: string; name?: string }> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const captured = slot.snapshot;
      if (
        !captured ||
        captured.snapshot !== request.snapshot ||
        captured.revision !== request.revision ||
        slot.revision !== request.revision
      ) {
        throw this.stale(slot, request.snapshot);
      }
      const node = captured.nodes.find(
        (candidate) =>
          candidate.ref === request.ref &&
          candidate.interactive &&
          candidate.backendNodeId !== undefined,
      );
      if (!node) {
        throw new SandboxHttpError(
          409,
          'stale',
          `No ref ${request.ref} in snapshot ${request.snapshot}; take a new snapshot.`,
        );
      }
      return {
        backendNodeId: node.backendNodeId!,
        role: node.role,
        ...(node.name && { name: node.name }),
      };
    });
  }

  /**
   * Captures the page viewport with the raw CDP session, scaled to fit 1280 px on the long side,
   * and hashes the bytes so a duplicate frame can be dropped before it costs any tokens.
   */
  async screenshot(sessionId: string, scale?: number): Promise<BrowserScreenshotReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const viewport = slot.page!.viewportSize() ?? { width: 1920, height: 1080 };
      const longSide = Math.max(viewport.width, viewport.height);
      const applied = Math.min(scale ?? 1, DESKTOP_MAX_LONG_SIDE / longSide);
      const result = (await slot.cdp!.send('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        clip: {
          x: 0,
          y: 0,
          width: viewport.width,
          height: viewport.height,
          scale: applied,
        },
      })) as { data: string };
      const data = Buffer.from(result.data, 'base64');
      return {
        content: result.data,
        width: Math.max(1, Math.round(viewport.width * applied)),
        height: Math.max(1, Math.round(viewport.height * applied)),
        originalWidth: viewport.width,
        originalHeight: viewport.height,
        scale: applied,
        frameHash: createHash('sha256').update(data).digest('hex'),
      };
    });
  }

  /** Closes the session's context; true when it had one. */
  async close(sessionId: string): Promise<boolean> {
    const slot = this.sessions.get(sessionId);
    if (!slot) return false;
    await slot.queue.run(async () => {
      await this.kill(slot);
    });
    this.sessions.delete(sessionId);
    return true;
  }

  /** Closes every context; used on shutdown. */
  async stop(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((slot) => this.kill(slot)));
    this.sessions.clear();
  }

  /** The session slot, or a 404 for a session core never opened. */
  private sessionOf(sessionId: string): SessionSlot {
    const slot = this.sessions.get(sessionId);
    if (!slot) {
      throw new SandboxHttpError(
        404,
        'not_found',
        `No browser session ${sessionId}; open one first.`,
      );
    }
    return slot;
  }

  /** One serialized call with the deadline; `launch` starts a browser a timeout killed. */
  private run<T>(slot: SessionSlot, work: () => Promise<T>, launch = false): Promise<T> {
    return slot.queue.run(() => {
      // Bumped per call: a launch abandoned by an earlier call must not install its context over
      // this one, and it must not kill this call's context when it finally settles.
      const generation = ++slot.generation;
      return this.deadline(
        slot,
        generation,
        (async () => {
          if (slot.dead) await this.launch(slot, generation);
          if (launch) return undefined as T;
          return work();
        })(),
      );
    });
  }

  /** Starts Chromium for this session, or restarts it after a timeout killed it. */
  private async launch(slot: SessionSlot, generation: number): Promise<void> {
    fs.mkdirSync(slot.profileDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(slot.profileDir, 0o700);
    try {
      const context = await this.launcher(slot.profileDir, {
        executablePath: this.options.chromiumPath,
        headless: false,
        // Playwright's own default is 180 s; a call may never outlive its deadline.
        timeout: this.options.timeoutMs,
        viewport: { width: 1920, height: 1080 },
        acceptDownloads: true,
        downloadsPath: this.options.downloadsDir,
        // Playwright uses --remote-debugging-pipe for its own launch; no CDP TCP port exists.
        args: [
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--force-renderer-accessibility',
        ],
        env: this.browserEnv(),
      });
      if (slot.generation !== generation) {
        // The call that asked for this left; never install a context over a newer call's.
        await context.close().catch(() => undefined);
        throw new SandboxHttpError(503, 'internal', 'The browser launch was abandoned.');
      }
      const page = context.pages()[0] ?? (await context.newPage());
      const cdp = await context.newCDPSession(page);
      slot.context = context;
      slot.page = page;
      slot.cdp = cdp;
      slot.dead = false;
      if (slot.url !== 'about:blank') {
        await page.goto(slot.url, {
          waitUntil: 'domcontentloaded',
          timeout: this.options.timeoutMs,
        });
        slot.title = await page.title();
      }
      this.options.log('info', 'The browser opened');
    } catch (error) {
      slot.dead = true;
      await this.kill(slot);
      throw new SandboxHttpError(
        503,
        'internal',
        `The browser could not start: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  /**
   * Races one call against its deadline. On a miss it kills first (closing the context makes a
   * pending `goto` reject quickly), waits at most the settle cap for the abandoned call, then kills
   * again for anything a late launch installed. A launch that lands after the cap is closed by the
   * generation guard in `launch`, and one that lands here is closed by `work`'s completion handler.
   * The call is never repeated.
   */
  private async deadline<T>(slot: SessionSlot, generation: number, work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let expired = false;
    const timeout = new SandboxHttpError(
      503,
      'internal',
      `The browser did not answer within ${this.options.timeoutMs} ms.`,
    );
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(timeout);
      }, this.options.timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([work, expiry]);
    } catch (error) {
      if (!expired) throw error;
      await this.kill(slot);
      await Promise.race([
        work.catch(() => undefined),
        new Promise<void>((resolve) => {
          const settle = setTimeout(resolve, this.options.deadlineSettleMs ?? 5_000);
          settle.unref?.();
        }),
      ]);
      await this.kill(slot);
      // If the abandoned work settles even later, it must not leave its context behind. A newer
      // call has bumped the generation, and `launch` refuses to install over it.
      void work.then(
        () => (slot.generation === generation ? this.kill(slot) : undefined),
        () => undefined,
      );
      throw timeout;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Closes the context (when there is one) and marks the session for a fresh launch. */
  private async kill(slot: SessionSlot): Promise<void> {
    slot.dead = true;
    const context = slot.context;
    slot.context = undefined;
    slot.page = undefined;
    slot.cdp = undefined;
    if (!context) return;
    await Promise.race([
      context.close().catch(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        timer.unref?.();
      }),
    ]);
  }

  /** The browser's minimal environment; never all of sandboxd's, which carries the token path. */
  private browserEnv(): Record<string, string> {
    return {
      DISPLAY: this.options.display,
      HOME: this.homeDir,
      XDG_RUNTIME_DIR: this.runtimeDir,
      TMPDIR: '/tmp',
      PATH: '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      USER: 'sandboxd',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/dbus-session',
    };
  }

  /** What core sees after a call. */
  private stateOf(slot: SessionSlot): BrowserPageStateReply {
    return { url: slot.url, title: slot.title, revision: slot.revision };
  }

  /**
   * Captures the accessibility tree once, with viewport boxes from Chromium's DOM snapshot, assigns
   * refs to the interactive nodes and registers the result for paging and `find` (S58).
   */
  private async capture(slot: SessionSlot): Promise<CapturedSnapshot> {
    const page = slot.page!;
    const [ax, dom] = await Promise.all([
      slot.cdp!.send('Accessibility.getFullAXTree') as unknown as Promise<{ nodes: AxNodeLike[] }>,
      (
        slot.cdp!.send('DOMSnapshot.captureSnapshot', {
          computedStyles: [],
          includeDOMRects: false,
        }) as unknown as Promise<DomSnapshotLike>
      ).catch(() => undefined),
    ]);
    const viewport = page.viewportSize() ?? { width: 1920, height: 1080 };
    const boxes = new Map<number, SnapshotBox>();
    for (const document of dom?.documents ?? []) {
      const backendIds = document.nodes?.backendNodeId ?? [];
      const indexes = document.layout?.nodeIndex ?? [];
      const bounds = document.layout?.bounds ?? [];
      for (let index = 0; index < indexes.length; index++) {
        const backendNodeId = backendIds[indexes[index]!];
        const box = bounds[index];
        if (backendNodeId !== undefined && box) boxes.set(backendNodeId, box);
      }
    }
    const scrollY = dom?.documents?.[0]?.scrollOffsetY ?? 0;
    const nodes = assignSnapshotRefs(nodesFromAxTree(ax.nodes, boxes, { ...viewport, scrollY }));
    const captured: CapturedSnapshot = {
      url: page.url(),
      title: await page.title(),
      snapshot: `s${++slot.snapshotCount}`,
      revision: slot.revision,
      nodes,
    };
    slot.snapshot = captured;
    slot.url = captured.url;
    slot.title = captured.title;
    return captured;
  }

  /** The registered snapshot a later page continues, or a stale refusal naming why. */
  private registeredSnapshot(slot: SessionSlot, requested?: string): CapturedSnapshot {
    const captured = slot.snapshot;
    if (
      !captured ||
      captured.revision !== slot.revision ||
      captured.url !== slot.page!.url() ||
      (requested !== undefined && requested !== captured.snapshot)
    ) {
      throw this.stale(slot, requested);
    }
    return captured;
  }

  /** A ref or offset against a page that moved: say which snapshot and revision are current. */
  private stale(slot: SessionSlot, requested?: string): SandboxHttpError {
    const current = slot.snapshot;
    const shown = current
      ? `snapshot ${current.snapshot} is from revision ${current.revision}, the page is at ` +
        `revision ${slot.revision}`
      : 'no snapshot is registered';
    return new SandboxHttpError(
      409,
      'stale',
      `${requested ? `Snapshot ${requested} is stale: ` : 'The page changed: '}${shown}; ` +
        'take a new snapshot.',
    );
  }
}

/** Chromium's DOM snapshot, cut down to the fields the viewport test reads. */
interface DomSnapshotLike {
  documents?: {
    scrollOffsetY?: number;
    nodes?: { backendNodeId?: number[] };
    layout?: { nodeIndex?: number[]; bounds?: SnapshotBox[] };
  }[];
}

/** The page script `read` runs: visible text of the main content, or of the body as a fallback. */
const EXTRACT_TEXT_SCRIPT = `(() => {
  const main =
    document.querySelector('main, [role="main"], article') ?? document.body ?? document.documentElement;
  return {
    url: location.href,
    title: document.title,
    text: main && typeof main.innerText === 'string' ? main.innerText : '',
  };
})()`;

/** Keeps paragraphs but removes the padding a browser puts around block text. */
function normaliseText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

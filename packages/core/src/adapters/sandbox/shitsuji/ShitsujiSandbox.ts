import {
  browserActReplySchema,
  browserBackReplySchema,
  browserCloseReplySchema,
  browserFindReplySchema,
  browserInputReplySchema,
  browserInspectReplySchema,
  browserNavigateReplySchema,
  browserOpenReplySchema,
  browserReadReplySchema,
  browserScreenshotReplySchema,
  browserSnapshotReplySchema,
  desktopA11yActReplySchema,
  desktopA11yActRequestSchema,
  desktopA11yFindQuerySchema,
  desktopA11yStatusReplySchema,
  desktopA11yTreeQuerySchema,
  desktopA11yTreeReplySchema,
  desktopActiveWindowReplySchema,
  desktopClipboardReplySchema,
  desktopClipboardRequestSchema,
  desktopKeyboardRequestSchema,
  desktopLaunchReplySchema,
  desktopLaunchRequestSchema,
  desktopMouseRequestSchema,
  desktopOcrReplySchema,
  desktopOcrRequestSchema,
  desktopOkReplySchema,
  desktopScreenshotReplySchema,
  desktopStateReplySchema,
  desktopWindowActionRequestSchema,
  desktopWindowsReplySchema,
  errorReplySchema,
  execEventSchema,
  healthReplySchema,
  listFilesReplySchema,
  mkdirReplySchema,
  probeReplySchema,
  readFileReplySchema,
  statFileReplySchema,
  viewerFullCredentialsReplySchema,
  writeFileReplySchema,
  SANDBOX_ROUTES,
  SANDBOX_TOKEN_HEADER,
  type DesktopApp,
  type DesktopKey,
  type SandboxRoot,
} from '@shitsuji/sandbox-protocol';
import type { z } from 'zod';
import { SandboxUnavailable } from '../../../domain/errors.js';
import type { SessionId } from '../../../domain/model/ids.js';
import type {
  BrowserActOptions,
  BrowserBackState,
  BrowserCapability,
  BrowserFindQuery,
  BrowserFindResult,
  BrowserImage,
  BrowserInputRequest,
  BrowserInputTarget,
  BrowserPageChange,
  BrowserPageSnapshot,
  BrowserPageState,
  BrowserPageText,
  BrowserSession,
  BrowserStep,
  BrowserTargetInfo,
  BrowserTargetRequest,
  DesktopA11yActRequest,
  DesktopA11yActResult,
  DesktopA11yFindQuery,
  DesktopA11yStatus,
  DesktopA11yTree,
  DesktopA11yTreeQuery,
  DesktopAction,
  DesktopCapability,
  DesktopImage,
  DesktopOcrResult,
  DesktopRect,
  DesktopState,
  DesktopWindow,
  DesktopWindowAction,
  ExecEvent,
  ExecRequest,
  FullViewerCredentials,
  SandboxEgress,
  SandboxExec,
  SandboxFiles,
  FileEntry,
  FileStat,
} from '../../../ports/SandboxDriver.js';

/** A reply the daemon refused; the message is its own, so it never names a host path. */
export class SandboxRequestError extends Error {
  constructor(
    message: string,
    /** The protocol error code (e.g. `not_found`, `outside_root`), for callers that branch. */
    readonly code: string,
  ) {
    super(message);
    this.name = 'SandboxRequestError';
  }
}

/** How to reach sandboxd: its base URL, the shared token, and the test seams. */
export interface SandboxClientOptions {
  /** e.g. http://sandbox:4555 */
  baseUrl: string;
  /** The shared secret sent in `x-sandbox-token`; never logged. */
  token: string;
  /** Unary requests give up after this; exec has its own timeout. */
  timeoutMs?: number;
  /** The fetch implementation, injectable for recorded fixtures. */
  fetch?: typeof fetch;
}

/**
 * The HTTP side of the shitsuji driver (F08, S48): every request carries the token and every reply
 * is parsed with the protocol schema, so a daemon that drifts breaks loudly here.
 */
export class SandboxClient {
  /** The API root without a trailing slash. */
  private readonly baseUrl: string;
  /** The fetch used for every call, injectable for tests. */
  private readonly fetchImpl: typeof fetch;

  constructor(
    /** The base URL, token, timeout and fetch. */
    private readonly options: SandboxClientOptions,
  ) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? fetch;
  }

  /** One unary request: sends the token, parses the reply with `schema`, throws on a refusal. */
  async call<S extends z.ZodTypeAny>(
    route: string,
    schema: S,
    body?: unknown,
    timeoutMs = this.options.timeoutMs ?? 10_000,
  ): Promise<z.infer<S>> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          [SANDBOX_TOKEN_HEADER]: this.options.token,
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new SandboxUnavailable(
        `Cannot reach the sandbox at ${this.baseUrl}: ${(error as Error).message}`,
        { url: this.baseUrl },
        { cause: error },
      );
    }
    if (!response.ok) throw await this.errorOf(response);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) {
      throw new SandboxUnavailable(`The sandbox answered ${route} in an unexpected shape.`, {
        url: this.baseUrl,
      });
    }
    return parsed.data;
  }

  /** Opens the NDJSON stream of one command; the caller reads frames until the exit. */
  async stream(
    route: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<ReadableStream<Uint8Array>> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${route}`, {
        method: 'POST',
        headers: {
          [SANDBOX_TOKEN_HEADER]: this.options.token,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new SandboxUnavailable(
        `Cannot reach the sandbox at ${this.baseUrl}: ${(error as Error).message}`,
        { url: this.baseUrl },
        { cause: error },
      );
    }
    if (!response.ok) throw await this.errorOf(response);
    if (!response.body) throw new SandboxUnavailable('The sandbox sent no exec stream.');
    return response.body;
  }

  /** Signals a running command (Stop); a missing command is not an error worth failing the call. */
  async signal(id: string, signal = 'SIGTERM'): Promise<void> {
    await this.fetchImpl(`${this.baseUrl}/exec/${encodeURIComponent(id)}/signal`, {
      method: 'POST',
      headers: {
        [SANDBOX_TOKEN_HEADER]: this.options.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ signal }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    }).catch(() => undefined);
  }

  /** The daemon's health: `ok`, or the reason it is not (the caller logs it at startup). */
  async health(): Promise<{
    /** True when the health route answered ok. */
    ok: boolean;
    /** Why it is unhealthy, when it is. */
    detail?: string;
  }> {
    try {
      const reply = await this.call(SANDBOX_ROUTES.health, healthReplySchema);
      return { ok: reply.ok };
    } catch (error) {
      return { ok: false, detail: (error as Error).message };
    }
  }

  /** The full-control password (S55); core asks only after the owner takes control. */
  async fullViewerCredentials(): Promise<FullViewerCredentials> {
    const reply = await this.call(
      SANDBOX_ROUTES.viewerFullCredentials,
      viewerFullCredentialsReplySchema,
    );
    return { fullControlPassword: reply.fullControlPassword };
  }

  /** Turns a refused reply into a `SandboxRequestError` with the daemon's own code and message. */
  private async errorOf(response: Response): Promise<Error> {
    const parsed = errorReplySchema.safeParse(await response.json().catch(() => undefined));
    if (parsed.success) {
      return new SandboxRequestError(parsed.data.error.message, parsed.data.error.code);
    }
    return new SandboxRequestError(
      `The sandbox refused the request (HTTP ${response.status}).`,
      'internal',
    );
  }
}

const WORKSPACE = '/workspace';
const HANDOFF = '/handoff';

/** A route with only the query fields that are set, so an omitted option sends no placeholder. */
function withQuery(route: string, query: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `${route}?${text}` : route;
}

/** The model's path inside one root, exactly as the daemon wants it. */
function normalise(relative: string): string {
  if (relative.includes('\0')) throw new Error('The path contains a NUL byte.');
  if (relative.startsWith('/') || /^[a-zA-Z]:/.test(relative)) {
    throw new Error(`"${relative}" is absolute.`);
  }
  const clean = relative
    .split('/')
    .filter((part) => part !== '' && part !== '.')
    .join('/');
  if (clean.split('/').some((part) => part === '..')) {
    throw new Error(`"${relative}" is outside the sandbox's folders.`);
  }
  return clean === '' ? '.' : clean;
}

/**
 * Paths the tools hand around between calls. They look like the daemon's folders, so the tools can
 * compare and display them; the client turns them back into a root and a relative path.
 */
export class ShitsujiFiles implements SandboxFiles {
  constructor(
    /** The HTTP client every file route goes through. */
    private readonly client: SandboxClient,
  ) {}

  async resolve(relative: string): Promise<string> {
    const clean = normalise(relative);
    return clean === '.' ? WORKSPACE : `${WORKSPACE}/${clean}`;
  }

  async resolveRead(input: string): Promise<string> {
    if (input.startsWith(`${HANDOFF}/`) || input === HANDOFF) return this.absolute(HANDOFF, input);
    if (input.startsWith(`${WORKSPACE}/`) || input === WORKSPACE) {
      return this.absolute(WORKSPACE, input);
    }
    if (input.startsWith('/') || /^[a-zA-Z]:/.test(input)) {
      throw new Error(`"${input}" is outside the sandbox's folders.`);
    }
    const relative = normalise(input);
    // Read tools may name a handoff attachment by its bare name (F06, S33).
    const inWorkspace = await this.stat(`${WORKSPACE}/${relative}`).catch(() => undefined);
    if (inWorkspace) return `${WORKSPACE}/${relative}`;
    const inHandoff = await this.stat(`${HANDOFF}/${relative}`).catch(() => undefined);
    if (inHandoff) return `${HANDOFF}/${relative}`;
    return `${WORKSPACE}/${relative}`;
  }

  display(absolute: string): string {
    if (absolute === WORKSPACE || absolute === HANDOFF) return '.';
    if (absolute.startsWith(`${WORKSPACE}/`)) return absolute.slice(WORKSPACE.length + 1);
    if (absolute.startsWith(`${HANDOFF}/`)) return absolute.slice(HANDOFF.length + 1);
    return absolute;
  }

  async read(absolute: string): Promise<string> {
    const { root, path } = this.split(absolute);
    const reply = await this.client.call(SANDBOX_ROUTES.read, readFileReplySchema, {
      root,
      path,
      encoding: 'text',
    });
    return reply.content;
  }

  async readBytes(absolute: string): Promise<Uint8Array> {
    const { root, path } = this.split(absolute);
    const reply = await this.client.call(SANDBOX_ROUTES.read, readFileReplySchema, {
      root,
      path,
      encoding: 'base64',
    });
    return new Uint8Array(Buffer.from(reply.content, 'base64'));
  }

  async stat(absolute: string): Promise<FileStat | undefined> {
    const { root, path } = this.split(absolute);
    const reply = await this.client.call(SANDBOX_ROUTES.stat, statFileReplySchema, { root, path });
    return reply.exists ? { size: reply.size, isFile: reply.isFile } : undefined;
  }

  async write(absolute: string, content: string, options: { append: boolean }): Promise<void> {
    const { root, path } = this.split(absolute);
    await this.client.call(SANDBOX_ROUTES.write, writeFileReplySchema, {
      root,
      path,
      encoding: 'text',
      content,
      append: options.append,
      createParents: true,
    });
  }

  async writeBytes(absolute: string, content: Uint8Array): Promise<void> {
    const { root, path } = this.split(absolute);
    await this.client.call(SANDBOX_ROUTES.write, writeFileReplySchema, {
      root,
      path,
      encoding: 'base64',
      content: Buffer.from(content).toString('base64'),
      append: false,
      createParents: true,
    });
  }

  async mkdir(absolute: string): Promise<void> {
    const { root, path } = this.split(absolute);
    await this.client.call(SANDBOX_ROUTES.mkdir, mkdirReplySchema, { root, path });
  }

  async list(absolute: string): Promise<FileEntry[] | undefined> {
    const { root, path } = this.split(absolute);
    try {
      const reply = await this.client.call(SANDBOX_ROUTES.list, listFilesReplySchema, {
        root,
        path,
      });
      return reply.entries;
    } catch (error) {
      if (error instanceof SandboxRequestError && error.code === 'not_found') return undefined;
      throw error;
    }
  }

  /** Builds a sandbox path from a root and a path the model gave, normalised the daemon's way. */
  private absolute(root: string, value: string): string {
    const rest = value === root ? '' : value.slice(root.length + 1);
    return `${root}/${normalise(rest)}`;
  }

  /** Turns a sandbox path back into the root the daemon expects and the path within it. */
  private split(absolute: string): {
    /** `workspace` or `handoff`, as the wire protocol names them. */
    root: SandboxRoot;
    /** The path inside that root, normalised and never absolute. */
    path: string;
  } {
    if (absolute.startsWith(`${WORKSPACE}/`) || absolute === WORKSPACE) {
      return { root: 'workspace', path: normalise(absolute.slice(WORKSPACE.length + 1)) };
    }
    if (absolute.startsWith(`${HANDOFF}/`) || absolute === HANDOFF) {
      return { root: 'handoff', path: normalise(absolute.slice(HANDOFF.length + 1)) };
    }
    throw new Error(`"${absolute}" is outside the sandbox's folders.`);
  }
}

/** Exec over the daemon's NDJSON stream; a Stop signals the command and lets the exit arrive. */
export class ShitsujiExec implements SandboxExec {
  readonly maxTimeoutMs: number;

  constructor(
    /** The HTTP client every exec route goes through. */
    private readonly client: SandboxClient,
    maxTimeoutMs: number,
  ) {
    this.maxTimeoutMs = maxTimeoutMs;
  }

  async *run(request: ExecRequest, signal?: AbortSignal): AsyncIterable<ExecEvent> {
    const cwd = request.cwd.startsWith('/workspace/')
      ? request.cwd.slice('/workspace/'.length)
      : request.cwd === '/workspace'
        ? '.'
        : request.cwd;
    const stream = await this.client.stream(
      SANDBOX_ROUTES.exec,
      {
        argv: [request.program, ...request.args],
        cwd,
        env: request.env ?? {},
        timeoutMs: Math.min(request.timeoutMs, this.maxTimeoutMs),
      },
      request.timeoutMs + 30_000,
    );
    let id: string | undefined;
    let aborted = signal?.aborted ?? false;
    const abort = () => {
      aborted = true;
      if (id) void this.client.signal(id, 'SIGTERM');
    };
    if (signal) {
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (line === '') continue;
          const event = execEventSchema.parse(JSON.parse(line));
          if (event.type === 'start') {
            id = event.id;
            if (signal?.aborted) abort();
            continue;
          }
          if (event.type === 'error') throw new Error(event.message);
          yield event;
        }
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      reader.releaseLock();
    }
    // The daemon stops the whole group on the signal, then sends the exit frame. The caller asked
    // for a stop, so it gets the same "Stopped" the host driver gives, not an exit it ignored.
    if (aborted) throw new Error('Stopped');
  }
}

export class ShitsujiEgress implements SandboxEgress {
  constructor(
    /** The HTTP client the probe route goes through. */
    private readonly client: SandboxClient,
  ) {}

  /** Asks the daemon whether it can open a TCP connection to the address. */
  async reachable(host: string, port: number, timeoutMs: number): Promise<boolean> {
    const reply = await this.client.call(SANDBOX_ROUTES.probe, probeReplySchema, {
      host,
      port,
      timeoutMs,
    });
    return reply.reachable;
  }
}

/**
 * How long OCR may take. sandboxd gives the screen capture and tesseract 20 s each, so the 10 s
 * unary default gave up on a slow machine while the daemon was still reading (#197).
 */
export const DESKTOP_OCR_TIMEOUT_MS = 45_000;

/** Desktop endpoints from S53; the client validates every reply with the protocol schemas. */
export class ShitsujiDesktop implements DesktopCapability {
  readonly screenshots = true;

  constructor(
    /** The HTTP client every desktop route goes through. */
    private readonly client: SandboxClient,
    /** Whether the daemon reported an AT-SPI tree (S54); routes that need it are only offered then. */
    readonly accessibility: boolean,
  ) {}

  /** The display's name and pixel size. */
  async state(): Promise<DesktopState> {
    const reply = await this.client.call(SANDBOX_ROUTES.desktopState, desktopStateReplySchema);
    return { display: reply.display, width: reply.width, height: reply.height };
  }

  async screenshot(opts: { scale?: number } = {}): Promise<DesktopImage> {
    const query =
      opts.scale === undefined
        ? SANDBOX_ROUTES.desktopScreenshot
        : `${SANDBOX_ROUTES.desktopScreenshot}?scale=${opts.scale}`;
    const reply = await this.client.call(query, desktopScreenshotReplySchema);
    return {
      mediaType: 'image/png',
      data: new Uint8Array(Buffer.from(reply.content, 'base64')),
      width: reply.width,
      height: reply.height,
      originalWidth: reply.originalWidth,
      originalHeight: reply.originalHeight,
      scale: reply.scale,
    };
  }

  async windows(): Promise<DesktopWindow[]> {
    const reply = await this.client.call(SANDBOX_ROUTES.desktopWindows, desktopWindowsReplySchema);
    return reply.windows;
  }

  async activeWindow(): Promise<DesktopWindow | undefined> {
    const reply = await this.client.call(
      SANDBOX_ROUTES.desktopActiveWindow,
      desktopActiveWindowReplySchema,
    );
    return reply.window;
  }

  async windowAction(request: DesktopWindowAction): Promise<DesktopWindow[]> {
    const reply = await this.client.call(
      SANDBOX_ROUTES.desktopWindow,
      desktopWindowsReplySchema,
      desktopWindowActionRequestSchema.parse(request),
    );
    return reply.windows;
  }

  async act(action: DesktopAction): Promise<void> {
    switch (action.kind) {
      case 'move':
        await this.mouse({ action: 'move', x: action.x, y: action.y });
        return;
      case 'click':
        await this.mouse({
          action: 'click',
          x: action.x,
          y: action.y,
          button: action.button ?? 'left',
        });
        return;
      case 'double_click':
        await this.mouse({ action: 'double_click', x: action.x, y: action.y });
        return;
      case 'right_click':
        await this.mouse({ action: 'right_click', x: action.x, y: action.y });
        return;
      case 'drag':
        await this.mouse({
          action: 'drag',
          fromX: action.fromX,
          fromY: action.fromY,
          toX: action.toX,
          toY: action.toY,
          button: action.button ?? 'left',
        });
        return;
      case 'scroll':
        await this.mouse({
          action: 'scroll',
          x: action.x,
          y: action.y,
          direction: action.direction,
          amount: action.amount ?? 1,
        });
        return;
      case 'type':
        await this.client.call(
          SANDBOX_ROUTES.desktopInputKeyboard,
          desktopOkReplySchema,
          desktopKeyboardRequestSchema.parse({ action: 'type', text: action.text }),
        );
        return;
      case 'key':
        await this.client.call(
          SANDBOX_ROUTES.desktopInputKeyboard,
          desktopOkReplySchema,
          desktopKeyboardRequestSchema.parse({ action: 'key', key: action.key as DesktopKey }),
        );
        return;
      case 'launch_app':
        await this.client.call(
          SANDBOX_ROUTES.desktopLaunch,
          desktopLaunchReplySchema,
          desktopLaunchRequestSchema.parse({ app: action.app as DesktopApp }),
        );
        return;
    }
  }

  async ocr(opts: { region?: DesktopRect } = {}): Promise<DesktopOcrResult> {
    const reply = await this.client.call(
      SANDBOX_ROUTES.desktopOcr,
      desktopOcrReplySchema,
      desktopOcrRequestSchema.parse({ ...(opts.region && { region: opts.region }) }),
      DESKTOP_OCR_TIMEOUT_MS,
    );
    return { text: reply.text };
  }

  async readClipboard(): Promise<string> {
    const reply = await this.client.call(
      SANDBOX_ROUTES.desktopClipboard,
      desktopClipboardReplySchema,
    );
    return reply.text;
  }

  async writeClipboard(text: string): Promise<void> {
    await this.client.call(
      SANDBOX_ROUTES.desktopClipboard,
      desktopOkReplySchema,
      desktopClipboardRequestSchema.parse({ text }),
    );
  }

  async inspect(request: DesktopA11yTreeQuery): Promise<DesktopA11yTree> {
    const query = desktopA11yTreeQuerySchema.parse(request);
    const reply = await this.client.call(
      withQuery(SANDBOX_ROUTES.desktopA11yTree, query),
      desktopA11yTreeReplySchema,
    );
    return reply;
  }

  async find(request: DesktopA11yFindQuery): Promise<DesktopA11yTree> {
    const query = desktopA11yFindQuerySchema.parse(request);
    const reply = await this.client.call(
      withQuery(SANDBOX_ROUTES.desktopA11yFind, query),
      desktopA11yTreeReplySchema,
    );
    return reply;
  }

  async actOnElement(request: DesktopA11yActRequest): Promise<DesktopA11yActResult> {
    return this.client.call(
      SANDBOX_ROUTES.desktopA11yAct,
      desktopA11yActReplySchema,
      desktopA11yActRequestSchema.parse(request),
    );
  }

  async accessibilityStatus(): Promise<DesktopA11yStatus> {
    return this.client.call(SANDBOX_ROUTES.desktopA11yStatus, desktopA11yStatusReplySchema);
  }

  /** Sends one mouse action; the daemon validates the coordinates itself too. */
  private async mouse(request: z.infer<typeof desktopMouseRequestSchema>): Promise<void> {
    await this.client.call(
      SANDBOX_ROUTES.desktopInputMouse,
      desktopOkReplySchema,
      desktopMouseRequestSchema.parse(request),
    );
  }
}

/** One browser call may take as long as the daemon's 60 s deadline; the client waits a little more. */
const BROWSER_CALL_TIMEOUT_MS = 65_000;

/** A core step as the wire schema spells it; only the fields its kind uses cross the wire. */
function toWireStep(step: BrowserStep): Record<string, unknown> {
  return {
    kind: step.kind,
    ...(step.ref !== undefined && { ref: step.ref }),
    ...(step.text !== undefined && { text: step.text }),
    ...(step.option !== undefined && { option: step.option }),
    ...(step.key !== undefined && { key: step.key }),
    ...(step.path !== undefined && { path: step.path }),
    ...(step.accept !== undefined && { accept: step.accept }),
    ...(step.checked !== undefined && { checked: step.checked }),
  };
}

/**
 * The browser side of the shitsuji driver (F09, S57): Playwright runs in the daemon against a
 * Chromium on the desktop display, with no CDP port to reach. Core opens one context per session and
 * talks to it over token-protected routes.
 */
export class ShitsujiBrowser implements BrowserCapability {
  /** True: the daemon drives Chromium over a pipe, so there is nothing to attach to. */
  readonly cdp = true;

  constructor(
    /** The HTTP client every browser route goes through. */
    private readonly client: SandboxClient,
  ) {}

  /** Opens (or returns) this session's context and page. */
  async open(sessionId: SessionId, opts: { profile?: string } = {}): Promise<BrowserSession> {
    const reply = await this.client.call(
      SANDBOX_ROUTES.browserOpen,
      browserOpenReplySchema,
      { sessionId, ...(opts.profile && { profile: opts.profile }) },
      BROWSER_CALL_TIMEOUT_MS,
    );
    return new ShitsujiBrowserSession(this.client, sessionId, {
      url: reply.url,
      title: reply.title,
      revision: reply.revision,
    });
  }

  /** What pixel input would act on, without opening a browser that is not there (#136). */
  async inspectInput(
    sessionId: SessionId,
    request: BrowserInputRequest,
  ): Promise<BrowserInputTarget> {
    return this.client.call(
      SANDBOX_ROUTES.browserInput,
      browserInputReplySchema,
      {
        sessionId,
        ...(request.x !== undefined && { x: request.x }),
        ...(request.y !== undefined && { y: request.y }),
      },
      BROWSER_CALL_TIMEOUT_MS,
    );
  }
}

/** One open context: navigation, reading, the viewport screenshot and closing. */
class ShitsujiBrowserSession implements BrowserSession {
  constructor(
    /** The HTTP client the session routes go through. */
    private readonly client: SandboxClient,
    /** The core session whose context this is. */
    private readonly sessionId: SessionId,
    /** The page state from the last call. */
    private state: BrowserPageState,
  ) {}

  /** Navigates and returns the new state; the daemon moves the revision. */
  async navigate(
    url: string,
    opts: { waitUntil?: 'load' | 'domcontentloaded' } = {},
  ): Promise<BrowserPageState> {
    this.state = await this.client.call(
      SANDBOX_ROUTES.browserNavigate,
      browserNavigateReplySchema,
      {
        sessionId: this.sessionId,
        url,
        ...(opts.waitUntil && { waitUntil: opts.waitUntil }),
      },
      BROWSER_CALL_TIMEOUT_MS,
    );
    return this.state;
  }

  /** One budgeted snapshot page with `@eN` refs (S58). */
  async snapshot(opts: { offset?: number; snapshot?: string } = {}): Promise<BrowserPageSnapshot> {
    const reply = await this.client.call(
      SANDBOX_ROUTES.browserSnapshot,
      browserSnapshotReplySchema,
      {
        sessionId: this.sessionId,
        ...(opts.offset !== undefined && { offset: opts.offset }),
        ...(opts.snapshot && { snapshot: opts.snapshot }),
      },
      BROWSER_CALL_TIMEOUT_MS,
    );
    this.state = { url: reply.url, title: reply.title, revision: reply.revision };
    return reply;
  }

  /** Visible main-content text, with no tree and no refs (S58). */
  async read(opts: { offset?: number } = {}): Promise<BrowserPageText> {
    return this.client.call(
      SANDBOX_ROUTES.browserRead,
      browserReadReplySchema,
      {
        sessionId: this.sessionId,
        ...(opts.offset !== undefined && { offset: opts.offset }),
      },
      BROWSER_CALL_TIMEOUT_MS,
    );
  }

  /** A name/role answer from the current snapshot (S58). */
  async find(query: BrowserFindQuery): Promise<BrowserFindResult> {
    return this.client.call(
      SANDBOX_ROUTES.browserFind,
      browserFindReplySchema,
      { sessionId: this.sessionId, ...query },
      BROWSER_CALL_TIMEOUT_MS,
    );
  }

  /** Goes back one history entry (S58). */
  async back(): Promise<BrowserBackState> {
    const reply = await this.client.call(
      SANDBOX_ROUTES.browserBack,
      browserBackReplySchema,
      { sessionId: this.sessionId },
      BROWSER_CALL_TIMEOUT_MS,
    );
    this.state = { url: reply.url, title: reply.title, revision: reply.revision };
    return reply;
  }

  /** Runs one to ten steps and returns the change report (S59). */
  async act(steps: readonly BrowserStep[], opts: BrowserActOptions): Promise<BrowserPageChange> {
    const reply = await this.client.call(
      SANDBOX_ROUTES.browserAct,
      browserActReplySchema,
      {
        sessionId: this.sessionId,
        ...(opts.snapshot && { snapshot: opts.snapshot }),
        steps: steps.map(toWireStep),
        ...(opts.settleMs !== undefined && { settleMs: opts.settleMs }),
      },
      BROWSER_CALL_TIMEOUT_MS,
    );
    this.state = {
      url: reply.url ?? this.state.url,
      title: reply.title ?? this.state.title,
      revision: reply.revision,
    };
    return reply;
  }

  /** The element's own facts for the trust check (S59). */
  async inspectTarget(request: BrowserTargetRequest): Promise<BrowserTargetInfo> {
    return this.client.call(
      SANDBOX_ROUTES.browserInspect,
      browserInspectReplySchema,
      { sessionId: this.sessionId, snapshot: request.snapshot, ref: request.ref },
      BROWSER_CALL_TIMEOUT_MS,
    );
  }

  /** What pixel input would act on (#136). */
  async inspectInput(request: BrowserInputRequest): Promise<BrowserInputTarget> {
    return this.client.call(
      SANDBOX_ROUTES.browserInput,
      browserInputReplySchema,
      {
        sessionId: this.sessionId,
        ...(request.x !== undefined && { x: request.x }),
        ...(request.y !== undefined && { y: request.y }),
      },
      BROWSER_CALL_TIMEOUT_MS,
    );
  }

  /** A scaled PNG of the page viewport, with the frame hash a duplicate check uses. */
  async screenshot(opts: { scale?: number } = {}): Promise<BrowserImage> {
    const reply = await this.client.call(
      SANDBOX_ROUTES.browserScreenshot,
      browserScreenshotReplySchema,
      { sessionId: this.sessionId, ...(opts.scale !== undefined && { scale: opts.scale }) },
      BROWSER_CALL_TIMEOUT_MS,
    );
    return {
      mediaType: reply.mediaType,
      data: new Uint8Array(Buffer.from(reply.content, 'base64')),
      width: reply.width,
      height: reply.height,
      originalWidth: reply.originalWidth,
      originalHeight: reply.originalHeight,
      scale: reply.scale,
      frameHash: reply.frameHash,
    };
  }

  /** Closes the daemon-side context; a second close is harmless. */
  async close(): Promise<void> {
    await this.client.call(
      SANDBOX_ROUTES.browserClose,
      browserCloseReplySchema,
      { sessionId: this.sessionId },
      BROWSER_CALL_TIMEOUT_MS,
    );
  }
}

/** One open shitsuji sandbox: the capabilities the daemon reported, and the three ports. */
export class ShitsujiSandbox {
  constructor(
    /** Files through the daemon's roots; every path check happens there. */
    readonly files: ShitsujiFiles,
    /** Command execution over the daemon's NDJSON stream. */
    readonly exec: SandboxExec,
    /** The probe the startup egress check uses. */
    readonly egress: SandboxEgress,
    /** The desktop, when the daemon has one (S53). */
    readonly desktop?: DesktopCapability,
    readonly browser?: BrowserCapability,
  ) {}

  /** Nothing to close: one long-lived daemon serves the owner (X5). */
  async close(): Promise<void> {
    // One long-lived daemon serves the owner; nothing to close per sandbox (X5).
  }
}

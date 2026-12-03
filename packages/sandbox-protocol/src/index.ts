import { z } from 'zod';

/**
 * The contract between `core` and `sandboxd` (decision X1): every request, reply and error crosses
 * the wire as JSON validated here, in both directions. It is not the client contract; that stays in
 * `@shitsuji/shared`.
 */

/** Bumped when a change is not backwards compatible. */
export const SANDBOX_PROTOCOL_VERSION = 3;

/** The header `core` sends; the value is the sandbox's `SANDBOX_TOKEN`. */
export const SANDBOX_TOKEN_HEADER = 'x-sandbox-token';

/** The two folders a sandbox exposes, as names the model may use. */
export const SANDBOX_ROOTS = ['workspace', 'handoff'] as const;
export type SandboxRoot = (typeof SANDBOX_ROOTS)[number];

export const sandboxRootSchema = z.enum(SANDBOX_ROOTS);

/** True when a path is relative, has no `..` segment and no NUL byte. */
export function isRelativePath(value: string): boolean {
  if (value.length === 0 || value.includes('\0')) return false;
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(value)) return false;
  return !value.split(/[\\/]/).some((segment) => segment === '..');
}

/**
 * A path the model gave, relative to one of the roots. The daemon resolves and confines it again:
 * this only rejects the obvious mistakes early, so a bad path is a 400 rather than a file operation.
 */
export const sandboxPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(isRelativePath, 'must be a relative path inside the root, with no ".."');

const encodingSchema = z.enum(['text', 'base64']);
const bytesSchema = z.number().int().nonnegative();

// ---- reads -------------------------------------------------------------------------------------

export const readFileRequestSchema = z
  .object({
    root: sandboxRootSchema,
    path: sandboxPathSchema,
    /** `text` for UTF-8, `base64` for a binary file (an image or a PDF). */
    encoding: encodingSchema.default('text'),
  })
  .strict();
export type ReadFileRequest = z.infer<typeof readFileRequestSchema>;

/** The file's content in the requested encoding, and its size in bytes. */
export const readFileReplySchema = z
  .object({
    encoding: encodingSchema,
    content: z.string(),
    bytes: bytesSchema,
  })
  .strict();
export type ReadFileReply = z.infer<typeof readFileReplySchema>;

// ---- writes ------------------------------------------------------------------------------------

export const writeFileRequestSchema = z
  .object({
    root: sandboxRootSchema,
    path: sandboxPathSchema,
    encoding: encodingSchema.default('text'),
    content: z.string(),
    append: z.boolean().default(false),
    /** Create the parent folders; when false a missing folder is an error. */
    createParents: z.boolean().default(true),
  })
  .strict();
export type WriteFileRequest = z.infer<typeof writeFileRequestSchema>;

export const writeFileReplySchema = z.object({ bytes: bytesSchema }).strict();
export type WriteFileReply = z.infer<typeof writeFileReplySchema>;

// ---- listing, stat and move --------------------------------------------------------------------

export const listFilesRequestSchema = z
  .object({ root: sandboxRootSchema, path: sandboxPathSchema })
  .strict();
export type ListFilesRequest = z.infer<typeof listFilesRequestSchema>;

export const fileEntrySchema = z
  .object({
    name: z.string(),
    directory: z.boolean(),
    size: bytesSchema,
  })
  .strict();
export type FileEntry = z.infer<typeof fileEntrySchema>;

export const listFilesReplySchema = z.object({ entries: z.array(fileEntrySchema) }).strict();
export type ListFilesReply = z.infer<typeof listFilesReplySchema>;

export const statFileRequestSchema = listFilesRequestSchema;
export type StatFileRequest = ListFilesRequest;

/** A missing file is a normal answer (`exists: false`), not an error. */
export const statFileReplySchema = z.union([
  z.object({ exists: z.literal(false) }).strict(),
  z
    .object({
      exists: z.literal(true),
      size: bytesSchema,
      isFile: z.boolean(),
      isDirectory: z.boolean(),
      /** ISO 8601, when the platform gives one. */
      modifiedAt: z.string().optional(),
    })
    .strict(),
]);
export type StatFileReply = z.infer<typeof statFileReplySchema>;

export const moveFileRequestSchema = z
  .object({
    root: sandboxRootSchema,
    from: sandboxPathSchema,
    to: sandboxPathSchema,
    /** When false an existing target is an error. */
    overwrite: z.boolean().default(false),
  })
  .strict();
export type MoveFileRequest = z.infer<typeof moveFileRequestSchema>;

export const moveFileReplySchema = z.object({ moved: z.literal(true) }).strict();
export type MoveFileReply = z.infer<typeof moveFileReplySchema>;

/** Creates a folder inside a root (the service makes `shared/` and `tools/` at open, S45). */
export const mkdirRequestSchema = z
  .object({
    root: sandboxRootSchema,
    path: sandboxPathSchema,
    createParents: z.boolean().default(true),
  })
  .strict();
export type MkdirRequest = z.infer<typeof mkdirRequestSchema>;

export const mkdirReplySchema = z.object({ created: z.literal(true) }).strict();
export type MkdirReply = z.infer<typeof mkdirReplySchema>;

/** Asks the daemon whether an address answers a TCP connection from inside the sandbox (S42 probes). */
export const probeRequestSchema = z
  .object({
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65_535),
    timeoutMs: z.number().int().min(1).max(30_000).default(2_000),
  })
  .strict();
export type ProbeRequest = z.infer<typeof probeRequestSchema>;

export const probeReplySchema = z.object({ reachable: z.boolean() }).strict();
export type ProbeReply = z.infer<typeof probeReplySchema>;

export const SANDBOX_ERROR_CODES = [
  'invalid_request',
  'unauthorized',
  'not_found',
  'outside_root',
  'read_only',
  'already_exists',
  'too_large',
  'stale',
  'internal',
] as const;
export const sandboxErrorCodeSchema = z.enum(SANDBOX_ERROR_CODES);
export type SandboxErrorCode = z.infer<typeof sandboxErrorCodeSchema>;
// ---- exec (S46) --------------------------------------------------------------------------------

/** The longest a command may run; the daemon reports it on /capabilities. */
export const SANDBOX_MAX_TIMEOUT_MS = 3_600_000;

export const execRequestSchema = z
  .object({
    /** Program and arguments; no shell is involved. */
    argv: z.array(z.string().min(1)).min(1).max(256),
    /** Folder inside the workspace, relative to it. */
    cwd: sandboxPathSchema.default('.'),
    /**
     * The command's whole environment. It never inherits the daemon's: the daemon starts from a
     * minimal fixed environment and adds these, so its secrets (the sandbox token) stay out.
     */
    env: z.record(z.string().max(4096)).default({}),
    /** Killed (TERM, then KILL) when this passes. */
    timeoutMs: z.number().int().min(1).max(SANDBOX_MAX_TIMEOUT_MS).default(600_000),
    /** Written to the command's stdin, which is then closed. */
    stdin: z.string().optional(),
  })
  .strict();
export type ExecRequest = z.infer<typeof execRequestSchema>;

/** One NDJSON line of the exec stream: start, output chunks, then one exit (or one error). */
export const execEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), id: z.string() }).strict(),
  z.object({ type: z.literal('stdout'), text: z.string() }).strict(),
  z.object({ type: z.literal('stderr'), text: z.string() }).strict(),
  z
    .object({
      type: z.literal('exit'),
      code: z.number().int().nullable(),
      signal: z.string().optional(),
      timedOut: z.boolean(),
      /** The output cap was reached; the rest is dropped. */
      truncated: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('error'),
      code: sandboxErrorCodeSchema,
      message: z.string(),
    })
    .strict(),
]);
export type ExecEvent = z.infer<typeof execEventSchema>;

/** `POST /exec/:id/signal`: TERM by default, then KILL after `graceMs`. */
export const signalExecRequestSchema = z
  .object({
    signal: z.enum(['SIGTERM', 'SIGINT', 'SIGKILL']).default('SIGTERM'),
    graceMs: z.number().int().min(0).max(60_000).default(2_000),
  })
  .strict();
export type SignalExecRequest = z.infer<typeof signalExecRequestSchema>;

export const signalExecReplySchema = z.object({ stopped: z.literal(true) }).strict();
export type SignalExecReply = z.infer<typeof signalExecReplySchema>;

/** How `core` names the command it wants to stop. */
export const EXEC_SIGNAL_ROUTE = /^\/exec\/([^/]+)\/signal$/;

// ---- desktop viewer (S51) ---------------------------------------------------------------------

/**
 * The view-only VNC password for the owner's viewer. The daemon reads it from the file the desktop
 * launcher writes at start; the full-control password never leaves the sandbox.
 */
export const viewerCredentialsReplySchema = z.object({ viewOnly: z.string().min(1) }).strict();
export type ViewerCredentialsReply = z.infer<typeof viewerCredentialsReplySchema>;

/** The full-control password (S55); core asks only after the owner has taken control. */
export const viewerFullCredentialsReplySchema = z
  .object({ fullControlPassword: z.string().min(1) })
  .strict();
export type ViewerFullCredentialsReply = z.infer<typeof viewerFullCredentialsReplySchema>;

// ---- desktop (S53) ----------------------------------------------------------------------------

/** Apps the model may launch; the daemon never takes an arbitrary command. */
export const DESKTOP_APPS = ['chromium', 'libreoffice', 'thunar', 'xfce4-terminal'] as const;
export const desktopAppSchema = z.enum(DESKTOP_APPS);
export type DesktopApp = z.infer<typeof desktopAppSchema>;

/** Key names and chords xdotool may press; never an arbitrary argument. */
export const DESKTOP_KEYS = [
  'Return',
  'Tab',
  'Escape',
  'BackSpace',
  'Delete',
  'Up',
  'Down',
  'Left',
  'Right',
  'Home',
  'End',
  'Page_Up',
  'Page_Down',
  'space',
  'ctrl+a',
  'ctrl+c',
  'ctrl+l',
  'ctrl+s',
  'ctrl+shift+s',
  'ctrl+v',
  'ctrl+x',
  'ctrl+z',
  'alt+F4',
] as const;
export const desktopKeySchema = z.enum(DESKTOP_KEYS);
export type DesktopKey = z.infer<typeof desktopKeySchema>;

export const desktopStateReplySchema = z
  .object({
    display: z.string(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .strict();
export type DesktopStateReply = z.infer<typeof desktopStateReplySchema>;

/** The screen and its default long-side fit (the daemon clamps `scale` to this). */
export const DESKTOP_MAX_LONG_SIDE = 1280;

export const desktopScreenshotQuerySchema = z
  .object({
    /** 0.05..1; omitted means fit within DESKTOP_MAX_LONG_SIDE. */
    scale: z.coerce.number().min(0.05).max(1).optional(),
  })
  .strict();

export const desktopScreenshotReplySchema = z
  .object({
    encoding: z.literal('base64'),
    content: z.string(),
    mediaType: z.literal('image/png'),
    /** The returned PNG's size. */
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** The display's size before scaling. */
    originalWidth: z.number().int().positive(),
    originalHeight: z.number().int().positive(),
    scale: z.number().positive().max(1),
  })
  .strict();
export type DesktopScreenshotReply = z.infer<typeof desktopScreenshotReplySchema>;

const coordinateSchema = z.number().int().min(0).max(100_000);

export const desktopMouseRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('move'), x: coordinateSchema, y: coordinateSchema }).strict(),
  z
    .object({
      action: z.literal('click'),
      x: coordinateSchema,
      y: coordinateSchema,
      button: z.enum(['left', 'right', 'middle']).default('left'),
    })
    .strict(),
  z
    .object({ action: z.literal('double_click'), x: coordinateSchema, y: coordinateSchema })
    .strict(),
  z.object({ action: z.literal('right_click'), x: coordinateSchema, y: coordinateSchema }).strict(),
  z
    .object({
      action: z.literal('drag'),
      fromX: coordinateSchema,
      fromY: coordinateSchema,
      toX: coordinateSchema,
      toY: coordinateSchema,
      button: z.enum(['left', 'right', 'middle']).default('left'),
    })
    .strict(),
  z
    .object({
      action: z.literal('scroll'),
      x: coordinateSchema,
      y: coordinateSchema,
      direction: z.enum(['up', 'down', 'left', 'right']),
      amount: z.number().int().min(1).max(20).default(1),
    })
    .strict(),
]);
export type DesktopMouseRequest = z.infer<typeof desktopMouseRequestSchema>;

export const desktopKeyboardRequestSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('type'),
      text: z.string().min(1).max(10_000),
    })
    .strict(),
  z.object({ action: z.literal('key'), key: desktopKeySchema }).strict(),
]);
export type DesktopKeyboardRequest = z.infer<typeof desktopKeyboardRequestSchema>;

export const desktopWindowSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    x: z.number().int(),
    y: z.number().int(),
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative(),
    desktop: z.number().int(),
    /** The window's WM_CLASS application, e.g. `soffice` (#151). */
    app: z.string().max(200).optional(),
  })
  .strict();
export type DesktopWindow = z.infer<typeof desktopWindowSchema>;

export const desktopWindowsReplySchema = z
  .object({ windows: z.array(desktopWindowSchema) })
  .strict();
export type DesktopWindowsReply = z.infer<typeof desktopWindowsReplySchema>;

/** The focused top-level window, for the class of app a committing key would reach (#136). */
export const desktopActiveWindowReplySchema = z
  .object({ window: desktopWindowSchema.optional() })
  .strict();
export type DesktopActiveWindowReply = z.infer<typeof desktopActiveWindowReplySchema>;

/** Move, resize or focus one window; the reply is the window list after the change (#151). */
export const desktopWindowActionRequestSchema = z
  .object({
    /** The window id (`0x…`) or a title substring. */
    window: z.string().min(1).max(500),
    action: z.enum(['move', 'resize', 'focus']),
    x: z.number().int().min(-100_000).max(100_000).optional(),
    y: z.number().int().min(-100_000).max(100_000).optional(),
    width: z.number().int().min(50).max(100_000).optional(),
    height: z.number().int().min(50).max(100_000).optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    if (request.action === 'move' && (request.x === undefined || request.y === undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['x'], message: 'is required for move' });
    }
    if (
      request.action === 'resize' &&
      (request.width === undefined || request.height === undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['width'],
        message: 'is required for resize',
      });
    }
    if (request.action === 'focus' && request.x !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['x'], message: 'is only for move' });
    }
    if (request.action !== 'move' && request.y !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['y'], message: 'is only for move' });
    }
    if (request.action !== 'resize' && request.width !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['width'], message: 'is only for resize' });
    }
    if (request.action !== 'resize' && request.height !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['height'],
        message: 'is only for resize',
      });
    }
  });
export type DesktopWindowActionRequest = z.infer<typeof desktopWindowActionRequestSchema>;

export const desktopLaunchRequestSchema = z.object({ app: desktopAppSchema }).strict();
export type DesktopLaunchRequest = z.infer<typeof desktopLaunchRequestSchema>;
export const desktopLaunchReplySchema = z.object({ launched: z.literal(true) }).strict();
export const desktopOkReplySchema = z.object({ ok: z.literal(true) }).strict();
export type DesktopOkReply = z.infer<typeof desktopOkReplySchema>;

export const desktopClipboardRequestSchema = z.object({ text: z.string().max(100_000) }).strict();
export type DesktopClipboardRequest = z.infer<typeof desktopClipboardRequestSchema>;
export const desktopClipboardReplySchema = z.object({ text: z.string() }).strict();
export type DesktopClipboardReply = z.infer<typeof desktopClipboardReplySchema>;

export const desktopOcrRequestSchema = z
  .object({
    region: z
      .object({
        x: coordinateSchema,
        y: coordinateSchema,
        width: z.number().int().positive().max(100_000),
        height: z.number().int().positive().max(100_000),
      })
      .strict()
      .optional(),
  })
  .strict();
export type DesktopOcrRequest = z.infer<typeof desktopOcrRequestSchema>;
export const desktopOcrReplySchema = z.object({ text: z.string() }).strict();
export type DesktopOcrReply = z.infer<typeof desktopOcrReplySchema>;

// ---- accessibility tree (S54) ------------------------------------------------------------------

/** AT-SPI action names `desktop.act` may try, in the order the model writes them (S56, #151). */
export const DESKTOP_A11Y_PRESS_ACTIONS = [
  'click',
  'press',
  'activate',
  'open',
  'jump',
  'toggle',
] as const;
/** The act actions that write through the tree; `set_text` is the other one. */
export const DESKTOP_A11Y_ACTIONS = ['click', 'set_text'] as const;
const a11yPressPattern = new RegExp(
  `^(${DESKTOP_A11Y_PRESS_ACTIONS.join('|')})(\\|(${DESKTOP_A11Y_PRESS_ACTIONS.join('|')})){0,3}$`,
);
/** A press list like `press|click`, or `set_text`; the helper reports which one ran. */
export const desktopA11yActionSchema = z
  .string()
  .max(200)
  .refine((value) => value === 'set_text' || a11yPressPattern.test(value), {
    message: 'is not a press action list or set_text',
  });
export type DesktopA11yAction = z.infer<typeof desktopA11yActionSchema>;

/** A ref is snapshot-scoped and never an AT-SPI object path. */
export const refSchema = z.string().regex(/^e\d{1,6}$/);
export const snapshotSchema = z.string().regex(/^s\d{1,6}$/);

/** One node of a window's tree, flattened in depth-first order. */
export const desktopA11yNodeSchema = z
  .object({
    /** `e12`: usable with `desktop.act` until this snapshot goes stale. */
    ref: refSchema,
    /** 0 is the window or the requested sub-tree root. */
    depth: z.number().int().min(0).max(200),
    /** The AT-SPI role name, e.g. `push button`. */
    role: z.string().min(1).max(200),
    name: z.string().max(500).optional(),
    /** The window the node belongs to, for a search across an app's windows. */
    window: z.string().max(500).optional(),
    /** Editable or displayed text, truncated by the helper. */
    value: z.string().max(2_000).optional(),
    states: z.array(z.string().max(40)).max(20),
    actions: z.array(z.string().max(80)).max(20),
    /** True when a `filter` matched this node itself; ancestors are kept to show the path. */
    matched: z.boolean().optional(),
  })
  .strict();
export type DesktopA11yNode = z.infer<typeof desktopA11yNodeSchema>;

/** A window's tree, its snapshot id and whether the node or token cap cut it. */
export const desktopA11yTreeReplySchema = z
  .object({
    app: z.string().max(200),
    window: z.string().max(500),
    /** The windows a single search covered (an app search); absent for one window. */
    windows: z.array(z.string().max(500)).max(50).optional(),
    snapshot: snapshotSchema,
    nodes: z.array(desktopA11yNodeSchema).max(10_000),
    /** How many interesting nodes the tree had before any cap. */
    total: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();
export type DesktopA11yTreeReply = z.infer<typeof desktopA11yTreeReplySchema>;

export const desktopA11yTreeQuerySchema = z
  .object({
    /** A window title substring, or the application's name. Omitted: the active window. */
    window: z.string().min(1).max(500).optional(),
    /** Start at this element of the current snapshot instead of the window root (a sub-tree). */
    ref: refSchema.optional(),
    depth: z.coerce.number().int().min(0).max(100).optional(),
    /** Keep only nodes whose role or name contains this text, plus their ancestors. */
    filter: z.string().min(1).max(200).optional(),
  })
  .strict();
export type DesktopA11yTreeQuery = z.infer<typeof desktopA11yTreeQuerySchema>;

export const desktopA11yFindQuerySchema = z
  .object({
    window: z.string().min(1).max(500).optional(),
    /** Search every window of this app, dialogs included, instead of one window. */
    app: z.string().min(1).max(200).optional(),
    name: z.string().min(1).max(200).optional(),
    role: z.string().min(1).max(200).optional(),
    /** Match the whole name/role instead of a substring. */
    exact: z.boolean().optional(),
  })
  .strict()
  .refine((query) => query.name !== undefined || query.role !== undefined, {
    message: 'name or role is required',
  })
  .refine((query) => !(query.window !== undefined && query.app !== undefined), {
    message: 'give a window or an app, not both',
  });
export type DesktopA11yFindQuery = z.infer<typeof desktopA11yFindQuerySchema>;

export const desktopA11yActRequestSchema = z
  .object({
    /** The snapshot the ref came from; acting after a newer one is still allowed if nothing changed. */
    snapshot: snapshotSchema,
    ref: refSchema,
    action: desktopA11yActionSchema,
    /** The replacement text for `set_text`; never a shell string. */
    text: z.string().max(10_000).optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    if (request.action === 'set_text' && request.text === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['text'], message: 'is required' });
    }
    if (request.action !== 'set_text' && request.text !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['text'],
        message: 'is only allowed with set_text',
      });
    }
  });
export type DesktopA11yActRequest = z.infer<typeof desktopA11yActRequestSchema>;

export const desktopA11yActReplySchema = z
  .object({
    ok: z.literal(true),
    action: desktopA11yActionSchema,
    /** The AT-SPI action that actually ran, or `focus` when none did (#151). */
    ran: z.string().max(80).optional(),
    /** False when the app did not confirm the action; the tool says "sent, unconfirmed". */
    confirmed: z.boolean().optional(),
    role: z.string().min(1).max(200),
    name: z.string().max(500).optional(),
    /** The window and app the element belongs to, so the caller can take a fresh snapshot. */
    window: z.string().max(500),
    app: z.string().max(200),
  })
  .strict();
export type DesktopA11yActReply = z.infer<typeof desktopA11yActReplySchema>;

/** One allowed app's tree at the startup check (S54); `tree: false` is the warning. */
export const desktopA11yAppStatusSchema = z
  .object({
    app: desktopAppSchema,
    tree: z.boolean(),
    nodes: z.number().int().nonnegative(),
  })
  .strict();
export type DesktopA11yAppStatus = z.infer<typeof desktopA11yAppStatusSchema>;

export const desktopA11yStatusReplySchema = z
  .object({
    /** False when the helper is down; then every app is missing. */
    helper: z.boolean(),
    apps: z.array(desktopA11yAppStatusSchema),
    missing: z.array(desktopAppSchema),
  })
  .strict();
export type DesktopA11yStatusReply = z.infer<typeof desktopA11yStatusReplySchema>;

// ---- health, capabilities and errors ----------------------------------------------------------

export const healthReplySchema = z
  .object({ ok: z.literal(true), version: z.number().int() })
  .strict();
export type HealthReply = z.infer<typeof healthReplySchema>;

// ---- browser (S57) -----------------------------------------------------------------------------

/** The longest page URL the daemon accepts; a data: URL for a fixture fits easily. */
export const BROWSER_MAX_URL_LENGTH = 8_192;

const browserUrlSchema = z
  .string()
  .min(1)
  .max(BROWSER_MAX_URL_LENGTH)
  .refine((value) => {
    if (value === 'about:blank') return true;
    try {
      // Only the web and an inert data: page (the integration fixture). file:, chrome:, view-source:
      // and javascript: would read the daemon's files or run in the page's origin.
      return ['http:', 'https:', 'data:'].includes(new URL(value).protocol);
    } catch {
      return false;
    }
  }, 'must be http, https, data or about:blank');

const browserSessionIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9._:-]+$/, 'has characters a session id cannot carry')
  .refine((value) => value !== '.' && value !== '..', 'must name a session, not a folder');

export const browserOpenRequestSchema = z
  .object({
    /** The core session that owns this context; the session id keys the daemon's registry. */
    sessionId: browserSessionIdSchema,
    /** A named persistent profile under the browser-profiles volume; defaults to the session id. */
    profile: z
      .string()
      .regex(/^[a-zA-Z0-9._-]{1,64}$/)
      .refine((value) => value !== '.' && value !== '..', 'must name a profile, not a folder')
      .optional(),
  })
  .strict();

export const browserPageStateSchema = z
  .object({
    url: z.string(),
    title: z.string(),
    /** Bumped on every navigation and reload; refs will be bound to it in S58. */
    revision: z.number().int().nonnegative(),
  })
  .strict();
export type BrowserPageState = z.infer<typeof browserPageStateSchema>;

export const browserOpenReplySchema = browserPageStateSchema
  .extend({
    /** True when the context writes to a named profile directory on the volume. */
    persistent: z.boolean(),
  })
  .strict();
export type BrowserOpenReply = z.infer<typeof browserOpenReplySchema>;

export const browserNavigateRequestSchema = z
  .object({
    sessionId: browserSessionIdSchema,
    url: browserUrlSchema,
    waitUntil: z.enum(['load', 'domcontentloaded']).default('load'),
  })
  .strict();

export const browserNavigateReplySchema = browserPageStateSchema;

export const browserCloseRequestSchema = z.object({ sessionId: browserSessionIdSchema }).strict();

export const browserCloseReplySchema = z.object({ closed: z.boolean() }).strict();

export const browserScreenshotRequestSchema = z
  .object({
    sessionId: browserSessionIdSchema,
    /** 0.05..1; omitted means fit within DESKTOP_MAX_LONG_SIDE. */
    scale: z.number().min(0.05).max(1).optional(),
  })
  .strict();

// ---- reading pages (S58) -----------------------------------------------------------------------

/** One snapshot page is about 6k tokens: the model never gets the whole page by default. */
export const BROWSER_SNAPSHOT_BUDGET = 24_000;

/**
 * A snapshot page. The first call (no offset, or offset 0) captures and registers a snapshot; a
 * later page names that snapshot and its offset, and is refused as stale if the page changed.
 */
export const browserSnapshotRequestSchema = z
  .object({
    sessionId: browserSessionIdSchema,
    /** Skip this many lines of the registered snapshot; omitted or 0 starts a fresh snapshot. */
    offset: z.number().int().min(0).max(1_000_000).optional(),
    /** The snapshot whose next page is wanted; with an offset, a different one is stale. */
    snapshot: z
      .string()
      .regex(/^s\d{1,6}$/)
      .optional(),
  })
  .strict();

/** One line as the model sees it (`- button "Place order" @e19`). */
export const browserSnapshotLineSchema = z.string().max(2_000);

export const browserSnapshotReplySchema = z
  .object({
    url: z.string(),
    title: z.string(),
    /** The registered snapshot id, `s12`; refs are only valid for it and its revision. */
    snapshot: z.string().regex(/^s\d{1,6}$/),
    /** The page revision the snapshot was taken at; a navigation moves it. */
    revision: z.number().int().nonnegative(),
    /** The page's lines, viewport elements first, then the rest, then headings and text. */
    lines: z.array(browserSnapshotLineSchema).max(50_000),
    /** Every line in the snapshot, before the budget. */
    total: z.number().int().nonnegative(),
    /** How many of those lines are interactive elements with a ref. */
    interactive: z.number().int().nonnegative(),
    /** The first line this page shows. */
    offset: z.number().int().nonnegative(),
    /** Where the next page starts; absent when this page reached the end. */
    nextOffset: z.number().int().nonnegative().optional(),
    /** True when more lines remain at `nextOffset`. */
    truncated: z.boolean(),
  })
  .strict();
export type BrowserSnapshotReply = z.infer<typeof browserSnapshotReplySchema>;

/** Visible main-content text, budgeted and paged the same way, with no refs and no tree. */
export const browserReadRequestSchema = z
  .object({
    sessionId: browserSessionIdSchema,
    /** Skip this many characters of the text. */
    offset: z.number().int().min(0).max(100_000_000).optional(),
  })
  .strict();

export const browserReadReplySchema = z
  .object({
    url: z.string(),
    title: z.string(),
    /** The visible text, from the page's main content. */
    text: z.string(),
    /** The text's length before the budget. */
    total: z.number().int().nonnegative(),
    /** The first character this page shows. */
    offset: z.number().int().nonnegative(),
    /** The character offset for the next page; absent at the end. */
    nextOffset: z.number().int().nonnegative().optional(),
    truncated: z.boolean(),
  })
  .strict();
export type BrowserReadReply = z.infer<typeof browserReadReplySchema>;

/** A name/role question answered from the current snapshot, without sending a page. */
export const browserFindRequestSchema = z
  .object({
    sessionId: browserSessionIdSchema,
    /** A substring of the accessible name. */
    name: z.string().min(1).max(500).optional(),
    /** A substring of the role, e.g. `button` or `link`. */
    role: z.string().min(1).max(200).optional(),
    /** Match the whole name and role instead of a substring. */
    exact: z.boolean().optional(),
  })
  .strict()
  .refine((query) => query.name !== undefined || query.role !== undefined, {
    message: 'name or role is required',
  });
export type BrowserFindRequest = z.infer<typeof browserFindRequestSchema>;

export const browserFindReplySchema = z
  .object({
    url: z.string(),
    title: z.string(),
    /** The snapshot the matches' refs belong to. */
    snapshot: z.string().regex(/^s\d{1,6}$/),
    revision: z.number().int().nonnegative(),
    /** The matching lines, each with its ref when the element is interactive. */
    lines: z.array(browserSnapshotLineSchema).max(10_000),
    /** How many elements matched, before the budget. */
    total: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();
export type BrowserFindReply = z.infer<typeof browserFindReplySchema>;

export const browserBackRequestSchema = z.object({ sessionId: browserSessionIdSchema }).strict();

export const browserBackReplySchema = browserPageStateSchema
  .extend({
    /** False when the page had no history, in which case nothing changed. */
    wentBack: z.boolean(),
  })
  .strict();
export type BrowserBackReply = z.infer<typeof browserBackReplySchema>;

export const browserScreenshotReplySchema = z
  .object({
    encoding: z.literal('base64'),
    content: z.string(),
    mediaType: z.literal('image/png'),
    /** The returned PNG's size. */
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** The page viewport before scaling. */
    originalWidth: z.number().int().positive(),
    originalHeight: z.number().int().positive(),
    scale: z.number().positive().max(1),
    /** SHA-256 of the PNG bytes; two identical frames share it. */
    frameHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type BrowserScreenshotReply = z.infer<typeof browserScreenshotReplySchema>;

// ---- acting on pages (S59) ---------------------------------------------------------------------

/** One `browser.act` call crosses the wire with at most ten steps (F09). */
export const BROWSER_MAX_STEPS = 10;

/**
 * The keys a browser step may press, in Playwright's spelling. A narrow list keeps the model from
 * driving the browser's own chrome with an arbitrary chord; Enter and Space are the ones that commit.
 */
export const BROWSER_KEYS = [
  'Enter',
  'NumpadEnter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Space',
  'Shift+Tab',
  'Control+A',
  'Control+C',
  'Control+V',
  'Control+X',
  'Control+Z',
  'Control+Enter',
] as const;
export const browserKeySchema = z.enum(BROWSER_KEYS);
export type BrowserKey = z.infer<typeof browserKeySchema>;

/** True for a key that can submit a form or activate a control. Tab and arrows are fills. */
export function browserKeyCommits(key: string): boolean {
  return key.includes('Enter') || key === 'Space';
}

/** The kinds a step may have; the same list as F09's `BrowserStep`. */
export const BROWSER_STEP_KINDS = [
  'type',
  'select',
  'check',
  'upload',
  'press',
  'click',
  'dialog',
] as const;
export const browserStepKindSchema = z.enum(BROWSER_STEP_KINDS);
export type BrowserStepKind = z.infer<typeof browserStepKindSchema>;

const browserRefSchema = z.string().regex(/^e\d{1,6}$/);

/**
 * One step of a browser batch, or the single step a dedicated tool builds (S59). Only the fields its
 * kind uses may be set, so a typo is a validation error rather than a silently ignored argument.
 */
export const browserStepSchema = z
  .object({
    kind: browserStepKindSchema,
    /** The element from the snapshot; required for every kind but press and dialog. */
    ref: browserRefSchema.optional(),
    /** The text to put in a field (type), a prompt answer (dialog), empty clears a field. */
    text: z.string().max(10_000).optional(),
    /** The option's value or visible label for select. */
    option: z.string().min(1).max(2_000).optional(),
    /** The key or chord for press. */
    key: browserKeySchema.optional(),
    /** A file inside the sandbox's folders, for upload. */
    path: z.string().min(1).max(4_096).optional(),
    /** True accepts a dialog, false dismisses it. */
    accept: z.boolean().optional(),
    /** The desired checked state for check; true when omitted. */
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
    const allowed: Record<BrowserStepKind, readonly string[]> = {
      type: ['ref', 'text'],
      select: ['ref', 'option'],
      check: ['ref', 'checked'],
      upload: ['ref', 'path'],
      press: ['ref', 'key'],
      click: ['ref'],
      dialog: ['accept', 'text'],
    };
    for (const field of ['ref', 'text', 'option', 'key', 'path', 'accept', 'checked'] as const) {
      if (step[field] !== undefined && !allowed[step.kind].includes(field)) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `is not used by a ${step.kind} step`,
        });
      }
    }
  });
export type BrowserStep = z.infer<typeof browserStepSchema>;

/**
 * True when this step can commit something outside (F09, S59): a click, a dialog accepted, or a key
 * that submits or activates. Typing, selecting, checking and uploading only change the page's form.
 */
export function browserStepCommits(step: {
  kind: BrowserStepKind;
  key?: string;
  accept?: boolean;
}): boolean {
  if (step.kind === 'click') return true;
  if (step.kind === 'dialog') return step.accept === true;
  if (step.kind === 'press') return step.key !== undefined && browserKeyCommits(step.key);
  return false;
}

export const browserActRequestSchema = z
  .object({
    sessionId: browserSessionIdSchema,
    /** The snapshot every ref in the steps comes from; not needed for a dialog or a bare key. */
    snapshot: z
      .string()
      .regex(/^s\d{1,6}$/)
      .optional(),
    /** One to ten steps; at most one may commit and it must be last (F09). */
    steps: z.array(browserStepSchema).min(1).max(BROWSER_MAX_STEPS),
    /** How long to let the page settle after the last step; 300 ms by default. */
    settleMs: z.number().int().min(0).max(5_000).optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    const needsRef = request.steps.some((step) => step.ref !== undefined);
    if (needsRef && request.snapshot === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['snapshot'],
        message: 'is required when a step uses a ref',
      });
    }
    const committing = request.steps.filter((step) => browserStepCommits(step));
    if (committing.length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps'],
        message:
          'may contain at most one committing step (a click, an accepted dialog or Enter), and it ' +
          'must be last; split the batch into separate calls',
      });
    } else if (committing.length === 1 && !browserStepCommits(request.steps.at(-1)!)) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps'],
        message: 'must end with its committing step; move it to the end or split the batch',
      });
    }
  });
export type BrowserActRequest = z.infer<typeof browserActRequestSchema>;

/** What one step did, in the daemon's own words; page-derived text stays untrusted. */
export const browserStepResultSchema = z
  .object({
    kind: browserStepKindSchema,
    /** The ref the step used, when it had one. */
    ref: z.string().optional(),
    /** One short line, e.g. `Typed 12 characters into textbox "Email"`. */
    status: z.string().max(1_000),
  })
  .strict();
export type BrowserStepResult = z.infer<typeof browserStepResultSchema>;

export const browserDialogReplySchema = z
  .object({
    /** `alert`, `confirm`, `prompt` or `beforeunload`. */
    type: z.string(),
    /** What the page said; untrusted data. */
    text: z.string(),
  })
  .strict();

/** The element that has focus after a step, when it has a ref in the current snapshot. */
export const browserFocusSchema = z
  .object({
    ref: z.string().optional(),
    role: z.string(),
    name: z.string(),
  })
  .strict();

/**
 * What an action reports (F09, S58/S59): the change, never the whole page again. `snapshot` is
 * present only after a navigation or when the diff was too large to be useful.
 */
export const browserActReplySchema = z
  .object({
    /** The page revision after the steps; a navigation moves it. */
    revision: z.number().int().nonnegative(),
    /** Present only when the URL changed. */
    url: z.string().optional(),
    /** Present only when the title changed. */
    title: z.string().optional(),
    dialog: browserDialogReplySchema.optional(),
    focused: browserFocusSchema.optional(),
    steps: z.array(browserStepResultSchema).max(BROWSER_MAX_STEPS),
    /** New interactive elements, as snapshot lines with fresh refs. */
    added: z.array(browserSnapshotLineSchema).max(200),
    /** Elements that went away, as snapshot lines (refs or names). */
    removed: z.array(browserSnapshotLineSchema).max(200),
    /** Elements whose value or label changed, as snapshot lines with the same refs. */
    changed: z.array(browserSnapshotLineSchema).max(200),
    /** The full body, after a navigation or a diff too large for a small report. */
    snapshot: browserSnapshotReplySchema.optional(),
  })
  .strict();
export type BrowserActReply = z.infer<typeof browserActReplySchema>;

export const browserInspectRequestSchema = z
  .object({
    sessionId: browserSessionIdSchema,
    snapshot: z.string().regex(/^s\d{1,6}$/),
    ref: browserRefSchema,
  })
  .strict();
export type BrowserInspectRequest = z.infer<typeof browserInspectRequestSchema>;

/**
 * The element's own facts, read from the DOM in an isolated world (F09, S59) — never by parsing page
 * text: role, label, a link's target, and the form a click or Enter would submit.
 */
export const browserInspectReplySchema = z
  .object({
    url: z.string(),
    title: z.string(),
    role: z.string(),
    name: z.string().optional(),
    /** The absolute URL a link would go to. */
    href: z.string().optional(),
    form: z
      .object({
        method: z.string(),
        action: z.string(),
      })
      .strict()
      .optional(),
    /** True when the target is inside a cookie or consent banner. */
    cookieBanner: z.boolean(),
    /** True when the target or its form is a payment form. */
    payment: z.boolean(),
  })
  .strict();
export type BrowserInspectReply = z.infer<typeof browserInspectReplySchema>;

/**
 * What pixel input in a Chromium window would act on (#136): a display point in the latest
 * `computer.act` screenshot, or the focused element when no point is given (a committing key).
 * Coordinates are display pixels, like the desktop mouse routes.
 */
export const browserInputRequestSchema = z
  .object({
    sessionId: browserSessionIdSchema,
    /** X in display pixels; omit both coordinates to inspect the focused element. */
    x: coordinateSchema.optional(),
    /** Y in display pixels. */
    y: coordinateSchema.optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    if ((request.x === undefined) !== (request.y === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [request.x === undefined ? 'x' : 'y'],
        message: 'give both coordinates, or neither to inspect the focused element',
      });
    }
  });
export type BrowserInputRequest = z.infer<typeof browserInputRequestSchema>;

/**
 * `inPage` is false when the point is not over the page's viewport (a title bar, the address bar,
 * the panel or another window). `target` is absent when the page is there but no element could be
 * read; core then treats the input as an unknown outside action rather than allowing it.
 */
export const browserInputReplySchema = z
  .object({
    inPage: z.boolean(),
    target: browserInspectReplySchema.optional(),
  })
  .strict();
export type BrowserInputReply = z.infer<typeof browserInputReplySchema>;

export const capabilitiesReplySchema = z
  .object({
    version: z.number().int(),
    files: z.object({ roots: z.array(sandboxRootSchema) }).strict(),
    /** The longest timeout the daemon allows for one command (S46). */
    exec: z.object({ maxTimeoutMs: z.number().int().positive() }).strict(),
    /** F10/S53: what the desktop layer can do. Absent on the base image. */
    desktop: z
      .object({
        accessibility: z.boolean(),
        screenshots: z.boolean(),
        takeControl: z.boolean(),
      })
      .strict()
      .optional(),
    /** F09/S57: Playwright drives a Chromium over a pipe; there is no CDP TCP port. */
    browser: z
      .object({
        cdp: z.boolean(),
        persistentProfiles: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type CapabilitiesReply = z.infer<typeof capabilitiesReplySchema>;

export const errorReplySchema = z
  .object({
    error: z.object({ code: sandboxErrorCodeSchema, message: z.string() }).strict(),
  })
  .strict();
export type ErrorReply = z.infer<typeof errorReplySchema>;

/** The HTTP paths sandboxd serves; the signal route is a pattern because it carries the id. */
export const SANDBOX_ROUTES = {
  health: '/health',
  capabilities: '/capabilities',
  read: '/files/read',
  write: '/files/write',
  list: '/files/list',
  stat: '/files/stat',
  move: '/files/move',
  mkdir: '/files/mkdir',
  probe: '/probe',
  exec: '/exec',
  viewerCredentials: '/desktop/viewer-credentials',
  viewerFullCredentials: '/desktop/viewer-credentials/full',
  desktopState: '/desktop/state',
  desktopScreenshot: '/desktop/screenshot',
  desktopInputMouse: '/desktop/input/mouse',
  desktopInputKeyboard: '/desktop/input/keyboard',
  desktopWindows: '/desktop/windows',
  desktopActiveWindow: '/desktop/active-window',
  desktopWindow: '/desktop/window',
  desktopLaunch: '/desktop/apps/launch',
  desktopClipboard: '/desktop/clipboard',
  desktopOcr: '/desktop/ocr',
  desktopA11yTree: '/desktop/a11y/tree',
  desktopA11yFind: '/desktop/a11y/find',
  desktopA11yAct: '/desktop/a11y/act',
  desktopA11yStatus: '/desktop/a11y/status',
  browserOpen: '/browser/open',
  browserNavigate: '/browser/navigate',
  browserClose: '/browser/close',
  browserScreenshot: '/browser/screenshot',
  browserSnapshot: '/browser/snapshot',
  browserRead: '/browser/read',
  browserFind: '/browser/find',
  browserBack: '/browser/back',
  browserAct: '/browser/act',
  browserInspect: '/browser/inspect',
  browserInput: '/browser/input',
} as const;

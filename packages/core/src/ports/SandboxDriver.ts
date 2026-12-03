import type { OwnerId, SessionId } from '../domain/model/ids.js';
import type { Tool } from './Tool.js';

/**
 * Where commands and files run (F08, decisions W1–W6, X1–X6). A driver advertises what its sandbox
 * can do; `core` owns the standard tools and registers only the ones the driver supports, so tool
 * names, schemas, effects and trust rules stay the same whichever driver runs them.
 */
export interface SandboxDriver {
  /** `host`, `opensandbox`, `shitsuji`. */
  readonly id: string;
  /** What this sandbox offers, checked once at startup before tools are registered. */
  capabilities(): Promise<SandboxCapabilities>;
  /** One long-lived sandbox per owner now; one per task comes with F15. */
  open(lease: LeaseRequest): Promise<Sandbox>;
  /** Whether the driver and its sandbox are usable now; the answer is logged at startup. */
  health(): Promise<DriverHealth>;
  /**
   * F10/S51: the view-only VNC password for the owner's viewer. Optional: a driver without a
   * desktop does not implement it.
   */
  viewerCredentials?(): Promise<ViewerCredentials>;
  /** F10/S55: the full-control password, only while the owner holds control. */
  fullViewerCredentials?(): Promise<FullViewerCredentials>;
  /** Optional tools of the driver itself, always named `<id>.*`. They go through the same pipeline. */
  extraTools?(): Tool[];
}

/** Who the sandbox is opened for; a driver may keep one sandbox per owner. */
export interface LeaseRequest {
  /** The owner the sandbox belongs to; its files and desktop are theirs. */
  ownerId: OwnerId;
}

/** What `health` reports about a driver. */
export interface DriverHealth {
  /** True when the sandbox answered a health check. */
  ok: boolean;
  /** Why it is not healthy, in words the owner can read. */
  detail?: string;
}

/** The view-only credential the viewer page needs (S51). The full-control one never leaves the sandbox. */
export interface ViewerCredentials {
  /** The password for the view-only VNC session; the full-control one is never handed to `core`. */
  viewOnlyPassword: string;
}

/** The full-control credential, asked for only while the owner has control (S55). */
export interface FullViewerCredentials {
  /** The password for the full-control VNC session; never logged or returned outside the viewer. */
  fullControlPassword: string;
}

/** What a driver's sandbox can do. A missing capability means its tools are not registered. */
export interface SandboxCapabilities {
  /** Can run commands; `maxTimeoutMs` is the longest run it accepts. */
  exec?: {
    /** The driver's own ceiling; the tool never asks for more. */
    maxTimeoutMs: number;
  };
  /** Can read and write files; `roots` names the allowed roots, e.g. `workspace`, `handoff`. */
  files?: {
    /** The roots a model-provided path may resolve inside. */
    roots: readonly string[];
  };
  /** F10. */
  desktop?: {
    /** Can read the widget tree through AT-SPI. */
    accessibility: boolean;
    /** Can take screenshots of the display. */
    screenshots: boolean;
    /** Can expose the owner's VNC viewer. */
    takeControl: boolean;
  };
  /** F09. */
  browser?: {
    /** Exposes a CDP endpoint Playwright can attach to. */
    cdp: boolean;
    /** Keeps a browser profile between runs. */
    persistentProfiles: boolean;
  };
  /** Can reset, snapshot or give each task its own sandbox. */
  lifecycle?: {
    /** Can throw the sandbox's state away. */
    reset: boolean;
    /** Can save and restore a snapshot. */
    snapshot: boolean;
    /** Can open one sandbox per task. */
    perTask: boolean;
  };
  /** Claims `core` checks with its egress probes (S42); not trusted until then. */
  egress: {
    /** Claims the sandbox cannot reach the LAN or `core`. */
    lanBlocked: boolean;
    /** Claims placeholders are swapped for real credentials on bound hosts. */
    credentialSwap: boolean;
  };
}

/** One open sandbox: the capabilities it actually provides, and how to close it. */
export interface Sandbox {
  /** Command execution, when the driver implements it. */
  exec?: SandboxExec;
  /** File access inside the sandbox's roots. */
  files?: SandboxFiles;
  /** GUI control, when a desktop is available. */
  desktop?: DesktopCapability;
  /** Browser control, when a browser is available. */
  browser?: BrowserCapability;
  /** Answers whether an address is reachable from inside this sandbox (S42). */
  egress?: SandboxEgress;
  /** Releases the sandbox; the process calls it once on shutdown. */
  close(): Promise<void>;
}

/**
 * The egress probe's way in: can the sandbox open a TCP connection to this address? It runs where the
 * commands run, so an `exec` host and a container answer for their own network.
 */
export interface SandboxEgress {
  /** Resolves true when a TCP connection to `host:port` succeeds within `timeoutMs`. */
  reachable(host: string, port: number, timeoutMs: number): Promise<boolean>;
}

/** Runs one program. No shell: each argument is passed as itself. */
export interface SandboxExec {
  /** The longest timeout this sandbox allows; the tool caps the request to it. */
  readonly maxTimeoutMs: number;
  /** Streams output, then one exit event; throws for a program that could not start. */
  run(request: ExecRequest, signal?: AbortSignal): AsyncIterable<ExecEvent>;
}

/** One command to run: a program, its arguments, and the folder and limits it gets. */
export interface ExecRequest {
  /** The program to start, as a path or a name on the sandbox's PATH. */
  program: string;
  /** The arguments, passed as themselves (no shell). */
  args: readonly string[];
  /** Absolute path inside the sandbox. */
  cwd: string;
  /** How long the program may run; the tool caps it to `maxTimeoutMs`. */
  timeoutMs: number;
  /** The environment the program sees; never the host's own. */
  env?: Readonly<Record<string, string>>;
}

/** One line of a command's output, or the single exit event. */
export type ExecEvent =
  | {
      /** A line or chunk of standard output. */
      type: 'stdout';
      /** The text as the program wrote it. */
      text: string;
    }
  | {
      /** A line or chunk of standard error. */
      type: 'stderr';
      /** The text as the program wrote it. */
      text: string;
    }
  | {
      /** The program ended; no further events follow. */
      type: 'exit';
      /** The exit code, or null when a signal ended it. */
      code: number | null;
      /** The signal that ended it, e.g. `SIGTERM`, when there was one. */
      signal?: string;
      /** True when the driver stopped it at `timeoutMs`. */
      timedOut: boolean;
    };

/** What `stat` reports about one path. */
export interface FileStat {
  /** Size in bytes. */
  size: number;
  /** True for a regular file; false for a directory or a device. */
  isFile: boolean;
}

/** One entry of a folder listing. */
export interface FileEntry {
  /** The entry's name, without its path. */
  name: string;
  /** True for a folder, false for a file. */
  directory: boolean;
}

/**
 * Files inside the sandbox's roots. `resolve` and `resolveRead` confine a model-provided path;
 * every other method takes the absolute path they returned.
 */
export interface SandboxFiles {
  /** An absolute path inside the workspace; refuses `..`, absolute paths and links out. */
  resolve(path: string): Promise<string>;
  /** Like `resolve`, but the read-only roots (the handoff folder) are allowed too. */
  resolveRead(path: string): Promise<string>;
  /** The path as the owner should see it: relative to the workspace. */
  display(absolute: string): string;
  /** The file's text; throws when it is missing or not readable as UTF-8 text. */
  read(absolute: string): Promise<string>;
  /** The file's bytes, unchanged: an image or a PDF is not text. */
  readBytes(absolute: string): Promise<Uint8Array>;
  /** Writes bytes, for a screenshot or another binary result (S53). */
  writeBytes(absolute: string, content: Uint8Array): Promise<void>;
  /** Undefined when nothing is there. */
  stat(absolute: string): Promise<FileStat | undefined>;
  /** Writes text, replacing the file unless `append` is set; creates the file's folder. */
  write(absolute: string, content: string, options: { append: boolean }): Promise<void>;
  /** Creates a folder (and its parents) inside the roots. */
  mkdir(absolute: string): Promise<void>;
  /** Undefined when the folder is not there. */
  list(absolute: string): Promise<FileEntry[] | undefined>;
}

/** F10/S53: the desktop the agent can see and drive. */
export interface DesktopCapability {
  /** Can read the widget tree through AT-SPI. */
  readonly accessibility: boolean;
  /** Can take screenshots of the display. */
  readonly screenshots: boolean;
  /** The display's size and name, for coordinates and for the viewer. */
  state(signal?: AbortSignal): Promise<DesktopState>;
  /** A PNG of the whole display, optionally scaled down (`scale` 0.05..1). */
  screenshot(opts?: { scale?: number }, signal?: AbortSignal): Promise<DesktopImage>;
  /** The top-level windows, so the model can aim at one rather than guess coordinates. */
  windows(signal?: AbortSignal): Promise<DesktopWindow[]>;
  /** The focused window, when the driver can tell (F10, #136). */
  activeWindow?(signal?: AbortSignal): Promise<DesktopWindow | undefined>;
  /** Moves, resizes or focuses one window and returns the updated list (#151). */
  windowAction?(request: DesktopWindowAction, signal?: AbortSignal): Promise<DesktopWindow[]>;
  /** Performs one pointer, keyboard or launch action; the signal stops a slow one. */
  act(action: DesktopAction, signal: AbortSignal): Promise<void>;
  /** Text found on screen, optionally inside a region; read-only, for the model to inspect. */
  ocr(opts?: { region?: DesktopRect }, signal?: AbortSignal): Promise<DesktopOcrResult>;
  /** The desktop clipboard's text. */
  readClipboard(signal?: AbortSignal): Promise<string>;
  /** Replaces the desktop clipboard's text. */
  writeClipboard(text: string, signal?: AbortSignal): Promise<void>;
  /** The AT-SPI tree with snapshot-scoped refs (S54); only when `accessibility` is true. */
  inspect(request: DesktopA11yTreeQuery, signal?: AbortSignal): Promise<DesktopA11yTree>;
  /** Elements matching a name or role, with refs (S54). */
  find(request: DesktopA11yFindQuery, signal?: AbortSignal): Promise<DesktopA11yTree>;
  /** Runs an action on a ref; a stale ref throws with "stale, take a new snapshot" (S54). */
  actOnElement(request: DesktopA11yActRequest, signal?: AbortSignal): Promise<DesktopA11yActResult>;
  /** Which allowed apps publish a tree, for the startup check and `/status` (S54). */
  accessibilityStatus(signal?: AbortSignal): Promise<DesktopA11yStatus>;
}

/** The display a desktop runs on: its name and its pixel size. */
export interface DesktopState {
  /** The X display, e.g. `:0`. */
  display: string;
  /** Width in pixels. */
  width: number;
  /** Height in pixels. */
  height: number;
}

/** A PNG the provider can send; `width`/`height` are the returned pixels, the originals are pre-scale. */
export interface DesktopImage {
  /** Always PNG; the providers accept it. */
  mediaType: 'image/png';
  /** The image bytes, exactly as captured (or scaled). */
  data: Uint8Array;
  /** The width of the returned pixels. */
  width: number;
  /** The height of the returned pixels. */
  height: number;
  /** The display width before scaling, for mapping a click back to real coordinates. */
  originalWidth: number;
  /** The display height before scaling. */
  originalHeight: number;
  /** Scale actually applied, 0.05..1. */
  scale: number;
}

/** One top-level window on the desktop. */
export interface DesktopWindow {
  /** The window manager's id, stable while the window exists. */
  id: string;
  /** The title bar text. */
  title: string;
  /** Left edge, in display pixels. */
  x: number;
  /** Top edge, in display pixels. */
  y: number;
  /** Width in pixels. */
  width: number;
  /** Height in pixels. */
  height: number;
  /** The virtual desktop the window is on. */
  desktop: number;
  /** The WM_CLASS application, e.g. `soffice` (#151). */
  app?: string;
}

/** Move, resize or focus one window (#151). */
export interface DesktopWindowAction {
  /** The window id (`0x…`) or a title substring. */
  window: string;
  /** What to change; move needs x/y, resize needs width/height. */
  action: 'move' | 'resize' | 'focus';
  /** Left edge for move. */
  x?: number;
  /** Top edge for move. */
  y?: number;
  /** Width for resize. */
  width?: number;
  /** Height for resize. */
  height?: number;
}

/** A rectangle on the display, in pixels. */
export interface DesktopRect {
  /** Left edge. */
  x: number;
  /** Top edge. */
  y: number;
  /** Width. */
  width: number;
  /** Height. */
  height: number;
}

/** One pointer, keyboard or launch action the model can ask for. */
export type DesktopAction =
  | {
      /** Move the pointer without clicking. */
      kind: 'move';
      /** Target x in display pixels. */
      x: number;
      /** Target y in display pixels. */
      y: number;
    }
  | {
      /** A single click. */
      kind: 'click';
      /** Target x in display pixels. */
      x: number;
      /** Target y in display pixels. */
      y: number;
      /** Which button; left when unset. */
      button?: 'left' | 'right' | 'middle';
    }
  | {
      /** Two clicks in quick succession. */
      kind: 'double_click';
      /** Target x in display pixels. */
      x: number;
      /** Target y in display pixels. */
      y: number;
    }
  | {
      /** A click with the right button. */
      kind: 'right_click';
      /** Target x in display pixels. */
      x: number;
      /** Target y in display pixels. */
      y: number;
    }
  | {
      /** Press, move and release, e.g. to select text or move a window. */
      kind: 'drag';
      /** Start x. */
      fromX: number;
      /** Start y. */
      fromY: number;
      /** End x. */
      toX: number;
      /** End y. */
      toY: number;
      /** Which button; left when unset. */
      button?: 'left' | 'right' | 'middle';
    }
  | {
      /** A scroll wheel step at a point. */
      kind: 'scroll';
      /** Pointer x while scrolling. */
      x: number;
      /** Pointer y while scrolling. */
      y: number;
      /** Which way to scroll. */
      direction: 'up' | 'down' | 'left' | 'right';
      /** How many steps; one when unset. */
      amount?: number;
    }
  | {
      /** Type text into the focused window. */
      kind: 'type';
      /** The text to type. */
      text: string;
    }
  | {
      /** Press one key or chord, named as xdotool names it. */
      kind: 'key';
      /** The key, e.g. `Return` or `ctrl+s`. */
      key: string;
    }
  | {
      /** Start one of the desktop's known applications. */
      kind: 'launch_app';
      /** Which application to start. */
      app: 'chromium' | 'libreoffice' | 'thunar' | 'xfce4-terminal';
    };

/** Text read off the screen. */
export interface DesktopOcrResult {
  /** The recognised text, in reading order. */
  text: string;
}

/** One node of an AT-SPI tree; `ref` is snapshot-scoped and never an AT-SPI object path. */
export interface DesktopA11yTreeNode {
  /** The node's id inside this snapshot; what `actOnElement` names. */
  ref: string;
  /** How deep in the tree it is, from the window root (0). */
  depth: number;
  /** The AT-SPI role, e.g. `push button`. */
  role: string;
  /** The accessible name, when the app publishes one. */
  name?: string;
  /** The window the node belongs to, when one search covered several windows. */
  window?: string;
  /** The node's text value, for entries and labels. */
  value?: string;
  /** The AT-SPI states it is in, e.g. `enabled`, `focused`. */
  states: readonly string[];
  /** The actions it offers, e.g. `click`, `set text`. */
  actions: readonly string[];
  /** True when a filter matched this node itself. */
  matched?: boolean;
}

/** A window's tree and the snapshot its refs belong to (S54). */
export interface DesktopA11yTree {
  /** The application the window belongs to. */
  app: string;
  /** The window title. */
  window: string;
  /** The windows a search across an app covered, when there was more than one. */
  windows?: readonly string[];
  /** The snapshot token, stable for this read and required by `actOnElement`. */
  snapshot: string;
  /** The nodes in tree order, limited by the query. */
  nodes: readonly DesktopA11yTreeNode[];
  /** How many nodes the window has in total, before the limit. */
  total: number;
  /** True when the tree was cut short by the node or depth limit. */
  truncated: boolean;
}

/** What to read from a window's tree: the window, where to start, how deep and how to filter. */
export interface DesktopA11yTreeQuery {
  /** A window title substring or the application's name; omitted means the active window. */
  window?: string;
  /** Start at this element of the current snapshot (a sub-tree). */
  ref?: string;
  /** How many levels to include below the start. */
  depth?: number;
  /** Only nodes whose role, name or value contains this text. */
  filter?: string;
}

/** Find nodes by name and role, for a model that knows what it is looking for. */
export interface DesktopA11yFindQuery {
  /** The window to search; omitted means the active window. */
  window?: string;
  /** Search every window of this app, dialogs included, instead of one window. */
  app?: string;
  /** A substring of the accessible name. */
  name?: string;
  /** A substring of the AT-SPI role. */
  role?: string;
  /** Match the whole name and role instead of a substring. */
  exact?: boolean;
}

/** Act on one node: its ref is only valid for the snapshot it came from. */
export interface DesktopA11yActRequest {
  /** The snapshot the ref was read from; a stale one is refused rather than guessed. */
  snapshot: string;
  /** The node to act on. */
  ref: string;
  /** A press list like `press|click`, or `set_text`. */
  action: string;
  /** The replacement text for `set_text`, as one value; never a shell string. */
  text?: string;
}

/** What acting on a node did, and which window to re-read afterwards. */
export interface DesktopA11yActResult {
  /** The action that ran. */
  action: string;
  /** The AT-SPI action that actually ran, or `focus` when none did (#151). */
  ran?: string;
  /** False when the app did not confirm the action. */
  confirmed?: boolean;
  /** The role of the node it ran on. */
  role: string;
  /** The node's accessible name, when it had one. */
  name?: string;
  /** The window and app, so the tool can take a fresh snapshot of the same window. */
  window: string;
  /** The application the window belongs to. */
  app: string;
}

/** One allowed app and whether its accessibility tree is available. */
export interface DesktopA11yAppStatus {
  /** The application name. */
  app: string;
  /** True when a tree was read from it. */
  tree: boolean;
  /** How many nodes that tree had, for `/status`. */
  nodes: number;
}

/** The accessibility helper's state, as `/status` reports it. */
export interface DesktopA11yStatus {
  /** True when the helper process answers. */
  helper: boolean;
  /** Per-app availability. */
  apps: readonly DesktopA11yAppStatus[];
  /** Allowed apps that published no tree. */
  missing: readonly string[];
}

/** F09: the browser a driver can open, one context per session (S57). */
export interface BrowserCapability {
  /** True when Chromium is driven over a pipe; there is no CDP TCP port to connect to. */
  readonly cdp: boolean;
  /** Opens (or returns) the session's context and page. */
  open(sessionId: SessionId, opts?: { profile?: string }): Promise<BrowserSession>;
  /**
   * What pixel input would act on in an already-open session (#136). Unlike `open`, this never
   * launches Chromium when the session has no browser; that keeps a pixel click from changing the
   * screen just to check it.
   */
  inspectInput?(sessionId: SessionId, request: BrowserInputRequest): Promise<BrowserInputTarget>;
}

/** One session's browser: navigation, reading, the screenshot and closing (S57, S58). */
export interface BrowserSession {
  /** Navigates and returns the new URL, title and revision. */
  navigate(
    url: string,
    opts?: { waitUntil?: 'load' | 'domcontentloaded' },
  ): Promise<BrowserPageState>;
  /** The page as a budgeted snapshot with refs; a later page names its offset and snapshot id. */
  snapshot(opts?: { offset?: number; snapshot?: string }): Promise<BrowserPageSnapshot>;
  /** Visible main-content text, budgeted and paged, with no refs and no tree. */
  read(opts?: { offset?: number }): Promise<BrowserPageText>;
  /** Answers a name/role question from the current snapshot, or a fresh one. */
  find(query: BrowserFindQuery): Promise<BrowserFindResult>;
  /** Goes back one history entry; `wentBack` is false when there was none. */
  back(): Promise<BrowserBackState>;
  /**
   * Runs one to ten steps against refs from `snapshot` (S59). Filling, selecting, checking and
   * uploading are local writes; a click, an accepted dialog or Enter is the batch's one committing
   * step, classified and judged by the caller before it runs.
   */
  act(steps: readonly BrowserStep[], opts: BrowserActOptions): Promise<BrowserPageChange>;
  /**
   * Reads the element's role, label, link target and the form a click or Enter would submit, from
   * its own DOM properties (S59). Never parses page text.
   */
  inspectTarget(request: BrowserTargetRequest): Promise<BrowserTargetInfo>;
  /**
   * What pixel input would act on (#136): the element at a display-pixel point, or the focused
   * element when no point is given. `inPage` is false when the point is outside the page viewport.
   */
  inspectInput(request: BrowserInputRequest): Promise<BrowserInputTarget>;
  /** A PNG of the page viewport, scaled to fit the model, with a hash of its bytes. */
  screenshot(opts?: { scale?: number }): Promise<BrowserImage>;
  /** Closes this session's context. */
  close(): Promise<void>;
}

/** One step of a browser batch (F09, S59); only the fields its kind uses are set. */
export type BrowserStepKind = 'type' | 'select' | 'check' | 'upload' | 'press' | 'click' | 'dialog';

/** One step of a browser batch (F09, S59). */
export interface BrowserStep {
  /** What the step does. */
  kind: BrowserStepKind;
  /** The element from the registered snapshot; required for every kind but press and dialog. */
  ref?: string;
  /** Text for type (empty clears the field) or a prompt answer for dialog. */
  text?: string;
  /** The option value or label for select. */
  option?: string;
  /** The key or chord for press. */
  key?: string;
  /** A file in the sandbox for upload. */
  path?: string;
  /** True accepts a dialog, false dismisses it. */
  accept?: boolean;
  /** The desired state for check; true when omitted. */
  checked?: boolean;
}

/** What `act` needs to resolve the steps' refs. */
export interface BrowserActOptions {
  /** The snapshot the refs belong to; absent for a dialog-only or bare-key batch. */
  snapshot?: string;
  /** How long to let the page settle after the last step; 300 ms by default. */
  settleMs?: number;
}

/** What `inspectTarget` addresses. */
export interface BrowserTargetRequest {
  /** The registered snapshot the ref belongs to. */
  snapshot: string;
  /** The element's `@eN` ref. */
  ref: string;
}

/**
 * What pixel input in the browser would act on (#136): a display point from the latest
 * `computer.act` screenshot, or the focused element when no point is given.
 */
export interface BrowserInputRequest {
  /** X in display pixels; omit both coordinates to inspect the focused element. */
  x?: number;
  /** Y in display pixels. */
  y?: number;
}

/** The element under a pixel, or the fact that the point was outside the page viewport. */
export type BrowserInputTarget =
  | { inPage: false }
  | {
      /** The point is over the page, or the focused element was read. */
      inPage: true;
      /** Absent when the page is there but no element could be read. */
      target?: BrowserTargetInfo;
    };

/** An element's own facts, read from the DOM rather than from page text (F09, S59). */
export interface BrowserTargetInfo {
  /** The current page URL, for the same-site check. */
  url: string;
  /** The current page title. */
  title: string;
  /** The element's role (`button`, `link`, `textbox`…). */
  role: string;
  /** Its accessible label. */
  name?: string;
  /** The absolute URL a link would go to. */
  href?: string;
  /** The form a click or Enter would submit. */
  form?: { method: string; action: string };
  /** True when the target is inside a cookie or consent banner. */
  cookieBanner: boolean;
  /** True when the target or its form is a payment form. */
  payment: boolean;
}

/** One step's outcome in the daemon's own short words. */
export interface BrowserStepResult {
  /** The kind of step that ran. */
  kind: BrowserStepKind;
  /** The ref it used, when it had one. */
  ref?: string;
  /** A line such as `Typed 12 characters into textbox "Email"`. */
  status: string;
}

/**
 * What an action reports (F09, S58/S59): the change, never the whole page again. The full snapshot is
 * present only after a navigation or a diff too large to be useful, and then it replaces the session's
 * previous observation.
 */
export interface BrowserPageChange {
  /** The page revision after the action. */
  revision: number;
  /** Present only when the URL changed. */
  url?: string;
  /** Present only when the title changed. */
  title?: string;
  /** Any dialog the last step opened. */
  dialog?: { type: string; text: string };
  /** The element that has focus, when the snapshot knows it. */
  focused?: { ref?: string; role: string; name: string };
  /** One result per step that ran. */
  steps: readonly BrowserStepResult[];
  /** New interactive elements, as snapshot lines with fresh refs. */
  added: readonly string[];
  /** Elements that went away. */
  removed: readonly string[];
  /** Elements whose value or label changed. */
  changed: readonly string[];
  /** The full body, only after a navigation or a large diff. */
  snapshot?: BrowserPageSnapshot;
}

/** What a navigation reports; the revision moves on every navigation or reload. */
export interface BrowserPageState {
  /** The current URL. */
  url: string;
  /** The document title. */
  title: string;
  /** The page revision; a snapshot's refs are bound to it. */
  revision: number;
}

/** One page of a budgeted snapshot (S58). */
export interface BrowserPageSnapshot extends BrowserPageState {
  /** The registered snapshot id, `s12`; refs are only valid for it. */
  snapshot: string;
  /** One line per element or text node, viewport elements first, with `@eN` refs. */
  lines: readonly string[];
  /** Every line in the snapshot, before the budget. */
  total: number;
  /** How many lines are interactive elements with a ref. */
  interactive: number;
  /** The first line this page shows. */
  offset: number;
  /** Where the next page starts; absent at the end. */
  nextOffset?: number;
  /** True when more lines remain. */
  truncated: boolean;
}

/** Visible main-content text, with no tree and no refs (S58). */
export interface BrowserPageText {
  /** The current URL. */
  url: string;
  /** The document title. */
  title: string;
  /** The visible text of this page. */
  text: string;
  /** The text's length before the budget. */
  total: number;
  /** The first character this page shows. */
  offset: number;
  /** The character offset for the next page; absent at the end. */
  nextOffset?: number;
  /** True when more text remains. */
  truncated: boolean;
}

/** A name/role question for `browser.find` (S58). */
export interface BrowserFindQuery {
  /** A substring of the accessible name. */
  name?: string;
  /** A substring of the role, e.g. `button` or `link`. */
  role?: string;
  /** Match the whole name and role instead of a substring. */
  exact?: boolean;
}

/** The matching elements, with the snapshot their refs belong to (S58). */
export interface BrowserFindResult extends BrowserPageState {
  /** The snapshot the matches' refs belong to. */
  snapshot: string;
  /** The matching lines, each with a ref when the element is interactive. */
  lines: readonly string[];
  /** How many elements matched, before the budget. */
  total: number;
  /** True when more matches remain. */
  truncated: boolean;
}

/** The page state after `back`; `wentBack` is false when there was no history. */
export interface BrowserBackState extends BrowserPageState {
  /** True when the browser moved to the previous page. */
  wentBack: boolean;
}

/** A page screenshot with the frame hash a duplicate check needs. */
export interface BrowserImage extends DesktopImage {
  /** SHA-256 of the PNG bytes; identical frames share it. */
  frameHash: string;
}

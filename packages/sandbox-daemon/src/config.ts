import fs from 'node:fs';

/** Where sandboxd finds its settings. The token is the only secret and is never logged. */
export interface SandboxDaemonConfig {
  token: string;
  port: number;
  workspaceRoot: string;
  handoffRoot: string;
  /** The largest request body; a base64 write of a 48 MB file fits. */
  maxBodyBytes: number;
  /** A command may never run longer than this. */
  maxTimeoutMs: number;
  /** Output kept per command; the rest is dropped. */
  maxOutputBytes: number;
  /** Where commands run from: the uid/gid the daemon drops to, and their home. */
  commandUid?: number;
  commandGid?: number;
  commandHome: string;
  /** The name that goes with commandUid in the environment. */
  commandUser: string;
  /** The fixed PATH of a command's environment. */
  commandPath: string;
  /** `setpriv`, which drops each command to the command identity and clears its capabilities. */
  setprivPath: string;
  /** The egress proxy commands get in HTTP_PROXY/HTTPS_PROXY (S48); unset means no proxy. */
  commandProxy?: string;
  /** The VNC passwords the desktop launcher writes (S50); read only for the viewer (S51). */
  vncPasswordsFile: string;
  /** The X display the desktop tools drive (S53). */
  display: string;
  /** True only in the desktop image; the base image has no X server. */
  desktopEnabled: boolean;
  /** The default deadline for one desktop tool call (S53). */
  desktopTimeoutMs: number;
  /** The most output a desktop command may produce (S53). */
  desktopMaxOutputBytes: number;
  /** The most bytes a binary screenshot may produce (S53). */
  desktopMaxBinaryBytes: number;
  /** The Python 3 that runs the AT-SPI helper (S54). */
  desktopA11yPython: string;
  /** The helper script installed next to sandboxd (S54). */
  desktopA11yHelper: string;
  /** One helper request's deadline; a hung helper is killed (S54). */
  desktopA11yTimeoutMs: number;
  /** The longest line the helper may write; a larger line kills it (S54). */
  desktopA11yMaxLineBytes: number;
  /** Where Chromium keeps one profile directory per session (S57); uid 1001, mode 0700. */
  browserProfilesRoot: string;
  /** The Chromium binary Playwright drives over a pipe; the wrapper drops every capability (S57). */
  chromiumPath: string;
  /** One browser call's deadline; a missed call kills the browser (S57). */
  browserTimeoutMs: number;
  /** Where downloads land (S57); the sandbox cannot write /handoff. */
  browserDownloadsDir: string;
}

/**
 * The token comes from `SANDBOX_TOKEN_FILE` (preferred) or `SANDBOX_TOKEN` (development).
 *
 * A file is preferred because a token in the environment stays readable in `/proc/<pid>/environ`
 * to any process with the same uid and the same access to the pid namespace — deleting it from
 * `process.env` does not clear that startup memory. The image therefore keeps the token in a file
 * owned by the daemon's uid (1001) while commands run as 1000, so neither `/proc` nor the file is
 * readable from a command.
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): SandboxDaemonConfig {
  const tokenFile = env.SANDBOX_TOKEN_FILE?.trim();
  let token = env.SANDBOX_TOKEN?.trim();
  if (tokenFile) token = fs.readFileSync(tokenFile, 'utf8').trim();
  if (!token) {
    // Fail closed: an unauthenticated files or exec API inside the sandbox would be usable by
    // anything that reaches the port.
    throw new Error(
      'SANDBOX_TOKEN_FILE or SANDBOX_TOKEN is required; refusing to start without authentication.',
    );
  }
  // Best effort for the development path only: it does not clear /proc/<pid>/environ.
  delete env.SANDBOX_TOKEN;
  delete env.SANDBOX_TOKEN_FILE;

  const port = Number(env.SANDBOX_PORT ?? 4555);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('SANDBOX_PORT must be a port number between 1 and 65535.');
  }
  const commandProxy = env.SANDBOX_EGRESS_PROXY?.trim() || undefined;
  if (commandProxy) {
    let url: URL;
    try {
      url = new URL(commandProxy);
    } catch {
      throw new Error('SANDBOX_EGRESS_PROXY must be an http:// or https:// URL.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('SANDBOX_EGRESS_PROXY must be an http:// or https:// URL.');
    }
  }
  return {
    token,
    port,
    workspaceRoot: env.SANDBOX_WORKSPACE ?? '/workspace',
    handoffRoot: env.SANDBOX_HANDOFF ?? '/handoff',
    maxBodyBytes: Number(env.SANDBOX_MAX_BODY_BYTES ?? 64 * 1024 * 1024),
    maxTimeoutMs: Number(env.SANDBOX_MAX_TIMEOUT_MS ?? 3_600_000),
    maxOutputBytes: Number(env.SANDBOX_MAX_OUTPUT_BYTES ?? 8 * 1024 * 1024),
    ...(env.SANDBOX_COMMAND_UID && { commandUid: Number(env.SANDBOX_COMMAND_UID) }),
    ...(env.SANDBOX_COMMAND_GID && { commandGid: Number(env.SANDBOX_COMMAND_GID) }),
    commandHome: env.SANDBOX_COMMAND_HOME ?? '/home/agent',
    commandUser: env.SANDBOX_COMMAND_USER ?? 'agent',
    commandPath:
      env.SANDBOX_COMMAND_PATH ??
      '/home/agent/.venv/bin:/home/agent/.npm-global/bin:/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin',
    setprivPath: env.SANDBOX_SETPRIV ?? '/usr/bin/setpriv',
    ...(commandProxy && { commandProxy }),
    vncPasswordsFile: env.SANDBOX_VNC_PASSWORDS_FILE ?? '/run/sandbox/vnc-passwords.json',
    display: env.SANDBOX_DISPLAY ?? ':0',
    desktopEnabled: env.SANDBOX_DESKTOP === '1',
    desktopTimeoutMs: Number(env.SANDBOX_DESKTOP_TIMEOUT_MS ?? 5_000),
    desktopMaxOutputBytes: Number(env.SANDBOX_DESKTOP_MAX_OUTPUT_BYTES ?? 1024 * 1024),
    desktopMaxBinaryBytes: Number(env.SANDBOX_DESKTOP_MAX_BINARY_BYTES ?? 16 * 1024 * 1024),
    desktopA11yPython: env.SANDBOX_DESKTOP_A11Y_PYTHON ?? '/usr/bin/python3',
    desktopA11yHelper: env.SANDBOX_DESKTOP_A11Y_HELPER ?? '/app/a11y_helper.py',
    desktopA11yTimeoutMs: Number(env.SANDBOX_DESKTOP_A11Y_TIMEOUT_MS ?? 10_000),
    desktopA11yMaxLineBytes: Number(env.SANDBOX_DESKTOP_A11Y_MAX_LINE_BYTES ?? 2 * 1024 * 1024),
    browserProfilesRoot: env.SANDBOX_BROWSER_PROFILES ?? '/data/browser-profiles',
    chromiumPath: env.SANDBOX_CHROMIUM ?? '/usr/local/bin/chromium-capped',
    browserTimeoutMs: Number(env.SANDBOX_BROWSER_TIMEOUT_MS ?? 60_000),
    browserDownloadsDir: env.SANDBOX_BROWSER_DOWNLOADS ?? '/workspace/downloads',
  };
}

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { OwnerId } from '../../domain/model/ids.js';
import type { Clock } from '../../ports/Clock.js';
import type { Logger } from '../../ports/Logger.js';
import { clientAddressOf, LoginThrottle, SessionStore, type OwnerSession } from './ownerAuth.js';

/** The cookie a signed-in web UI keeps; HttpOnly and SameSite=Strict, never the owner key. */
export const WEB_SESSION_COOKIE = 'shitsuji_session';
/** How long a web sign-in lasts, in milliseconds: one hour. */
export const WEB_SESSION_TTL_MS = 60 * 60 * 1000;
/**
 * How long a refused key waits before its 401. Bounded and short: enough that guessing through the
 * five-per-window throttle is slow, short enough that a typo is still answered promptly.
 */
export const SIGN_IN_FAILURE_DELAY_MS = 250;

/** API paths that need no credential; the rest of `/api/*` needs the key or the cookie (S63). */
export const PUBLIC_API_PATHS: ReadonlySet<string> = new Set([
  '/api/health',
  '/api/sign-in',
  '/api/sign-out',
  '/api/session',
]);

const signInBody = z.object({ key: z.string().min(1) });

/** What the SPA reads from `GET /api/session`, and what sign-in answers. */
export interface SessionResponse {
  /** True when the request carried a live session cookie. */
  signedIn: boolean;
  /** When the session ends, ISO 8601; only present when signed in. */
  expiresAt?: string;
}

/** What the web sign-in and its API guard need from the rest of core. */
export interface WebAuthDeps {
  /** The same owner-key check the API and the viewer use. */
  verifyKey: (key: string | undefined) => boolean;
  /** The owner the session cookie belongs to; one per install. */
  ownerId: OwnerId;
  /** Injected clock: expiry and the throttle use it. */
  clock: Clock;
  /** Structured logger for refused, throttled and signed-out attempts. */
  log: Logger;
  /** True when the API is served over TLS, so the cookie carries Secure. */
  cookieSecure: boolean;
  /** Tests shorten the lifetime; production keeps one hour. */
  cookieTtlMs?: number;
  /** Tests skip the delay; production keeps the bound. */
  signInDelayMs?: number;
  /** The client address used for throttling; defaults to the socket's peer address. */
  clientAddress?: (c: Context) => string;
}

/** Cookie sign-in for the web UI, shared with the API's `/api/*` guard (S63). */
export interface WebAuth {
  /** The live session behind the request's cookie, if any. */
  sessionOf(c: Context): OwnerSession | undefined;
  /** True for the Bearer owner key or a live session cookie. */
  authorized(c: Context): boolean;
  /** `POST /api/sign-in`: exchanges the owner key for the session cookie. */
  signIn(c: Context): Promise<Response>;
  /** `POST /api/sign-out`: forgets the cookie's session. */
  signOut(c: Context): Response;
  /** `GET /api/session`: tells the SPA whether it is signed in. */
  session(c: Context): Response;
}

/**
 * The owner-key exchange for the browser (U3, S63): the key is posted once, verified, and replaced
 * by an opaque session cookie. Wrong keys are throttled like the viewer's and answered after a short
 * bounded delay; the key itself is never stored in the cookie, a URL or a log.
 */
export function createWebAuth(deps: WebAuthDeps): WebAuth {
  const sessions = new SessionStore(deps.clock);
  const throttle = new LoginThrottle(deps.clock);
  const ttlMs = deps.cookieTtlMs ?? WEB_SESSION_TTL_MS;
  const failureDelayMs = deps.signInDelayMs ?? SIGN_IN_FAILURE_DELAY_MS;
  const addressOf = deps.clientAddress ?? clientAddressOf;

  const sessionOf = (c: Context): OwnerSession | undefined =>
    sessions.get(getCookie(c, WEB_SESSION_COOKIE), deps.ownerId);

  return {
    sessionOf,

    authorized(c) {
      const header = c.req.header('authorization');
      const key = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
      return deps.verifyKey(key) || sessionOf(c) !== undefined;
    },

    async signIn(c) {
      const address = addressOf(c);
      const gate = throttle.status(address);
      if (gate.blocked) {
        if (gate.firstBlock) deps.log.warn('Web sign-in throttled', { address });
        return c.json({ error: 'Too many attempts. Try again later.' }, 429, {
          'retry-after': String(gate.retryAfterSeconds),
          'cache-control': 'no-store',
        });
      }
      const parsed = signInBody.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) {
        return c.json({ error: 'Send the owner key.' }, 400, { 'cache-control': 'no-store' });
      }
      if (!deps.verifyKey(parsed.data.key)) {
        throttle.fail(address);
        if (failureDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, failureDelayMs));
        deps.log.warn('Web sign-in refused', { address });
        return c.json({ error: 'That key is not right.' }, 401, { 'cache-control': 'no-store' });
      }
      const token = sessions.issue(deps.ownerId, ttlMs);
      setCookie(c, WEB_SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: 'Strict',
        path: '/',
        secure: deps.cookieSecure,
        maxAge: Math.floor(ttlMs / 1000),
      });
      const session: SessionResponse = {
        signedIn: true,
        expiresAt: new Date(deps.clock.now().getTime() + ttlMs).toISOString(),
      };
      return c.json(session, 200, { 'cache-control': 'no-store' });
    },

    signOut(c) {
      sessions.clear(getCookie(c, WEB_SESSION_COOKIE));
      deleteCookie(c, WEB_SESSION_COOKIE, { path: '/' });
      return c.json({ signedIn: false } satisfies SessionResponse, 200, {
        'cache-control': 'no-store',
      });
    },

    session(c) {
      const live = sessionOf(c);
      const body: SessionResponse = live
        ? { signedIn: true, expiresAt: new Date(live.expiresAt).toISOString() }
        : { signedIn: false };
      return c.json(body, 200, { 'cache-control': 'no-store' });
    },
  };
}

/** Paths the built web app must never shadow: the API, the viewer and the health route. */
const RESERVED_PREFIXES = ['/api', '/desktop', '/health'] as const;

/** The content type of the files Vite emits, by extension. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
};

/**
 * The browser policy for the app shell (S64): only the app's own code, styles, sockets and images,
 * plus `data:`/`blob:` images the chat may show. Inline styles are needed by the pinned noVNC
 * client; it and the built Vite output load everything from this origin. No framing, no plugins and
 * no base URL rewriting. `frame-src 'self'` admits the sandboxed `srcdoc` file previews (S66).
 */
export const WEB_APP_CSP =
  "default-src 'self'; img-src 'self' data: blob:; connect-src 'self'; " +
  "style-src 'self' 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; " +
  "base-uri 'none'; object-src 'none'";

/**
 * Serves the built web app at `/` (U2, S63): hashed assets with a long cache, `index.html` for any
 * client route, and 404 rather than the shell for a missing asset or a reserved path. Registered
 * last, after every API and viewer route.
 */
export function registerWebApp(app: Hono, root: string): void {
  app.get('*', (c) => serveWebApp(c, root));
}

async function serveWebApp(c: Context, root: string): Promise<Response> {
  const requestPath = c.req.path;
  if (RESERVED_PREFIXES.some((p) => requestPath === p || requestPath.startsWith(`${p}/`))) {
    return c.notFound();
  }
  const relative = safeRelativePath(requestPath);
  if (!relative) return c.notFound();

  const file = await readIfFile(root, relative);
  if (file) {
    const headers: Record<string, string> = {
      'content-type':
        CONTENT_TYPES[path.extname(relative).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': cacheControlFor(relative),
      'x-content-type-options': 'nosniff',
    };
    if (relative === 'index.html') headers['content-security-policy'] = WEB_APP_CSP;
    return c.body(file.body, 200, headers);
  }
  // A missing file with an extension is a stale asset, not a client route: fail it instead of
  // answering HTML under a script's content type.
  if (path.extname(relative)) return c.notFound();

  const index = await readIfFile(root, 'index.html');
  if (!index) return c.notFound();
  return c.body(index.body, 200, {
    'content-type': CONTENT_TYPES['.html']!,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'content-security-policy': WEB_APP_CSP,
  });
}

/** The URL path as a safe relative file path; `index.html` for the root. */
function safeRelativePath(requestPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return undefined;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return undefined;
  const segments = decoded.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '.' || segment === '..')) return undefined;
  return segments.join('/') || 'index.html';
}

/** Hashed files under `assets/` never change; the shell must revalidate; the rest is short-lived. */
function cacheControlFor(relative: string): string {
  if (relative === 'index.html') return 'no-cache';
  if (relative.startsWith('assets/')) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600';
}

/** Reads a regular file inside the root, or undefined; never follows a path out of the root. */
async function readIfFile(
  root: string,
  relative: string,
): Promise<{ body: Uint8Array<ArrayBuffer> } | undefined> {
  const resolved = path.resolve(root, ...relative.split('/'));
  const base = path.resolve(root);
  if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) return undefined;
  try {
    const info = await stat(resolved);
    if (!info.isFile()) return undefined;
    const data = await readFile(resolved);
    const body = new Uint8Array(new ArrayBuffer(data.byteLength));
    body.set(data);
    return { body };
  } catch {
    return undefined;
  }
}

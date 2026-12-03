import { randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import type { OwnerId } from '../../domain/model/ids.js';
import type { Clock } from '../../ports/Clock.js';

/** A signed-in browser: an opaque token mapped to the owner and an expiry (S51, S63). */
export interface OwnerSession {
  /** The owner the session belongs to; one per install. */
  ownerId: OwnerId;
  /** Epoch milliseconds after which the token stops working. */
  expiresAt: number;
}

/**
 * The server-side session map behind an HttpOnly cookie: only the opaque token travels, and a
 * restart signs every browser out. The viewer (S51) and the web UI (S63) each keep one.
 */
export class SessionStore {
  private readonly sessions = new Map<string, OwnerSession>();

  constructor(private readonly clock: Clock) {}

  /** Issues a fresh token and drops the sessions that have already expired. */
  issue(ownerId: OwnerId, ttlMs: number): string {
    const now = this.clock.now().getTime();
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(token);
    }
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(token, { ownerId, expiresAt: now + ttlMs });
    return token;
  }

  /** The live session behind a token, or undefined when it is unknown, expired or another owner's. */
  get(token: string | undefined, ownerId: OwnerId): OwnerSession | undefined {
    if (!token) return undefined;
    const session = this.sessions.get(token);
    if (!session) return undefined;
    if (session.ownerId !== ownerId || session.expiresAt <= this.clock.now().getTime()) {
      this.sessions.delete(token);
      return undefined;
    }
    return session;
  }

  /** Forgets a token; signing out an unknown token is a no-op. */
  clear(token: string | undefined): void {
    if (token) this.sessions.delete(token);
  }
}

/** What a sign-in attempt may do right now. */
export interface LoginGate {
  /** True when the address has used its failures for this window. */
  blocked: boolean;
  /** Seconds until the window resets; 0 when not blocked. */
  retryAfterSeconds: number;
  /** True only for the first refused request of the block, so the warning is logged once. */
  firstBlock: boolean;
}

/**
 * The owner-key sign-in throttle (S51, S63): five wrong keys per address in five minutes, then 429
 * until the window resets. In memory on purpose: an install has one owner and no login database.
 */
export class LoginThrottle {
  private readonly failures = new Map<
    string,
    { count: number; windowStart: number; warned: boolean }
  >();

  constructor(
    private readonly clock: Clock,
    private readonly windowMs: number = 5 * 60 * 1000,
    private readonly maxFailures: number = 5,
  ) {}

  /** Whether this address may try a key now; also drops windows that have elapsed. */
  status(address: string): LoginGate {
    const now = this.clock.now().getTime();
    for (const [key, entry] of this.failures) {
      if (now - entry.windowStart >= this.windowMs) this.failures.delete(key);
    }
    const entry = this.failures.get(address);
    if (!entry || entry.count < this.maxFailures) {
      return { blocked: false, retryAfterSeconds: 0, firstBlock: false };
    }
    const firstBlock = !entry.warned;
    entry.warned = true;
    return {
      blocked: true,
      retryAfterSeconds: Math.max(1, Math.ceil((this.windowMs - (now - entry.windowStart)) / 1000)),
      firstBlock,
    };
  }

  /** Records a refused key; the window starts at the first failure and does not slide. */
  fail(address: string): void {
    const now = this.clock.now().getTime();
    const entry = this.failures.get(address) ?? { count: 0, windowStart: now, warned: false };
    entry.count += 1;
    this.failures.set(address, entry);
  }
}

/**
 * True when a request either carries no Origin (a non-browser client such as the TUI) or carries
 * this server's own. @hono/node-ws builds its upgrade URL against http://localhost, so the Host
 * header is the reliable own-origin for a stream; the socket says whether it is TLS.
 */
export function sameOrigin(c: Context): boolean {
  const origin = c.req.header('origin');
  if (!origin) return true;
  const incoming = (c.env as { incoming?: { socket?: { encrypted?: boolean } } } | undefined)
    ?.incoming;
  const url = new URL(c.req.url);
  const host = c.req.header('host') ?? url.host;
  const scheme = incoming?.socket?.encrypted ? 'https' : url.protocol.replace(':', '');
  return origin === `${scheme}://${host}`;
}

/** The client address the login throttle counts an attempt against. */
export function clientAddressOf(c: Context): string {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
    ?.incoming;
  return incoming?.socket?.remoteAddress ?? 'unknown';
}

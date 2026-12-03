import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryLogger } from '../../src/adapters/logging/loggers.js';
import { asId, type OwnerId } from '../../src/domain/model/ids.js';
import { createApi, type ApiDeps } from '../../src/interfaces/http/createApi.js';
import { WEB_SESSION_COOKIE, WEB_SESSION_TTL_MS } from '../../src/interfaces/http/webApp.js';

const OWNER = asId<OwnerId>('owner');
const KEY = 'owner-key';

interface SetupOptions {
  ttlMs?: number;
  secure?: boolean;
  webRoot?: string;
}

function setup(options: SetupOptions = {}) {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const clock = { now: () => new Date(now) };
  const log = new MemoryLogger();
  const app = createApi({
    agent: {},
    repos: { turns: { get: async () => undefined } },
    events: {},
    clock,
    log,
    ownerId: OWNER,
    soul: {},
    pairing: { issue: () => ({ code: 'PAIR01', expiresAt: new Date(now + 60_000) }) },
    approvals: {},
    verifyKey: (key: string | undefined) => key === KEY,
    cookieSecure: options.secure ?? false,
    signInDelayMs: 0,
    ...(options.ttlMs !== undefined && { sessionCookieTtlMs: options.ttlMs }),
    ...(options.webRoot && { webRoot: options.webRoot }),
  } as unknown as ApiDeps);
  return {
    app,
    log,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const signIn = async (
  app: ReturnType<typeof setup>['app'],
  key = KEY,
): Promise<{ cookie: string; response: Response }> => {
  const response = await app.request('/api/sign-in', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key }),
  });
  const cookie = response.headers.getSetCookie()[0]?.split(';')[0];
  return { cookie: cookie ?? '', response };
};

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

/** A tiny stand-in for `packages/web/dist`, built by the web package on its own branch. */
async function distFixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shitsuji-web-'));
  roots.push(root);
  await fs.mkdir(path.join(root, 'assets'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'index.html'),
    '<!doctype html><html><body><div id="root"></div><script src="/assets/app-abc123.js"></script></body></html>',
  );
  await fs.writeFile(path.join(root, 'assets', 'app-abc123.js'), 'console.log("shitsuji");\n');
  await fs.writeFile(path.join(root, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  return root;
}

describe('web sign-in (W3, S63)', () => {
  it('exchanges the key for an HttpOnly SameSite=Strict cookie on Path=/', async () => {
    const { app } = setup();
    const { cookie, response } = await signIn(app);

    expect(response.status).toBe(200);
    const setCookie = response.headers.getSetCookie()[0]!;
    expect(setCookie).toContain(`${WEB_SESSION_COOKIE}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain(`Max-Age=${WEB_SESSION_TTL_MS / 1000}`);
    expect(setCookie).not.toContain(KEY);
    expect(setCookie).not.toContain('Secure');
    expect(await response.json()).toEqual({
      signedIn: true,
      expiresAt: '2026-01-01T01:00:00.000Z',
    });
    expect(cookie).toContain(`${WEB_SESSION_COOKIE}=`);
  });

  it('marks the cookie Secure when the API is served over TLS', async () => {
    const { app } = setup({ secure: true });
    const { response } = await signIn(app);
    expect(response.headers.getSetCookie()[0]).toContain('Secure');
  });

  it('answers /api/session publicly, before and after signing in', async () => {
    const { app } = setup();
    const anonymous = await app.request('/api/session');
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toEqual({ signedIn: false });

    const { cookie } = await signIn(app);
    const signedIn = await app.request('/api/session', { headers: { cookie } });
    expect(signedIn.status).toBe(200);
    expect(await signedIn.json()).toEqual({
      signedIn: true,
      expiresAt: '2026-01-01T01:00:00.000Z',
    });
  });

  it('opens /api/* with the cookie, and refuses the same request without a credential', async () => {
    const { app } = setup();
    expect((await app.request('/api/turns/turn-1')).status).toBe(401);
    expect(
      (await app.request('/api/turns/turn-1', { headers: { authorization: 'Bearer wrong' } }))
        .status,
    ).toBe(401);

    const { cookie } = await signIn(app);
    // 404 is the route answering: the cookie passed the owner check.
    expect((await app.request('/api/turns/turn-1', { headers: { cookie } })).status).toBe(404);
    expect((await app.request('/api/pair', { method: 'POST', headers: { cookie } })).status).toBe(
      200,
    );
  });

  it('expires the session after its lifetime', async () => {
    const { app, advance } = setup({ ttlMs: 1_000 });
    const { cookie } = await signIn(app);
    expect((await app.request('/api/turns/x', { headers: { cookie } })).status).toBe(404);
    advance(1_001);
    expect((await app.request('/api/turns/x', { headers: { cookie } })).status).toBe(401);
  });

  it('refuses a wrong key, throttles after five, and clears the cookie on sign out', async () => {
    const { app, log, advance } = setup();
    const wrong = async (): Promise<Response> =>
      app.request('/api/sign-in', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'wrong' }),
      });

    for (let i = 0; i < 5; i++) expect((await wrong()).status).toBe(401);
    expect((await wrong()).status).toBe(429);
    expect(log.records.filter((record) => record.message === 'Web sign-in throttled')).toHaveLength(
      1,
    );

    advance(5 * 60 * 1000 + 1);
    const { cookie } = await signIn(app);
    expect((await app.request('/api/turns/x', { headers: { cookie } })).status).toBe(404);

    const out = await app.request('/api/sign-out', { method: 'POST', headers: { cookie } });
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toContain(`${WEB_SESSION_COOKIE}=`);
    expect(await out.json()).toEqual({ signedIn: false });
    expect((await app.request('/api/turns/x', { headers: { cookie } })).status).toBe(401);
    expect(await (await app.request('/api/session', { headers: { cookie } })).json()).toEqual({
      signedIn: false,
    });
  });

  it('refuses a state-changing request with a foreign Origin, even with the cookie', async () => {
    const { app } = setup();
    const { cookie } = await signIn(app);

    const foreign = await app.request('/api/pair', {
      method: 'POST',
      headers: { cookie, origin: 'http://evil.example' },
    });
    expect(foreign.status).toBe(403);

    const own = await app.request('/api/pair', {
      method: 'POST',
      headers: { cookie, origin: 'http://localhost' },
    });
    expect(own.status).toBe(200);

    // The TUI sends no Origin at all, which stays allowed.
    expect((await app.request('/api/pair', { method: 'POST', headers: { cookie } })).status).toBe(
      200,
    );

    expect(
      (
        await app.request('/api/sign-in', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
          body: JSON.stringify({ key: KEY }),
        })
      ).status,
    ).toBe(403);
  });
});

describe('the served web app (W2, S63)', () => {
  const CSP =
    "default-src 'self'; img-src 'self' data: blob:; connect-src 'self'; " +
    "style-src 'self' 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; " +
    "base-uri 'none'; object-src 'none'";

  it('serves index.html at / and for client routes, with a revalidating cache', async () => {
    const { app } = setup({ webRoot: await distFixture() });

    for (const route of ['/', '/index.html', '/chat', '/chat/thread-1']) {
      const response = await app.request(route);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(response.headers.get('cache-control')).toBe('no-cache');
      expect(response.headers.get('content-security-policy')).toBe(CSP);
      expect(await response.text()).toContain('id="root"');
    }
  });

  it('serves hashed assets with a long immutable cache and the usual content types', async () => {
    const { app } = setup({ webRoot: await distFixture() });

    const script = await app.request('/assets/app-abc123.js');
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toContain('text/javascript');
    expect(script.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(script.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await script.text()).toContain('console.log');

    const icon = await app.request('/favicon.svg');
    expect(icon.headers.get('content-type')).toBe('image/svg+xml');
    expect(icon.headers.get('cache-control')).toBe('public, max-age=3600');
  });

  it('never shadows the API, the viewer or health, and 404s a missing asset', async () => {
    const { app } = setup({ webRoot: await distFixture() });

    expect((await app.request('/api/health')).status).toBe(200);
    // Under /api the API answers (401 here: no credential), never the SPA's shell.
    const unknownApi = await app.request('/api/not-a-route');
    expect(unknownApi.status).toBe(401);
    expect(await unknownApi.text()).not.toContain('id="root"');
    expect((await app.request('/desktop/not-a-route')).status).toBe(404);
    expect((await app.request('/health')).status).toBe(404);

    const missing = await app.request('/assets/missing.js');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type') ?? '').not.toContain('text/html');

    // A path is never allowed to leave the root.
    expect((await app.request('/assets/%2e%2e%2fpackage.json')).status).toBe(404);
  });

  it('serves nothing at / when no web root was passed', async () => {
    const { app } = setup();
    expect((await app.request('/')).status).toBe(404);
  });
});

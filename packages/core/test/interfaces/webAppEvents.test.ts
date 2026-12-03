import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryLogger } from '../../src/adapters/logging/loggers.js';
import { startApiServer, type RunningApi } from '../../src/composition/apiServer.js';
import { asId, type OwnerId } from '../../src/domain/model/ids.js';
import type { ApiDeps } from '../../src/interfaces/http/createApi.js';

const KEY = 'owner-key';
const OWNER = asId<OwnerId>('owner');

let running: RunningApi | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
});

const serve = async (): Promise<RunningApi> => {
  running = await startApiServer(
    {
      agent: {},
      repos: {},
      events: { subscribe: () => () => {} },
      clock: { now: () => new Date() },
      log: new MemoryLogger(),
      ownerId: OWNER,
      soul: {},
      pairing: {},
      approvals: {},
      verifyKey: (key: string | undefined) => key === KEY,
    } as unknown as Omit<ApiDeps, 'webSocket'>,
    { listen: '127.0.0.1', port: 0 },
  );
  return running;
};

const signIn = async (url: string): Promise<string> => {
  const response = await fetch(`${url}/api/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: KEY }),
  });
  expect(response.status).toBe(200);
  return response.headers.getSetCookie()[0]!.split(';')[0]!;
};

const eventsUrl = (url: string, ticket?: string): string =>
  `${url.replace('http', 'ws')}/api/events${ticket ? `?ticket=${ticket}` : ''}`;

const upgradeStatus = (url: string, headers: Record<string, string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(eventsUrl(url), { headers });
    ws.on('unexpected-response', (_request, response) => {
      response.resume();
      ws.terminate();
      resolve(response.statusCode ?? 0);
    });
    ws.on('open', () => {
      ws.close();
      reject(new Error('the upgrade should have been refused'));
    });
    ws.on('error', () => undefined);
  });

const open = (url: string, ticket?: string, headers: Record<string, string> = {}): Promise<void> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(eventsUrl(url, ticket), { headers });
    ws.once('open', () => {
      ws.close();
      resolve();
    });
    ws.once('error', reject);
  });

describe('the events socket accepts the session cookie (S63)', () => {
  it('refuses the upgrade without a cookie or a ticket', async () => {
    const api = await serve();
    await expect(upgradeStatus(api.url, {})).resolves.toBe(401);
    await expect(upgradeStatus(api.url, { cookie: 'shitsuji_session=made-up' })).resolves.toBe(401);
  });

  it('opens with the cookie the sign-in route set', async () => {
    const api = await serve();
    const cookie = await signIn(api.url);
    await expect(open(api.url, undefined, { cookie })).resolves.toBeUndefined();
  });

  it('opens with the cookie and the page’s own Origin', async () => {
    const api = await serve();
    const cookie = await signIn(api.url);
    const origin = new URL(api.url).origin;
    await expect(open(api.url, undefined, { cookie, origin })).resolves.toBeUndefined();
  });

  it('refuses the cookie from another site, even on the same host', async () => {
    const api = await serve();
    const cookie = await signIn(api.url);
    // SameSite=Strict does not stop another port of this host, so an Origin is checked too.
    await expect(upgradeStatus(api.url, { cookie, origin: 'http://127.0.0.1:5173' })).resolves.toBe(
      403,
    );
  });

  it('still opens with a single-use ticket and no cookie', async () => {
    const api = await serve();
    const response = await fetch(`${api.url}/api/events/ticket`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}` },
    });
    expect(response.status).toBe(200);
    const { ticket } = (await response.json()) as { ticket: string };
    await expect(open(api.url, ticket)).resolves.toBeUndefined();
    await expect(upgradeStatus(api.url, {})).resolves.toBe(401);
  });
});

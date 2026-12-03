import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryLogger } from '../../src/adapters/logging/loggers.js';
import { ShitsujiSandboxDriver } from '../../src/adapters/sandbox/shitsuji/ShitsujiSandboxDriver.js';
import { startApiServer, type RunningApi } from '../../src/composition/apiServer.js';
import { asId, type OwnerId } from '../../src/domain/model/ids.js';
import type { ApiDeps } from '../../src/interfaces/http/createApi.js';
import { testLabelFlags } from './testResources.js';
import { describeTreeTail, describeWindows, waitForDesktop } from '../support/desktopWait.js';
import type {
  DesktopA11yTree,
  DesktopA11yTreeNode,
  SandboxExec,
  SandboxFiles,
  DesktopCapability,
} from '../../src/ports/SandboxDriver.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SANDBOX_IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'shitsuji/sandbox-desktop:integration';
const OWNER = asId<OwnerId>('owner');
const KEY = 'owner-key';
const docker = (args: string[], input?: string): string =>
  execFileSync('docker', args, { cwd: repoRoot, encoding: 'utf8', input, stdio: 'pipe' });
const clean = (args: string[]): void => {
  try {
    docker(args);
  } catch {
    // Best effort: the test is already failing or the container is gone.
  }
};
const available = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const suffix = randomBytes(4).toString('hex');
const network = `shitsuji-s51-${suffix}`;
const ctl = `${network}-ctl`;
const sandbox = `shitsuji-s51-sandbox-${suffix}`;
const gateway = `shitsuji-s51-gateway-${suffix}`;
const workspaceVolume = `shitsuji-s51-workspace-${suffix}`;
const handoffVolume = `shitsuji-s51-handoff-${suffix}`;
const homeVolume = `shitsuji-s51-home-${suffix}`;
const token = randomBytes(32).toString('hex');

let api: RunningApi;
let driver: ShitsujiSandboxDriver;
let exec: SandboxExec;
let files: SandboxFiles;
let desktop: DesktopCapability;
let controlPort: string;
let viewerPort: string;
let fullViewerPort: string;
let now = Date.parse('2026-01-01T00:00:00.000Z');
let viewOnlyPassword = '';
let fullControlPassword = '';
let controlMode: 'agent' | 'owner' = 'agent';
const controlListeners = new Set<(mode: 'agent' | 'owner') => void>();
const viewerControl = {
  status: () => ({ mode: controlMode }),
  take: async () => {
    controlMode = 'owner';
    for (const listener of controlListeners) listener(controlMode);
    return { mode: controlMode };
  },
  giveBack: async () => {
    controlMode = 'agent';
    for (const listener of controlListeners) listener(controlMode);
    return { mode: controlMode };
  },
  fullCredentials: async () => driver.fullViewerCredentials(),
  onModeChange: (listener: (mode: 'agent' | 'owner') => void) => {
    controlListeners.add(listener);
    return () => controlListeners.delete(listener);
  },
};

const imageExists = (image: string): boolean =>
  spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0;

const freePort = async (): Promise<string> => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return String(port);
};

/** Waits for a desktop state; a timeout carries the evidence the caller collects (#170). */
const waitFor = (
  check: () => Promise<boolean>,
  what: string,
  timeoutMs = 90_000,
  onTimeout?: () => Promise<string | undefined>,
): Promise<void> => waitForDesktop({ check, what, timeoutMs, onTimeout });

/** Runs an inspect-then-act step again when the window moved under the first snapshot. */
const retryOnStale = async <T>(step: () => Promise<T>, attempts = 5): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      if (attempt >= attempts || !/stale/.test((error as Error).message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
};

const signIn = async (): Promise<string> => {
  const response = await fetch(`${api.url}/desktop/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `key=${KEY}`,
    redirect: 'manual',
  });
  expect(response.status).toBe(303);
  return response.headers.getSetCookie()[0]!.split(';')[0]!;
};

const wsUrl = (control?: 'full'): string =>
  `${api.url.replace('http', 'ws')}/desktop/stream${control ? `?control=${control}` : ''}`;

const upgradeStatus = (cookie?: string, control?: 'full'): Promise<number> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl(control), { ...(cookie && { headers: { cookie } }) });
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

const openStream = (cookie: string, control?: 'full'): Promise<{ ws: WebSocket; bytes: Bytes }> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl(control), { headers: { cookie } });
    const bytes = new Bytes(ws);
    ws.once('open', () => resolve({ ws, bytes }));
    ws.once('error', reject);
  });

/** A tiny byte stream over WebSocket frames (websockify is a WebSocket server, not raw TCP). */
class Bytes {
  private buffer = Buffer.alloc(0);
  private waiting: { length: number; resolve: (value: Buffer) => void }[] = [];

  constructor(ws: WebSocket) {
    ws.on('message', (data) => {
      this.buffer = Buffer.concat([this.buffer, Buffer.from(data as Buffer)]);
      this.flush();
    });
  }

  read(length: number): Promise<Buffer> {
    return new Promise((resolve) => {
      this.waiting.push({ length, resolve });
      this.flush();
    });
  }

  private flush(): void {
    for (;;) {
      const first = this.waiting[0];
      if (!first || this.buffer.length < first.length) return;
      const value = this.buffer.subarray(0, first.length);
      this.buffer = this.buffer.subarray(first.length);
      this.waiting.shift();
      first.resolve(value);
    }
  }
}

const send = (ws: WebSocket, bytes: Buffer): void => ws.send(bytes);

/** VNC authentication, using the DES implementation noVNC itself ships. */
async function rfbAuth(ws: WebSocket, bytes: Bytes, password: string): Promise<void> {
  const version = await bytes.read(12);
  expect(version.toString()).toBe('RFB 003.008\n');
  send(ws, Buffer.from('RFB 003.008\n'));

  const count = (await bytes.read(1))[0]!;
  const types = await bytes.read(count);
  expect([...types]).toContain(2);
  send(ws, Buffer.from([2]));

  const challenge = await bytes.read(16);
  const require = createRequire(import.meta.url);
  const desPath = path.join(path.dirname(require.resolve('@novnc/novnc')), 'crypto/des.js');
  const { DESECBCipher } = (await import(pathToFileURL(desPath).href)) as {
    DESECBCipher: {
      importKey: (
        key: number[],
        algorithm: { name: string },
        extractable: boolean,
        usages: string[],
      ) => { encrypt(algorithm: { name: string }, plaintext: Uint8Array): Uint8Array };
    };
  };
  const key = [...password].map((ch) => ch.charCodeAt(0));
  const cipher = DESECBCipher.importKey(key, { name: 'DES-ECB' }, false, ['encrypt']);
  send(ws, Buffer.from(cipher.encrypt({ name: 'DES-ECB' }, new Uint8Array(challenge))));

  const security = await bytes.read(4);
  expect(security.readUInt32BE(0)).toBe(0);
  send(ws, Buffer.from([1])); // shared

  const serverInit = await bytes.read(24);
  const nameLength = serverInit.readUInt32BE(20);
  await bytes.read(nameLength);
}

const pointer = async (): Promise<{ x: number; y: number }> => {
  let out = '';
  for await (const event of exec.run({
    program: 'xdotool',
    args: ['getmouselocation'],
    cwd: '/workspace',
    timeoutMs: 10_000,
    env: { DISPLAY: ':0' },
  })) {
    if (event.type === 'stdout') out += event.text;
  }
  const match = /x:(\d+)\s+y:(\d+)/.exec(out);
  if (!match) throw new Error(`xdotool said: ${out}`);
  return { x: Number(match[1]), y: Number(match[2]) };
};

/** Closes one window by id, so a stale-ref test does not depend on where the keyboard focus is. */
const closeWindow = async (id: string): Promise<void> => {
  for await (const event of exec.run({
    program: 'wmctrl',
    args: ['-ic', id],
    cwd: '/workspace',
    timeoutMs: 10_000,
    env: { DISPLAY: ':0' },
  })) {
    if (event.type === 'exit' && event.code !== 0) {
      throw new Error(`wmctrl could not close ${id}`);
    }
  }
};

beforeAll(async () => {
  if (!available) return;
  if (!imageExists(SANDBOX_IMAGE)) {
    // Always rebuild the base when the desktop image has to be built: reusing an older
    // shitsuji/sandbox tag is how the S56 run got a desktop image with a pre-S54 sandboxd (#149).
    docker(['build', '-f', 'docker/sandbox/Dockerfile', '-t', 'shitsuji/sandbox', '.']);
    docker(['build', '-f', 'docker/sandbox-desktop/Dockerfile', '-t', SANDBOX_IMAGE, '.']);
  }

  docker(['network', 'create', ...testLabelFlags(), '--internal', network]);
  docker(['network', 'create', ...testLabelFlags(), ctl]);
  for (const volume of [workspaceVolume, handoffVolume, homeVolume]) {
    docker(['volume', 'create', ...testLabelFlags(), volume]);
  }
  controlPort = await freePort();
  viewerPort = await freePort();
  fullViewerPort = await freePort();

  docker([
    'run',
    '-d',
    '--name',
    sandbox,
    ...testLabelFlags(),
    '--memory',
    '3g',
    '--memory-swap',
    '3g',
    '--init',
    '--pids-limit',
    '512',
    '--shm-size',
    '1g',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'CHOWN',
    '--cap-add',
    'FOWNER',
    '--cap-add',
    'SETUID',
    '--cap-add',
    'SETGID',
    '--cap-add',
    'SETPCAP',
    '--cap-add',
    'KILL',
    '--security-opt',
    'no-new-privileges',
    '--network',
    network,
    '--network-alias',
    'sandbox',
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/run/sandbox',
    '-v',
    `${workspaceVolume}:/workspace`,
    '--mount',
    `source=${handoffVolume},target=/handoff,readonly`,
    '-v',
    `${homeVolume}:/home/agent`,
    '-e',
    `SANDBOX_TOKEN=${token}`,
    SANDBOX_IMAGE,
  ]);

  docker([
    'run',
    '-d',
    '--name',
    gateway,
    ...testLabelFlags(),
    '--memory',
    '256m',
    '--memory-swap',
    '256m',
    '--network',
    ctl,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp',
    '-e',
    'SANDBOX_GATEWAY_PORT=4555',
    '-e',
    'SANDBOX_GATEWAY_TARGET=sandbox:4555',
    '-e',
    'SANDBOX_GATEWAY_VIEWER_PORT=6081',
    '-e',
    'SANDBOX_GATEWAY_VIEWER_TARGET=sandbox:6081',
    '-e',
    'SANDBOX_GATEWAY_FULL_VIEWER_PORT=6080',
    '-e',
    'SANDBOX_GATEWAY_FULL_VIEWER_TARGET=sandbox:6080',
    '-p',
    `127.0.0.1:${controlPort}:4555`,
    '-p',
    `127.0.0.1:${viewerPort}:6081`,
    '-p',
    `127.0.0.1:${fullViewerPort}:6080`,
    '--entrypoint',
    'node',
    SANDBOX_IMAGE,
    '/app/dist/gateway-main.js',
  ]);
  docker(['network', 'connect', network, gateway]);

  await waitFor(
    async () =>
      (await fetch(`http://127.0.0.1:${controlPort}/health`).catch(() => undefined))?.ok === true,
    'the desktop sandbox',
  );

  driver = new ShitsujiSandboxDriver({
    baseUrl: `http://127.0.0.1:${controlPort}`,
    token,
    log: new MemoryLogger(),
  });
  const opened = await driver.open({ ownerId: OWNER });
  exec = opened.exec!;
  files = opened.files!;
  desktop = opened.desktop!;
  viewOnlyPassword = (await driver.viewerCredentials()).viewOnlyPassword;
  fullControlPassword = (await driver.fullViewerCredentials()).fullControlPassword;

  api = await startApiServer(
    {
      agent: {},
      repos: {},
      events: {},
      clock: { now: () => new Date(now) },
      log: new MemoryLogger(),
      ownerId: OWNER,
      soul: {},
      pairing: {},
      approvals: {},
      verifyKey: (key: string | undefined) => key === KEY,
      viewer: {
        credentials: () => driver.viewerCredentials(),
        stream: {
          viewOnly: { host: '127.0.0.1', port: Number(viewerPort) },
          full: { host: '127.0.0.1', port: Number(fullViewerPort) },
        },
        control: viewerControl,
        cookieSecure: false,
      },
    } as unknown as Omit<ApiDeps, 'webSocket'>,
    { listen: '127.0.0.1', port: 0 },
  );
}, 300_000);

afterAll(async () => {
  if (!available) return;
  await api?.close();
  clean(['rm', '-f', sandbox, gateway]);
  clean(['network', 'rm', network, ctl]);
  for (const volume of [workspaceVolume, handoffVolume, homeVolume]) {
    clean(['volume', 'rm', volume]);
  }
});

describe('desktop viewer (S51)', () => {
  it.runIf(available)('refuses the page, credentials and stream before sign-in', async () => {
    expect((await fetch(`${api.url}/desktop`)).status).toBe(401);
    expect((await fetch(`${api.url}/desktop/credentials`)).status).toBe(401);
    await expect(upgradeStatus()).resolves.toBe(401);
  });

  it.runIf(available)(
    'exchanges the key for a cookie and serves the real view-only password',
    async () => {
      const cookie = await signIn();
      const page = await fetch(`${api.url}/desktop`, { headers: { cookie } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('/desktop/viewer.js');

      const credentials = await fetch(`${api.url}/desktop/credentials`, { headers: { cookie } });
      expect(credentials.status).toBe(200);
      const body = (await credentials.json()) as {
        viewOnlyPassword: string;
        mode: string;
        fullControlPassword?: string;
      };
      expect(body.viewOnlyPassword).toBe(viewOnlyPassword);
      expect(body.mode).toBe('agent');
      expect(body.fullControlPassword).toBeUndefined();

      const passwordFile = JSON.parse(
        docker(['exec', '-u', '1001:1000', sandbox, 'cat', '/run/sandbox/vnc-passwords.json']),
      ) as { viewOnly: string; full: string };
      expect(body.viewOnlyPassword).toBe(passwordFile.viewOnly);
      expect(body.viewOnlyPassword).not.toBe(passwordFile.full);
    },
  );

  it.runIf(available)('accepts the web session on the Computer tab routes (S67)', async () => {
    const signInWeb = await fetch(`${api.url}/api/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: api.url },
      body: JSON.stringify({ key: KEY }),
    });
    expect(signInWeb.status).toBe(200);
    const cookie = signInWeb.headers.getSetCookie()[0]!.split(';')[0]!;

    const page = await fetch(`${api.url}/desktop`, { headers: { cookie }, redirect: 'manual' });
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/computer');

    const status = await fetch(`${api.url}/desktop/status`, { headers: { cookie } });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ mode: 'agent' });
  });

  it.runIf(available)(
    'takes control, relays full input and closes every full stream on Give back (S55)',
    async () => {
      now = Date.parse('2026-01-01T00:00:00.000Z');
      const cookie = await signIn();
      const before = await pointer();
      await expect(upgradeStatus(cookie, 'full')).resolves.toBe(403);

      const take = await fetch(`${api.url}/desktop/take`, {
        method: 'POST',
        headers: { cookie, origin: api.url },
      });
      expect(take.status).toBe(200);
      expect(await take.json()).toMatchObject({ mode: 'owner' });

      const credentials = await fetch(`${api.url}/desktop/credentials`, {
        headers: { cookie },
      });
      const body = (await credentials.json()) as {
        mode: string;
        fullControlPassword?: string;
      };
      expect(body.mode).toBe('owner');
      expect(body.fullControlPassword).toBe(fullControlPassword);

      const { ws, bytes } = await openStream(cookie, 'full');
      await rfbAuth(ws, bytes, fullControlPassword);
      const target = { x: (before.x + 40) % 1400, y: (before.y + 30) % 860 };
      const event = Buffer.alloc(6);
      event[0] = 5;
      event[1] = 0;
      event.writeUInt16BE(target.x, 2);
      event.writeUInt16BE(target.y, 4);
      send(ws, event);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await pointer()).toEqual(target);

      const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
      const give = await fetch(`${api.url}/desktop/give-back`, {
        method: 'POST',
        headers: { cookie, origin: api.url },
      });
      expect(give.status).toBe(200);
      expect(await give.json()).toMatchObject({ mode: 'agent' });
      expect(await closed).toBe(1000);

      await expect(upgradeStatus(cookie, 'full')).resolves.toBe(403);
      const after = await fetch(`${api.url}/desktop/credentials`, { headers: { cookie } });
      const afterBody = (await after.json()) as {
        mode: string;
        fullControlPassword?: string;
      };
      expect(afterBody.mode).toBe('agent');
      expect(afterBody.fullControlPassword).toBeUndefined();
    },
    60_000,
  );

  it.runIf(available)('refuses an expired cookie', async () => {
    const cookie = await signIn();
    now += 60 * 60 * 1000 + 1;
    expect((await fetch(`${api.url}/desktop`, { headers: { cookie } })).status).toBe(401);
    await expect(upgradeStatus(cookie)).resolves.toBe(401);
  });

  it.runIf(available)('relays the RFB banner from the view-only websockify stream', async () => {
    now = Date.parse('2026-01-01T00:00:00.000Z');
    const cookie = await signIn();
    const { ws, bytes } = await openStream(cookie);
    const banner = await bytes.read(12);
    expect(banner.toString()).toBe('RFB 003.008\n');
    ws.close();
  });

  it.runIf(available)('ignores pointer input on the view-only stream', async () => {
    now = Date.parse('2026-01-01T00:00:00.000Z');
    const cookie = await signIn();
    const before = await pointer();
    const { ws, bytes } = await openStream(cookie);
    await rfbAuth(ws, bytes, viewOnlyPassword);

    const target = { x: (before.x + 72) % 1400, y: (before.y + 48) % 860 };
    const event = Buffer.alloc(6);
    event[0] = 5;
    event[1] = 0;
    event.writeUInt16BE(target.x, 2);
    event.writeUInt16BE(target.y, 4);
    send(ws, event);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = await pointer();
    expect(after).toEqual(before);
    ws.close();
  });
});

describe('desktop computer use (S53)', () => {
  it.runIf(available)(
    'launches Thunar, clicks, types a path and sees it in OCR',
    async () => {
      const folder = 's53-folder';
      await files.mkdir(await files.resolve(folder));
      const signal = AbortSignal.timeout(60_000);

      await desktop.act({ kind: 'launch_app', app: 'thunar' }, signal);
      let thunar: { x: number; y: number } | undefined;
      await waitFor(async () => {
        const windows = await desktop.windows(signal);
        const found = windows.find((window) => /thunar|file manager/i.test(window.title));
        if (found) {
          thunar = { x: found.x, y: found.y };
          return true;
        }
        return false;
      }, 'the Thunar window');

      await desktop.act({ kind: 'click', x: thunar!.x + 80, y: thunar!.y + 20 }, signal);
      await desktop.act({ kind: 'key', key: 'ctrl+l' }, signal);
      await desktop.act({ kind: 'type', text: `/workspace/${folder}` }, signal);
      await desktop.act({ kind: 'key', key: 'Return' }, signal);

      await waitFor(async () => {
        const windows = await desktop.windows(signal);
        return windows.some((window) => window.title.toLowerCase().includes(folder));
      }, 'the Thunar title to show the folder');

      const shot = await desktop.screenshot({}, signal);
      expect(shot.mediaType).toBe('image/png');
      expect(shot.data.length).toBeGreaterThan(0);
      const full = await desktop.screenshot({ scale: 1 }, signal);
      expect(full).toMatchObject({
        width: shot.originalWidth,
        height: shot.originalHeight,
        scale: 1,
      });
      expect(full.data.length).toBeGreaterThan(0);
      const ocr = await desktop.ocr({}, signal);
      expect(ocr.text.toLowerCase()).toContain(folder);
    },
    60_000,
  );
});

describe('desktop accessibility (S54)', () => {
  it.runIf(available)(
    'reads named elements from Thunar, the terminal and Chromium',
    async () => {
      expect(desktop.accessibility).toBe(true);
      const signal = AbortSignal.timeout(60_000);
      const windows = [
        { app: 'thunar', window: /thunar|file manager/i },
        { app: 'xfce4-terminal', window: /terminal|xfce4|@/i },
        { app: 'chromium', window: /chrom|new tab/i },
      ] as const;
      for (const item of windows) {
        await desktop.act({ kind: 'launch_app', app: item.app }, signal);
        await waitFor(async () => {
          const list = await desktop.windows(signal);
          return list.some((window) => item.window.test(window.title));
        }, `the ${item.app} window`);

        let tree: DesktopA11yTree | undefined;
        await waitFor(async () => {
          try {
            tree = await desktop.inspect(
              { window: item.app === 'xfce4-terminal' ? 'terminal' : item.app, depth: 8 },
              signal,
            );
          } catch {
            return false;
          }
          return tree.nodes.some((node) => node.depth > 0 && Boolean(node.name));
        }, `a named ${item.app} tree`);
        expect(tree!.snapshot).toMatch(/^s\d+$/);
        expect(tree!.nodes.length).toBeGreaterThan(0);
        expect(tree!.nodes.every((node) => /^e\d+$/.test(node.ref))).toBe(true);
        expect(tree!.nodes.some((node) => node.depth > 0 && Boolean(node.name))).toBe(true);
      }
    },
    240_000,
  );

  it.runIf(available)(
    'refuses a ref from a stale snapshot',
    async () => {
      const signal = AbortSignal.timeout(30_000);
      await desktop.act({ kind: 'launch_app', app: 'thunar' }, signal);
      await waitFor(async () => {
        const list = await desktop.windows(signal);
        return list.some((window) => /thunar|file manager/i.test(window.title));
      }, 'the Thunar window');
      const tree = await desktop.inspect({ window: 'thunar', depth: 6 }, signal);
      await expect(
        desktop.actOnElement({ snapshot: tree.snapshot, ref: 'e9999', action: 'click' }, signal),
      ).rejects.toThrow(/stale/);
    },
    90_000,
  );

  it.runIf(available)(
    'sets text, clicks a menu and refuses the old snapshot after the window changed',
    async () => {
      const signal = AbortSignal.timeout(60_000);
      await desktop.act({ kind: 'launch_app', app: 'thunar' }, signal);
      await waitFor(async () => {
        const list = await desktop.windows(signal);
        return list.some((window) => /thunar|file manager/i.test(window.title));
      }, 'the Thunar window');

      // set_text replaces the location field; Return navigates. A snapshot can go stale while
      // Thunar is still settling, so a real caller retries with a fresh one.
      await retryOnStale(async () => {
        const before = await desktop.inspect({ window: 'thunar', depth: 8 }, signal);
        const field = before.nodes.find(
          (node) => node.role === 'text' && node.states.includes('editable'),
        );
        if (!field) throw new Error('Thunar has no editable location field');
        await desktop.actOnElement(
          { snapshot: before.snapshot, ref: field.ref, action: 'set_text', text: '/workspace' },
          signal,
        );
      });
      await desktop.act({ kind: 'key', key: 'Return' }, signal);

      let navigated: DesktopA11yTree | undefined;
      await waitFor(async () => {
        try {
          navigated = await desktop.inspect({ window: 'thunar', depth: 8 }, signal);
        } catch {
          return false;
        }
        return navigated.nodes.some((node) => node.value?.includes('/workspace'));
      }, 'the location field to show /workspace');

      const clicked = await retryOnStale(async () => {
        const tree = await desktop.inspect({ window: 'thunar', depth: 8 }, signal);
        const menu = tree.nodes.find((node) => node.role === 'menu' && node.name === 'File');
        if (!menu) throw new Error('Thunar has no File menu');
        await desktop.actOnElement(
          { snapshot: tree.snapshot, ref: menu.ref, action: 'click' },
          signal,
        );
        return { tree, menu };
      });
      await desktop.act({ kind: 'key', key: 'Escape' }, signal);

      const thunarWindow = (await desktop.windows(signal)).find((window) =>
        /thunar|file manager/i.test(window.title),
      );
      expect(thunarWindow).toBeDefined();
      await closeWindow(thunarWindow!.id);
      await waitFor(
        async () => {
          const list = await desktop.windows(signal);
          return !list.some((window) => window.id === thunarWindow!.id);
        },
        'the Thunar window to close',
        10_000,
      );

      // The window that held this snapshot is gone; its refs must be refused, not clicked blindly.
      await expect(
        desktop.actOnElement(
          { snapshot: clicked.tree.snapshot, ref: clicked.menu.ref, action: 'click' },
          signal,
        ),
      ).rejects.toThrow(/stale/);
    },
    90_000,
  );
});

describe('desktop Calc end to end (S56)', () => {
  it.runIf(available)(
    'opens Calc, types numbers, saves /workspace/calc.csv and reads it back with workspace.exec',
    async () => {
      const signal = AbortSignal.timeout(240_000);
      /** The last tree any read returned; a timeout reports its tail (#170). */
      let lastTree: DesktopA11yTree | undefined;

      /**
       * What was on the desktop when a wait gave up: the window list and the tail of the last
       * accessibility output, plus whatever the caller adds (the workspace listing, a read file).
       * It runs only on failure, so a passing run makes no extra calls and prints nothing.
       */
      const evidence = async (...extra: string[]): Promise<string> => {
        const windows = await desktop
          .windows(signal)
          .then(describeWindows)
          .catch(
            (error: Error) => `Windows at the timeout: could not list them (${error.message}).`,
          );
        return [windows, describeTreeTail(lastTree), ...extra].join('\n\n');
      };

      const findOne = async (
        scope: string | { app: string },
        query: { name?: string; role?: string; exact?: boolean },
        match: (node: DesktopA11yTreeNode) => boolean,
        timeoutMs = 30_000,
      ) => {
        let found: { tree: DesktopA11yTree; ref: string; window?: string } | undefined;
        await waitFor(
          async () => {
            try {
              const tree = await desktop.find(
                {
                  ...(typeof scope === 'string' ? { window: scope } : { app: scope.app }),
                  ...(query.name && { name: query.name }),
                  ...(query.role && { role: query.role }),
                  ...(query.exact !== undefined && { exact: query.exact }),
                },
                signal,
              );
              lastTree = tree;
              const node = tree.nodes.find(match);
              if (node)
                found = { tree, ref: node.ref, ...(node.window && { window: node.window }) };
              return Boolean(node);
            } catch {
              return false;
            }
          },
          `${query.name ?? query.role ?? 'the element'}`,
          timeoutMs,
          evidence,
        );
        return found!;
      };

      /** Presses a desktop button and fails when the app says nothing was pressed. */
      const press = async (target: { tree: DesktopA11yTree; ref: string }, what: string) => {
        const result = await desktop.actOnElement(
          { snapshot: target.tree.snapshot, ref: target.ref, action: 'press|click' },
          signal,
        );
        expect(result.ran, `${what} reported no press`).toMatch(/press|click/i);
        return result;
      };

      await desktop.act({ kind: 'launch_app', app: 'libreoffice' }, signal);
      await waitFor(
        async () => {
          const list = await desktop.windows(signal);
          return list.some((window) => /libreoffice/i.test(window.title));
        },
        'the LibreOffice window',
        90_000,
        evidence,
      );

      const calc = await findOne(
        'LibreOffice',
        { name: 'Calc Spreadsheet' },
        (node) => node.name === 'Calc Spreadsheet',
      );
      await desktop.actOnElement(
        { snapshot: calc.tree.snapshot, ref: calc.ref, action: 'click' },
        signal,
      );
      await waitFor(
        async () => {
          const list = await desktop.windows(signal);
          return list.some((window) => /LibreOffice Calc/i.test(window.title));
        },
        'the Calc window',
        90_000,
        evidence,
      );

      // The Tip of the Day dialog appears once; close it if it is there.
      const closeTip = async (timeoutMs: number): Promise<boolean> => {
        try {
          const tip = await findOne('Tip', { name: 'OK' }, (node) => node.name === 'OK', timeoutMs);
          await desktop.actOnElement(
            { snapshot: tip.tree.snapshot, ref: tip.ref, action: 'click' },
            signal,
          );
          return true;
        } catch {
          return false; // A later run may not show it.
        }
      };
      await closeTip(30_000);

      /** True once the cell reads back `value`. */
      const cellShows = async (cell: string, value: string): Promise<boolean> => {
        try {
          const tree = await desktop.find({ window: 'Calc', name: cell }, signal);
          lastTree = tree;
          return tree.nodes.some((node) => node.name === cell && node.value === value);
        } catch {
          return false;
        }
      };

      for (const [cell, value] of [
        ['A1', '42'],
        ['B1', '7'],
      ] as const) {
        // Typing can be lost when the Tip of the Day dialog opens after the check above and takes
        // the keys: CI saved ",7,éçü" with A1 empty (#170). Read each cell back, and on a miss
        // close the dialog if it is there and type the value again.
        for (let attempt = 1; ; attempt++) {
          // The frame re-lays out after the Tip dialog closes, so a cell ref can go stale between
          // the find and the click; take the cell again rather than fail (#170).
          await retryOnStale(async () => {
            const target = await findOne('Calc', { name: cell }, (node) => node.name === cell);
            await desktop.actOnElement(
              { snapshot: target.tree.snapshot, ref: target.ref, action: 'click' },
              signal,
            );
          });
          await desktop.act({ kind: 'type', text: value }, signal);
          await desktop.act({ kind: 'key', key: 'Return' }, signal);
          try {
            await waitFor(() => cellShows(cell, value), `${value} in ${cell}`, 10_000, evidence);
            break;
          } catch (error) {
            if (attempt >= 3) throw error;
            await closeTip(2_000);
          }
        }
      }

      // Accented text cannot go through xdotool; it is pasted, and the clipboard must come back.
      const clipboard = await desktop.readClipboard(signal);
      await desktop.writeClipboard('keep me', signal);
      await retryOnStale(async () => {
        const accented = await findOne('Calc', { name: 'C1' }, (node) => node.name === 'C1');
        await desktop.actOnElement(
          { snapshot: accented.tree.snapshot, ref: accented.ref, action: 'click' },
          signal,
        );
      });
      await desktop.act({ kind: 'type', text: 'éçü' }, signal);
      await desktop.act({ kind: 'key', key: 'Return' }, signal);
      await waitFor(
        async () => {
          try {
            const tree = await desktop.find({ window: 'Calc', name: 'C1' }, signal);
            lastTree = tree;
            return tree.nodes.some((node) => node.name === 'C1' && node.value === 'éçü');
          } catch {
            return false;
          }
        },
        'the accented value in C1',
        30_000,
        evidence,
      );
      expect(await desktop.readClipboard(signal)).toBe('keep me');
      await desktop.writeClipboard(clipboard, signal);

      await desktop.act({ kind: 'key', key: 'ctrl+s' }, signal);

      // Wait for the file chooser's Name entry, not a guessed window title. The entry belongs to
      // a modal dialog; requiring that keeps a text node in the Calc frame out of the match, and
      // waiting for the entry itself is the point where the chooser is ready to take a name.
      const nameField = await findOne(
        { app: 'soffice' },
        { role: 'text' },
        (node) =>
          (node.value === 'Untitled 1' || node.value === 'Untitled 1.csv') &&
          Boolean(node.window) &&
          !/LibreOffice Calc/i.test(node.window ?? ''),
        90_000,
      );
      const saveWindow = nameField.window!;

      // The no-window default and the app name must both pick the modal dialog, not the Calc
      // frame or xfwm4's unnamed window (#151).
      const active = await desktop.inspect({}, signal);
      lastTree = active;
      expect(active.window).toMatch(/Save|Confirm File Format/i);
      const byApp = await desktop.inspect({ window: 'soffice' }, signal);
      lastTree = byApp;
      expect(byApp.window).not.toMatch(/LibreOffice Calc/i);
      expect(byApp.window).toMatch(/Save|Confirm File Format/i);

      // Save only once the dialog shows the path. A name written before the chooser has settled
      // can be replaced by its default, and then Save writes "Untitled 1.csv" in the chooser's
      // folder: every dialog still works, and only the final file wait notices (#170).
      const wantedName = '/workspace/calc.csv';
      const showsName = (node: DesktopA11yTreeNode): boolean =>
        // GTK may split a full path into its folder and name as it accepts it.
        node.value === wantedName || node.value === 'calc.csv';
      const nameEntry = (node: DesktopA11yTreeNode): boolean =>
        node.value === 'Untitled 1' || node.value === 'Untitled 1.csv' || showsName(node);
      let named = nameField;
      for (let attempt = 1; ; attempt++) {
        try {
          await desktop.actOnElement(
            { snapshot: named.tree.snapshot, ref: named.ref, action: 'set_text', text: wantedName },
            signal,
          );
        } catch (error) {
          // The chooser repopulates while it settles, so a ref from before that is stale, not
          // wrong; take the entry again and retry (#170).
          if (attempt >= 3 || !/stale/.test((error as Error).message)) throw error;
          named = await findOne(saveWindow, { role: 'text' }, nameEntry);
          continue;
        }
        try {
          named = await findOne(saveWindow, { role: 'text' }, showsName, 10_000);
          break;
        } catch (error) {
          if (attempt >= 3) throw error;
          // The entry went back to its default (or the snapshot went stale); take it again.
          named = await findOne(saveWindow, { role: 'text' }, nameEntry);
        }
      }

      // The button belongs to this dialog: an app-wide search can reach the Calc toolbar's Save
      // first (#170). The dialog can change between the find and the press, so retry a stale ref.
      // The Save is the one press whose confirmation matters most: it must not be a focus-only
      // no-op that leaves the chooser open with the right name.
      const saveResult = await retryOnStale(async () => {
        const saveButton = await findOne(
          saveWindow,
          { role: 'push button' },
          (node) => node.name === 'Save',
        );
        return press(saveButton, 'the Save dialog Save');
      });
      expect(saveResult.confirmed, 'the Save dialog Save was not confirmed').not.toBe(false);

      // The Keep-format alert: its AT-SPI name is "Question", its WM title "Confirm File
      // Format". Wait for the button that matters, not either title, and retry a stale ref.
      await retryOnStale(async () => {
        const csvButton = await findOne(
          { app: 'soffice' },
          { name: 'Use Text CSV' },
          (node) => node.name === 'Use Text CSV Format',
          60_000,
        );
        await press(csvButton, 'Use Text CSV Format');
      });

      // Press OK in the export options dialog, never a node in the Calc frame: an app-wide find
      // is flat, and pressing the wrong window's OK would leave the export open while every
      // call reports success (#170).
      const isExportOk = (node: DesktopA11yTreeNode): boolean =>
        node.name === 'OK' && Boolean(node.window) && !/LibreOffice Calc/i.test(node.window ?? '');
      await retryOnStale(async () => {
        const exportOk = await findOne({ app: 'soffice' }, { name: 'OK' }, isExportOk, 60_000);
        await press(exportOk, 'the export options OK');
      });

      // The file is a local write that starts when OK returns; 30 s is already generous, and it
      // fails fast with the evidence instead of hiding a broken save behind a longer wait.
      let content = '';
      await waitFor(
        async () => {
          content = '';
          for await (const event of exec.run({
            program: 'cat',
            args: ['calc.csv'],
            cwd: '/workspace',
            timeoutMs: 10_000,
          })) {
            if (event.type === 'stdout') content += event.text;
          }
          return content.includes('42') && content.includes('7');
        },
        'the saved calc.csv',
        30_000,
        async () => {
          let listing = '';
          try {
            for await (const event of exec.run({
              program: 'ls',
              args: ['-la', '/workspace'],
              cwd: '/workspace',
              timeoutMs: 10_000,
            })) {
              if (event.type === 'stdout') listing += event.text;
            }
          } catch (error) {
            listing = `(ls failed: ${(error as Error).message})`;
          }
          return evidence(
            content
              ? `The last calc.csv read was:\n${JSON.stringify(content.slice(0, 500))}`
              : 'calc.csv could not be read.',
            `The workspace folder held:\n${listing || '(nothing)'}`,
          );
        },
      );
      expect(content).toMatch(/42.*7|7.*42/s);
    },
    300_000,
  );
});

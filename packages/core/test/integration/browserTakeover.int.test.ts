import { execFileSync, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryLogger } from '../../src/adapters/logging/loggers.js';
import { ShitsujiSandboxDriver } from '../../src/adapters/sandbox/shitsuji/ShitsujiSandboxDriver.js';
import {
  BrowserOwnerControlError,
  BrowserStepBarrier,
} from '../../src/application/browser/BrowserStepBarrier.js';
import { asId, type OwnerId, type SessionId } from '../../src/domain/model/ids.js';
import type { DesktopControlMode } from '../../src/ports/DesktopControl.js';
import type { Sandbox } from '../../src/ports/SandboxDriver.js';

/**
 * Browser takeover and profiles against the real desktop image (F09, S60). A fixture site sets a
 * cookie while the owner has the browser, an agent batch stops at the step after the takeover, and a
 * new session with the same named profile still has the cookie after the container is restarted.
 * Without Docker the suite is skipped, so `pnpm check` stays offline.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SANDBOX_IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'shitsuji/sandbox-desktop:integration';
const OWNER = asId<OwnerId>('owner');
const token = 'browser-takeover-test-token';
const FIXTURE_PORT = 8765;
const docker = (args: string[]): string =>
  execFileSync('docker', args, { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' });
const imageExists = (image: string): boolean =>
  spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0;
const available = spawnSync('docker', ['info'], { stdio: 'ignore', timeout: 20_000 }).status === 0;

const run = async (sandbox: Sandbox, argv: string[]): Promise<{ code: number; output: string }> => {
  let output = '';
  let code = -1;
  for await (const event of sandbox.exec!.run({
    program: argv[0]!,
    args: argv.slice(1),
    cwd: '/workspace',
    timeoutMs: 10_000,
    env: {},
  })) {
    if (event.type === 'stdout' || event.type === 'stderr') output += event.text;
    if (event.type === 'exit') code = event.code ?? -1;
  }
  return { code, output };
};

const freePort = async (): Promise<number> => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
};

const waitFor = async (
  check: () => Promise<boolean>,
  what: string,
  timeoutMs = 120_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${what} did not become ready`);
};

const FIXTURE: Record<string, string> = {
  'set-cookie.html':
    '<!doctype html><title>set</title><script>' +
    'document.cookie = "s60=yes; path=/; max-age=3600"; document.title = "cookie-set";' +
    '</script>',
  'whoami.html':
    '<!doctype html><title>pending</title><script>' +
    'document.title = "cookie:" + document.cookie;' +
    '</script>',
};

const writeFixture = async (sandbox: Sandbox): Promise<void> => {
  const files = sandbox.files!;
  await files.mkdir(await files.resolve('s60-fixture'));
  for (const [name, html] of Object.entries(FIXTURE)) {
    await files.write(await files.resolve(`s60-fixture/${name}`), html, { append: false });
  }
};

const serveFixture = async (sandbox: Sandbox): Promise<void> => {
  await run(sandbox, [
    'sh',
    '-c',
    `cd /workspace/s60-fixture && nohup python3 -m http.server ${FIXTURE_PORT} --bind 127.0.0.1 ` +
      '>/tmp/s60-http.log 2>&1 &',
  ]);
  await waitFor(
    async () =>
      (
        await run(sandbox, [
          'sh',
          '-c',
          `curl -fsS --max-time 2 http://127.0.0.1:${FIXTURE_PORT}/whoami.html >/dev/null`,
        ])
      ).code === 0,
    'the fixture site',
    30_000,
  );
};

if (!available) {
  describe.skip('browser takeover and profiles (F09, S60)', () => {
    it('needs Docker', () => undefined);
  });
} else {
  const suffix = `${process.pid}-${Date.now()}`;
  const container = `shitsuji-browser-takeover-${suffix}`;
  const network = `shitsuji-browser-takeover-net-${suffix}`;
  const volumes = {
    workspace: `shitsuji-browser-takeover-workspace-${suffix}`,
    handoff: `shitsuji-browser-takeover-handoff-${suffix}`,
    home: `shitsuji-browser-takeover-home-${suffix}`,
    profiles: `shitsuji-browser-takeover-profiles-${suffix}`,
  };

  let sandbox: Sandbox;
  let port: number;

  afterAll(() => {
    for (const args of [
      ['rm', '-f', container],
      ['network', 'rm', network],
      ...Object.values(volumes).map((volume) => ['volume', 'rm', volume]),
    ]) {
      spawnSync('docker', args, { stdio: 'ignore' });
    }
  });

  await (async () => {
    if (!imageExists(SANDBOX_IMAGE)) {
      // A stale base tag broke S56 (PR #164): always rebuild the base before the desktop layer.
      docker(['build', '-f', 'docker/sandbox/Dockerfile', '-t', 'shitsuji/sandbox', '.']);
      docker(['build', '-f', 'docker/sandbox-desktop/Dockerfile', '-t', SANDBOX_IMAGE, '.']);
    }
    docker(['network', 'create', network]);
    for (const volume of Object.values(volumes)) docker(['volume', 'create', volume]);
    port = await freePort();

    docker([
      'run',
      '-d',
      '--name',
      container,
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
      '--read-only',
      '--tmpfs',
      '/tmp',
      '--tmpfs',
      '/run/sandbox',
      '-v',
      `${volumes.workspace}:/workspace`,
      '--mount',
      `source=${volumes.handoff},target=/handoff,readonly`,
      '-v',
      `${volumes.home}:/home/agent`,
      '-v',
      `${volumes.profiles}:/data/browser-profiles`,
      '-p',
      `127.0.0.1:${port}:4555`,
      '-e',
      `SANDBOX_TOKEN=${token}`,
      SANDBOX_IMAGE,
    ]);

    const ready = async () =>
      (await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined))?.ok === true;
    await waitFor(ready, 'the desktop sandbox');
    const driver = new ShitsujiSandboxDriver({
      baseUrl: `http://127.0.0.1:${port}`,
      token,
      log: new MemoryLogger(),
    });
    sandbox = await driver.open({ ownerId: OWNER });
  })();

  describe('browser takeover and profiles (F09, S60)', () => {
    it(
      'sets a cookie in a takeover, stops the batch, and keeps the cookie across a restart',
      { timeout: 300_000 },
      async () => {
        await writeFixture(sandbox);
        await serveFixture(sandbox);
        const base = `http://127.0.0.1:${FIXTURE_PORT}`;
        const profile = 's60-sign-in';

        const before = await sandbox.browser!.open(asId<SessionId>('s60-before'), { profile });
        // The owner has the browser after browser.request_takeover: the fixture signs in for them.
        let mode: DesktopControlMode = 'owner';
        await before.navigate(`${base}/set-cookie.html`);
        expect((await before.navigate(`${base}/whoami.html`)).title).toContain('s60=yes');

        // A batch that was running before the takeover stops before its next step.
        mode = 'agent';
        const barrier = new BrowserStepBarrier(() => mode);
        const ran: string[] = [];
        for (const page of ['whoami.html', 'set-cookie.html']) {
          try {
            await barrier.step(() => before.navigate(`${base}/${page}`));
            ran.push(page);
          } catch (error) {
            expect(error).toBeInstanceOf(BrowserOwnerControlError);
            break;
          }
          mode = 'owner';
        }
        expect(ran).toEqual(['whoami.html']);
        await before.close();

        // A sandbox restart keeps the named profile's volume; a new session with it has the cookie.
        docker(['stop', container]);
        docker(['start', container]);
        await waitFor(
          async () =>
            (await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined))?.ok === true,
          'the restarted desktop sandbox',
        );
        const driver = new ShitsujiSandboxDriver({
          baseUrl: `http://127.0.0.1:${port}`,
          token,
          log: new MemoryLogger(),
        });
        sandbox = await driver.open({ ownerId: OWNER });
        await serveFixture(sandbox);

        const after = await sandbox.browser!.open(asId<SessionId>('s60-after'), { profile });
        const page = await after.navigate(`${base}/whoami.html`);
        expect(page.title).toContain('s60=yes');
        await after.close();
      },
    );
  });
}

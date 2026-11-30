import { execFileSync, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryLogger } from '../../src/adapters/logging/loggers.js';
import { ShitsujiSandboxDriver } from '../../src/adapters/sandbox/shitsuji/ShitsujiSandboxDriver.js';
import { browserTools } from '../../src/application/browser/BrowserTools.js';
import { asId, type OwnerId, type SessionId } from '../../src/domain/model/ids.js';
import type { Sandbox } from '../../src/ports/SandboxDriver.js';
import type { ToolContext } from '../../src/ports/Tool.js';

/**
 * The browser against the real desktop image (F09, S57): Playwright launches Chromium on the
 * display, opens one context per session, navigates a fixture page and captures it; a command as
 * uid 1000 can neither read the profile folder nor reach a CDP port. Without Docker the suite is
 * skipped, so `pnpm check` stays offline.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SANDBOX_IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'shitsuji/sandbox-desktop:integration';
const OWNER = asId<OwnerId>('owner');
const token = 'browser-test-token';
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

if (!available) {
  describe.skip('the browser in the desktop sandbox (F09, S57)', () => {
    it('needs Docker', () => undefined);
  });
} else {
  const suffix = `${process.pid}-${Date.now()}`;
  const container = `shitsuji-browser-${suffix}`;
  const network = `shitsuji-browser-net-${suffix}`;
  const volumes = {
    workspace: `shitsuji-browser-workspace-${suffix}`,
    handoff: `shitsuji-browser-handoff-${suffix}`,
    home: `shitsuji-browser-home-${suffix}`,
    profiles: `shitsuji-browser-profiles-${suffix}`,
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

    await waitFor(
      async () =>
        (await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined))?.ok === true,
      'the desktop sandbox',
    );
    const driver = new ShitsujiSandboxDriver({
      baseUrl: `http://127.0.0.1:${port}`,
      token,
      log: new MemoryLogger(),
    });
    sandbox = await driver.open({ ownerId: OWNER });
  })();

  describe('the browser in the desktop sandbox (F09, S57)', () => {
    it(
      'opens a context, navigates a fixture page and reads its title',
      { timeout: 120_000 },
      async () => {
        expect(sandbox.browser).toBeDefined();
        expect(sandbox.browser!.cdp).toBe(true);
        const session = await sandbox.browser!.open(asId<SessionId>('s57-test'), {
          profile: 's57-test',
        });
        const page = await session.navigate(
          'data:text/html,<title>Browser fixture</title><h1>Hello</h1>',
        );
        expect(page.title).toBe('Browser fixture');
        expect(page.url.startsWith('data:text/html')).toBe(true);
        expect(page.revision).toBe(1);
        await session.close();
      },
    );

    it(
      'captures the viewport with a stable frame hash, and closes the context',
      { timeout: 120_000 },
      async () => {
        const session = await sandbox.browser!.open(asId<SessionId>('s57-shot'));
        await session.navigate('data:text/html,<title>Shot</title><body>square</body>');
        const first = await session.screenshot();
        const second = await session.screenshot();
        expect(first.mediaType).toBe('image/png');
        expect(first.width).toBeLessThanOrEqual(1280);
        expect(first.originalWidth).toBe(1920);
        expect(first.frameHash).toMatch(/^[a-f0-9]{64}$/);
        // The same page twice is the same frame; S58 drops the duplicate before it costs tokens.
        expect(second.frameHash).toBe(first.frameHash);
        await session.close();
        await expect(session.navigate('data:text/html,<title>Again</title>')).rejects.toThrow(
          /No browser session/,
        );
      },
    );

    it(
      'keeps the profile out of a command’s reach and exposes no CDP port',
      { timeout: 120_000 },
      async () => {
        const opened = await sandbox.browser!.open(asId<SessionId>('s57-profile'), {
          profile: 's57-profile',
        });
        await opened.navigate('data:text/html,<title>Profiles</title>');

        const listProfiles = await run(sandbox, ['ls', '/data/browser-profiles']);
        expect(listProfiles.code).not.toBe(0);
        const readProfile = await run(sandbox, ['ls', '/data/browser-profiles/s57-profile']);
        expect(readProfile.code).not.toBe(0);

        const cdp = await run(sandbox, [
          'curl',
          '-sS',
          '--max-time',
          '2',
          'http://127.0.0.1:9222/json/version',
        ]);
        expect(cdp.code).not.toBe(0);

        const downloads = await run(sandbox, ['ls', '/workspace/downloads']);
        expect(downloads.code).toBe(0);
        await opened.close();
      },
    );

    it(
      'drops every capability and sets no-new-privs on Chromium',
      { timeout: 120_000 },
      async () => {
        const opened = await sandbox.browser!.open(asId<SessionId>('s57-caps'));
        await opened.navigate('data:text/html,<title>Caps</title>');

        const found = await run(sandbox, [
          'sh',
          '-c',
          'for p in /proc/[0-9]*; do if grep -qi chrom "$p/comm" 2>/dev/null; then ' +
            'echo PID:$p; grep -E "^(CapEff|CapPrm|CapAmb|CapBnd|NoNewPrivs):" "$p/status"; fi; done',
        ]);
        expect(found.code).toBe(0);
        const caps = [...found.output.matchAll(/^Cap\w+:\s*([0-9a-f]+)$/gm)].map(
          (match) => match[1]!,
        );
        expect(caps.length).toBeGreaterThan(0);
        for (const value of caps) expect(Number.parseInt(value, 16)).toBe(0);
        expect(found.output).toMatch(/^NoNewPrivs:\s*1$/m);
        await opened.close();
      },
    );

    it(
      'reads a fixture page: title, snapshot budget, paging and text without a tree',
      { timeout: 120_000 },
      async () => {
        const session = await sandbox.browser!.open(asId<SessionId>('s58-read'));
        // A generated fixture keeps the data: URL short while the page is far past the snapshot
        // budget, so paging is exercised on the real accessibility tree.
        const fixture =
          '<title>Reading fixture</title><main id="m"><h1>Library</h1>' +
          '<a href="#search">Search the catalogue</a></main><script>' +
          "const m = document.getElementById('m');" +
          'for (let i = 0; i < 2500; i++) {' +
          "  const p = document.createElement('p');" +
          "  p.textContent = 'Paragraph ' + i + ': the library opens at nine.';" +
          '  m.append(p);' +
          '}' +
          '</script>';
        const page = await session.navigate(`data:text/html,${fixture}`);
        expect(page.title).toBe('Reading fixture');

        const first = await session.snapshot();
        expect(first.title).toBe('Reading fixture');
        expect(first.snapshot).toMatch(/^s\d+$/);
        expect(first.lines.join('\n')).toContain('@e');
        expect(first.total).toBeGreaterThan(first.lines.length);
        expect(first.truncated).toBe(true);
        expect(first.nextOffset).toBeDefined();
        // The page body is at or under the 24,000-character budget.
        expect(first.lines.join('\n').length).toBeLessThanOrEqual(24_000);

        const second = await session.snapshot({
          offset: first.nextOffset,
          snapshot: first.snapshot,
        });
        expect(second.snapshot).toBe(first.snapshot);
        expect(second.offset).toBe(first.nextOffset);
        expect(second.lines.length).toBeGreaterThan(0);
        expect(second.lines[0]).not.toBe(first.lines[0]);

        // Refs are stable inside one snapshot: find resolves the link to the same ref.
        const found = await session.find({ name: 'Search the catalogue' });
        expect(found.snapshot).toBe(first.snapshot);
        const ref = /@(e\d+)/.exec(found.lines[0] ?? '')?.[1];
        expect(ref).toBeDefined();
        expect(first.lines.join('\n')).toContain(`@${ref}`);

        // A lookup needs no tree: read returns the text with no refs, paged by character offset.
        const read = await session.read();
        expect(read.title).toBe('Reading fixture');
        expect(read.text).toContain('the library opens at nine');
        expect(read.text).not.toMatch(/@e\d+/);
        expect(read.truncated).toBe(true);
        expect(read.nextOffset).toBeDefined();
        const nextText = await session.read({ offset: read.nextOffset });
        expect(nextText.offset).toBe(read.nextOffset);
        expect(nextText.text.length).toBeGreaterThan(0);

        // One body per session: two looks share the observation target the context stubs (#153).
        const tools = browserTools(sandbox.browser!, sandbox.files);
        const snapshotTool = tools.find((tool) => tool.name === 'browser.snapshot')!;
        const toolCtx = {
          turnId: 'turn-s58',
          sessionId: 's58-read',
          signal: new AbortController().signal,
          log: new MemoryLogger(),
          events: { publish() {}, subscribe() {}, subscribePattern() {} },
          writeFenced: async <T>(fn: () => Promise<T>) => fn(),
        } as unknown as ToolContext;
        const one = await snapshotTool.run({}, toolCtx);
        const two = await snapshotTool.run({}, toolCtx);
        expect(one.observation?.target).toBe(two.observation?.target);
        expect(one.observation?.label).not.toBe(two.observation?.label);

        await session.close();
      },
    );
  });
}

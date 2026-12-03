import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { InMemoryRepositories } from '../../../src/adapters/memory/InMemoryRepositories.js';
import { EgressProbe, type EgressTarget } from '../../../src/application/sandbox/EgressProbe.js';
import { SandboxService } from '../../../src/application/sandbox/SandboxService.js';
import { defaultMiddlewares } from '../../../src/application/tools/middlewares.js';
import { ToolPipeline } from '../../../src/application/tools/ToolPipeline.js';
import { SandboxUnavailable } from '../../../src/domain/errors.js';
import { asId, type OwnerId, type ToolCallId } from '../../../src/domain/model/ids.js';
import type { Tool, ToolContext } from '../../../src/ports/Tool.js';
import type {
  BrowserCapability,
  DesktopCapability,
  ExecEvent,
  LeaseRequest,
  Sandbox,
  SandboxCapabilities,
  SandboxDriver,
  SandboxFiles,
} from '../../../src/ports/SandboxDriver.js';
import { testServices } from '../../helpers.js';

const LEASE: LeaseRequest = { ownerId: asId<OwnerId>('owner') };
const EXEC = { defaultTimeoutSeconds: 10, maxTimeoutSeconds: 60, maxOutputBytes: 1_000 };

/** Enough of the files port for the tools to be built; nothing here reads a real file. */
const fakeFiles = (mkdirs: string[] = []): SandboxFiles => ({
  resolve: async (p) => `/workspace/${p}`,
  resolveRead: async (p) => `/workspace/${p}`,
  display: (absolute) => absolute.replace('/workspace/', ''),
  read: async () => '',
  readBytes: async () => new Uint8Array(),
  writeBytes: async () => undefined,
  stat: async () => undefined,
  write: async () => undefined,
  mkdir: async (absolute) => {
    mkdirs.push(absolute);
  },
  list: async () => [],
});

const fakeExec = {
  maxTimeoutMs: 60_000,
  async *run(): AsyncIterable<ExecEvent> {
    yield { type: 'exit', code: 0, timedOut: false };
  },
};

const driver = (
  capabilities: SandboxCapabilities,
  sandbox: Partial<Sandbox> = { files: fakeFiles() },
  healthOk = true,
): SandboxDriver => ({
  id: 'fake',
  capabilities: async () => capabilities,
  open: async () => ({
    close: vi.fn(async () => undefined),
    egress: { reachable: async () => false },
    ...sandbox,
  }),
  health: async () => ({ ok: healthOk, ...(healthOk ? {} : { detail: 'no sandbox runtime' }) }),
});

const LAN: EgressTarget = { label: 'LAN', host: '192.168.1.1', port: 80 };

/** A tool with the fields a driver's extra tool needs. */
const fakeTool = (name: string) => ({
  name,
  description: name,
  input: z.object({}),
  effect: 'read' as const,
  target: 'workspace' as const,
  deferred: false,
  untrustedOutput: false,
  run: async () => ({ content: '' }),
});

/** Runs one registered tool through the real pipeline, with the default trust policy. */
const piped = (tools: readonly Tool[], name: string) => {
  const services = testServices();
  const repos = new InMemoryRepositories();
  const pipeline = new ToolPipeline(
    { get: (n) => tools.find((tool) => tool.name === n) },
    defaultMiddlewares({ turnEvents: repos.turnEvents, clock: services.clock }),
  );
  const ctx: ToolContext = {
    turnId: 'turn-1',
    sessionId: 'session-1',
    signal: new AbortController().signal,
    log: services.log,
    events: services.events,
    writeFenced: async () => {
      throw new Error('not used');
    },
  };
  return pipeline.execute({ id: asId<ToolCallId>('c1'), name, arguments: {} }, ctx);
};

const build = (d: SandboxDriver, retry = { attempts: 1, delayMs: 0 }, vision = false) => {
  const services = testServices();
  const sandbox = new SandboxService({
    driver: d,
    lease: LEASE,
    exec: EXEC,
    outbound: { stage: async (name) => `/outbox/${name}` },
    egress: new EgressProbe({ targets: [LAN], timeoutMs: 10, log: services.log }),
    vision,
    log: services.log,
    retry,
  });
  return { sandbox, log: services.log };
};

const service = (d: SandboxDriver) => build(d).sandbox;

const names = (s: SandboxService) => s.tools().map((tool) => tool.name);

/** A desktop that reports the accessibility flag the test asks for; no call here reaches it. */
const fakeDesktop = (accessibility: boolean): DesktopCapability =>
  ({
    accessibility,
    screenshots: true,
    state: async () => ({ display: ':0', width: 1440, height: 900 }),
    screenshot: async () => ({
      mediaType: 'image/png' as const,
      data: new Uint8Array(),
      width: 1280,
      height: 800,
      originalWidth: 1440,
      originalHeight: 900,
      scale: 0.5,
    }),
    windows: async () => [],
    act: async () => undefined,
    ocr: async () => ({ text: '' }),
    readClipboard: async () => '',
    writeClipboard: async () => undefined,
    inspect: async () => ({
      app: 'thunar',
      window: '',
      snapshot: 's1',
      nodes: [],
      total: 0,
      truncated: false,
    }),
    find: async () => ({
      app: 'thunar',
      window: '',
      snapshot: 's1',
      nodes: [],
      total: 0,
      truncated: false,
    }),
    actOnElement: async () => ({ action: 'click', role: 'button', window: '', app: 'thunar' }),
    accessibilityStatus: async () => ({ helper: true, apps: [], missing: [] }),
  }) satisfies DesktopCapability;

/** A browser capability for registration tests; no call here reaches it. */
const fakeBrowser = (): BrowserCapability => ({
  cdp: true,
  open: async () => ({
    navigate: async () => ({ url: 'about:blank', title: '', revision: 0 }),
    snapshot: async () => ({
      url: 'about:blank',
      title: '',
      revision: 0,
      snapshot: 's1',
      lines: [],
      total: 0,
      interactive: 0,
      offset: 0,
      truncated: false,
    }),
    read: async () => ({
      url: 'about:blank',
      title: '',
      text: '',
      total: 0,
      offset: 0,
      truncated: false,
    }),
    find: async () => ({
      url: 'about:blank',
      title: '',
      revision: 0,
      snapshot: 's1',
      lines: [],
      total: 0,
      truncated: false,
    }),
    back: async () => ({ url: 'about:blank', title: '', revision: 0, wentBack: false }),
    act: async () => ({
      revision: 0,
      steps: [],
      added: [],
      removed: [],
      changed: [],
    }),
    inspectTarget: async () => ({
      url: 'about:blank',
      title: '',
      role: 'button',
      cookieBanner: false,
      payment: false,
    }),
    screenshot: async () => ({
      mediaType: 'image/png',
      data: new Uint8Array(),
      width: 1280,
      height: 720,
      originalWidth: 1920,
      originalHeight: 1080,
      scale: 2 / 3,
      frameHash: 'a'.repeat(64),
    }),
    snapshot: unused,
    read: unused,
    find: unused,
    back: unused,
    close: async () => undefined,
  }),
});

/** A browser method the registration tests never call. */
async function unused(): Promise<never> {
  throw new Error('not used by the registration tests');
}

describe('SandboxService (F08, S40)', () => {
  it('registers the file tools, and no exec, for a driver without exec', async () => {
    const sandbox = service(
      driver({
        files: { roots: ['/workspace'] },
        egress: { lanBlocked: true, credentialSwap: false },
      }),
    );
    expect(sandbox.tools()).toEqual([]); // nothing before start()

    await sandbox.start();

    expect(names(sandbox)).toEqual([
      'workspace.read',
      'workspace.edit',
      'workspace.find',
      'workspace.write',
      'workspace.list',
      'workspace.send',
    ]);
    expect(names(sandbox)).not.toContain('workspace.exec');
  });

  it('creates the shared and tools folders at open (F08)', async () => {
    const mkdirs: string[] = [];
    const sandbox = service(
      driver(
        { files: { roots: ['/workspace'] }, egress: { lanBlocked: false, credentialSwap: false } },
        { files: fakeFiles(mkdirs) },
      ),
    );

    await sandbox.start();

    expect(mkdirs).toEqual(['/workspace/shared', '/workspace/tools']);
  });

  it('adds workspace.exec when the driver can run programs', async () => {
    const sandbox = service(
      driver(
        {
          files: { roots: ['/workspace'] },
          exec: { maxTimeoutMs: 60_000 },
          egress: { lanBlocked: true, credentialSwap: false },
        },
        { files: fakeFiles(), exec: fakeExec },
      ),
    );

    await sandbox.start();

    expect(names(sandbox)).toContain('workspace.exec');
  });

  it('refuses a driver whose lanBlocked claim the probe contradicts (S42)', async () => {
    const lying = driver(
      { files: { roots: ['/workspace'] }, egress: { lanBlocked: true, credentialSwap: false } },
      {
        files: fakeFiles(),
        egress: { reachable: async (host) => host === '192.168.1.1' },
      },
    );
    const sandbox = service(lying);

    await expect(sandbox.start()).rejects.toThrow(SandboxUnavailable);
    await expect(sandbox.start()).rejects.toThrow(/192\.168\.1\.1:80/);
    expect(sandbox.tools()).toEqual([]);
  });

  it('re-checks the egress claim on health() (S42)', async () => {
    let reachesLan = false;
    const sandbox = service(
      driver(
        { files: { roots: ['/workspace'] }, egress: { lanBlocked: true, credentialSwap: false } },
        {
          files: fakeFiles(),
          egress: { reachable: async () => reachesLan },
        },
      ),
    );
    await sandbox.start();
    expect(await sandbox.health()).toEqual({ ok: true });

    reachesLan = true;
    await expect(sandbox.health()).rejects.toThrow(SandboxUnavailable);
  });

  it('registers a driver tool named after it, and refuses one that is not (S42 review)', async () => {
    const good = {
      ...driver({
        files: { roots: ['/workspace'] },
        egress: { lanBlocked: false, credentialSwap: false },
      }),
      extraTools: () => [fakeTool('fake.hello')],
    };
    const sandbox = service(good);
    await sandbox.start();
    expect(names(sandbox)).toContain('fake.hello');

    // A driver's own tool is third-party code, so the pipeline wraps its output unless core owns it (#141).
    const extra = sandbox.tools().find((tool) => tool.name === 'fake.hello')!;
    expect(extra.untrustedOutput).toBe(true);
    const outcome = await piped(sandbox.tools(), 'fake.hello');
    expect(outcome.content).toMatch(/^<untrusted_data source="fake\.hello">/);

    const shadowing = {
      ...driver({
        files: { roots: ['/workspace'] },
        egress: { lanBlocked: false, credentialSwap: false },
      }),
      extraTools: () => [fakeTool('workspace.read')],
    };
    await expect(service(shadowing).start()).rejects.toThrow(/must be named "fake\.\*"/);

    const twice = {
      ...driver({
        files: { roots: ['/workspace'] },
        egress: { lanBlocked: false, credentialSwap: false },
      }),
      extraTools: () => [fakeTool('fake.hello'), fakeTool('fake.hello')],
    };
    await expect(service(twice).start()).rejects.toThrow(/twice/);
  });

  it('registers the browser reading tools only when the driver advertises a browser (S58)', async () => {
    const browser = {
      cdp: true,
      open: async () => {
        throw new Error('not used');
      },
    } as BrowserCapability;
    const withBrowser = service(
      driver(
        {
          files: { roots: ['/workspace'] },
          browser: { cdp: true, persistentProfiles: true },
          egress: { lanBlocked: false, credentialSwap: false },
        },
        { files: fakeFiles(), browser },
      ),
    );
    await withBrowser.start();
    expect(names(withBrowser)).toEqual(
      expect.arrayContaining([
        'browser.open',
        'browser.navigate',
        'browser.snapshot',
        'browser.read',
        'browser.find',
        'browser.screenshot',
        'browser.back',
        'browser.type',
        'browser.click',
        'browser.press',
        'browser.select',
        'browser.check',
        'browser.upload',
        'browser.dialog',
        'browser.act',
      ]),
    );
    for (const tool of withBrowser.tools().filter((entry) => entry.name.startsWith('browser.'))) {
      expect(tool.untrustedOutput).toBe(true);
      expect(tool.effect === 'read' || tool.effect === 'write_local').toBe(true);
    }

    const withoutBrowser = service(
      driver({
        files: { roots: ['/workspace'] },
        egress: { lanBlocked: false, credentialSwap: false },
      }),
    );
    await withoutBrowser.start();
    expect(names(withoutBrowser).filter((name) => name.startsWith('browser.'))).toEqual([]);
  });

  it('names a handoff attachment the way the active driver does (#100)', async () => {
    const files: SandboxFiles = {
      ...fakeFiles(),
      resolveRead: async (name) => `/handoff/${name}`,
      display: (absolute) => absolute.replace('/handoff/', ''),
    };
    const { sandbox } = build(
      driver(
        {
          files: { roots: ['/workspace', '/handoff'] },
          egress: { lanBlocked: true, credentialSwap: false },
        },
        { files },
      ),
    );
    await sandbox.start();

    await expect(sandbox.attachmentPath('/data/handoff/photo.jpg')).resolves.toBe(
      '/handoff/photo.jpg',
    );
  });

  it('closes the sandbox and forgets its tools on close', async () => {
    const close = vi.fn(async () => undefined);
    const sandbox = service(
      driver(
        { files: { roots: ['/workspace'] }, egress: { lanBlocked: false, credentialSwap: false } },
        {
          files: fakeFiles(),
          close,
        },
      ),
    );
    await sandbox.start();

    await sandbox.close();

    expect(close).toHaveBeenCalledOnce();
    expect(sandbox.tools()).toEqual([]);
  });

  it('refuses a driver that is not healthy, and opens nothing', async () => {
    const open = vi.fn(async () => ({ files: fakeFiles(), close: async () => undefined }));
    const sandbox = service({
      ...driver({
        files: { roots: ['/workspace'] },
        egress: { lanBlocked: false, credentialSwap: false },
      }),
      health: async () => ({ ok: false, detail: 'no sandbox runtime' }),
      open,
    });

    await expect(sandbox.start()).rejects.toThrow(SandboxUnavailable);
    await expect(sandbox.start()).rejects.toThrow(/no sandbox runtime/);
    expect(open).not.toHaveBeenCalled();
  });

  it('waits a bounded time for a cold sandbox, logging each attempt (S49)', async () => {
    let checks = 0;
    const cold = {
      ...driver({
        files: { roots: ['/workspace'] },
        egress: { lanBlocked: true, credentialSwap: false },
      }),
      health: async () => {
        checks += 1;
        return checks < 3
          ? { ok: false as const, detail: 'sandboxd is starting' }
          : { ok: true as const };
      },
    };
    const { sandbox, log } = build(cold, { attempts: 5, delayMs: 1 });

    await sandbox.start();

    expect(checks).toBe(3);
    const retries = log.records.filter(
      (record) => record.message === 'Sandbox not ready; retrying',
    );
    expect(retries).toHaveLength(2);
    expect(retries[0]!.context).toMatchObject({
      driver: 'fake',
      attempt: 1,
      attempts: 5,
      detail: 'sandboxd is starting',
    });
    expect(names(sandbox)).toContain('workspace.read');
  });

  it('gives up after the bounded attempts (S49)', async () => {
    const never = {
      ...driver({
        files: { roots: ['/workspace'] },
        egress: { lanBlocked: true, credentialSwap: false },
      }),
      health: async () => ({ ok: false as const, detail: 'still starting' }),
    };
    const { sandbox } = build(never, { attempts: 3, delayMs: 1 });

    await expect(sandbox.start()).rejects.toThrow(/still starting/);
  });

  it('registers computer.act only with a desktop and vision (S53)', async () => {
    const desktop = fakeDesktop(false);
    const withDesktop = driver(
      {
        files: { roots: ['/workspace'] },
        desktop: { accessibility: false, screenshots: true, takeControl: false },
        egress: { lanBlocked: true, credentialSwap: false },
      },
      { files: fakeFiles(), desktop },
    );

    const vision = build(withDesktop, { attempts: 1, delayMs: 0 }, true);
    await vision.sandbox.start();
    expect(names(vision.sandbox)).toContain('computer.act');

    const noVision = build(withDesktop, { attempts: 1, delayMs: 0 }, false);
    await noVision.sandbox.start();
    expect(names(noVision.sandbox)).not.toContain('computer.act');
  });

  it('registers desktop.inspect and desktop.act when the driver has a tree (S54)', async () => {
    const withTree = driver(
      {
        files: { roots: ['/workspace'] },
        desktop: { accessibility: true, screenshots: true, takeControl: false },
        egress: { lanBlocked: true, credentialSwap: false },
      },
      { files: fakeFiles(), desktop: fakeDesktop(true) },
    );
    const { sandbox: withA11y } = build(withTree, { attempts: 1, delayMs: 0 }, false);
    await withA11y.start();
    expect(names(withA11y)).toContain('desktop.inspect');
    expect(names(withA11y)).toContain('desktop.act');
    // Structure does not need a vision model.
    expect(names(withA11y)).not.toContain('computer.act');

    const withoutTree = driver(
      {
        files: { roots: ['/workspace'] },
        desktop: { accessibility: false, screenshots: true, takeControl: false },
        egress: { lanBlocked: true, credentialSwap: false },
      },
      { files: fakeFiles(), desktop: fakeDesktop(false) },
    );
    const { sandbox: noA11y } = build(withoutTree, { attempts: 1, delayMs: 0 }, true);
    await noA11y.start();
    expect(names(noA11y)).not.toContain('desktop.inspect');
    expect(names(noA11y)).not.toContain('desktop.act');
    expect(names(noA11y)).toContain('computer.act');
  });

  it('asks the driver for the view-only password, and refuses without a desktop (S51)', async () => {
    const withViewer = {
      ...driver({
        files: { roots: ['/workspace'] },
        egress: { lanBlocked: true, credentialSwap: false },
      }),
      viewerCredentials: async () => ({ viewOnlyPassword: 'view-only-pass' }),
    };
    const { sandbox } = build(withViewer);
    await sandbox.start();
    await expect(sandbox.viewerCredentials()).resolves.toEqual({
      viewOnlyPassword: 'view-only-pass',
    });

    const { sandbox: plain } = build(
      driver({
        files: { roots: ['/workspace'] },
        egress: { lanBlocked: true, credentialSwap: false },
      }),
    );
    await expect(plain.viewerCredentials()).rejects.toThrow(/no desktop viewer/);
  });

  it('holds the control mode and only hands out the full password in owner mode (S55)', async () => {
    const withFull = {
      ...driver(
        {
          files: { roots: ['/workspace'] },
          desktop: { accessibility: false, screenshots: true, takeControl: true },
          egress: { lanBlocked: true, credentialSwap: false },
        },
        { files: fakeFiles(), desktop: fakeDesktop(false) },
      ),
      fullViewerCredentials: async () => ({ fullControlPassword: 'full-pass' }),
    };
    const { sandbox } = build(withFull);
    await sandbox.start();
    expect(sandbox.desktopMode).toBe('agent');
    await expect(sandbox.fullViewerCredentials()).rejects.toThrow(/does not have control/);

    const modes: string[] = [];
    sandbox.onDesktopModeChange((mode) => modes.push(mode));
    sandbox.enterOwnerControl({ requestedBy: 'owner', since: new Date(0) });
    expect(sandbox.desktopMode).toBe('owner');
    expect(modes).toEqual(['owner']);
    await expect(sandbox.fullViewerCredentials()).resolves.toEqual({
      fullControlPassword: 'full-pass',
    });

    sandbox.leaveOwnerControl();
    expect(sandbox.desktopMode).toBe('agent');
    expect(modes).toEqual(['owner', 'agent']);
    await expect(sandbox.fullViewerCredentials()).rejects.toThrow(/does not have control/);
  });

  it('registers computer.request_takeover only when composition sets the control service (S55)', async () => {
    const withDesktop = driver(
      {
        files: { roots: ['/workspace'] },
        desktop: { accessibility: false, screenshots: true, takeControl: true },
        egress: { lanBlocked: true, credentialSwap: false },
      },
      { files: fakeFiles(), desktop: fakeDesktop(false) },
    );
    const { sandbox } = build(withDesktop);
    sandbox.setTakeControl({
      mode: 'agent',
      requestByAgent: async () => ({ ok: false, message: 'no' }),
      abandonAgentRequest: () => undefined,
    });
    await sandbox.start();
    expect(names(sandbox)).toContain('computer.request_takeover');

    const { sandbox: without } = build(withDesktop);
    await without.start();
    expect(names(without)).not.toContain('computer.request_takeover');
  });

  it('registers browser.request_takeover only for a browser and a control service (S60)', async () => {
    const withBrowser = driver(
      {
        files: { roots: ['/workspace'] },
        browser: { cdp: true, persistentProfiles: true },
        egress: { lanBlocked: true, credentialSwap: false },
      },
      { files: fakeFiles(), browser: fakeBrowser() },
    );
    const control = {
      mode: 'agent' as const,
      requestByAgent: async () => ({ ok: false, message: 'no' }),
      abandonAgentRequest: () => undefined,
    };

    const { sandbox } = build(withBrowser);
    sandbox.setTakeControl(control);
    await sandbox.start();
    expect(names(sandbox)).toContain('browser.request_takeover');
    // The desktop tool stays absent: this sandbox has no desktop.
    expect(names(sandbox)).not.toContain('computer.request_takeover');

    const { sandbox: without } = build(withBrowser);
    await without.start();
    expect(names(without)).not.toContain('browser.request_takeover');
  });
});

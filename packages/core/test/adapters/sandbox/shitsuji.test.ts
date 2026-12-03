import { describe, expect, it } from 'vitest';
import { capabilitiesReplySchema, SANDBOX_ROUTES } from '@shitsuji/sandbox-protocol';
import { MemoryLogger } from '../../../src/adapters/logging/loggers.js';
import {
  DESKTOP_OCR_TIMEOUT_MS,
  SandboxClient,
  SandboxRequestError,
  ShitsujiBrowser,
  ShitsujiDesktop,
  ShitsujiEgress,
  ShitsujiExec,
  ShitsujiFiles,
  type ShitsujiSandbox,
} from '../../../src/adapters/sandbox/shitsuji/ShitsujiSandbox.js';
import { ShitsujiSandboxDriver } from '../../../src/adapters/sandbox/shitsuji/ShitsujiSandboxDriver.js';
import { SandboxUnavailable } from '../../../src/domain/errors.js';
import { asId, type SessionId } from '../../../src/domain/model/ids.js';
import type { ExecEvent, ExecRequest } from '../../../src/ports/SandboxDriver.js';

/** Records the daemon calls a driver piece makes and answers them from a table. */
const fakeClient = (
  answers: Record<string, (body: unknown) => unknown> = {},
): {
  client: SandboxClient;
  calls: { route: string; body: unknown }[];
} => {
  const calls: { route: string; body: unknown }[] = [];
  const client = {
    call: async (route: string, _schema: unknown, body?: unknown) => {
      calls.push({ route, body });
      const answer = answers[route];
      if (!answer) throw new Error(`unexpected route ${route}`);
      return answer(body);
    },
  } as unknown as SandboxClient;
  return { client, calls };
};

const streamOf = (frames: unknown[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify(frame)}\n`));
      }
      controller.close();
    },
  });

describe('shitsuji files (F08, S48)', () => {
  it('maps the workspace paths the tools pass around', async () => {
    const { client } = fakeClient();
    const files = new ShitsujiFiles(client);

    await expect(files.resolve('notes/a.txt')).resolves.toBe('/workspace/notes/a.txt');
    await expect(files.resolve('.')).resolves.toBe('/workspace');
    await expect(files.resolve('/etc/passwd')).rejects.toThrow(/absolute/);
    expect(files.display('/workspace/notes/a.txt')).toBe('notes/a.txt');
    expect(files.display('/handoff/report.pdf')).toBe('report.pdf');
  });

  it('sends read, write, mkdir and list with the root and relative path', async () => {
    const { client, calls } = fakeClient({
      '/files/write': () => ({ bytes: 3 }),
      '/files/read': () => ({ encoding: 'text', content: 'abc', bytes: 3 }),
      '/files/mkdir': () => ({ created: true }),
      '/files/list': () => ({ entries: [{ name: 'a.txt', directory: false, size: 3 }] }),
    });
    const files = new ShitsujiFiles(client);

    await files.write('/workspace/notes/a.txt', 'abc', { append: true });
    await expect(files.read('/handoff/report.txt')).resolves.toBe('abc');
    await files.mkdir('/workspace/shared');
    await expect(files.list('/workspace/notes')).resolves.toEqual([
      { name: 'a.txt', directory: false, size: 3 },
    ]);

    expect(calls).toEqual([
      {
        route: '/files/write',
        body: {
          root: 'workspace',
          path: 'notes/a.txt',
          encoding: 'text',
          content: 'abc',
          append: true,
          createParents: true,
        },
      },
      { route: '/files/read', body: { root: 'handoff', path: 'report.txt', encoding: 'text' } },
      { route: '/files/mkdir', body: { root: 'workspace', path: 'shared' } },
      { route: '/files/list', body: { root: 'workspace', path: 'notes' } },
    ]);
  });

  it('decodes base64 reads, and says a missing file has no stat', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]);
    const { client } = fakeClient({
      '/files/read': () => ({
        encoding: 'base64',
        content: png.toString('base64'),
        bytes: png.length,
      }),
      '/files/stat': () => ({ exists: false }),
    });
    const files = new ShitsujiFiles(client);

    expect(Array.from(await files.readBytes('/workspace/photo.png'))).toEqual(Array.from(png));
    await expect(files.stat('/workspace/missing')).resolves.toBeUndefined();
  });

  it('finds a bare attachment name in the handoff folder, and refuses a host path', async () => {
    const { client, calls } = fakeClient({
      '/files/stat': (body) =>
        (body as { root: string; path: string }).root === 'handoff'
          ? { exists: true, size: 1, isFile: true, isDirectory: false }
          : { exists: false },
    });
    const files = new ShitsujiFiles(client);

    await expect(files.resolveRead('report.pdf')).resolves.toBe('/handoff/report.pdf');
    await expect(files.resolveRead('/etc/passwd')).rejects.toThrow(/outside/);
    expect(calls[0]).toMatchObject({ body: { root: 'workspace', path: 'report.pdf' } });
  });

  it('turns a not_found list into undefined', async () => {
    const { client } = fakeClient({
      '/files/list': () => {
        throw new SandboxRequestError('"nope" does not exist.', 'not_found');
      },
    });
    const files = new ShitsujiFiles(client);

    await expect(files.list('/workspace/nope')).resolves.toBeUndefined();
  });
});

describe('shitsuji exec (F08, S48)', () => {
  const request = (over: Partial<ExecRequest> = {}): ExecRequest => ({
    program: 'python3',
    args: ['-c', 'print(1)'],
    cwd: '/workspace/sub',
    timeoutMs: 5_000,
    ...over,
  });

  it('streams stdout and the exit, mapping cwd to a workspace path and the argv to the daemon', async () => {
    const calls: { body: unknown }[] = [];
    const client = {
      stream: async (_route: string, body: unknown) => {
        calls.push({ body });
        return streamOf([
          { type: 'start', id: 'c1' },
          { type: 'stdout', text: '1\n' },
          { type: 'exit', code: 0, timedOut: false, truncated: false },
        ]);
      },
    } as unknown as SandboxClient;
    const exec = new ShitsujiExec(client, 60_000);
    const events: ExecEvent[] = [];

    for await (const event of exec.run(request())) events.push(event);

    expect(calls[0]!.body).toMatchObject({
      argv: ['python3', '-c', 'print(1)'],
      cwd: 'sub',
      timeoutMs: 5_000,
    });
    expect(events).toEqual([
      { type: 'stdout', text: '1\n' },
      { type: 'exit', code: 0, timedOut: false, truncated: false },
    ]);
  });

  it('signals a command whose caller aborted, then reports it as stopped', async () => {
    const signals: string[] = [];
    const client = {
      stream: async () =>
        streamOf([
          { type: 'start', id: 'c9' },
          { type: 'exit', code: null, signal: 'SIGTERM', timedOut: true, truncated: false },
        ]),
      signal: async (id: string) => {
        signals.push(id);
      },
    } as unknown as SandboxClient;
    const exec = new ShitsujiExec(client, 60_000);
    const controller = new AbortController();
    controller.abort();

    const events: ExecEvent[] = [];
    await expect(
      (async () => {
        for await (const event of exec.run(request(), controller.signal)) events.push(event);
      })(),
    ).rejects.toThrow(/Stopped/);

    expect(signals).toEqual(['c9']);
    expect(events.at(-1)).toMatchObject({ type: 'exit', timedOut: true });
  });

  it('throws on an error frame', async () => {
    const client = {
      stream: async () =>
        streamOf([
          { type: 'start', id: 'c1' },
          { type: 'error', code: 'not_found', message: 'Program not found: nope' },
        ]),
    } as unknown as SandboxClient;
    const exec = new ShitsujiExec(client, 60_000);

    await expect(
      (async () => {
        for await (const _event of exec.run(request())) {
          // consume
        }
      })(),
    ).rejects.toThrow(/Program not found/);
  });
});

describe('shitsuji egress and client (F08, S48)', () => {
  it('asks the daemon whether an address answers', async () => {
    const { client, calls } = fakeClient({ '/probe': () => ({ reachable: true }) });
    const egress = new ShitsujiEgress(client);

    await expect(egress.reachable('192.168.1.1', 80, 1_000)).resolves.toBe(true);
    expect(calls[0]!.body).toEqual({ host: '192.168.1.1', port: 80, timeoutMs: 1_000 });
  });

  it('sends the token, validates replies and maps errors', async () => {
    const seen: { url: string; token: unknown }[] = [];
    const fetchOk = (async (url: string, init: RequestInit) => {
      seen.push({ url, token: (init.headers as Record<string, string>)['x-sandbox-token'] });
      return Response.json({
        version: 3,
        files: { roots: ['workspace', 'handoff'] },
        exec: { maxTimeoutMs: 3_600_000 },
      });
    }) as unknown as typeof fetch;
    const client = new SandboxClient({
      baseUrl: 'http://sandbox:4555/',
      token: 'secret',
      fetch: fetchOk,
    });

    await expect(client.call('/capabilities', capabilitiesReplySchema)).resolves.toMatchObject({
      version: 3,
    });
    expect(seen[0]).toEqual({ url: 'http://sandbox:4555/capabilities', token: 'secret' });

    const refusing = (async () =>
      Response.json(
        { error: { code: 'outside_root', message: 'no' } },
        { status: 403 },
      )) as unknown as typeof fetch;
    const refused = new SandboxClient({
      baseUrl: 'http://sandbox:4555',
      token: 'x',
      fetch: refusing,
    });
    await expect(refused.call('/files/read', capabilitiesReplySchema)).rejects.toMatchObject({
      code: 'outside_root',
    });

    const unreachable = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;
    const down = new SandboxClient({
      baseUrl: 'http://sandbox:4555',
      token: 'x',
      fetch: unreachable,
    });
    await expect(down.health()).resolves.toMatchObject({ ok: false });
    expect(
      await down.call('/health', capabilitiesReplySchema).catch((e: unknown) => e),
    ).toBeInstanceOf(SandboxUnavailable);
  });

  it('reports the capabilities and opens a sandbox through the driver', async () => {
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/capabilities')) {
        return Response.json({
          version: 3,
          files: { roots: ['workspace', 'handoff'] },
          exec: { maxTimeoutMs: 60_000 },
        });
      }
      if (url.endsWith('/health')) return Response.json({ ok: true, version: 3 });
      if (url.endsWith('/desktop/viewer-credentials')) {
        return Response.json({ viewOnly: 'view-only-pass' });
      }
      if (url.endsWith('/desktop/viewer-credentials/full')) {
        return Response.json({ fullControlPassword: 'full-pass' });
      }
      return Response.json({ error: { code: 'not_found', message: 'no' } }, { status: 404 });
    }) as unknown as typeof fetch;
    const driver = new ShitsujiSandboxDriver({
      baseUrl: 'http://sandbox:4555',
      token: 'x',
      log: new MemoryLogger(),
      fetch: fetchImpl,
    });

    await expect(driver.capabilities()).resolves.toEqual({
      files: { roots: ['/workspace', '/handoff'] },
      exec: { maxTimeoutMs: 60_000 },
      egress: { lanBlocked: true, credentialSwap: false },
    });
    await expect(driver.health()).resolves.toEqual({ ok: true });
    await expect(driver.viewerCredentials()).resolves.toEqual({
      viewOnlyPassword: 'view-only-pass',
    });
    await expect(driver.fullViewerCredentials()).resolves.toEqual({
      fullControlPassword: 'full-pass',
    });
    const sandbox = (await driver.open({ ownerId: 'owner' as never })) as ShitsujiSandbox;
    expect(sandbox.files).toBeDefined();
    expect(sandbox.exec?.maxTimeoutMs).toBe(60_000);
  });
});

describe('shitsuji desktop (S53)', () => {
  it('maps the desktop routes and decodes screenshot bytes', async () => {
    const { client, calls } = fakeClient({
      '/desktop/state': () => ({ display: ':0', width: 1440, height: 900 }),
      '/desktop/screenshot': () => ({
        encoding: 'base64',
        content: Buffer.from('PNG').toString('base64'),
        mediaType: 'image/png',
        width: 1280,
        height: 800,
        originalWidth: 1440,
        originalHeight: 900,
        scale: 1280 / 1440,
      }),
      '/desktop/windows': () => ({ windows: [] }),
      '/desktop/input/mouse': () => ({ ok: true }),
      '/desktop/input/keyboard': () => ({ ok: true }),
      '/desktop/ocr': () => ({ text: 'S53-MARKER' }),
    });
    const desktop = new ShitsujiDesktop(client, false);

    await expect(desktop.state()).resolves.toEqual({ display: ':0', width: 1440, height: 900 });
    const shot = await desktop.screenshot();
    expect(shot).toMatchObject({ mediaType: 'image/png', width: 1280, height: 800 });
    expect(Buffer.from(shot.data).toString()).toBe('PNG');
    await desktop.act({ kind: 'click', x: 10, y: 20 });
    await desktop.act({ kind: 'type', text: 'hello' });
    await expect(desktop.ocr()).resolves.toEqual({ text: 'S53-MARKER' });

    expect(calls).toEqual([
      { route: '/desktop/state', body: undefined },
      { route: '/desktop/screenshot', body: undefined },
      { route: '/desktop/input/mouse', body: { action: 'click', x: 10, y: 20, button: 'left' } },
      { route: '/desktop/input/keyboard', body: { action: 'type', text: 'hello' } },
      { route: '/desktop/ocr', body: {} },
    ]);
  });

  it('waits longer for OCR than the daemon may take to capture and read the screen (#197)', async () => {
    const timeouts: (number | undefined)[] = [];
    const client = {
      call: async (_route: string, _schema: unknown, _body?: unknown, timeoutMs?: number) => {
        timeouts.push(timeoutMs);
        return { text: 'slow runner' };
      },
    } as unknown as SandboxClient;

    await new ShitsujiDesktop(client, false).ocr();

    // sandboxd allows 20 s for the capture and 20 s for tesseract; the 10 s default cut a slow
    // CI runner's OCR off while the daemon was still working.
    expect(timeouts[0]).toBe(DESKTOP_OCR_TIMEOUT_MS);
    expect(DESKTOP_OCR_TIMEOUT_MS).toBeGreaterThan(40_000);
  });

  it('maps the accessibility routes and keeps the refs and snapshot intact (S54)', async () => {
    const tree = {
      app: 'thunar',
      window: 's54-folder - File Manager',
      snapshot: 's3',
      nodes: [
        { ref: 'e1', depth: 0, role: 'frame', name: 's54-folder', states: [], actions: [] },
        { ref: 'e2', depth: 1, role: 'push button', name: 'Open', states: [], actions: ['click'] },
      ],
      total: 2,
      truncated: false,
    };
    const { client, calls } = fakeClient({
      '/desktop/a11y/tree?window=Thunar&depth=3': () => tree,
      '/desktop/a11y/find?name=Open': () => tree,
      '/desktop/a11y/act': () => ({
        ok: true,
        action: 'click',
        role: 'push button',
        name: 'Open',
        window: 's54-folder - File Manager',
        app: 'thunar',
      }),
      '/desktop/a11y/status': () => ({
        helper: true,
        apps: [{ app: 'thunar', tree: true, nodes: 4 }],
        missing: [],
      }),
    });
    const desktop = new ShitsujiDesktop(client, true);

    await expect(desktop.inspect({ window: 'Thunar', depth: 3 })).resolves.toEqual(tree);
    await expect(desktop.find({ name: 'Open' })).resolves.toEqual(tree);
    await expect(
      desktop.actOnElement({ snapshot: 's3', ref: 'e2', action: 'click' }),
    ).resolves.toMatchObject({ role: 'push button', window: 's54-folder - File Manager' });
    await expect(desktop.accessibilityStatus()).resolves.toMatchObject({
      helper: true,
      missing: [],
    });
    expect(calls.map((entry) => entry.route)).toEqual([
      '/desktop/a11y/tree?window=Thunar&depth=3',
      '/desktop/a11y/find?name=Open',
      '/desktop/a11y/act',
      '/desktop/a11y/status',
    ]);
    expect(calls[2]!.body).toEqual({ snapshot: 's3', ref: 'e2', action: 'click' });
  });
});

describe('shitsuji browser (F09, S57)', () => {
  it('opens a session, navigates, captures and closes through the daemon routes', async () => {
    const shot = Buffer.from('png bytes');
    const { client, calls } = fakeClient({
      [SANDBOX_ROUTES.browserOpen]: () => ({
        url: 'about:blank',
        title: '',
        revision: 0,
        persistent: true,
      }),
      [SANDBOX_ROUTES.browserNavigate]: (body) => ({
        url: (body as { url: string }).url,
        title: 'Browser fixture',
        revision: 1,
      }),
      [SANDBOX_ROUTES.browserScreenshot]: () => ({
        encoding: 'base64',
        mediaType: 'image/png',
        content: shot.toString('base64'),
        width: 1280,
        height: 720,
        originalWidth: 1920,
        originalHeight: 1080,
        scale: 2 / 3,
        frameHash: 'a'.repeat(64),
      }),
      [SANDBOX_ROUTES.browserClose]: () => ({ closed: true }),
    });
    const browser = new ShitsujiBrowser(client);
    const session = await browser.open(asId<SessionId>('s1'), { profile: 'work' });

    expect(await session.navigate('data:text/html,<title>Browser fixture</title>')).toEqual({
      url: 'data:text/html,<title>Browser fixture</title>',
      title: 'Browser fixture',
      revision: 1,
    });
    const image = await session.screenshot();
    expect(image.data).toEqual(new Uint8Array(shot));
    expect(image).toMatchObject({ mediaType: 'image/png', width: 1280, scale: 2 / 3 });
    expect(image.frameHash).toHaveLength(64);
    await session.close();

    expect(calls.map((entry) => entry.route)).toEqual([
      SANDBOX_ROUTES.browserOpen,
      SANDBOX_ROUTES.browserNavigate,
      SANDBOX_ROUTES.browserScreenshot,
      SANDBOX_ROUTES.browserClose,
    ]);
    expect(calls[0]!.body).toEqual({ sessionId: 's1', profile: 'work' });
    expect(calls[1]!.body).toEqual({
      sessionId: 's1',
      url: 'data:text/html,<title>Browser fixture</title>',
    });
    expect(calls[2]!.body).toEqual({ sessionId: 's1' });
    expect(calls[3]!.body).toEqual({ sessionId: 's1' });
  });

  it('reads pages through the snapshot, text, find and back routes', async () => {
    const { client, calls } = fakeClient({
      [SANDBOX_ROUTES.browserOpen]: () => ({
        url: 'about:blank',
        title: '',
        revision: 0,
        persistent: true,
      }),
      [SANDBOX_ROUTES.browserSnapshot]: () => ({
        url: 'https://example.com/',
        title: 'Example',
        snapshot: 's12',
        revision: 3,
        lines: ['- link "Hours" @e1'],
        total: 2,
        interactive: 1,
        offset: 1,
        nextOffset: 2,
        truncated: true,
      }),
      [SANDBOX_ROUTES.browserRead]: () => ({
        url: 'https://example.com/',
        title: 'Example',
        text: 'Opening hours: 9 to 17.',
        total: 22,
        offset: 0,
        truncated: false,
      }),
      [SANDBOX_ROUTES.browserFind]: () => ({
        url: 'https://example.com/',
        title: 'Example',
        snapshot: 's12',
        revision: 3,
        lines: ['- link "Hours" @e1'],
        total: 1,
        truncated: false,
      }),
      [SANDBOX_ROUTES.browserBack]: () => ({
        url: 'https://example.com/previous',
        title: 'Previous',
        revision: 4,
        wentBack: true,
      }),
    });
    const browser = new ShitsujiBrowser(client);
    const session = await browser.open(asId<SessionId>('s1'));

    const snapshot = await session.snapshot({ offset: 1, snapshot: 's12' });
    expect(snapshot).toMatchObject({
      snapshot: 's12',
      revision: 3,
      offset: 1,
      nextOffset: 2,
      interactive: 1,
      truncated: true,
    });
    expect(snapshot.lines).toEqual(['- link "Hours" @e1']);

    const read = await session.read({ offset: 5 });
    expect(read.text).toBe('Opening hours: 9 to 17.');
    expect(read.truncated).toBe(false);

    const found = await session.find({ name: 'Hours', exact: true });
    expect(found.lines).toEqual(['- link "Hours" @e1']);
    expect(found.snapshot).toBe('s12');

    const back = await session.back();
    expect(back).toMatchObject({
      url: 'https://example.com/previous',
      revision: 4,
      wentBack: true,
    });

    expect(calls.map((entry) => entry.route)).toEqual([
      SANDBOX_ROUTES.browserOpen,
      SANDBOX_ROUTES.browserSnapshot,
      SANDBOX_ROUTES.browserRead,
      SANDBOX_ROUTES.browserFind,
      SANDBOX_ROUTES.browserBack,
    ]);
    expect(calls[1]!.body).toEqual({ sessionId: 's1', offset: 1, snapshot: 's12' });
    expect(calls[2]!.body).toEqual({ sessionId: 's1', offset: 5 });
    expect(calls[3]!.body).toEqual({ sessionId: 's1', name: 'Hours', exact: true });
    expect(calls[4]!.body).toEqual({ sessionId: 's1' });
  });

  it('acts one step at a time and inspects the target through their routes (S59)', async () => {
    const { client, calls } = fakeClient({
      [SANDBOX_ROUTES.browserOpen]: () => ({
        url: 'about:blank',
        title: '',
        revision: 0,
        persistent: true,
      }),
      [SANDBOX_ROUTES.browserAct]: () => ({
        revision: 3,
        steps: [{ kind: 'click', ref: 'e9', status: 'Clicked button "Search"' }],
        added: [],
        removed: [],
        changed: [],
        focused: { ref: 'e9', role: 'button', name: 'Search' },
      }),
      [SANDBOX_ROUTES.browserInspect]: () => ({
        url: 'https://shop.example/checkout',
        title: 'Checkout',
        role: 'button',
        name: 'Place order',
        form: { method: 'post', action: 'https://shop.example/order' },
        cookieBanner: false,
        payment: false,
      }),
    });
    const browser = new ShitsujiBrowser(client);
    const session = await browser.open(asId<SessionId>('s1'));

    const change = await session.act([{ kind: 'click', ref: 'e9' }], { snapshot: 's12' });
    expect(change).toMatchObject({ revision: 3, focused: { ref: 'e9', role: 'button' } });
    expect(change.steps[0]!.status).toBe('Clicked button "Search"');

    const target = await session.inspectTarget({ snapshot: 's12', ref: 'e9' });
    expect(target.form).toEqual({ method: 'post', action: 'https://shop.example/order' });
    expect(target.payment).toBe(false);

    expect(calls.map((entry) => entry.route)).toEqual([
      SANDBOX_ROUTES.browserOpen,
      SANDBOX_ROUTES.browserAct,
      SANDBOX_ROUTES.browserInspect,
    ]);
    expect(calls[1]!.body).toEqual({
      sessionId: 's1',
      snapshot: 's12',
      steps: [{ kind: 'click', ref: 'e9' }],
    });
    expect(calls[2]!.body).toEqual({ sessionId: 's1', snapshot: 's12', ref: 'e9' });
  });
});

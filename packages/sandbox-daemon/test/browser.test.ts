import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BrowserActRequest } from '@shitsuji/sandbox-protocol';
import type { BrowserContext } from 'playwright-core';
import { BrowserService, profileDirFor, SerialQueue } from '../src/browser.js';
import type { BrowserLauncher } from '../src/browser.js';

describe('the browser session queue (F09, S57)', () => {
  it('runs one job at a time, in the order they arrived', async () => {
    const queue = new SerialQueue();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = queue.run(async () => {
      order.push('a:start');
      await gate;
      order.push('a:end');
    });
    const second = queue.run(async () => {
      order.push('b');
    });

    await Promise.resolve();
    expect(order).toEqual(['a:start']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['a:start', 'a:end', 'b']);
  });

  it('keeps going after a job fails', async () => {
    const queue = new SerialQueue();
    const first = queue.run(async () => {
      throw new Error('the browser timed out');
    });
    await expect(first).rejects.toThrow('timed out');
    await expect(queue.run(async () => 'next')).resolves.toBe('next');
  });
});

describe('the browser profile folder (F09, S57)', () => {
  it('stays under the profiles volume', () => {
    const root = path.resolve('/data/browser-profiles');
    expect(profileDirFor(root, 's1')).toBe(path.join(root, 's1'));
    expect(profileDirFor(root, 's1', 'work')).toBe(path.join(root, 'work'));
    expect(() => profileDirFor(root, '..')).toThrow(/outside the volume/);
    expect(() => profileDirFor(root, '.')).toThrow(/outside the volume/);
    expect(() => profileDirFor(root, 's1', '..')).toThrow(/outside the volume/);
  });

  it('reuses a named profile and its files after a daemon restart (S60)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shitsuji-browser-profile-'));
    const dirs: string[] = [];
    const launcher: BrowserLauncher = async (dir) => {
      dirs.push(dir);
      return {
        pages: () => [{ on: () => undefined, mainFrame: () => ({}) }],
        newCDPSession: async () => ({}),
        close: async () => undefined,
      } as unknown as BrowserContext;
    };
    const options = {
      profilesRoot: root,
      downloadsDir: path.join(root, 'downloads'),
      chromiumPath: '/does/not/exist',
      display: ':0',
      timeoutMs: 1_000,
      log: () => undefined,
    };

    const first = new BrowserService(options, launcher);
    expect(first.start()).toBe(true);
    await first.open('session-a', 'sign-in');
    const profileDir = path.join(root, 'sign-in');
    // Stand in for Chromium's cookie DB: a restart must leave the directory and its files alone.
    fs.writeFileSync(path.join(profileDir, 'Cookies'), 's60=yes');
    await first.stop();

    // A new daemon process on the same volume: a different session with the same named profile.
    const restarted = new BrowserService(options, launcher);
    expect(restarted.start()).toBe(true);
    await restarted.open('session-b', 'sign-in');
    expect(dirs).toEqual([profileDir, profileDir]);
    expect(fs.readFileSync(path.join(profileDir, 'Cookies'), 'utf8')).toBe('s60=yes');

    // The default profile is still the session's own folder, not the named one.
    await restarted.open('session-c');
    expect(dirs[2]).toBe(path.join(root, 'session-c'));

    await restarted.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('the browser deadline (F09, S57)', () => {
  it('waits for an abandoned launch and kills the context it still creates', async () => {
    let closed = false;
    const page = {
      goto: async () => undefined,
      title: async () => 'Fixture',
      viewportSize: () => ({ width: 1920, height: 1080 }),
      waitForLoadState: async () => undefined,
      on: () => undefined,
      mainFrame: () => ({}),
    };
    const context = {
      pages: () => [page],
      newCDPSession: async () => ({}),
      close: async () => {
        closed = true;
      },
    } as unknown as BrowserContext;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shitsuji-browser-'));
    const service = new BrowserService(
      {
        profilesRoot: root,
        downloadsDir: path.join(root, 'downloads'),
        chromiumPath: '/does/not/exist',
        display: ':0',
        timeoutMs: 5,
        log: () => undefined,
      },
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return context;
      },
    );
    service.start();

    await expect(service.open('s1')).rejects.toThrow(/did not answer/);
    // The queue only moved on after the launcher settled; the late context is already closed.
    expect(closed).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('the browser deadline with a stuck launch (F09, S57)', () => {
  it('moves on after the settle cap instead of waiting for a launch that never resolves', async () => {
    let launches = 0;
    const launcher: BrowserLauncher = async () => {
      launches += 1;
      return new Promise<BrowserContext>(() => undefined);
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shitsuji-browser-stuck-'));
    const service = new BrowserService(
      {
        profilesRoot: root,
        downloadsDir: path.join(root, 'downloads'),
        chromiumPath: '/does/not/exist',
        display: ':0',
        timeoutMs: 5,
        deadlineSettleMs: 20,
        log: () => undefined,
      },
      launcher,
    );
    service.start();

    const started = Date.now();
    await expect(service.open('stuck')).rejects.toThrow(/did not answer/);
    expect(Date.now() - started).toBeLessThan(2_000);
    // The queue is free: a second call launches again rather than hanging behind the first.
    await expect(service.open('stuck')).rejects.toThrow(/did not answer/);
    expect(launches).toBe(2);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('the browser folders (F09, S57)', () => {
  it('reports the browser unavailable instead of crashing when the profiles root cannot exist', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shitsuji-browser-ro-'));
    const blocker = path.join(root, 'blocker');
    fs.writeFileSync(blocker, 'not a folder');
    const logs: string[] = [];
    const service = new BrowserService(
      {
        profilesRoot: path.join(blocker, 'profiles'),
        downloadsDir: path.join(root, 'downloads'),
        chromiumPath: '/does/not/exist',
        display: ':0',
        timeoutMs: 5,
        log: (_level, message) => logs.push(message),
      },
      async () => {
        throw new Error('unused');
      },
    );

    expect(service.start()).toBe(false);
    expect(logs.join(' ')).toMatch(/not writable/);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('browser reading and refs (F09, S58)', () => {
  const pageFixture = () => {
    let url = 'https://example.com/start';
    return {
      page: {
        url: () => url,
        title: async () => 'Example page',
        goto: async (next: string) => {
          url = next;
        },
        goBack: async () => ({ ok: true }),
        viewportSize: () => ({ width: 1920, height: 1080 }),
        waitForLoadState: async () => undefined,
        on: () => undefined,
        mainFrame: () => ({}),
        evaluate: async () => ({
          url,
          title: 'Example page',
          text: 'Opening hours: 9 to 17.\n\nClosed on Sunday.',
        }),
      },
      setUrl: (next: string) => {
        url = next;
      },
    };
  };

  const serviceWith = (page: ReturnType<typeof pageFixture>['page']) => {
    const ax = {
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Example page' } },
        {
          nodeId: '2',
          parentId: '1',
          role: { value: 'link' },
          name: { value: 'Hours' },
          backendDOMNodeId: 42,
        },
        {
          nodeId: '3',
          parentId: '1',
          role: { value: 'StaticText' },
          name: { value: 'Opening hours: 9 to 17.' },
          backendDOMNodeId: 43,
        },
      ],
    };
    const dom = {
      documents: [
        {
          scrollOffsetY: 0,
          nodes: { backendNodeId: [40, 42, 43] },
          layout: {
            nodeIndex: [0, 1, 2],
            bounds: [
              { x: 0, y: 0, width: 1920, height: 1080 },
              { x: 10, y: 20, width: 100, height: 20 },
              { x: 10, y: 60, width: 400, height: 20 },
            ],
          },
        },
      ],
    };
    const cdp = {
      send: async (method: string) => {
        if (method === 'Accessibility.getFullAXTree') return ax;
        return dom;
      },
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shitsuji-browser-s58-'));
    const service = new BrowserService(
      {
        profilesRoot: root,
        downloadsDir: path.join(root, 'downloads'),
        chromiumPath: '/does/not/exist',
        display: ':0',
        timeoutMs: 1_000,
        log: () => undefined,
      },
      async () =>
        ({
          pages: () => [page],
          newCDPSession: async () => cdp,
          close: async () => undefined,
        }) as unknown as BrowserContext,
    );
    service.start();
    return { service, root };
  };

  it('captures a snapshot, pages it by offset and refuses a ref after a navigation', async () => {
    const fixture = pageFixture();
    const { service, root } = serviceWith(fixture.page);
    await service.open('s58');
    const state = await service.navigate('s58', 'https://example.com/start');
    expect(state.revision).toBe(1);

    const snapshot = await service.snapshot('s58');
    expect(snapshot.snapshot).toBe('s1');
    expect(snapshot.revision).toBe(1);
    expect(snapshot.lines).toEqual(['- link "Hours" @e1', '- text "Opening hours: 9 to 17."']);
    expect(snapshot.interactive).toBe(1);
    expect(snapshot.truncated).toBe(false);

    expect(
      await service.resolveRef('s58', { snapshot: 's1', revision: 1, ref: 'e1' }),
    ).toMatchObject({ backendNodeId: 42, role: 'link', name: 'Hours' });
    await expect(
      service.resolveRef('s58', { snapshot: 's1', revision: 2, ref: 'e1' }),
    ).rejects.toThrow(/stale/);
    await expect(
      service.resolveRef('s58', { snapshot: 's1', revision: 1, ref: 'e2' }),
    ).rejects.toThrow(/take a new snapshot/);

    await service.navigate('s58', 'https://example.com/next');
    await expect(
      service.resolveRef('s58', { snapshot: 's1', revision: 1, ref: 'e1' }),
    ).rejects.toThrow(/stale/);
    // Continuing the snapshot after the page moved is refused rather than mixing two pages.
    await expect(service.snapshot('s58', { offset: 1, snapshot: 's1' })).rejects.toThrow(/stale/);

    const next = await service.snapshot('s58');
    expect(next.snapshot).toBe('s2');
    expect(next.revision).toBe(2);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('answers find from the registered snapshot and reads text without a tree', async () => {
    const fixture = pageFixture();
    const { service, root } = serviceWith(fixture.page);
    await service.open('s58');
    await service.navigate('s58', 'https://example.com/start');

    const found = await service.find('s58', { name: 'hours' });
    expect(found.snapshot).toBe('s1');
    expect(found.lines).toEqual(['- link "Hours" @e1', '- text "Opening hours: 9 to 17."']);
    expect(found.total).toBe(2);

    const read = await service.read('s58');
    expect(read.text).toContain('Opening hours: 9 to 17.');
    expect(read.truncated).toBe(false);
    expect(read.offset).toBe(0);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('goes back, moves the revision and drops the old snapshot', async () => {
    const fixture = pageFixture();
    const { service, root } = serviceWith(fixture.page);
    await service.open('s58');
    await service.navigate('s58', 'https://example.com/start');
    await service.snapshot('s58');

    fixture.setUrl('https://example.com/previous');
    const back = await service.back('s58');
    expect(back).toMatchObject({
      url: 'https://example.com/previous',
      revision: 2,
      wentBack: true,
    });
    await expect(service.snapshot('s58', { offset: 1, snapshot: 's1' })).rejects.toThrow(/stale/);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('acting on a page (F09, S59)', () => {
  const serviceWithState = () => {
    const state = {
      url: 'https://shop.example/checkout',
      title: 'Checkout',
      email: '',
      selected: false,
      clicked: false,
      navigateOnClick: false,
      dialogOnClick: false,
      uploaded: [] as string[],
      dialogHandler: undefined as
        | ((dialog: {
            type: () => string;
            message: () => string;
            accept: (text?: string) => Promise<void>;
            dismiss: () => Promise<void>;
          }) => void)
        | undefined,
      navigationHandlers: [] as (() => void)[],
      facts: {
        href: undefined as string | undefined,
        form: { method: 'post', action: 'https://shop.example/order' } as
          { method: string; action: string } | undefined,
        cookieBanner: false,
        payment: false,
      },
    };
    const ax = () => ({
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: state.title } },
        {
          nodeId: '2',
          parentId: '1',
          role: { value: 'textbox' },
          name: { value: 'Email' },
          value: { value: state.email },
          backendDOMNodeId: 10,
        },
        {
          nodeId: '3',
          parentId: '1',
          role: { value: 'button' },
          name: { value: state.navigateOnClick ? 'Orders' : 'Place order' },
          backendDOMNodeId: 11,
        },
        {
          nodeId: '4',
          parentId: '1',
          role: { value: 'StaticText' },
          name: { value: 'Your order' },
          backendDOMNodeId: 12,
        },
      ],
    });
    const dom = {
      documents: [
        {
          scrollOffsetY: 0,
          nodes: { backendNodeId: [1, 10, 11, 12] },
          layout: {
            nodeIndex: [0, 1, 2, 3],
            bounds: [
              { x: 0, y: 0, width: 1920, height: 1080 },
              { x: 10, y: 20, width: 300, height: 24 },
              { x: 10, y: 60, width: 120, height: 30 },
              { x: 10, y: 100, width: 200, height: 20 },
            ],
          },
        },
      ],
    };
    const page = {
      url: () => state.url,
      title: async () => state.title,
      goto: async (url: string) => {
        state.url = url;
      },
      goBack: async () => ({ ok: true }),
      viewportSize: () => ({ width: 1920, height: 1080 }),
      waitForLoadState: async () => undefined,
      on: (event: string, handler: unknown) => {
        if (event === 'dialog') state.dialogHandler = handler as typeof state.dialogHandler;
        if (event === 'framenavigated') state.navigationHandlers.push(handler as () => void);
      },
      mainFrame: () => 'main',
      waitForTimeout: async () => undefined,
      keyboard: {
        type: async (text: string) => {
          state.email = state.selected ? text : `${state.email}${text}`;
          state.selected = false;
        },
        press: async (key: string) => {
          if (key === 'Backspace') state.email = '';
        },
      },
    };
    const cdp = {
      send: async (method: string, params?: Record<string, unknown>) => {
        switch (method) {
          case 'Accessibility.getFullAXTree':
            return ax();
          case 'DOMSnapshot.captureSnapshot':
            return dom;
          case 'DOM.resolveNode':
            return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
          case 'Runtime.callFunctionOn': {
            const fn = String(params?.functionDeclaration ?? '');
            if (fn.includes('this.focus')) {
              state.selected = true;
              return { result: {} };
            }
            if (fn.includes('this.options')) {
              return {
                result: {
                  value: {
                    value: String((params?.arguments as { value?: unknown }[])?.[0]?.value ?? ''),
                  },
                },
              };
            }
            if (fn.includes('this.checked')) {
              return {
                result: {
                  value: {
                    checked: Boolean((params?.arguments as { value?: unknown }[])?.[0]?.value),
                  },
                },
              };
            }
            if (fn.includes('el.closest')) return { result: { value: state.facts } };
            return { result: {} };
          }
          case 'DOM.getBoxModel':
            return { model: { content: [10, 60, 130, 60, 130, 90, 10, 90] } };
          case 'Input.dispatchMouseEvent':
            if (params?.type === 'mouseReleased') {
              state.clicked = true;
              if (state.dialogOnClick && state.dialogHandler) {
                state.dialogHandler({
                  type: () => 'confirm',
                  message: () => 'Delete this item?',
                  accept: async () => undefined,
                  dismiss: async () => undefined,
                });
              }
              if (state.navigateOnClick) {
                state.url = 'https://shop.example/orders';
                state.title = 'Orders';
                for (const handler of state.navigationHandlers) handler();
              }
            }
            return {};
          case 'Runtime.evaluate':
            return { result: { objectId: 'active' } };
          case 'DOM.describeNode':
            return { node: { backendNodeId: 10 } };
          case 'DOM.setFileInputFiles':
            state.uploaded = (params?.files as string[]) ?? [];
            return {};
          case 'Runtime.releaseObject':
            return {};
          default:
            throw new Error(`unexpected CDP method ${method}`);
        }
      },
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shitsuji-browser-s59-'));
    const service = new BrowserService(
      {
        profilesRoot: root,
        downloadsDir: path.join(root, 'downloads'),
        chromiumPath: '/does/not/exist',
        display: ':0',
        timeoutMs: 1_000,
        log: () => undefined,
      },
      async () =>
        ({
          pages: () => [page],
          newCDPSession: async () => cdp,
          close: async () => undefined,
        }) as unknown as BrowserContext,
    );
    service.start();
    return { service, state, root };
  };

  const request = (
    steps: BrowserActRequest['steps'],
    extra: Partial<BrowserActRequest> = {},
  ): BrowserActRequest => ({ sessionId: 's59', snapshot: 's1', steps, ...extra });

  it('types into a field, keeps the snapshot id and reports a small changed diff', async () => {
    const { service, state, root } = serviceWithState();
    await service.open('s59');
    await service.navigate('s59', state.url);
    const first = await service.snapshot('s59');
    expect(first.snapshot).toBe('s1');

    const change = await service.act(
      's59',
      request([{ kind: 'type', ref: 'e1', text: 'buyer@example.com' }]),
    );
    expect(state.email).toBe('buyer@example.com');
    expect(change.revision).toBe(1);
    expect(change.snapshot).toBeUndefined();
    expect(change.steps[0]).toMatchObject({ kind: 'type', ref: 'e1' });
    expect(change.changed).toEqual(['- textbox "Email" value="buyer@example.com" @e1']);
    // The same snapshot id and refs still work for the next step of a batch.
    expect((await service.snapshot('s59', { offset: 1, snapshot: 's1' })).snapshot).toBe('s1');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('clicks through CDP and returns a fresh full snapshot after a navigation', async () => {
    const { service, state, root } = serviceWithState();
    state.navigateOnClick = true;
    await service.open('s59');
    await service.navigate('s59', state.url);
    await service.snapshot('s59');

    const change = await service.act('s59', request([{ kind: 'click', ref: 'e2' }]));
    expect(state.clicked).toBe(true);
    expect(change.revision).toBe(2);
    expect(change.url).toBe('https://shop.example/orders');
    expect(change.title).toBe('Orders');
    expect(change.snapshot?.snapshot).toBe('s2');
    // The old ref is stale after the navigation.
    await expect(
      service.act('s59', request([{ kind: 'type', ref: 'e1', text: 'x' }])),
    ).rejects.toThrow(/stale|take a new snapshot/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reports a dialog the click opened, and answers it on the next call', async () => {
    const { service, state, root } = serviceWithState();
    state.dialogOnClick = true;
    await service.open('s59');
    await service.navigate('s59', state.url);
    await service.snapshot('s59');

    const opened = await service.act('s59', request([{ kind: 'click', ref: 'e2' }]));
    expect(opened.dialog).toEqual({ type: 'confirm', text: 'Delete this item?' });
    expect(opened.snapshot).toBeUndefined();

    const answered = await service.act(
      's59',
      request([{ kind: 'dialog', accept: false }], { snapshot: undefined }),
    );
    expect(answered.steps[0]!.status).toBe('Dismissed the dialog');
    expect(answered.dialog).toBeUndefined();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reads the target facts for the classifier without page text', async () => {
    const { service, state, root } = serviceWithState();
    await service.open('s59');
    await service.navigate('s59', state.url);
    await service.snapshot('s59');

    const target = await service.inspectTarget('s59', {
      sessionId: 's59',
      snapshot: 's1',
      ref: 'e2',
    });
    expect(target).toMatchObject({
      role: 'button',
      name: 'Place order',
      form: { method: 'post', action: 'https://shop.example/order' },
      cookieBanner: false,
      payment: false,
    });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('uploads a file only from the sandbox folders', async () => {
    const { service, state, root } = serviceWithState();
    await service.open('s59');
    await service.navigate('s59', state.url);
    await service.snapshot('s59');
    const file = path.join(root, 'cv.pdf');
    fs.writeFileSync(file, 'pdf');

    await expect(
      service.act('s59', request([{ kind: 'upload', ref: 'e1', path: file }])),
    ).rejects.toThrow(/outside the sandbox/);
    // A workspace file is allowed; this test only proves the confinement, not Chromium's read.
    fs.rmSync(root, { recursive: true, force: true });
  });
});

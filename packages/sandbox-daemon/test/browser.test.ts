import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
});

describe('the browser deadline (F09, S57)', () => {
  it('waits for an abandoned launch and kills the context it still creates', async () => {
    let closed = false;
    const page = {
      goto: async () => undefined,
      title: async () => 'Fixture',
      viewportSize: () => ({ width: 1920, height: 1080 }),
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

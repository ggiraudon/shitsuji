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

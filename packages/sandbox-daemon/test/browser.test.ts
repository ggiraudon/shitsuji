import { describe, expect, it } from 'vitest';
import { SerialQueue } from '../src/browser.js';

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

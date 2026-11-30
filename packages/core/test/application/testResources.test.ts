import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  MAX_AGE_MS,
  isProcessAlive,
  isStaleTestResource,
  testLabelFlags,
  testLabels,
} from '../integration/testResources.js';

describe('integration test resource cleanup (#162)', () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const startedAt = (msAgo: number) => new Date(now - msAgo).toISOString();
  const labels = (extra: Record<string, string | undefined> = {}) => ({
    'shitsuji.test': '1',
    'shitsuji.test.pid': '4242',
    'shitsuji.test.started': startedAt(60_000),
    ...extra,
  });

  it('labels a new resource with the creating process and its start time', () => {
    const started = new Date(now);
    expect(testLabels(4242, started)).toEqual({
      'shitsuji.test': '1',
      'shitsuji.test.pid': '4242',
      'shitsuji.test.started': started.toISOString(),
    });
    expect(testLabelFlags(4242, started)).toEqual([
      '--label',
      'shitsuji.test=1',
      '--label',
      'shitsuji.test.pid=4242',
      '--label',
      `shitsuji.test.started=${started.toISOString()}`,
    ]);
  });

  it('never claims a resource without the test label', () => {
    expect(
      isStaleTestResource({ 'shitsuji.test.pid': '4242' }, { isAlive: () => false, now }),
    ).toBe(false);
    expect(isStaleTestResource({}, { isAlive: () => false, now })).toBe(false);
  });

  it('keeps a resource whose owning run is still alive', () => {
    expect(
      isStaleTestResource(labels(), {
        isAlive: (pid) => pid === 4242,
        now,
      }),
    ).toBe(false);
  });

  it('removes a resource whose owning run is gone', () => {
    expect(
      isStaleTestResource(labels(), {
        isAlive: () => false,
        now,
      }),
    ).toBe(true);
  });

  it('removes an old resource even if its pid looks alive (pid reuse, hung run)', () => {
    expect(
      isStaleTestResource(labels({ 'shitsuji.test.started': startedAt(MAX_AGE_MS + 1) }), {
        isAlive: () => true,
        now,
      }),
    ).toBe(true);
    expect(
      isStaleTestResource(labels({ 'shitsuji.test.started': startedAt(MAX_AGE_MS - 1) }), {
        isAlive: () => true,
        now,
      }),
    ).toBe(false);
  });

  it('removes labels from before the pid scheme, whatever their age', () => {
    // No pid: the resource cannot prove an owner, so it goes even with a recent start.
    expect(isStaleTestResource({ 'shitsuji.test': '1' }, { isAlive: () => true, now })).toBe(true);
    expect(
      isStaleTestResource(
        { 'shitsuji.test': '1', 'shitsuji.test.started': startedAt(60_000) },
        { isAlive: () => true, now },
      ),
    ).toBe(true);
    // A pid, but an old start: the age limit wins (pid reuse or a hung run).
    expect(
      isStaleTestResource(
        { 'shitsuji.test': '1', 'shitsuji.test.started': startedAt(MAX_AGE_MS + 1) },
        { isAlive: () => true, now },
      ),
    ).toBe(true);
  });

  it('treats an invalid pid as gone', () => {
    for (const pid of ['0', '-3', 'abc', '1.5']) {
      expect(
        isStaleTestResource(labels({ 'shitsuji.test.pid': pid }), {
          isAlive: () => true,
          now,
        }),
      ).toBe(true);
    }
  });

  it('tells a live process from a missing one', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
    expect(child.pid).toBeTypeOf('number');
    expect(isProcessAlive(child.pid!)).toBe(false);
  });
});

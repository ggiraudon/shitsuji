import { describe, expect, it } from 'vitest';
import {
  BROWSER_BATCH_LIMIT,
  browserBatchProblem,
  stepCommits,
} from '../../src/application/browser/BrowserBatch.js';
import type { BrowserStep } from '../../src/ports/SandboxDriver.js';

const type = (ref: string): BrowserStep => ({ kind: 'type', ref, text: 'x' });
const click = (ref: string): BrowserStep => ({ kind: 'click', ref });

describe('the one-committing-step batch rule (F09, S59)', () => {
  it('allows fills alone', () => {
    expect(
      browserBatchProblem([
        type('e1'),
        { kind: 'select', ref: 'e2', option: 'France' },
        { kind: 'check', ref: 'e3' },
        { kind: 'press', key: 'Tab' },
      ]),
    ).toBeUndefined();
  });

  it('allows exactly one committing step, at the end', () => {
    expect(browserBatchProblem([type('e1'), click('e2')])).toBeUndefined();
    expect(browserBatchProblem([click('e2')])).toBeUndefined();
  });

  it('refuses a batch with a committing step before the end', () => {
    expect(browserBatchProblem([click('e1'), type('e2')])).toMatch(/must end with its committing/);
    expect(
      browserBatchProblem([type('e1'), { kind: 'press', key: 'Enter', ref: 'e2' }, click('e3')]),
    ).toMatch(/at most one committing/);
  });

  it('refuses two committing steps and says to split the batch', () => {
    expect(browserBatchProblem([click('e1'), click('e2')])).toMatch(/split the batch/);
    expect(browserBatchProblem([click('e1'), { kind: 'dialog', accept: true }])).toMatch(
      /at most one committing/,
    );
  });

  it('refuses an empty or oversized batch', () => {
    expect(browserBatchProblem([])).toMatch(/at least one step/);
    const many = Array.from({ length: BROWSER_BATCH_LIMIT + 1 }, (_, index) =>
      type(`e${index + 1}`),
    );
    expect(browserBatchProblem(many)).toMatch(/at most 10 steps/);
  });

  it('counts only the committing kinds and keys', () => {
    expect(stepCommits(click('e1'))).toBe(true);
    expect(stepCommits({ kind: 'dialog', accept: true })).toBe(true);
    expect(stepCommits({ kind: 'dialog', accept: false })).toBe(false);
    expect(stepCommits({ kind: 'press', key: 'Enter' })).toBe(true);
    expect(stepCommits({ kind: 'press', key: 'Space' })).toBe(true);
    expect(stepCommits({ kind: 'press', key: 'Tab' })).toBe(false);
    expect(stepCommits(type('e1'))).toBe(false);
    expect(stepCommits({ kind: 'check', ref: 'e1' })).toBe(false);
    expect(stepCommits({ kind: 'upload', ref: 'e1', path: 'a.txt' })).toBe(false);
  });
});

import type { BrowserStep } from '../../ports/SandboxDriver.js';
import { isCommittingKey } from './BrowserEffectClassifier.js';

/** `browser.act` carries at most this many steps (F09, S59). */
export const BROWSER_BATCH_LIMIT = 10;

/**
 * Why a batch is not allowed, or undefined when it is (F09, S59): a batch may contain at most one
 * committing step and that step must be last, so one call cannot bury several outside actions behind
 * a single trust decision. The model splits a multi-commit sequence into separate calls.
 */
export function browserBatchProblem(steps: readonly BrowserStep[]): string | undefined {
  if (steps.length === 0) return 'a batch needs at least one step';
  if (steps.length > BROWSER_BATCH_LIMIT) {
    return `a batch carries at most ${BROWSER_BATCH_LIMIT} steps`;
  }
  const committing = steps
    .map((step, index) => ({ step, index }))
    .filter(({ step }) => stepCommits(step));
  if (committing.length === 0) return undefined;
  if (committing.length > 1) {
    return (
      'a batch may contain at most one committing step (a click, an accepted dialog or Enter), and ' +
      'it must be last; split the batch into separate calls'
    );
  }
  if (committing[0]!.index !== steps.length - 1) {
    return 'the batch must end with its committing step; move it to the end or split the batch';
  }
  return undefined;
}

/**
 * True when a step can commit something outside. The same rule the wire schema uses, kept here so
 * the tool and its unit tests share it with the classifier.
 */
export function stepCommits(step: BrowserStep): boolean {
  if (step.kind === 'click') return true;
  if (step.kind === 'dialog') return step.accept === true;
  if (step.kind === 'press') return step.key !== undefined && isCommittingKey(step.key);
  return false;
}

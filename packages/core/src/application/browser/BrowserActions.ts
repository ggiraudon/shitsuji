import { asId, type SessionId } from '../../domain/model/ids.js';
import type {
  BrowserCapability,
  BrowserPageChange,
  BrowserSession,
  BrowserStep,
} from '../../ports/SandboxDriver.js';
import type { ToolContext, ToolEffect, ToolOutput } from '../../ports/Tool.js';
import type { ApprovalService } from '../trust/ApprovalService.js';
import { actionRequest } from '../trust/ActionRequest.js';
import { runTrustedAction } from '../trust/TrustService.js';
import { PolicyOnlyTrust, type TrustPolicy } from '../trust/TrustPolicy.js';
import { browserBatchProblem, stepCommits } from './BrowserBatch.js';
import {
  BrowserEffectClassifier,
  isCommittingKey,
  type BrowserStepClassification,
} from './BrowserEffectClassifier.js';
import { browserError, describeStep, errorWithRemedy, formatChange } from './BrowserOutput.js';
import { BrowserOwnerControlError } from './BrowserStepBarrier.js';
import type { BrowserStepBarrier } from './BrowserStepBarrier.js';

/** What the acting tools need; composition fills the trust and the barrier. */
export interface BrowserActionDeps {
  /** The driver's browser. */
  browser: BrowserCapability;
  /** Stops a batch at the next step while the owner has the browser (S60). */
  barrier: BrowserStepBarrier;
  /** The trust policy; a bare policy engine refuses an outside step when nothing can judge. */
  trust?: TrustPolicy;
  /** Records the end of an approved step. */
  approvals?: ApprovalService;
  /** The F09 classifier; one instance is stateless. */
  classifier?: BrowserEffectClassifier;
}

/** What one tool call asks to run. */
export interface BrowserActionRequest {
  /** The tool's dotted name, for the trust request. */
  tool: string;
  /** The session whose browser acts. */
  sessionId: string;
  /** The snapshot the refs belong to. */
  snapshot?: string;
  /** One to ten steps; the batch rule is enforced here as well as in the schema. */
  steps: readonly BrowserStep[];
  /** How long the last step may wait for a navigation; 300 ms by default. */
  settleMs?: number;
  /** The turn context: ids, signal and logger. */
  ctx: ToolContext;
}

/**
 * Runs the committing tools (F09, S59). Every step passes `BrowserStepBarrier.beforeStep()` just
 * before it changes the page, so an owner takeover stops the batch at the next step. A committing
 * step is classified from its live target before it runs; only an `external` or `payment` result
 * reaches the trust service, which may show a card and pause the turn. A refusal leaves the earlier
 * fills in place and says which step did not run.
 *
 * Steps are sent to the daemon one at a time: that is what makes the barrier and the classifier sit
 * between two steps of one model call. The daemon serializes them anyway, and refs stay valid until
 * the page navigates.
 */
export class BrowserActions {
  private readonly trust: TrustPolicy;
  private readonly classifier: BrowserEffectClassifier;

  constructor(private readonly deps: BrowserActionDeps) {
    this.trust = deps.trust ?? new PolicyOnlyTrust();
    this.classifier = deps.classifier ?? new BrowserEffectClassifier();
  }

  /** Runs a batch or a single step, and answers one status plus one change report. */
  async run(request: BrowserActionRequest): Promise<ToolOutput> {
    const problem = browserBatchProblem(request.steps);
    if (problem) return errorWithRemedy(`The batch was not run: ${problem}.`, 'split the batch');
    let session: BrowserSession;
    try {
      session = await this.deps.browser.open(asId<SessionId>(request.sessionId));
    } catch (error) {
      return browserError('The browser could not be opened', error);
    }

    const collected = new ChangeReport();
    collected.sessionId = request.sessionId;
    const statuses: string[] = [];
    let effect: ToolEffect = 'write_local';
    for (const [index, step] of request.steps.entries()) {
      const last = index === request.steps.length - 1;
      try {
        // The barrier is read on every step: Take control between two steps stops here.
        this.deps.barrier.beforeStep();
        let classification: BrowserStepClassification | undefined;
        if (stepCommits(step)) {
          classification = await this.classify(session, request.snapshot, step);
          effect = classification.effect;
          if (classification.effect === 'external' || classification.effect === 'payment') {
            const trusted = await runTrustedAction({
              policy: this.trust,
              ...(this.deps.approvals && { approvals: this.deps.approvals }),
              request: actionRequest({
                tool: request.tool,
                arguments: {
                  ...(request.snapshot && { snapshot: request.snapshot }),
                  step: { ...step },
                  target: classification.target,
                },
                effect: classification.effect,
                target: 'desktop',
              }),
              check: {
                turnId: request.ctx.turnId,
                sessionId: request.ctx.sessionId,
                signal: request.ctx.signal,
                ...(request.ctx.background !== undefined && { background: request.ctx.background }),
              },
              tool: request.tool,
              log: request.ctx.log,
              run: () =>
                session.act([step], {
                  ...(request.snapshot && { snapshot: request.snapshot }),
                  settleMs: last ? (request.settleMs ?? 300) : 0,
                }),
            });
            if (!trusted.ran) {
              return this.stopped(
                statuses,
                index,
                request.steps.length,
                step,
                `${trusted.reason} The step was not run.`,
                trusted.decision.actionHash,
              );
            }
            collected.absorb(trusted.result);
            statuses.push(...trusted.result.steps.map((result) => result.status));
            if (this.shouldStop(trusted.result, last, request.steps[index + 1])) {
              return this.output(collected, statuses, effect, {
                note: 'The page changed; the remaining steps did not run. Take a new snapshot.',
              });
            }
            continue;
          }
        }
        const change = await session.act([step], {
          ...(request.snapshot && { snapshot: request.snapshot }),
          settleMs: last ? (request.settleMs ?? 300) : 0,
        });
        collected.absorb(change);
        statuses.push(...change.steps.map((result) => result.status));
        if (this.shouldStop(change, last, request.steps[index + 1])) {
          return this.output(collected, statuses, effect, {
            note: change.dialog
              ? 'The page is waiting for an answer; the remaining steps did not run.'
              : 'The page changed; the remaining steps did not run. Use the fresh snapshot above ' +
                'for new refs, or take a new one.',
          });
        }
      } catch (error) {
        if (error instanceof BrowserOwnerControlError) {
          return this.stopped(
            statuses,
            index,
            request.steps.length,
            step,
            error.message,
            undefined,
          );
        }
        const output = browserError(
          `The batch stopped before step ${index + 1} of ${request.steps.length} (${describeStep(step)})`,
          error,
        );
        return {
          ...output,
          content: statuses.length ? `${statuses.join('\n')}\n${output.content}` : output.content,
        };
      }
    }
    return this.output(collected, statuses, effect);
  }

  /** Classifies the batch's committing step from the live target, before it runs. */
  private async classify(
    session: BrowserSession,
    snapshot: string | undefined,
    step: BrowserStep,
  ): Promise<BrowserStepClassification> {
    const needsTarget =
      step.kind === 'click' ||
      (step.kind === 'press' && step.key !== undefined && isCommittingKey(step.key));
    if (!needsTarget || step.ref === undefined || snapshot === undefined) {
      return this.classifier.classify({ step });
    }
    const target = await session.inspectTarget({ snapshot, ref: step.ref });
    return this.classifier.classify({ step, target });
  }

  /** True when the next step cannot use the refs it has, or a dialog blocks the page. */
  private shouldStop(
    change: BrowserPageChange,
    last: boolean,
    next: BrowserStep | undefined,
  ): boolean {
    if (last || !next) return false;
    if (change.dialog && next.kind !== 'dialog') return true;
    // A full snapshot means the page navigated (or changed too much); old refs are gone.
    return change.snapshot !== undefined;
  }

  /** The successful answer: statuses, the change report, and the observation marker. */
  private output(
    collected: ChangeReport,
    statuses: readonly string[],
    effect: ToolEffect,
    options: { note?: string } = {},
  ): ToolOutput {
    const change = collected.toChange();
    const content = [formatChange(change, statuses), ...(options.note ? [options.note] : [])].join(
      '\n',
    );
    return {
      content,
      data: {
        steps: statuses.length,
        effect,
        added: change.added.length,
        removed: change.removed.length,
        changed: change.changed.length,
        ...(change.snapshot && { snapshot: change.snapshot.snapshot }),
      },
      observation: {
        target: `browser:${collected.sessionId}`,
        label: `page ${change.snapshot?.title || change.title || 'after an action'} after ${
          statuses[0] ?? 'an action'
        }`,
      },
    };
  }

  /** A step did not run: keep the earlier fills, name the step and the reason. */
  private stopped(
    statuses: readonly string[],
    index: number,
    total: number,
    step: BrowserStep,
    reason: string,
    actionHash: string | undefined,
  ): ToolOutput {
    const head = statuses.length ? `${statuses.join('\n')}\n` : '';
    return {
      content:
        `${head}Step ${index + 1} of ${total} (${describeStep(step)}) did not run: ${reason}\n` +
        'Remedy: ' +
        (index === 0
          ? 'ask the owner to approve it, or try a different action.'
          : 'the earlier steps stay; ask the owner to approve it, or continue from the current page ' +
            'without resending them.'),
      isError: true,
      data: { steps: statuses.length, stoppedAt: index + 1, ...(actionHash && { actionHash }) },
    };
  }
}

/** Accumulates the per-step replies into one report for the model. */
class ChangeReport {
  /** Set by `run` before the first step, so the observation target is right. */
  sessionId = '';
  revision = 0;
  url?: string;
  title?: string;
  dialog?: { type: string; text: string };
  focused?: { ref?: string; role: string; name: string };
  snapshot?: BrowserPageChange['snapshot'];
  private readonly added = new Set<string>();
  private readonly removed = new Set<string>();
  private readonly changed = new Set<string>();

  /** Folds one daemon reply in, keeping the last page state and every distinct diff line. */
  absorb(change: BrowserPageChange): void {
    this.revision = change.revision;
    this.url ??= change.url;
    this.title ??= change.title;
    if (change.dialog) this.dialog = change.dialog;
    if (change.focused) this.focused = change.focused;
    if (change.snapshot) this.snapshot = change.snapshot;
    for (const line of change.added) this.added.add(line);
    for (const line of change.removed) this.removed.add(line);
    for (const line of change.changed) this.changed.add(line);
  }

  toChange(): BrowserPageChange {
    return {
      revision: this.revision,
      ...(this.url && { url: this.url }),
      ...(this.title && { title: this.title }),
      ...(this.dialog && { dialog: this.dialog }),
      ...(this.focused && { focused: this.focused }),
      ...(this.snapshot && { snapshot: this.snapshot }),
      steps: [],
      added: [...this.added],
      removed: [...this.removed],
      changed: [...this.changed],
    };
  }
}

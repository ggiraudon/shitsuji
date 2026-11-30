import { serializeError } from '../../domain/errors.js';
import {
  asId,
  type ApprovalId,
  type OwnerId,
  type SessionId,
  type TurnId,
} from '../../domain/model/ids.js';
import type { Logger } from '../../ports/Logger.js';
import type { MessageRepository } from '../../ports/Repositories.js';
import type { TrustBasis, TrustDecision } from '../../ports/Tool.js';
import { AuthorityResolver, type Authority } from './Authority.js';
import type { ActionRequest } from './ActionRequest.js';
import type { ApprovalService } from './ApprovalService.js';
import type { PolicyEngine } from './PolicyEngine.js';
import { QuoteVerifier } from './QuoteVerifier.js';
import type { StandingRule } from './StandingRule.js';
import type { TrustJudge } from './TrustJudge.js';
import type { TrustCheck, TrustPolicy } from './TrustPolicy.js';

const none: TrustBasis = { kind: 'none' };

/** Where the owner's words come from. The server reads the session's transcript. */
export interface AuthoritySource {
  /** The owner's quoted words and standing rules that apply to this call. */
  forTurn(check: TrustCheck): Promise<Authority>;
}

/** Reads one session's transcript and keeps the owner's own words (F11, S35). */
export class SessionAuthority implements AuthoritySource {
  constructor(
    /** The transcript to read; only the last 200 messages are considered. */
    private readonly messages: MessageRepository,
    /** Turns messages into quotes and rule references; stateless by default. */
    private readonly resolver: AuthorityResolver = new AuthorityResolver(),
    /** Standing rules, when F16 stores them; none yet. */
    private readonly rules: () => Promise<readonly StandingRule[]> = async () => [],
  ) {}

  /** Resolves the quotes for one call from the session's recent owner messages and the rules. */
  async forTurn(check: TrustCheck): Promise<Authority> {
    const messages = await this.messages.listBySession(asId<SessionId>(check.sessionId), {
      limit: 200,
    });
    return this.resolver.resolve({ messages, rules: await this.rules() });
  }
}

/** What the service needs: the policy engine, a source of the owner's words, and the ask paths. */
export interface TrustServiceDeps {
  /** The deterministic rules; its `judge` verdict is the only one the service escalates. */
  engine: PolicyEngine;
  /** Reads the owner's words for the turn. */
  authority: AuthoritySource;
  /** The model judge; without one a `judge` verdict becomes `ask`. */
  judge?: TrustJudge;
  /** Asks the owner when the policy or the judge says ask (F11, S36). */
  approvals?: ApprovalService;
  /** The owner who answers cards; one per install today. */
  ownerId: OwnerId;
  /** Structured logger; every decision and every failed path is reported here. */
  log: Logger;
  /** How long background work may wait for the owner before the card expires (default 30 s, #51). */
  backgroundApprovalWaitMs?: number;
}

/**
 * The trust decision for one action (F11, S35): the deterministic engine answers most calls; a
 * `judge` verdict goes to the model judge with the owner's words, and its allow stands only if
 * QuoteVerifier finds the quote. Any failure on the way — the transcript, the judge, a bad quote —
 * becomes ask, never allow.
 */
export class TrustService implements TrustPolicy {
  /** Checks that a judge's quote is verbatim from the owner's words in this turn. */
  private readonly verifier = new QuoteVerifier();

  constructor(
    /** The engine, authority source, judge and approval service; `createShitsuji` wires them. */
    private readonly deps: TrustServiceDeps,
  ) {}

  /** How long a background call waits for an approval before its card expires. */
  private get backgroundWaitMs(): number {
    return this.deps.backgroundApprovalWaitMs ?? 30_000;
  }

  /**
   * Decides one call: engine first, then the judge if the engine asked for it, then the owner if the
   * verdict still says ask. Any failure on the way yields `ask`, never `allow`.
   */
  async decide(request: ActionRequest, check: TrustCheck): Promise<TrustDecision> {
    let authority: Authority;
    try {
      authority = await this.deps.authority.forTurn(check);
    } catch (error) {
      this.deps.log.error('Could not read the authority for a trust decision', {
        tool: request.tool,
        error: serializeError(error),
      });
      return this.record(request, {
        verdict: 'ask',
        basis: none,
        reason: "The owner's words could not be read, so the owner is asked.",
        actionHash: request.hash,
      });
    }

    const decided = this.deps.engine.decide(request, authority.rules);
    const final =
      decided.verdict === 'judge' ? await this.judge(request, authority, decided, check) : decided;
    return this.record(request, await this.askOwnerIfNeeded(final, request, check));
  }

  /**
   * An `ask` verdict becomes a durable card and a wait (F11, S36). A yes allows this exact action; a
   * no or an expiry refuses it; any failure to ask refuses rather than running unasked.
   */
  private async askOwnerIfNeeded(
    decision: TrustDecision,
    request: ActionRequest,
    check: TrustCheck,
  ): Promise<TrustDecision> {
    if (decision.verdict !== 'ask' || !this.deps.approvals) return decision;
    const turnId = asId<TurnId>(check.turnId);
    let prior;
    try {
      prior = await this.deps.approvals.declinedFor(turnId, request.hash);
    } catch {
      prior = undefined; // the fence is an optimisation; asking again is still correct
    }
    if (prior) {
      return {
        verdict: 'deny',
        basis: none,
        reason: 'The owner declined this action earlier in the turn.',
        actionHash: request.hash,
      };
    }
    let approval;
    try {
      approval = await this.deps.approvals.request(
        {
          ownerId: this.deps.ownerId,
          turnId,
          sessionId: asId<SessionId>(check.sessionId),
          action: request,
          ...(decision.reason && { reason: decision.reason }),
        },
        check.signal,
        check.background ? { timeoutMs: this.backgroundWaitMs } : {},
      );
    } catch (error) {
      this.deps.log.error('Could not ask the owner to approve an action', {
        tool: request.tool,
        error: serializeError(error),
      });
      return {
        verdict: 'ask',
        basis: none,
        reason: 'The owner could not be asked for an approval, so the action cannot run.',
        actionHash: request.hash,
      };
    }

    switch (approval.status) {
      case 'approved':
        return {
          verdict: 'allow',
          basis: { kind: 'owner', detail: 'the owner approved this exact action' },
          actionHash: request.hash,
          approvalId: approval.id,
        };
      case 'declined':
        return {
          verdict: 'deny',
          basis: none,
          reason: 'The owner declined this action.',
          actionHash: request.hash,
        };
      default:
        return {
          verdict: 'deny',
          basis: none,
          reason: 'The approval expired before the owner answered, so the action did not run.',
          actionHash: request.hash,
        };
    }
  }

  /**
   * The judge path: asks the model judge, accepts an allow only with a verified quote (or, for a
   * profile that does not require one, on the judge's word), and asks the owner otherwise.
   */
  private async judge(
    request: ActionRequest,
    authority: Authority,
    engine: TrustDecision,
    check: TrustCheck,
  ): Promise<TrustDecision> {
    if (!this.deps.judge) {
      return {
        verdict: 'ask',
        basis: none,
        reason: 'No trust judge is configured, so the owner is asked.',
        actionHash: request.hash,
      };
    }
    const judged = await this.deps.judge.judge(request, authority, {
      ...(engine.quoteRequired !== undefined && { quoteRequired: engine.quoteRequired }),
      signal: check.signal,
      turnId: check.turnId,
      sessionId: check.sessionId,
    });

    if (judged.verdict !== 'allow') {
      return {
        verdict: judged.verdict,
        basis: none,
        reason:
          judged.reason ??
          (judged.verdict === 'deny'
            ? 'The trust judgement refused the action.'
            : 'The trust judgement asks the owner.'),
        actionHash: request.hash,
      };
    }

    if (judged.quote && this.verifier.verify(judged.quote, authority)) {
      return {
        verdict: 'allow',
        basis: { kind: 'quote', detail: judged.quote },
        actionHash: request.hash,
      };
    }
    if (!engine.quoteRequired && !judged.quote) {
      // A trusted profile may let a change to Shitsuji itself run on the judge's word alone.
      return {
        verdict: 'allow',
        basis: { kind: 'policy', detail: 'the trust judge allowed it without a quote' },
        actionHash: request.hash,
      };
    }
    return {
      verdict: 'ask',
      basis: none,
      reason: judged.quote
        ? "The quote the trust judgement allowed with is not the owner's words, so the owner is asked."
        : "The trust judgement allowed the action without the owner's words, so the owner is asked.",
      actionHash: request.hash,
    };
  }

  /** Logs every decision with its basis; the receipt keeps it too (F11, S22). */
  private record(request: ActionRequest, decision: TrustDecision): TrustDecision {
    const context = {
      tool: request.tool,
      verdict: decision.verdict,
      basis: decision.basis.kind,
      ...(decision.actionHash && { actionHash: decision.actionHash }),
    };
    if (decision.verdict === 'allow') this.deps.log.debug('Trust decision', context);
    else this.deps.log.info('Trust decision', { ...context, reason: decision.reason });
    return decision;
  }
}

/** The result of running one action through the trust policy: it ran, or it was refused. */
export type TrustedActionResult<T> =
  | {
      /** The action ran and returned this value. */
      ran: true;
      /** What the tool produced. */
      result: T;
      /** The decision that allowed it. */
      decision: TrustDecision;
    }
  | {
      /** The action did not run. */
      ran: false;
      /** The decision that refused it (or asked and was not approved). */
      decision: TrustDecision;
      /** A line for the model: why it did not run. */
      reason: string;
    };

/** What one trusted action needs. */
export interface TrustedActionInput<T> {
  /** The trust policy: the service in production, a fake in a test. */
  policy: TrustPolicy;
  /** Records the end of an approved action; absent when the graph has no approvals. */
  approvals?: ApprovalService;
  /** The exact action, already hashed. */
  request: ActionRequest;
  /** The turn and signal the decision is about. */
  check: TrustCheck;
  /** The tool's name, for the finish failure log. */
  tool: string;
  /** Where a failed approval finish is reported. */
  log: Logger;
  /** Runs the action only after an allow. */
  run: () => Promise<T>;
}

/**
 * The trust wrapper for a step inside a tool (S59), with the same semantics as `TrustMiddleware`:
 * an allow runs the work, a refusal does not, and an approved action is reported executed or
 * uncertain. The browser batches use it for their one committing step, which is classified from the
 * live target first; a refusal leaves the earlier fills in place.
 */
export async function runTrustedAction<T>(
  input: TrustedActionInput<T>,
): Promise<TrustedActionResult<T>> {
  const decision = await input.policy.decide(input.request, input.check);
  if (decision.verdict !== 'allow') {
    return {
      ran: false,
      decision,
      reason:
        decision.reason ??
        `${input.request.tool} did not run because it needs the owner's approval.`,
    };
  }
  try {
    const result = await input.run();
    await finishApproval(input, decision, true);
    return { ran: true, result, decision };
  } catch (error) {
    await finishApproval(input, decision, false);
    throw error;
  }
}

/** Records what became of an approved step; a failed write must not hide the step's outcome. */
async function finishApproval<T>(
  input: TrustedActionInput<T>,
  decision: TrustDecision,
  succeeded: boolean,
): Promise<void> {
  if (!decision.approvalId || !input.approvals) return;
  try {
    await input.approvals.finish(asId<ApprovalId>(decision.approvalId), succeeded);
  } catch (error) {
    input.log.error('Could not record the end of an approved action', {
      approvalId: decision.approvalId,
      tool: input.tool,
      error: serializeError(error),
    });
  }
}

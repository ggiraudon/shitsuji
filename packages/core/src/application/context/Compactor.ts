import { serializeError } from '../../domain/errors.js';
import type { Message } from '../../domain/model/Message.js';
import { textOf } from '../../domain/model/Message.js';
import type { Session } from '../../domain/model/Session.js';
import { coveredCount } from '../../domain/model/Session.js';
import type { Turn } from '../../domain/model/Turn.js';
import type { MessageId, SessionId, TurnId } from '../../domain/model/ids.js';
import type { Clock } from '../../ports/Clock.js';
import type { Logger } from '../../ports/Logger.js';
import type { SessionRepository, TurnEventRepository } from '../../ports/Repositories.js';
import type { ModelRouter } from '../models/ModelRouter.js';

/** The most words a summarise reply may have; a longer one is re-asked once (#153). */
const SUMMARY_WORDS = 200;
/** How much of a tool result the summarise prompt keeps; trees are not worth carrying (#153). */
const TOOL_HEAD_CHARS = 300;

/** A fresh summary of the older transcript and the last message it covers. */
export interface Compaction {
  /** The rolling summary after folding in the new messages. */
  summary: string;
  /** The id of the newest message the summary now covers: the new watermark. */
  lastMessageId: MessageId;
}

/**
 * What the visible transcript must fit: the model's window when the catalogue knows it, and the most
 * messages a model call sends. Going over either one starts a compaction.
 */
export interface CompactionBudget {
  /** The chat model's context window, in tokens. */
  contextWindow?: number;
  /** The most messages a model call may send, from `historyLimit`. */
  maxMessages?: number;
}

/** What the compactor needs: the model router, the session store, the clock and its limits. */
export interface CompactorDeps {
  /** Calls the `summarize` purpose; a failure is logged, never fatal to the turn. */
  models: ModelRouter;
  /** Reads and writes the session's summary and watermark. */
  sessions: SessionRepository;
  /** Injected clock for the summary's timestamp. */
  clock: Clock;
  /** Structured logger; a failed summary is reported here. */
  log: Logger;
  /** Compact when the visible transcript passes this fraction of the context window. */
  threshold?: number;
  /** Most characters of transcript sent to the summarize model in one request. */
  maxInputChars?: number;
  /** Most tokens the summary may take. */
  maxSummaryTokens?: number;
  /** Most words the summary may have; 200 by default, and over it is re-asked once (#153). */
  maxSummaryWords?: number;
  /** Most summarize requests in one compaction; one by default, so a turn spends at most one (#153). */
  maxRounds?: number;
  /** Records each summarize call's duration in the turn's events (#153). */
  turnEvents?: TurnEventRepository;
}

const CHARACTERS_PER_TOKEN = 4;

/**
 * Keeps a long conversation inside the model's window: when the visible transcript nears the window
 * or passes the message limit, it summarises the messages *older than the open request* into the
 * session's rolling summary and advances its watermark. The watermark only moves past messages that
 * a summarize request actually saw, in chunks that fit its input. The full transcript stays stored,
 * and the open request is never summarised away (F04 criterion 5, S23).
 */
export class Compactor {
  /** Fraction of the window that triggers a compaction; 0.75 by default. */
  private readonly threshold: number;
  /** Character budget of one summarize request; 24k by default. */
  private readonly maxInputChars: number;
  /** Output-token budget of the summary; 2048 by default, enough for reasoning plus the answer. */
  private readonly maxSummaryTokens: number;
  /** Most words the summary may have; over it the model is asked once more, then nothing is stored. */
  private readonly maxSummaryWords: number;
  /** How many summarize requests one compaction may make; one by default (#153). */
  private readonly maxRounds: number;
  /**
   * The turn whose compaction failed or came back empty, per session. One attempt per turn: a
   * model that cannot summarise must not add a call to every step of the turn (#150).
   */
  private readonly failedTurns = new Map<SessionId, TurnId>();
  /**
   * The turn whose compaction already succeeded, per session. A turn compacts at most once, so a
   * desktop turn never spends several moves of its critical path on summarizing (#153).
   */
  private readonly compactedTurns = new Map<SessionId, TurnId>();

  constructor(
    /** The model router, session store, logger and limit overrides. */
    private readonly deps: CompactorDeps,
  ) {
    this.threshold = deps.threshold ?? 0.75;
    this.maxInputChars = deps.maxInputChars ?? 24_000;
    this.maxSummaryTokens = deps.maxSummaryTokens ?? 2048;
    this.maxSummaryWords = deps.maxSummaryWords ?? SUMMARY_WORDS;
    this.maxRounds = deps.maxRounds ?? 1;
  }

  /** Whether the messages that would be sent need summarising to fit the budget. */
  needsCompaction(messages: readonly Message[], budget: CompactionBudget | number): boolean {
    const limits = asBudget(budget);
    // A known window decides by tokens; the message count only stands in when it is unknown, so a
    // desktop turn with many small messages does not trigger compaction on its own (#153).
    if (
      !limits.contextWindow &&
      limits.maxMessages &&
      visible(messages).length > limits.maxMessages
    ) {
      return true;
    }
    return this.overWindow(messages, limits);
  }

  /**
   * Summarises the session's older messages (skipping those already covered by the summary) and
   * stores the result. `transcript` must be the session's full messages, oldest first. A number is
   * read as the context window.
   */
  async compactIfNeeded(
    session: Session,
    turn: Turn,
    transcript: readonly Message[],
    budget: CompactionBudget | number,
    signal?: AbortSignal,
  ): Promise<Compaction | undefined> {
    const limits = asBudget(budget);
    const covered = coveredCount(transcript, session.summaryMessageId);
    const uncovered = transcript.slice(covered);
    if (!this.needsCompaction(uncovered, limits)) return undefined;
    // A failed summary is not retried in the same turn, however many steps it has.
    if (this.failedTurns.get(session.id) === turn.id) return undefined;
    // A turn compacts at most once: a long desktop turn must not summarize at every step (#153).
    if (this.compactedTurns.get(session.id) === turn.id) return undefined;

    // The open request and everything after it stay: only what came before this turn is summarised.
    const open = transcript.findIndex((m) => m.turnId === turn.id);
    let target = open === -1 ? transcript.length : open;
    // Over the message limit only (an unknown window): keep the newest half visible, so compaction
    // does not run every turn.
    if (!limits.contextWindow && limits.maxMessages && !this.overWindow(uncovered, limits)) {
      const keepFrom = transcript.length - Math.floor(limits.maxMessages / 2);
      target = Math.min(target, startOfExchange(transcript, keepFrom));
    }
    if (target <= covered) return undefined;

    let summary = session.summary;
    let count = covered;
    for (let round = 0; round < this.maxRounds && count < target; round++) {
      const end = chunkEnd(transcript, count, target, this.maxInputChars);
      const older = visible(transcript.slice(count, end));
      if (older.length) {
        const next = await this.summarise(session, turn, summary, older, signal);
        if (next === undefined) break; // failed or empty: keep what is already done
        summary = next;
      }
      count = end;
    }
    if (count === covered || !summary) return undefined;
    const lastMessageId = transcript[count - 1]!.id;
    await this.deps.sessions.setSummary(session.id, summary, lastMessageId);
    this.compactedTurns.set(session.id, turn.id);
    this.deps.log.info('Compacted the transcript', {
      sessionId: session.id,
      summarisedMessages: count - covered,
      summaryMessageId: lastMessageId,
    });
    return { summary, lastMessageId };
  }

  /** True when the transcript is over the message limit or past the window threshold. */
  private overWindow(messages: readonly Message[], { contextWindow }: CompactionBudget): boolean {
    if (!contextWindow || contextWindow <= 0) return false;
    return estimateTokens(messages) > contextWindow * this.threshold;
  }

  /** One summarize request folding `older` into `previous`; undefined when it failed. */
  private async summarise(
    session: Session,
    turn: Turn,
    previous: string | undefined,
    older: readonly Message[],
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const transcript = renderTranscript(older, this.maxInputChars);
    const first = await this.requestSummary(
      session,
      turn,
      summarisePrompt(previous, transcript, false),
      signal,
      1,
    );
    if (!first) return undefined;
    if (!this.overSummaryBudget(first)) return this.acceptSummary(session, first);

    // Over the word budget or cut off by the output limit: ask once for a shorter one, and never
    // store a cut summary (#153).
    const second = await this.requestSummary(
      session,
      turn,
      summarisePrompt(previous, transcript, true),
      signal,
      2,
    );
    if (second && !this.overSummaryBudget(second)) return this.acceptSummary(session, second);
    this.failedTurns.set(session.id, turn.id);
    this.deps.log.warn('The summary stayed over budget; keeping the previous one', {
      sessionId: session.id,
      turnId: turn.id,
      words: wordCount(first.text),
      finishReason: first.finishReason,
    });
    return undefined;
  }

  /** A summarize reply is unusable when it was cut off or is longer than the word budget. */
  private overSummaryBudget(reply: { text: string; finishReason: string }): boolean {
    return reply.finishReason === 'length' || wordCount(reply.text) > this.maxSummaryWords;
  }

  private acceptSummary(session: Session, reply: { text: string }): string {
    this.failedTurns.delete(session.id);
    return reply.text;
  }

  /**
   * One model call for a summary. A failure is logged and swallowed (a Stop still propagates), and
   * each call's duration goes to the turn's events so the timeline shows compaction time (#153).
   */
  private async requestSummary(
    session: Session,
    turn: Turn,
    prompt: string,
    signal: AbortSignal | undefined,
    attempt: number,
  ): Promise<{ text: string; finishReason: string } | undefined> {
    const started = Date.now();
    try {
      const { response } = await this.deps.models.complete(
        'summarize',
        {
          messages: [{ role: 'user', parts: [{ type: 'text', text: prompt }] }],
          temperature: 0.2,
          maxOutputTokens: this.maxSummaryTokens,
          // A summary needs no chain of thought. Without this, a reasoning model spends the whole
          // budget thinking and returns empty text (#150).
          reasoning: 'off',
          metadata: { turnId: turn.id, sessionId: session.id, background: turn.isBackground },
        },
        { signal },
      );
      const ms = Date.now() - started;
      const text = response.text.trim();
      await this.record(session, turn, {
        ms,
        words: wordCount(text),
        attempt,
        finishReason: response.finishReason,
      });
      if (!text) {
        this.failedTurns.set(session.id, turn.id);
        this.deps.log.warn(
          'Model returned an empty summary; keeping the full transcript for this turn',
          {
            sessionId: session.id,
            turnId: turn.id,
            finishReason: response.finishReason,
            outputTokens: response.usage?.outputTokens,
            reasoningTokens: response.usage?.reasoningTokens,
          },
        );
        return undefined;
      }
      return { text, finishReason: response.finishReason };
    } catch (error) {
      const ms = Date.now() - started;
      // A Stop must reach the caller; a failed summary is not a failed turn, and the full transcript
      // is still there, just larger.
      if (signal?.aborted) throw error;
      this.failedTurns.set(session.id, turn.id);
      await this.record(session, turn, { ms, attempt, error: true });
      this.deps.log.warn('Compaction failed; keeping the full transcript for now', {
        sessionId: session.id,
        turnId: turn.id,
        error: serializeError(error),
      });
      return undefined;
    }
  }

  /** The summarize call's duration in `turn_events`, best effort; it never fails a summary. */
  private async record(
    session: Session,
    turn: Turn,
    data: { ms: number; words?: number; attempt: number; finishReason?: string; error?: boolean },
  ): Promise<void> {
    if (!this.deps.turnEvents) return;
    try {
      await this.deps.turnEvents.append({
        turnId: turn.id,
        kind: 'summarize',
        data: { ...data, sessionId: session.id },
        at: this.deps.clock.now(),
      });
    } catch (error) {
      this.deps.log.warn('Could not record the summarize time', {
        sessionId: session.id,
        turnId: turn.id,
        error: serializeError(error),
      });
    }
  }
}

function asBudget(budget: CompactionBudget | number): CompactionBudget {
  return typeof budget === 'number' ? { contextWindow: budget } : budget;
}

function visible(messages: readonly Message[]): Message[] {
  return messages.filter((m) => !m.withdrawn);
}

/** The first owner message at or after `index`, so a cut never splits a tool call from its result. */
function startOfExchange(messages: readonly Message[], index: number): number {
  for (let i = Math.max(0, index); i < messages.length; i++) {
    if (messages[i]!.role === 'user') return i;
  }
  return messages.length;
}

/**
 * Where a summarize request starting at `from` ends: as many messages as fit `maxChars`, cut at the
 * start of an exchange when one fits, and always at least one message (a huge one is truncated).
 */
export function chunkEnd(
  messages: readonly Message[],
  from: number,
  to: number,
  maxChars: number,
): number {
  let chars = 0;
  let end = from;
  let boundary = -1;
  for (let i = from; i < to; i++) {
    const size = Math.min(lineOf(messages[i]!).length, maxChars) + 1;
    if (i > from && chars + size > maxChars) break;
    chars += size;
    end = i + 1;
    if (end < to && messages[end]!.role === 'user') boundary = end;
  }
  return end < to && boundary > from ? boundary : end;
}

/** Rough token count: four characters per token is close enough for a threshold. */
function estimateTokens(messages: readonly Message[]): number {
  let chars = 0;
  for (const message of messages) {
    if (message.withdrawn) continue;
    chars += textOf(message).length;
    for (const part of message.parts) {
      if (part.type === 'tool_result') chars += part.content.length;
    }
  }
  return Math.ceil(chars / CHARACTERS_PER_TOKEN);
}

function lineOf(m: Message): string {
  const who = m.author === 'owner' ? 'Owner' : m.author === 'assistant' ? 'Shitsuji' : 'System';
  const tools = m.parts
    .filter(
      (p): p is Extract<(typeof m.parts)[number], { type: 'tool_result' }> =>
        p.type === 'tool_result',
    )
    .map(toolLine)
    .join('\n');
  const text = [textOf(m), tools].filter(Boolean).join('\n');
  return `${who}: ${text}`;
}

/** A tool result as one short line; an observation becomes the same stub the context uses (#153). */
function toolLine(part: Extract<Message['parts'][number], { type: 'tool_result' }>): string {
  if (part.observation) return `Observation: ${part.observation.label}, superseded`;
  const clean = part.content.replace(/\s+/g, ' ').trim();
  const head = clean.length > TOOL_HEAD_CHARS ? `${clean.slice(0, TOOL_HEAD_CHARS)}…` : clean;
  return `Tool ${part.toolName ?? 'result'} ${part.isError ? 'failed' : 'ran'}: ${head}`;
}

/** The chunk as text. Only a single message larger than the whole budget is cut, at its end. */
function renderTranscript(messages: readonly Message[], maxChars: number): string {
  return messages
    .map((m) => {
      const line = lineOf(m);
      return line.length > maxChars ? `${line.slice(0, maxChars)} [cut]` : line;
    })
    .join('\n');
}

function wordCount(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

function summarisePrompt(
  previous: string | undefined,
  transcript: string,
  shorter: boolean,
): string {
  return [
    'You keep the running summary of a long conversation between the owner and Shitsuji, a personal assistant.',
    'Fold the new messages into the existing summary. Keep facts, names, dates, numbers, decisions and',
    'anything still open. Drop small talk. Do not include element refs, tree dumps or raw tool output:',
    'a screen or browser observation is one line. Reply with the summary only, as one block of plain',
    'text, in the third person, at most 200 words.',
    ...(shorter
      ? [
          '',
          'This is a second attempt and the previous reply was cut off or too long. Reply with at most',
          '200 words and nothing else; keep only the facts that still matter.',
        ]
      : []),
    '',
    'Existing summary:',
    previous?.trim() ? previous : '(none)',
    '',
    'New messages:',
    transcript,
  ].join('\n');
}

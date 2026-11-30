import type { Message } from './Message.js';
import type { MessageId, SessionId, ThreadId } from './ids.js';

/**
 * What a session is for. Limits and context differ per kind (F04, F15). Two things depend on it: the
 * per-turn model-call limit (`DEFAULT_STEP_LIMITS`: `chat` 40, `task` 200, `helper` 30, `schedule`
 * 40, `observer` 20) and the SOUL's session-kind fragments. Only `chat` is created today; the others
 * are for tasks, background checks and scheduled runs.
 */
export type SessionKind = 'chat' | 'task' | 'helper' | 'schedule' | 'observer';

/**
 * One line of work inside a thread: the main chat, a background task, a scheduled run… A session runs
 * one turn at a time; sessions run in parallel. Its messages are stored separately, so a `/new`
 * conversation starts clean without touching the thread's history.
 *
 * Created by `MessageIntake.startSession` (via `Agent.startSession`) and read back by the
 * repositories; the fields are plain data, not a state machine.
 */
export class Session {
  constructor(
    /** The session's id; a message, turn and approval all name it. */
    readonly id: SessionId,
    /** The thread that owns it; a session never moves between threads. */
    readonly threadId: ThreadId,
    /** Decides the step limit and the session-kind SOUL fragments. */
    readonly kind: SessionKind,
    /** When it was created, from the injected clock; the oldest `chat` session is the main one. */
    readonly createdAt: Date,
    /**
     * A rolling summary of older messages, once the transcript is compacted (F04). The messages
     * themselves stay in storage; the summary replaces them only in the model's context.
     */
    public summary?: string,
    /**
     * The newest message the summary covers: the compaction watermark, stored as an id rather than a
     * count so withdrawing, deleting or inserting a message elsewhere cannot move it (F04, #23). The
     * covered prefix is resolved against the transcript with {@link coveredCount}.
     */
    public summaryMessageId?: MessageId,
  ) {}
}

/**
 * How many of the session's oldest messages its summary covers, resolved from the watermark id
 * against `transcript` (oldest first). No watermark means nothing is covered.
 *
 * The fallback when the watermarked message is no longer in the transcript is zero: the summary
 * stays stored, but the next compaction folds the whole transcript into it again instead of trusting
 * a position that may point at the wrong message. Messages are append-only in normal use, so this
 * only happens after an out-of-band deletion.
 */
export function coveredCount(transcript: readonly Message[], summaryMessageId?: MessageId): number {
  if (!summaryMessageId) return 0;
  const index = transcript.findIndex((message) => message.id === summaryMessageId);
  return index === -1 ? 0 : index + 1;
}

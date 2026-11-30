-- 0010: the compaction watermark is the id of the last summarised message, not a count of messages.
-- A count pointed at the wrong place when a message was withdrawn, deleted or inserted out of order;
-- the id stays pinned to the message the summary actually covers (F04, #23).
--
-- Backfill: for every session with a summary, the message at position `summary_count` in insertion
-- order (the same order `listBySession` returns) is the last one that summary covers. A session whose
-- count is larger than its stored transcript keeps a null watermark; the next compaction then
-- rebuilds the summary from the start of the transcript rather than trusting a stale position.
--
-- No foreign key: the transcript is append-only in normal use, and a watermark left dangling by a
-- deletion must not block that deletion or fail the migration. Resolving a missing id covers zero
-- messages, which is the safe fallback documented in `Session` and the Compactor.
--
-- Forward-only: never edit this file once committed; add a new migration instead.

ALTER TABLE sessions ADD COLUMN summary_message_id text;

UPDATE sessions s
SET summary_message_id = m.id
FROM (
  SELECT session_id, id, row_number() OVER (PARTITION BY session_id ORDER BY seq) AS position
  FROM messages
) m
WHERE m.session_id = s.id
  AND s.summary IS NOT NULL
  AND s.summary_count > 0
  AND m.position = s.summary_count;

ALTER TABLE sessions DROP COLUMN summary_count;

-- Phrases recognized as empty are deleted with their audio (ADR-0181, note of 2026-12-16): breath,
-- clicks and keyboard noise the recorder cut as speech are of no use to anyone. From this release
-- the recognition deletes such a phrase right after its result (internal/conversations empty.go);
-- this is the queue of the ones stored before it.
--
-- crr_empty_backfill  conversations that have phrases recognized as empty (asr_status = 'done', no
--                     text). The hourly retention pass takes a batch at a time: deletes those
--                     phrases' objects, then their rows (the quota back), drops a finished
--                     conversation left without a word, and takes the conversation off the queue
--                     once none is left. A plain SQL DELETE would leave the objects in the store,
--                     hence the queue. Filled here by one read of crr_phrases (no lock beyond
--                     ACCESS SHARE: the intake goes on); old pods neither read nor write it.
--                     Phrases left empty by old pods during the rollout are not queued: the
--                     assembly of their conversation deletes them, and the archive hides them.

-- +goose Up
SET LOCAL lock_timeout = '10s';

CREATE TABLE crr_empty_backfill (
    conversation_id uuid PRIMARY KEY REFERENCES crr_conversations (id) ON DELETE CASCADE
);

INSERT INTO crr_empty_backfill (conversation_id)
SELECT DISTINCT conversation_id FROM crr_phrases
WHERE asr_status = 'done' AND btrim(coalesce(text, '')) = '';

-- +goose Down
DROP TABLE crr_empty_backfill;

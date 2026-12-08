-- RAG over recorded conversations, step 1 (ADR-0186 §1, §4, §8 step 1): chunks of a conversation
-- and their full-text index. A chunk is an index only — no readable text, no names: the remarks it
-- covers are read from crr_phrases under the visibility rule every time (Bound.Remark).
--
-- crr_chunks                       consecutive remarks of one conversation heard by the same people
--                                  (cut on every change of the set of people in the voice,
--                                  crr_presence): anyone heard all of a chunk or none of it. The
--                                  remarks are the conversation's phrases in (started_at, id) order
--                                  from (started_at, first_phrase_id) to (last_started_at,
--                                  last_phrase_id) — Bound.Chunk checks every one of them against
--                                  the reader's presence. No foreign key to crr_phrases (partitioned,
--                                  its key includes started_at): the range is resolved at read time.
--                                  ids are random: they never order anything in time (ADR-0181
--                                  §6.4). text_hash: of the remarks' texts — a rebuild keeps the rows
--                                  (and, from step 3, the vectors) of unchanged chunks.
-- crr_conversations.chunked_at     when the conversation was cut into chunks; NULL = to (re)cut. The
--                                  transcript's assembly resets it (a late phrase re-assembles it).
--                                  Existing conversations start NULL: the chunk pass backfills them
--                                  in batches (only workspaces with CRR_RAG, CRR_WORKSPACES).
--
-- A person's or a room's deletion marks the conversation deleted (deleted_at) before its rows go:
-- the trigger drops its chunks in that same transaction. Every other deletion (terms, the
-- workspace) deletes the conversation row and the chunks go by the cascade.

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE crr_conversations ADD COLUMN chunked_at timestamptz;

CREATE TABLE crr_chunks (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id uuid NOT NULL REFERENCES crr_conversations (id) ON DELETE CASCADE,
    workspace_id    uuid NOT NULL,
    room_id         uuid NOT NULL,
    first_phrase_id uuid NOT NULL,
    last_phrase_id  uuid NOT NULL,
    started_at      timestamptz NOT NULL,
    last_started_at timestamptz NOT NULL,
    ended_at        timestamptz NOT NULL,
    remarks         integer NOT NULL CHECK (remarks > 0),
    chars           integer NOT NULL CHECK (chars >= 0),
    text_hash       bytea NOT NULL,
    tsv             tsvector NOT NULL,
    CHECK (last_started_at >= started_at AND ended_at >= last_started_at)
);
CREATE INDEX crr_chunks_conversation_idx ON crr_chunks (conversation_id, started_at);
CREATE INDEX crr_chunks_room_idx ON crr_chunks (workspace_id, room_id, started_at);
CREATE INDEX crr_chunks_tsv_idx ON crr_chunks USING gin (tsv);

-- The chunk pass's queue: assembled, not cut yet, not deleted.
CREATE INDEX crr_conversations_chunk_queue_idx ON crr_conversations (workspace_id)
    WHERE chunked_at IS NULL AND transcript_text IS NOT NULL AND deleted_at IS NULL;

-- +goose StatementBegin
CREATE FUNCTION crr_chunks_drop_deleted() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    DELETE FROM crr_chunks WHERE conversation_id = NEW.id;
    RETURN NULL;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER crr_conversations_deleted_chunks
    AFTER UPDATE OF deleted_at ON crr_conversations
    FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
    EXECUTE FUNCTION crr_chunks_drop_deleted();

-- +goose Down
SET LOCAL lock_timeout = '10s';

DROP TRIGGER crr_conversations_deleted_chunks ON crr_conversations;
DROP FUNCTION crr_chunks_drop_deleted();
DROP INDEX crr_conversations_chunk_queue_idx;
DROP TABLE crr_chunks;
ALTER TABLE crr_conversations DROP COLUMN chunked_at;

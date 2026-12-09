-- RAG over recorded conversations, step 3 (ADR-0186 §2, §3, §4): the embedding queue of the chunks
-- and the outbox of points to delete from the vector index (Qdrant). Postgres stays the truth: a
-- point is only an id, a vector and ids of its workspace, room and conversation; a chunk is found
-- only after Bound.Chunk has confirmed it here.
--
-- crr_chunks.embed_status      pending → leased → done | failed. done = the point is upserted into
--                              the collection of embed_model. A re-cut chunk that changed gets a
--                              new row (and id), so only what changed is embedded again.
-- crr_chunks.embed_next_at     when a pending chunk is due, and when a lease runs out (a leased
--                              chunk is due again after it): one index serves the queue. NULL: done
--                              or failed.
-- crr_chunks.embed_attempts    tries so far (backoff; a chunk tried once may have a point).
-- crr_vector_deletes           the outbox of point deletions, filled in the transaction of the
--                              deletion by triggers: a chunk that may have a point (any path —
--                              re-cut, a person's deletion, terms, a room, the cascade), and a whole
--                              workspace as one row (chunk_id NULL: every point of workspace_id).
--                              Chunks of a workspace being deleted add no rows of their own. The
--                              sweep drains it (any replica, one at a time); deleting a point by
--                              id is idempotent.

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE crr_chunks
    ADD COLUMN embed_status   text NOT NULL DEFAULT 'pending' CHECK (embed_status IN ('pending', 'leased', 'done', 'failed')),
    ADD COLUMN embed_model    text,
    ADD COLUMN embed_attempts integer NOT NULL DEFAULT 0,
    ADD COLUMN embed_next_at  timestamptz DEFAULT now();

CREATE INDEX crr_chunks_embed_queue_idx ON crr_chunks (embed_next_at) WHERE embed_status IN ('pending', 'leased');

CREATE TABLE crr_vector_deletes (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    chunk_id     uuid,
    workspace_id uuid NOT NULL,
    at           timestamptz NOT NULL DEFAULT now()
);

-- +goose StatementBegin
CREATE FUNCTION crr_chunks_vector_delete() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    -- Never tried: no point. The workspace is gone: its one row covers every point.
    IF (OLD.embed_status <> 'pending' OR OLD.embed_attempts > 0)
        AND EXISTS (SELECT 1 FROM workspaces WHERE id = OLD.workspace_id) THEN
        INSERT INTO crr_vector_deletes (chunk_id, workspace_id) VALUES (OLD.id, OLD.workspace_id);
    END IF;
    RETURN NULL;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER crr_chunks_vector_delete
    AFTER DELETE ON crr_chunks
    FOR EACH ROW EXECUTE FUNCTION crr_chunks_vector_delete();

-- +goose StatementBegin
CREATE FUNCTION crr_workspace_vector_delete() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM crr_chunks WHERE workspace_id = OLD.id AND (embed_status <> 'pending' OR embed_attempts > 0)) THEN
        INSERT INTO crr_vector_deletes (chunk_id, workspace_id) VALUES (NULL, OLD.id);
    END IF;
    RETURN OLD;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER crr_workspace_vector_delete
    BEFORE DELETE ON workspaces
    FOR EACH ROW EXECUTE FUNCTION crr_workspace_vector_delete();

-- +goose Down
SET LOCAL lock_timeout = '10s';

DROP TRIGGER crr_workspace_vector_delete ON workspaces;
DROP FUNCTION crr_workspace_vector_delete();
DROP TRIGGER crr_chunks_vector_delete ON crr_chunks;
DROP FUNCTION crr_chunks_vector_delete();
DROP TABLE crr_vector_deletes;
DROP INDEX crr_chunks_embed_queue_idx;
ALTER TABLE crr_chunks DROP COLUMN embed_next_at, DROP COLUMN embed_attempts, DROP COLUMN embed_model, DROP COLUMN embed_status;

-- +goose NO TRANSACTION
-- Message threads (ADR-0192 §1): the indexes of 00195, built CONCURRENTLY outside a transaction
-- (messages is the largest table; as 00007), then the self-reference of messages.thread_root_id
-- and the validation of both constraints (a scan under SHARE UPDATE EXCLUSIVE: reads and writes
-- go on).
--
-- messages_thread_idx: a thread's page of replies, the aggregate's recount and the self-FK's
--   ON DELETE CASCADE probe; it holds replies only. The FK is added after it — never before: the
--   cascade would scan messages once per deleted message (a room's deletion).
-- messages_feed_idx: the feed — history pages, READY unread counts, previews (rooms, DMs) — as
--   messages_live_room_id_idx (00007) without the replies outside the feed. The queries repeat its
--   predicate word for word. messages_live_room_id_idx stays for "every live message of a room"
--   (ListRoomAuthors); merging the two is an item of docs/12 after measurements.
-- message_mentions_user_thread_idx: the mentions inside threads (the «Треды» section, ADR-0192 §2).
--
-- Every statement is idempotent: an interrupted run (a restart during a build, a lock timeout) is
-- simply run again. An index left INVALID by an interrupted build is dropped first — IF NOT EXISTS
-- would otherwise keep it forever, unused by the planner (the pattern of 00152). lock_timeout
-- bounds only the short locks (that drop, ADD CONSTRAINT) and is reset before the builds: a
-- CONCURRENTLY build waits for older transactions and must not be cancelled by it.

-- +goose Up
SET lock_timeout = '10s';

-- +goose StatementBegin
DO $$
DECLARE
    ix text;
BEGIN
    FOR ix IN
        SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE NOT i.indisvalid AND c.relname IN ('messages_thread_idx', 'messages_feed_idx', 'message_mentions_user_thread_idx')
    LOOP
        EXECUTE format('DROP INDEX IF EXISTS %I', ix);
    END LOOP;
END
$$;
-- +goose StatementEnd

RESET lock_timeout;

CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_thread_idx ON messages (thread_root_id, id) WHERE thread_root_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_feed_idx ON messages (room_id, id) INCLUDE (author_id)
    WHERE deleted_at IS NULL AND (thread_root_id IS NULL OR thread_broadcast);
CREATE INDEX CONCURRENTLY IF NOT EXISTS message_mentions_user_thread_idx ON message_mentions (user_id, thread_root_id, message_id)
    WHERE thread_root_id IS NOT NULL;

SET lock_timeout = '10s';

-- +goose StatementBegin
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_thread_root_id_fkey' AND conrelid = 'messages'::regclass) THEN
        ALTER TABLE messages ADD CONSTRAINT messages_thread_root_id_fkey
            FOREIGN KEY (thread_root_id) REFERENCES messages (id) ON DELETE CASCADE NOT VALID;
    END IF;
END
$$;
-- +goose StatementEnd

RESET lock_timeout;

ALTER TABLE messages VALIDATE CONSTRAINT messages_thread_root_id_fkey;
ALTER TABLE messages VALIDATE CONSTRAINT messages_thread_broadcast_check;

-- +goose Down
SET lock_timeout = '10s';
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_thread_root_id_fkey;
RESET lock_timeout;
DROP INDEX CONCURRENTLY IF EXISTS message_mentions_user_thread_idx;
DROP INDEX CONCURRENTLY IF EXISTS messages_feed_idx;
DROP INDEX CONCURRENTLY IF EXISTS messages_thread_idx;

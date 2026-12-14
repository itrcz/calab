-- +goose NO TRANSACTION
-- Message threads (ADR-0192 §1): the indexes of 00195, built CONCURRENTLY outside a transaction
-- (messages is the largest table; as 00007), and the validation of 00195's constraints (a scan
-- under SHARE UPDATE EXCLUSIVE: reads and writes go on).
--
-- messages_thread_idx: a thread's page of replies, the aggregate's recount and the self-FK's
--   ON DELETE CASCADE probe; it holds replies only.
-- messages_feed_idx: the feed — history pages, READY unread counts, previews (rooms, DMs) — as
--   messages_live_room_id_idx (00007) without the replies outside the feed. The queries repeat its
--   predicate word for word. messages_live_room_id_idx stays for "every live message of a room"
--   (ListRoomAuthors); merging the two is an item of docs/12 after measurements.
-- message_mentions_user_thread_idx: the mentions inside threads (the «Треды» section, ADR-0192 §2).

-- +goose Up
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_thread_idx ON messages (thread_root_id, id) WHERE thread_root_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_feed_idx ON messages (room_id, id) INCLUDE (author_id)
    WHERE deleted_at IS NULL AND (thread_root_id IS NULL OR thread_broadcast);
CREATE INDEX CONCURRENTLY IF NOT EXISTS message_mentions_user_thread_idx ON message_mentions (user_id, thread_root_id, message_id)
    WHERE thread_root_id IS NOT NULL;
ALTER TABLE messages VALIDATE CONSTRAINT messages_thread_root_id_fkey;
ALTER TABLE messages VALIDATE CONSTRAINT messages_thread_broadcast_check;

-- +goose Down
DROP INDEX CONCURRENTLY IF EXISTS message_mentions_user_thread_idx;
DROP INDEX CONCURRENTLY IF EXISTS messages_feed_idx;
DROP INDEX CONCURRENTLY IF EXISTS messages_thread_idx;

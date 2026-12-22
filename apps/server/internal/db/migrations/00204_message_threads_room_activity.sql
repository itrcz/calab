-- +goose NO TRANSACTION
-- «Треды комнаты» (CBF-337, ADR-0192 addendum): GET /api/rooms/{id}/threads lists every thread of a
-- room, the latest reply first, paged by last_reply_id. message_threads_room_idx (room_id, root_id)
-- orders by the root, so without this index a page reads every thread of the room and sorts it;
-- with it a page is one backward range of (room_id, last_reply_id) cut by LIMIT. Partial on live
-- roots: the list leaves a deleted root's thread out, and the predicate makes this index the only
-- one that serves the query exactly (no filter, no sort). The table is narrow
-- (one row per live thread); the cost: a reply's update of its aggregate row is no longer HOT
-- (last_reply_id is indexed now) — one more entry in each of the table's three small indexes.
--
-- Built CONCURRENTLY outside a transaction (replies keep coming); an index left INVALID by an
-- interrupted build is dropped first (the pattern of 00152 / 00196), so a rerun is safe.

-- +goose Up
SET lock_timeout = '10s';

-- +goose StatementBegin
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE NOT i.indisvalid AND c.relname = 'message_threads_room_activity_idx'
    ) THEN
        DROP INDEX IF EXISTS message_threads_room_activity_idx;
    END IF;
END
$$;
-- +goose StatementEnd

RESET lock_timeout;

CREATE INDEX CONCURRENTLY IF NOT EXISTS message_threads_room_activity_idx ON message_threads (room_id, last_reply_id) WHERE NOT root_deleted;

-- +goose Down
DROP INDEX CONCURRENTLY IF EXISTS message_threads_room_activity_idx;

-- Message threads (ADR-0192). Every change of a thread (a reply, deleting a reply, deleting the
-- root) first locks the root row (LockThreadRoot): concurrency stays inside one thread.

-- name: LockThreadRoot :one
-- Locks the root of a thread until commit (FOR NO KEY UPDATE: foreign-key checks of other
-- transactions — the replies' own FK — are not blocked). Deleted roots too. Read the root's state
-- with ThreadRoot afterwards: a statement started after the lock sees what the transactions it
-- waited for committed (a join under FOR UPDATE would keep the thread row of the older snapshot).
SELECT id FROM messages WHERE id = $1 FOR NO KEY UPDATE;

-- name: ThreadRoot :one
-- The would-be root of a reply (deleted ones too: a thread outlives its root) and its thread;
-- reply_count = 0 without one.
SELECT m.id, m.room_id, m.thread_root_id, m.kind, m.payload, m.deleted_at,
       coalesce(t.reply_count, 0)::integer AS reply_count, (t.root_id IS NOT NULL)::boolean AS has_thread
FROM messages m
LEFT JOIN message_threads t ON t.root_id = m.id
WHERE m.id = $1;

-- name: UpsertThreadOnReply :one
-- A new reply: the thread appears with it or counts one more; its author moves to the front of
-- participants (no repeats, at most 5).
INSERT INTO message_threads (root_id, room_id, reply_count, last_reply_id, last_reply_at, participants)
VALUES (sqlc.arg('root_id'), sqlc.arg('room_id'), 1, sqlc.arg('reply_id'), sqlc.arg('reply_at'), ARRAY[sqlc.arg('author_id')::uuid])
ON CONFLICT (root_id) DO UPDATE SET
    reply_count = message_threads.reply_count + 1,
    last_reply_id = EXCLUDED.last_reply_id,
    last_reply_at = EXCLUDED.last_reply_at,
    participants = (ARRAY[sqlc.arg('author_id')::uuid] || array_remove(message_threads.participants, sqlc.arg('author_id')::uuid))[1:5]
RETURNING *;

-- name: DeleteThreadIfLast :execrows
-- The last live reply is gone: so is the thread (its subscriptions by cascade).
DELETE FROM message_threads WHERE root_id = $1 AND reply_count <= 1;

-- name: DecrementThread :one
UPDATE message_threads SET reply_count = reply_count - 1 WHERE root_id = $1
RETURNING *;

-- name: RecentThreadReplies :many
-- The newest live replies of a thread, for the recount of last_reply_* and participants after a
-- deletion: a range of messages_thread_idx, at most 50 rows.
SELECT id, author_id, created_at FROM messages
WHERE thread_root_id = $1 AND deleted_at IS NULL
ORDER BY id DESC
LIMIT 50;

-- name: SetThreadLast :one
UPDATE message_threads SET last_reply_id = sqlc.arg('last_reply_id'), last_reply_at = sqlc.arg('last_reply_at'),
    participants = sqlc.arg('participants')::uuid[]
WHERE root_id = sqlc.arg('root_id')
RETURNING *;

-- name: MarkThreadRootDeleted :execrows
-- The root of a live thread was deleted: the feed shows a placeholder while the thread lives.
UPDATE message_threads SET root_deleted = true WHERE root_id = $1;

-- name: GetThread :one
SELECT * FROM message_threads WHERE root_id = $1;

-- name: ListThreadsByRoots :many
-- The threads under the messages of a page (Message.thread): primary-key probes.
SELECT * FROM message_threads WHERE root_id = ANY(sqlc.arg('ids')::uuid[]);

-- name: GetMessageAny :one
-- A message by id, deleted ones too (a thread's root).
SELECT * FROM messages WHERE id = $1;

-- name: ListThreadRepliesBefore :many
-- A thread's live replies, newest first; NULL before = from the newest, since = only after this
-- id (a cleared DM). Row comparisons bound the scan to this thread's slice of
-- messages_thread_idx on both ends (the plan-proof shape of ListMessagesBefore). The index is
-- partial: its predicate is repeated word for word — a row comparison does not prove it, and
-- without it the page is a sequential scan of messages.
SELECT * FROM messages
WHERE deleted_at IS NULL AND thread_root_id IS NOT NULL
  AND (thread_root_id, id) < (sqlc.arg('root_id')::uuid, coalesce(sqlc.narg('before')::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid))
  AND (thread_root_id, id) > (sqlc.arg('root_id')::uuid, coalesce(sqlc.narg('since')::uuid, '00000000-0000-0000-0000-000000000000'::uuid))
ORDER BY thread_root_id DESC, id DESC
LIMIT sqlc.arg('lim');

-- name: ListThreadRepliesAfter :many
-- Oldest first, as ListMessagesAfter (and the index predicate, as ListThreadRepliesBefore).
SELECT * FROM messages
WHERE deleted_at IS NULL AND thread_root_id IS NOT NULL
  AND (thread_root_id, id) > (sqlc.arg('root_id')::uuid, sqlc.arg('after')::uuid)
  AND (thread_root_id, id) <= (sqlc.arg('root_id')::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
ORDER BY thread_root_id, id
LIMIT sqlc.arg('lim');

-- name: ListDeletedRootsBefore :many
-- Placeholders of deleted roots with a live thread for a history page (GET …/messages with
-- threads=1), newest first, in (since, before): a range of message_threads_room_idx, at most lim
-- rows, plus a primary-key probe of the root for its time.
SELECT sqlc.embed(t), m.created_at AS root_created_at
FROM message_threads t JOIN messages m ON m.id = t.root_id
WHERE t.root_deleted
  AND (t.room_id, t.root_id) < (sqlc.arg('room_id')::uuid, coalesce(sqlc.narg('before')::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid))
  AND (t.room_id, t.root_id) > (sqlc.arg('room_id')::uuid, coalesce(sqlc.narg('since')::uuid, '00000000-0000-0000-0000-000000000000'::uuid))
ORDER BY t.room_id DESC, t.root_id DESC
LIMIT sqlc.arg('lim');

-- name: ListDeletedRootsAfter :many
-- Oldest first, as ListDeletedRootsBefore.
SELECT sqlc.embed(t), m.created_at AS root_created_at
FROM message_threads t JOIN messages m ON m.id = t.root_id
WHERE t.root_deleted
  AND (t.room_id, t.root_id) > (sqlc.arg('room_id')::uuid, sqlc.arg('after')::uuid)
  AND (t.room_id, t.root_id) <= (sqlc.arg('room_id')::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
ORDER BY t.room_id, t.root_id
LIMIT sqlc.arg('lim');

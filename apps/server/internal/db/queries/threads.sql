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

-- ---- Subscriptions and read state (ADR-0192 §2, CBF-258 S2) ----
-- A row lives while its thread does (FK to message_threads, cascade). subscribed = false is a
-- manual «off» that no automatic rule overrides but the user's own reply. unread / mentioned are
-- written only when they change (the partial thread_subscriptions_unread_idx keeps READY's read
-- proportional to unread threads).

-- name: SubscribeReplyAuthor :exec
-- The author of a new reply follows the thread and has read it up to the reply — over a manual
-- «off» too. A row that already says so is left as it is (ON CONFLICT … WHERE): a second reply in
-- a row writes nothing; the read marker then stays on the last reply of someone else, which is
-- where «first unread» starts anyway (own replies are never unread).
INSERT INTO thread_subscriptions (user_id, root_id, room_id, subscribed, last_read_id, unread, mentioned)
VALUES (sqlc.arg('user_id'), sqlc.arg('root_id'), sqlc.arg('room_id'), true, sqlc.arg('reply_id'), false, false)
ON CONFLICT (user_id, root_id) DO UPDATE SET subscribed = true, last_read_id = EXCLUDED.last_read_id, unread = false, mentioned = false
WHERE NOT thread_subscriptions.subscribed OR thread_subscriptions.unread OR thread_subscriptions.mentioned
   OR thread_subscriptions.last_read_id IS NULL;

-- name: SubscribeThreadUsers :exec
-- Automatic subscriptions of others (the root's author and both people of a DM on the first
-- reply, the directly mentioned): nothing read yet; an existing row — a manual «off» included —
-- is kept. Never someone who blocked the author (ADR-0154).
INSERT INTO thread_subscriptions (user_id, root_id, room_id, subscribed)
SELECT u, sqlc.arg('root_id')::uuid, sqlc.arg('room_id')::uuid, true
FROM unnest(sqlc.arg('user_ids')::uuid[]) AS u
WHERE u <> sqlc.arg('author_id')::uuid
  AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.user_id = u AND b.blocked_user_id = sqlc.arg('author_id')::uuid)
ON CONFLICT (user_id, root_id) DO NOTHING;

-- name: MarkThreadUnread :execrows
-- A new reply: the followers (but its author and those who blocked the author) get unread, the
-- mentioned among them mentioned. Only rows whose flags change are written: the first reply after
-- reading touches the followers, the next ones none (a probe of thread_subscriptions_root_idx).
UPDATE thread_subscriptions s SET unread = true, mentioned = s.mentioned OR s.user_id = ANY(sqlc.arg('mentioned')::uuid[])
WHERE s.root_id = sqlc.arg('root_id') AND s.subscribed AND s.user_id <> sqlc.arg('author_id')::uuid
  AND (NOT s.unread OR (s.user_id = ANY(sqlc.arg('mentioned')::uuid[]) AND NOT s.mentioned))
  AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.user_id = s.user_id AND b.blocked_user_id = sqlc.arg('author_id')::uuid);

-- name: ListThreadAddressees :many
-- THREAD_MESSAGE_*.notify_user_ids: the followers of the thread and the given (directly
-- mentioned) users, but the author and those who blocked the author. Index-only on
-- thread_subscriptions_root_idx; never reaches a client (the gateway strips it).
SELECT s.user_id FROM thread_subscriptions s
WHERE s.root_id = sqlc.arg('root_id') AND s.subscribed AND s.user_id <> sqlc.arg('author_id')::uuid
  AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.user_id = s.user_id AND b.blocked_user_id = sqlc.arg('author_id')::uuid)
UNION
SELECT u FROM unnest(sqlc.arg('mentioned')::uuid[]) AS u
WHERE u <> sqlc.arg('author_id')::uuid
  AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.user_id = u AND b.blocked_user_id = sqlc.arg('author_id')::uuid);

-- name: ClearThreadUnreadCaughtUp :many
-- A reply was deleted: the followers whose read marker reaches the thread's (new) last reply have
-- nothing unread any more. Unread rows are followed rows: thread_subscriptions_root_idx.
UPDATE thread_subscriptions SET unread = false, mentioned = false
WHERE root_id = sqlc.arg('root_id') AND subscribed AND unread AND last_read_id >= sqlc.arg('last_reply_id')::uuid
RETURNING *;

-- name: AdvanceThreadRead :one
-- PUT …/threads/{rootId}/read: the marker moves forward only; unread and mentioned go when it
-- reaches the thread's last reply. No row (not followed, or not forward) = nothing changes.
UPDATE thread_subscriptions s SET last_read_id = sqlc.arg('reply_id')::uuid,
    unread = s.unread AND t.last_reply_id > sqlc.arg('reply_id')::uuid,
    mentioned = s.mentioned AND t.last_reply_id > sqlc.arg('reply_id')::uuid
FROM message_threads t
WHERE s.user_id = sqlc.arg('user_id') AND s.root_id = sqlc.arg('root_id') AND t.root_id = s.root_id
  AND (s.last_read_id IS NULL OR s.last_read_id < sqlc.arg('reply_id')::uuid)
RETURNING s.*;

-- name: SetThreadSubscription :one
-- PUT …/threads/{rootId}/subscription, only for an existing thread (no row = 404). A new row
-- starts read up to the last reply; switching on again catches the marker up likewise (nothing
-- of the time «off» turns unread); switching off drops unread and mentioned.
INSERT INTO thread_subscriptions (user_id, root_id, room_id, subscribed, last_read_id)
SELECT sqlc.arg('user_id')::uuid, t.root_id, t.room_id, sqlc.arg('subscribed')::boolean, t.last_reply_id
FROM message_threads t WHERE t.root_id = sqlc.arg('root_id')
ON CONFLICT (user_id, root_id) DO UPDATE SET subscribed = EXCLUDED.subscribed,
    last_read_id = CASE WHEN EXCLUDED.subscribed AND NOT thread_subscriptions.subscribed
                        THEN greatest(thread_subscriptions.last_read_id, EXCLUDED.last_read_id)
                        ELSE thread_subscriptions.last_read_id END,
    unread = thread_subscriptions.unread AND EXCLUDED.subscribed,
    mentioned = thread_subscriptions.mentioned AND EXCLUDED.subscribed
RETURNING *;

-- name: GetThreadSubscription :one
SELECT * FROM thread_subscriptions WHERE user_id = $1 AND root_id = $2;

-- name: ListSubscribedRoots :many
-- ThreadSummary.subscribed of the threads on a page: primary-key probes.
SELECT root_id FROM thread_subscriptions
WHERE user_id = sqlc.arg('user_id') AND root_id = ANY(sqlc.arg('root_ids')::uuid[]) AND subscribed;

-- name: ListUnreadThreadStates :many
-- READY thread_states: the followed threads with unread replies in the rooms the user sees now,
-- newest root first, lim = 51 (the 51st says «50+»). thread_subscriptions_unread_idx: the cost is
-- the user's unread threads, not their subscriptions or the messages.
SELECT * FROM thread_subscriptions
WHERE user_id = sqlc.arg('user_id') AND unread AND room_id = ANY(sqlc.arg('room_ids')::uuid[])
ORDER BY root_id DESC
LIMIT sqlc.arg('lim');

-- name: CountUnreadThreads :one
-- The app badge (ADR-0192 §5): followed threads with unread replies in the rooms the user sees
-- now, on the partial index as READY, capped.
SELECT count(*)::integer FROM (
    SELECT 1 FROM thread_subscriptions
    WHERE user_id = sqlc.arg('user_id') AND unread AND room_id = ANY(sqlc.arg('room_ids')::uuid[])
    LIMIT 1000
) x;

-- name: ListFollowedThreads :many
-- GET /api/me/threads: the followed threads in the rooms the user sees now, the latest reply
-- first; before = a last_reply_id of the previous page. O(the user's subscriptions) probes of
-- message_threads' primary key and a top-N sort. dm: leave out threads whose root is not after
-- the user's «Удалить чат» mark of the DM.
SELECT sqlc.embed(s), sqlc.embed(t)
FROM thread_subscriptions s
JOIN message_threads t ON t.root_id = s.root_id
WHERE s.user_id = sqlc.arg('user_id') AND s.subscribed AND s.room_id = ANY(sqlc.arg('room_ids')::uuid[])
  AND (sqlc.narg('before')::uuid IS NULL OR t.last_reply_id < sqlc.narg('before')::uuid)
  AND (NOT sqlc.arg('dm')::boolean OR NOT EXISTS (
      SELECT 1 FROM dm_state ds WHERE ds.user_id = s.user_id AND ds.room_id = s.room_id AND ds.cleared_before >= s.root_id))
ORDER BY t.last_reply_id DESC
LIMIT sqlc.arg('lim');

-- name: CountThreadUnreadReplies :many
-- ThreadListItem.unread_count of a page of «Треды»: for each (root, read marker) the live replies
-- of others after the marker, at most 99 — a range of messages_thread_idx each. The index is
-- partial: its predicate is repeated (a row comparison does not prove it).
SELECT x.root_id::uuid AS root_id,
       (SELECT count(*) FROM (
            SELECT 1 FROM messages m
            WHERE m.deleted_at IS NULL AND m.thread_root_id IS NOT NULL
              AND (m.thread_root_id, m.id) > (x.root_id, x.after_id)
              AND (m.thread_root_id, m.id) <= (x.root_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
              AND m.author_id <> sqlc.arg('user_id')::uuid
              AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.user_id = sqlc.arg('user_id')::uuid AND b.blocked_user_id = m.author_id)
            LIMIT 99) c)::integer AS unread
FROM (SELECT unnest(sqlc.arg('root_ids')::uuid[]) AS root_id, unnest(sqlc.arg('after_ids')::uuid[]) AS after_id) x;

-- name: ListMessagesAnyByIDs :many
-- Messages by id, deleted ones too (the roots and last replies of «Треды»).
SELECT * FROM messages WHERE id = ANY(sqlc.arg('ids')::uuid[]);

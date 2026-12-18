-- name: InsertTaskNotices :exec
-- The notified users of one task change (ADR-0141), one statement for all of them: the arrays
-- are zipped (equal lengths); an absent optional id is uuid.Nil.
INSERT INTO task_notice_log (id, user_id, task_id, kind, actor_id, message_id, text, rule_id, re_requested, due_on, days_left, activity_id)
SELECT n.id, n.user_id, sqlc.arg('task_id')::uuid, n.kind,
       NULLIF(n.actor_id, '00000000-0000-0000-0000-000000000000'::uuid),
       NULLIF(n.message_id, '00000000-0000-0000-0000-000000000000'::uuid),
       n.text,
       NULLIF(n.rule_id, '00000000-0000-0000-0000-000000000000'::uuid),
       n.re_requested, n.due_on, n.days_left,
       NULLIF(n.activity_id, '00000000-0000-0000-0000-000000000000'::uuid)
FROM (SELECT unnest(sqlc.arg('ids')::uuid[]) AS id, unnest(sqlc.arg('user_ids')::uuid[]) AS user_id,
             unnest(sqlc.arg('kinds')::smallint[]) AS kind, unnest(sqlc.arg('actor_ids')::uuid[]) AS actor_id,
             unnest(sqlc.arg('message_ids')::uuid[]) AS message_id, unnest(sqlc.arg('texts')::text[]) AS text,
             unnest(sqlc.arg('rule_ids')::uuid[]) AS rule_id, unnest(sqlc.arg('re_requested')::boolean[]) AS re_requested,
             unnest(sqlc.arg('due_ons')::text[]) AS due_on, unnest(sqlc.arg('days_left')::integer[]) AS days_left,
             unnest(sqlc.arg('activity_ids')::uuid[]) AS activity_id) AS n
ON CONFLICT DO NOTHING;

-- name: ListTaskNoticeLog :many
-- A user's task notices, newest first (one index range scan of a page), each with whether the
-- user has not opened the task since (ADR-0176: the task is unread — notified after seen — and
-- seen before the notice, so whatever reads the task reads its notices); unread_only keeps those.
SELECT sqlc.embed(l),
       (s.notified_at IS NOT NULL AND (s.seen_at IS NULL OR (s.notified_at > s.seen_at AND s.seen_at < l.created_at)))::boolean AS unread
FROM task_notice_log l
LEFT JOIN task_subscribers s ON s.task_id = l.task_id AND s.user_id = l.user_id
WHERE l.user_id = sqlc.arg('user_id') AND NOT l.dismissed
  AND (sqlc.narg('before')::uuid IS NULL OR l.id < sqlc.narg('before')::uuid)
  AND (NOT sqlc.arg('unread_only')::boolean
       OR (s.notified_at IS NOT NULL AND (s.seen_at IS NULL OR (s.notified_at > s.seen_at AND s.seen_at < l.created_at))))
ORDER BY l.id DESC
LIMIT sqlc.arg('lim');

-- name: ListRecentTaskNoticeLog :many
-- «Недавние» (CBF-179): a user's latest notice of each task of one workspace, newest first.
-- The per-task pick runs over the user's rows only (bounded by the 90-day retention, rows the
-- inbox ✕ dismissed included: «Недавние» follows the live list); the workspace join runs over
-- the distinct tasks. `before` pages by the notice id, so the caller can take another batch
-- when it filtered rows out.
SELECT r.id, r.user_id, r.task_id, r.kind, r.actor_id, r.message_id, r.text, r.rule_id, r.re_requested, r.due_on, r.days_left, r.created_at, r.dismissed, r.activity_id,
       (s.notified_at IS NOT NULL AND (s.seen_at IS NULL OR (s.notified_at > s.seen_at AND s.seen_at < r.created_at)))::boolean AS unread,
       s.opened_at AS opened_at
FROM (
    SELECT DISTINCT ON (l.task_id) l.*
    FROM task_notice_log l
    WHERE l.user_id = sqlc.arg('user_id')
    ORDER BY l.task_id, l.id DESC
) r
JOIN tasks t ON t.id = r.task_id
JOIN boards b ON b.id = t.board_id
LEFT JOIN task_subscribers s ON s.task_id = r.task_id AND s.user_id = r.user_id
WHERE b.workspace_id = sqlc.arg('workspace_id')
  AND (sqlc.narg('before')::uuid IS NULL OR r.id < sqlc.narg('before')::uuid)
ORDER BY r.id DESC
LIMIT sqlc.arg('lim');

-- name: RelinkNoticeActivity :exec
-- CBF-322: a history entry merged into a newer one (ADR-0081) or dropped as a no-op: the
-- notices about it follow the newer entry (NULL: none). The task's rows only (the task index).
UPDATE task_notice_log SET activity_id = sqlc.narg('to_id')::uuid
WHERE task_id = sqlc.arg('task_id')::uuid AND activity_id = sqlc.arg('from_id')::uuid;

-- name: DismissTaskNotices :exec
-- The ✕ on inbox cards (CBF-155, ADR-0163): the caller's own history rows only. The row stays
-- (hidden from the inbox list) so «Недавние» still names the task (CBF-179).
UPDATE task_notice_log SET dismissed = true
WHERE user_id = sqlc.arg('user_id')::uuid AND id = ANY(sqlc.arg('ids')::uuid[]);

-- name: DismissRecentTasks :exec
-- The ✕ on «Недавние» rows (CBF-179): every notice the caller has of those tasks.
DELETE FROM task_notice_log
WHERE user_id = sqlc.arg('user_id')::uuid AND task_id = ANY(sqlc.arg('task_ids')::uuid[]);

-- name: PruneTaskNoticeLog :execrows
-- Rows older than the cutoff, a bounded batch per call.
DELETE FROM task_notice_log
WHERE id IN (SELECT l.id FROM task_notice_log l WHERE l.created_at < sqlc.arg('before') LIMIT 5000);

-- name: ReadInboxTasks :many
-- «Прочитать всё» (ADR-0176): the user's unread tasks — those in task_ids, or all of them — become
-- read, at most 1000 a call (the unread partial index); returns the tasks that were unread.
-- opened_at stays: reading is not opening (the «Недавние» order, CBF-223).
UPDATE task_subscribers u SET seen_at = now()
WHERE u.user_id = sqlc.arg('user_id')::uuid
  AND u.task_id IN (
    SELECT s.task_id FROM task_subscribers s
    WHERE s.user_id = sqlc.arg('user_id')::uuid
      AND s.notified_at IS NOT NULL AND (s.seen_at IS NULL OR s.notified_at > s.seen_at)
      AND (sqlc.arg('all')::boolean OR s.task_id = ANY(sqlc.arg('task_ids')::uuid[]))
    LIMIT 1000)
RETURNING u.task_id;

-- name: BoardNames :many
-- The names of boards by id (the inbox rows, ADR-0176).
SELECT id, name FROM boards WHERE id = ANY(sqlc.arg('ids')::uuid[]);

-- name: RepliesToUser :many
-- CBF-331: of the comments ids, those that reply to a message of the user (TaskNotice.reply).
SELECT m.id
FROM messages m
JOIN messages r ON r.id = m.reply_to_id
WHERE m.id = ANY(sqlc.arg('ids')::uuid[]) AND r.author_id = sqlc.arg('user_id');

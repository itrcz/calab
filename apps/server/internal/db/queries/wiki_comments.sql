-- Wiki page comments (CBF-302, migration 00189). Access is checked by the handlers
-- (internal/wiki/comments.go) on the page before any of these run.

-- name: LockWikiPageComments :exec
-- Serializes the comment writes of one page (the live thread count under its limit). Taken
-- inside the transaction, never with LockWikiTree.
SELECT pg_advisory_xact_lock(hashtext('calaba.wiki.comments.' || sqlc.arg('page_id')::uuid::text));

-- name: CountWikiThreads :one
-- The live roots of a page (threads; replies are not counted).
SELECT count(*)::int FROM wiki_page_comments WHERE page_id = sqlc.arg('page_id') AND parent_id IS NULL;

-- name: CountOpenWikiThreads :one
SELECT count(*)::int FROM wiki_page_comments
WHERE page_id = sqlc.arg('page_id') AND parent_id IS NULL AND resolved_at IS NULL;

-- name: InsertWikiPageComment :one
INSERT INTO wiki_page_comments (page_id, parent_id, author_id, body, anchor, mentions, notified)
VALUES (sqlc.arg('page_id'), sqlc.narg('parent_id'), sqlc.arg('author_id'), sqlc.arg('body'),
        sqlc.narg('anchor')::jsonb, sqlc.arg('mentions')::uuid[], sqlc.arg('notified')::uuid[])
RETURNING *;

-- name: GetWikiPageComment :one
SELECT * FROM wiki_page_comments WHERE id = sqlc.arg('id');

-- name: GetWikiPageCommentForUpdate :one
SELECT * FROM wiki_page_comments WHERE id = sqlc.arg('id') FOR UPDATE;

-- name: ListWikiThreads :many
-- A page's roots, the oldest first, after the cursor (a root id: uuidv7 orders by time; the nil
-- uuid = the first page); open_only leaves the resolved ones out.
SELECT * FROM wiki_page_comments
WHERE page_id = sqlc.arg('page_id') AND parent_id IS NULL
  AND id > sqlc.arg('cursor')::uuid
  AND (NOT sqlc.arg('open_only')::boolean OR resolved_at IS NULL)
ORDER BY id
LIMIT sqlc.arg('lim');

-- name: ListWikiThread :many
-- One root with its replies (the whole thread), the oldest first — the event's payload.
SELECT * FROM wiki_page_comments
WHERE id = sqlc.arg('id') OR parent_id = sqlc.arg('id')
ORDER BY id;

-- name: ListWikiReplies :many
-- The replies of the roots, the oldest first.
SELECT * FROM wiki_page_comments WHERE parent_id = ANY(sqlc.arg('roots')::uuid[]) ORDER BY id;

-- name: UpdateWikiPageCommentBody :one
UPDATE wiki_page_comments SET body = sqlc.arg('body'), mentions = sqlc.arg('mentions')::uuid[],
    notified = sqlc.arg('notified')::uuid[], edited_at = now(), updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING *;

-- name: ResolveWikiThread :one
-- resolved: true marks the root resolved by resolved_by, false opens it again.
UPDATE wiki_page_comments SET
    resolved_at = CASE WHEN sqlc.arg('resolved')::boolean THEN now() END,
    resolved_by = CASE WHEN sqlc.arg('resolved')::boolean THEN sqlc.narg('resolved_by')::uuid END,
    updated_at = now()
WHERE id = sqlc.arg('id') AND parent_id IS NULL
RETURNING *;

-- name: DeleteWikiPageComment :execrows
DELETE FROM wiki_page_comments WHERE id = sqlc.arg('id');

-- name: CountWikiCommentReplies :one
SELECT count(*)::int FROM wiki_page_comments WHERE parent_id = sqlc.arg('id');

-- name: WikiCommentMentionFacts :many
-- What a comment notice needs about each recipient: their workspace notification level
-- ('mentions' when unset), a workspace mute, and whether they hide message text in
-- notifications (ADR-0072).
SELECT u.id::uuid AS user_id, coalesce(s.level, 'mentions')::text AS level,
    (s.muted_until IS NOT NULL AND s.muted_until > now())::boolean AS muted,
    usr.hide_message_text_in_notifications
FROM unnest(sqlc.arg('user_ids')::uuid[]) AS u (id)
JOIN users usr ON usr.id = u.id
LEFT JOIN workspace_notification_settings s ON s.user_id = u.id AND s.workspace_id = sqlc.arg('workspace_id');

-- name: ListPublicWikiComments :many
-- The threads of a public page with the authors' display names at read time (an anonymous
-- reader has no member directory): the roots, the oldest first, with their replies.
SELECT c.*, u.display_name AS author_name
FROM wiki_page_comments c
LEFT JOIN users u ON u.id = c.author_id
WHERE c.page_id = sqlc.arg('page_id')
ORDER BY c.id;

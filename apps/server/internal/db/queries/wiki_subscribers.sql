-- Wiki subscriptions and change notices (CBF-303): wiki_page_subscribers, wiki_notice_log and
-- the notify sweep's columns on wiki_pages (edited_at, notified_seq).

-- name: ListWikiSubscribers :many
-- The subscribers of a page, oldest first.
SELECT * FROM wiki_page_subscribers WHERE page_id = $1 ORDER BY created_at, user_id;

-- name: CountWikiSubscribers :one
SELECT count(*)::int FROM wiki_page_subscribers WHERE page_id = $1;

-- name: AddWikiSubscriber :one
-- A member subscribes (oneself or someone else). No row when the page is gone or in the trash;
-- an existing row keeps its unread marks (re-subscribing forgets nothing).
INSERT INTO wiki_page_subscribers (page_id, user_id, added_by)
SELECT p.id, sqlc.arg('user_id')::uuid, sqlc.narg('added_by')::uuid
FROM wiki_pages p WHERE p.id = sqlc.arg('page_id')::uuid AND p.trashed_at IS NULL
ON CONFLICT (page_id, user_id) DO UPDATE SET added_by = EXCLUDED.added_by
RETURNING *;

-- name: RemoveWikiSubscriber :execrows
DELETE FROM wiki_page_subscribers WHERE page_id = $1 AND user_id = $2;

-- name: ListWikiSubscriberIDs :many
-- The subscribers of pages (the deletion notices before the pages go).
SELECT page_id, user_id FROM wiki_page_subscribers WHERE page_id = ANY(sqlc.arg('page_ids')::uuid[]);

-- name: SetWikiSubscriberNotified :exec
-- The sweep wrote change notices for these users about the page (or the page moved away from
-- under the pending window: the watermark closes without notices).
UPDATE wiki_page_subscribers SET notified_at = now()
WHERE page_id = $1 AND user_id = ANY(sqlc.arg('user_ids')::uuid[]);

-- name: SetAllWikiSubscribersNotified :exec
-- Close the window for every subscriber (none qualified: levels off, only the author edited).
UPDATE wiki_page_subscribers SET notified_at = now() WHERE page_id = $1;

-- name: SeenWikiPage :exec
-- The user opened the page (or «Прочитать всё»): its notices become read.
UPDATE wiki_page_subscribers SET seen_at = now() WHERE page_id = $1 AND user_id = $2;

-- name: ReadAllWikiPages :many
-- «Прочитать всё» (ADR-0176): every page with an unread notice becomes read, at most 1000 a
-- call; returns the pages that were unread.
UPDATE wiki_page_subscribers u SET seen_at = now()
WHERE u.user_id = sqlc.arg('user_id')::uuid
  AND u.page_id IN (
    SELECT s.page_id FROM wiki_page_subscribers s
    WHERE s.user_id = sqlc.arg('user_id')::uuid
      AND s.notified_at IS NOT NULL AND (s.seen_at IS NULL OR s.notified_at > s.seen_at)
    LIMIT 1000)
RETURNING u.page_id;

-- ---- the notice history (ADR-0141 shape) ----

-- name: InsertWikiNotices :exec
-- The notified users of one page event, one statement for all of them (zipped arrays).
INSERT INTO wiki_notice_log (id, user_id, workspace_id, page_id, kind, actor_id, page_title)
SELECT n.id, n.user_id, sqlc.arg('workspace_id')::uuid, sqlc.arg('page_id')::uuid, n.kind,
       NULLIF(n.actor_id, '00000000-0000-0000-0000-000000000000'::uuid), sqlc.arg('page_title')
FROM (SELECT unnest(sqlc.arg('ids')::uuid[]) AS id, unnest(sqlc.arg('user_ids')::uuid[]) AS user_id,
             unnest(sqlc.arg('kinds')::smallint[]) AS kind, unnest(sqlc.arg('actor_ids')::uuid[]) AS actor_id) AS n
ON CONFLICT DO NOTHING;

-- name: ListWikiNoticeLog :many
-- A user's wiki notices, newest first, each with whether the user has not opened the page since
-- (the same unread rule as task notices, ADR-0176); unread_only keeps those. The kind of a page
-- gone forever (DELETED) has no subscriber row left: it reads as read.
SELECT sqlc.embed(l),
       (s.notified_at IS NOT NULL AND (s.seen_at IS NULL OR (s.notified_at > s.seen_at AND s.seen_at < l.created_at)))::boolean AS unread
FROM wiki_notice_log l
LEFT JOIN wiki_page_subscribers s ON s.page_id = l.page_id AND s.user_id = l.user_id
WHERE l.user_id = sqlc.arg('user_id') AND NOT l.dismissed
  AND (sqlc.narg('before')::uuid IS NULL OR l.id < sqlc.narg('before')::uuid)
  AND (NOT sqlc.arg('unread_only')::boolean
       OR (s.notified_at IS NOT NULL AND (s.seen_at IS NULL OR (s.notified_at > s.seen_at AND s.seen_at < l.created_at))))
ORDER BY l.id DESC
LIMIT sqlc.arg('lim');

-- name: DismissWikiNotices :exec
-- The ✕ on inbox cards (CBF-155): the caller's own rows only.
UPDATE wiki_notice_log SET dismissed = true
WHERE user_id = sqlc.arg('user_id')::uuid AND id = ANY(sqlc.arg('ids')::uuid[]);

-- name: PruneWikiNoticeLog :execrows
-- Rows older than the cutoff, a bounded batch per call (like the task notices).
DELETE FROM wiki_notice_log
WHERE id IN (SELECT l.id FROM wiki_notice_log l WHERE l.created_at < sqlc.arg('before') LIMIT 5000);

-- ---- the notify sweep (the silence window) ----

-- name: GetWikiLevel :many
-- The users' «Вики» notification level and the workspace mute in the workspace ('all' when
-- unset), like GetTaskLevel (ADR-0089).
SELECT u.id::uuid AS user_id, coalesce(s.wiki_level, 'all')::text AS wiki_level,
    (s.muted_until IS NOT NULL AND s.muted_until > now())::boolean AS muted
FROM unnest(sqlc.arg('user_ids')::uuid[]) AS u (id)
LEFT JOIN workspace_notification_settings s ON s.user_id = u.id AND s.workspace_id = sqlc.arg('workspace_id');


-- name: ListWikiNotifyDue :many
-- Live pages with updates the subscribers were not notified of yet, quiet for the window:
-- the sweep's candidates (bounded batch, oldest activity first).
SELECT * FROM wiki_pages
WHERE trashed_at IS NULL AND notified_seq < next_seq - 1 AND edited_at < sqlc.arg('before')
ORDER BY edited_at
LIMIT sqlc.arg('lim');

-- name: WikiUpdateAuthorsSince :many
-- Who wrote the updates after a seq (the authors of the window; the pages gone with a snapshot
-- fall back to updated_by).
SELECT DISTINCT author_id FROM wiki_page_updates
WHERE page_id = $1 AND seq > $2 AND author_id IS NOT NULL;

-- name: LastWikiUpdateAuthor :one
-- The author of the newest update after a seq (the notice's actor).
SELECT author_id FROM wiki_page_updates
WHERE page_id = $1 AND seq > $2 AND author_id IS NOT NULL
ORDER BY seq DESC LIMIT 1;

-- name: CloseWikiNotifyWindow :exec
-- The sweep notified through the page's current top (the page row is locked by GetWikiPageForUpdate).
UPDATE wiki_pages SET notified_seq = next_seq - 1 WHERE id = $1;

-- name: ListWikiSubtreeSubscribers :many
-- The subscribers of a page's whole subtree (the deletion notices before the pages go): who
-- subscribed to which page, with its title, oldest subscription first.
WITH RECURSIVE sub (id) AS (
    SELECT w.id FROM wiki_pages w WHERE w.id = sqlc.arg('id')::uuid
    UNION ALL
    SELECT c.id FROM wiki_pages c JOIN sub ON c.parent_id = sub.id
)
SELECT s.page_id, s.user_id, p.title FROM wiki_page_subscribers s
JOIN sub ON sub.id = s.page_id JOIN wiki_pages p ON p.id = s.page_id
ORDER BY s.page_id, s.created_at;

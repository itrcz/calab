-- Task boards (ADR-0042). Task lists with filters are built dynamically in internal/boards
-- (TaskFilter → SQL); everything else is here.

-- name: GetBoardAccess :one
-- Everything needed to compute a user's board bits, in one round trip: the membership (role
-- NULL = not a member), the member's roles lowest position first with each role's board
-- override (0/0 = none), the user's own override, the disabled board features (ADR-0058 §3:
-- COMMENTS off makes the task rooms read-only) and whether the user is invited on a task.
SELECT b.workspace_id,
       b.is_private,
       b.restricted,
       (b.archived_at IS NOT NULL)::boolean AS archived,
       m.role,
       coalesce(mr.ids, '{}')::uuid[] AS role_ids,
       coalesce(mr.positions, '{}')::integer[] AS role_positions,
       coalesce(mr.perms, '{}')::bigint[] AS role_permissions,
       coalesce(mr.allows, '{}')::bigint[] AS role_allows,
       coalesce(mr.denies, '{}')::bigint[] AS role_denies,
       uo.allow AS user_allow, uo.deny AS user_deny,
       (w.suspended_at IS NOT NULL)::boolean AS suspended,
       b.disabled_features,
       b.created_by,
       w.owner_sees_private,
       -- ADR-0171: a board of people (agents do not write its top-level tasks) and whether a
       -- top-level task needs an estimate and a due date to start.
       b.humans_only,
       b.plan_required,
       -- ADR-0115: bots never see a board through cards (an unknown user counts as one).
       coalesce(u.is_bot, true)::boolean AS is_bot,
       -- ADR-0059 / ADR-0076: the user (a human) is an assignee, an approver or a watcher of a
       -- live task of the board.
       (NOT coalesce(u.is_bot, true) AND (
           EXISTS (SELECT 1 FROM task_assignees x JOIN tasks t ON t.id = x.task_id
                   WHERE x.user_id = sqlc.arg('user_id')::uuid AND t.board_id = b.id AND t.archived_at IS NULL)
        OR EXISTS (SELECT 1 FROM task_approvers x JOIN tasks t ON t.id = x.task_id
                   WHERE x.user_id = sqlc.arg('user_id')::uuid AND t.board_id = b.id AND t.archived_at IS NULL)
        OR EXISTS (SELECT 1 FROM task_subscribers x JOIN tasks t ON t.id = x.task_id
                   WHERE x.user_id = sqlc.arg('user_id')::uuid AND x.watcher AND t.board_id = b.id AND t.archived_at IS NULL)
       ))::boolean AS invited
FROM boards b
JOIN workspaces w ON w.id = b.workspace_id
LEFT JOIN users u ON u.id = sqlc.arg('user_id')::uuid
LEFT JOIN workspace_members m ON m.workspace_id = b.workspace_id AND m.user_id = sqlc.arg('user_id')
LEFT JOIN LATERAL (
    SELECT array_agg(wr.id ORDER BY wr.position) AS ids,
           array_agg(wr.position ORDER BY wr.position) AS positions,
           array_agg(wr.permissions ORDER BY wr.position) AS perms,
           array_agg(coalesce(bo.allow, 0) ORDER BY wr.position) AS allows,
           array_agg(coalesce(bo.deny, 0) ORDER BY wr.position) AS denies
    FROM member_roles x
    JOIN workspace_roles wr ON wr.id = x.role_id
    LEFT JOIN board_permissions bo ON bo.board_id = b.id AND bo.target_type = 'role' AND bo.target_id = wr.id::text
    WHERE x.workspace_id = m.workspace_id AND x.user_id = m.user_id
) mr ON true
LEFT JOIN board_permissions uo ON uo.board_id = b.id AND uo.target_type = 'user' AND uo.target_id = sqlc.arg('user_id')::text
WHERE b.id = sqlc.arg('board_id');

-- name: GetTaskRoomRef :one
-- The task and board of a task room and whether the user is its assignee / approver / watcher
-- (perm.Resolver: RoomAccess.Task, ADR-0059, ADR-0076) and the task's author (ADR-0115) with,
-- when a bot created it, the bot's current owner (perm.TaskAuthor, ADR-0151).
SELECT t.id AS task_id, t.board_id, (t.archived_at IS NOT NULL)::boolean AS task_archived, t.created_by,
       bo.owner_user_id AS bot_owner, (t.parent_id IS NULL)::boolean AS top_level,
       EXISTS (SELECT 1 FROM task_assignees x WHERE x.task_id = t.id AND x.user_id = sqlc.arg('user_id'))::boolean AS assignee,
       EXISTS (SELECT 1 FROM task_approvers x WHERE x.task_id = t.id AND x.user_id = sqlc.arg('user_id'))::boolean AS approver,
       EXISTS (SELECT 1 FROM task_subscribers x WHERE x.task_id = t.id AND x.user_id = sqlc.arg('user_id') AND x.watcher)::boolean AS watcher
FROM tasks t LEFT JOIN bots bo ON bo.user_id = t.created_by
  AND bo.workspace_id = (SELECT tb.workspace_id FROM boards tb WHERE tb.id = t.board_id)
WHERE t.room_id = sqlc.arg('room_id');

-- name: GetTaskInvite :one
-- Whether the user is an assignee / approver / watcher of a task (ADR-0059, ADR-0076:
-- perm.TaskBits).
SELECT EXISTS (SELECT 1 FROM task_assignees x WHERE x.task_id = sqlc.arg('task_id') AND x.user_id = sqlc.arg('user_id'))::boolean AS assignee,
       EXISTS (SELECT 1 FROM task_approvers x WHERE x.task_id = sqlc.arg('task_id') AND x.user_id = sqlc.arg('user_id'))::boolean AS approver,
       EXISTS (SELECT 1 FROM task_subscribers x WHERE x.task_id = sqlc.arg('task_id') AND x.user_id = sqlc.arg('user_id') AND x.watcher)::boolean AS watcher;

-- name: ListTaskInvites :many
-- The tasks among ids where the user is an assignee, an approver or a watcher (ADR-0059,
-- ADR-0076).
SELECT x.task_id FROM task_assignees x WHERE x.task_id = ANY(sqlc.arg('ids')::uuid[]) AND x.user_id = sqlc.arg('user_id')
UNION
SELECT a.task_id FROM task_approvers a WHERE a.task_id = ANY(sqlc.arg('ids')::uuid[]) AND a.user_id = sqlc.arg('user_id')
UNION
SELECT w.task_id FROM task_subscribers w WHERE w.task_id = ANY(sqlc.arg('ids')::uuid[]) AND w.user_id = sqlc.arg('user_id') AND w.watcher;

-- name: ListInvitedTasks :many
-- The live tasks on live boards of a workspace where the user (a human) is an assignee, an
-- approver or a watcher: the task-scoped boards of ADR-0059 (restricted ones too, ADR-0076);
-- on author_boards (where the user is create-only, ADR-0115) also the tasks they authored —
-- themselves or through a bot they own (ADR-0151).
SELECT t.id, t.board_id
FROM tasks t JOIN boards b ON b.id = t.board_id
WHERE b.workspace_id = sqlc.arg('workspace_id') AND b.archived_at IS NULL AND t.archived_at IS NULL
  AND (t.id IN (SELECT x.task_id FROM task_assignees x WHERE x.user_id = sqlc.arg('user_id')
                UNION SELECT a.task_id FROM task_approvers a WHERE a.user_id = sqlc.arg('user_id')
                UNION SELECT w.task_id FROM task_subscribers w WHERE w.user_id = sqlc.arg('user_id') AND w.watcher)
       OR (t.board_id = ANY(sqlc.arg('author_boards')::uuid[])
           AND (t.created_by = sqlc.arg('user_id')
                OR EXISTS (SELECT 1 FROM bots ab WHERE ab.user_id = t.created_by AND ab.owner_user_id = sqlc.arg('user_id')
                           AND ab.workspace_id = b.workspace_id))))
  AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = sqlc.arg('user_id') AND u.is_bot);

-- name: ListWorkspaceTaskInvitees :many
-- The assignees, approvers and watchers (humans) of the live tasks on live boards of a
-- workspace: the gateway's invited map (ADR-0059, ADR-0076), with each task's author (ADR-0115:
-- it counts for a create-only member only; a bot's task: its current owner, ADR-0151). how: 1
-- assignee, 2 approver, 3 watcher, 4 author.
SELECT t.id AS task_id, t.board_id, x.user_id,
       bool_or(x.how = 1)::boolean AS assignee, bool_or(x.how = 2)::boolean AS approver, bool_or(x.how = 3)::boolean AS watcher,
       bool_or(x.how = 4)::boolean AS author
FROM tasks t
JOIN boards b ON b.id = t.board_id
JOIN (SELECT a.task_id, a.user_id, 1 AS how FROM task_assignees a
      UNION ALL SELECT p.task_id, p.user_id, 2 AS how FROM task_approvers p
      UNION ALL SELECT w.task_id, w.user_id, 3 AS how FROM task_subscribers w WHERE w.watcher
      UNION ALL SELECT c.id, c.created_by, 4 AS how FROM tasks c WHERE c.created_by IS NOT NULL
      UNION ALL SELECT c.id, ob.owner_user_id, 4 AS how FROM tasks c JOIN bots ob ON ob.user_id = c.created_by AND ob.workspace_id = $1) x ON x.task_id = t.id
JOIN users u ON u.id = x.user_id AND NOT u.is_bot
WHERE b.workspace_id = $1 AND b.archived_at IS NULL AND t.archived_at IS NULL
GROUP BY t.id, t.board_id, x.user_id;

-- name: ListWorkspaceTaskRooms :many
-- The comment rooms of the tasks on live boards of a workspace (the gateway's task room map).
SELECT t.id, t.room_id, t.board_id, (t.archived_at IS NOT NULL)::boolean AS archived
FROM tasks t JOIN boards b ON b.id = t.board_id
WHERE b.workspace_id = $1 AND b.archived_at IS NULL;

-- name: ListBoards :many
SELECT * FROM boards WHERE workspace_id = $1 AND (archived_at IS NOT NULL) = sqlc.arg('archived')::boolean
ORDER BY position, id;

-- name: GetBoard :one
SELECT * FROM boards WHERE id = $1;

-- name: GetBoardForUpdate :one
SELECT * FROM boards WHERE id = $1 FOR UPDATE;

-- name: LockBoards :exec
-- Serializes board creation / ordering of one workspace (count limit, positions).
SELECT pg_advisory_xact_lock(hashtext('calaba.boards:' || sqlc.arg('workspace_id')::text));

-- name: CountBoards :one
SELECT count(*)::integer FROM boards WHERE workspace_id = $1 AND archived_at IS NULL;

-- name: CountAllBoards :one
-- Live and archived: the hard cap of 50 (ADR-0042 §6).
SELECT count(*)::integer FROM boards WHERE workspace_id = $1;

-- name: CreateBoard :one
INSERT INTO boards (workspace_id, name, key, emoji, icon_file_id, description, is_private, restricted, position, created_by)
VALUES (sqlc.arg('workspace_id'), sqlc.arg('name'), sqlc.arg('key'), sqlc.arg('emoji'), sqlc.narg('icon_file_id'),
        sqlc.arg('description'), sqlc.arg('is_private'), sqlc.arg('is_private'),
        (SELECT coalesce(max(position) + 1, 0) FROM boards WHERE workspace_id = sqlc.arg('workspace_id')),
        sqlc.arg('created_by'))
RETURNING *;

-- name: BoardKeyTaken :one
SELECT EXISTS (SELECT 1 FROM boards WHERE workspace_id = $1 AND key = $2)::boolean;

-- name: UpdateBoard :one
UPDATE boards SET
    name              = coalesce(sqlc.narg('name'), name),
    key               = coalesce(sqlc.narg('key'), key),
    emoji             = coalesce(sqlc.narg('emoji'), emoji),
    icon_file_id      = CASE WHEN sqlc.arg('set_icon')::boolean THEN sqlc.narg('icon_file_id')::uuid ELSE icon_file_id END,
    description       = coalesce(sqlc.narg('description'), description),
    is_private        = coalesce(sqlc.narg('is_private'), is_private),
    auto_archive_days = coalesce(sqlc.narg('auto_archive_days'), auto_archive_days),
    default_view_id   = CASE WHEN sqlc.arg('set_default_view')::boolean THEN sqlc.narg('default_view_id')::uuid ELSE default_view_id END,
    restricted        = coalesce(sqlc.narg('restricted'), restricted),
    approval_notify_delay_seconds = coalesce(sqlc.narg('approval_notify_delay_seconds'), approval_notify_delay_seconds),
    ai_instruction    = coalesce(sqlc.narg('ai_instruction'), ai_instruction),
    ai_find_duplicates = coalesce(sqlc.narg('ai_find_duplicates'), ai_find_duplicates),
    approval_gate_off = coalesce(sqlc.narg('approval_gate_off'), approval_gate_off),
    humans_only       = coalesce(sqlc.narg('humans_only'), humans_only),
    plan_required     = coalesce(sqlc.narg('plan_required'), plan_required),
    relation_titles   = coalesce(sqlc.narg('relation_titles'), relation_titles)
WHERE id = sqlc.arg('id')
RETURNING *;

-- name: SetBoardFeatures :one
-- Board features (ADR-0058 §3): the disabled BoardFeature bit mask and the estimate scale.
UPDATE boards SET
    disabled_features = coalesce(sqlc.narg('disabled_features'), disabled_features),
    estimate_scale    = coalesce(sqlc.narg('estimate_scale'), estimate_scale)
WHERE id = sqlc.arg('id')
RETURNING *;

-- name: SetBoardPosition :exec
UPDATE boards SET position = $2 WHERE id = $1;

-- name: SetBoardArchived :one
UPDATE boards SET archived_at = CASE WHEN sqlc.arg('archived')::boolean THEN now() ELSE NULL END
WHERE id = sqlc.arg('id')
RETURNING *;

-- name: NextTaskNumber :one
-- Takes the next task number of a board (the row lock serializes concurrent creates).
UPDATE boards SET next_number = next_number + 1 WHERE id = $1 RETURNING next_number - 1;

-- name: DeleteBoardTaskRooms :exec
-- Purge: the comment rooms of the board's tasks (their messages cascade). Called after the
-- board (and so its tasks) is deleted, with the room ids read before.
DELETE FROM rooms WHERE id = ANY(sqlc.arg('ids')::uuid[]) AND type = 'task';

-- name: BoardTaskRoomIDs :many
SELECT room_id FROM tasks WHERE board_id = $1;

-- name: DeleteBoard :execrows
DELETE FROM boards WHERE id = $1;

-- name: ListBoardOverrides :many
SELECT * FROM board_permissions WHERE board_id = $1 ORDER BY target_type, target_id;

-- name: ListWorkspaceBoardOverrides :many
SELECT bp.* FROM board_permissions bp JOIN boards b ON b.id = bp.board_id
WHERE b.workspace_id = $1
ORDER BY bp.board_id, bp.target_type, bp.target_id;

-- name: DeleteBoardOverrides :exec
DELETE FROM board_permissions WHERE board_id = $1;

-- name: InsertBoardOverride :exec
INSERT INTO board_permissions (board_id, target_type, target_id, allow, deny)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (board_id, target_type, target_id) DO UPDATE SET allow = EXCLUDED.allow, deny = EXCLUDED.deny;

-- name: GrantBoardUserOverride :exec
-- A personal allow on a board (the caller who restricts it, ADR-0048): added to an existing
-- override, never lifting its denies.
INSERT INTO board_permissions (board_id, target_type, target_id, allow, deny)
VALUES (sqlc.arg('board_id'), 'user', sqlc.arg('user_id')::text, sqlc.arg('allow'), 0)
ON CONFLICT (board_id, target_type, target_id) DO UPDATE
    SET allow = board_permissions.allow | (EXCLUDED.allow & ~board_permissions.deny);

-- name: DeleteBoardOverride :exec
DELETE FROM board_permissions WHERE board_id = $1 AND target_type = $2 AND target_id = $3;

-- name: BoardOpenCounts :many
-- Live tasks not in a finished status per board, and of them assigned to the user.
SELECT t.board_id, count(*)::integer AS open,
    (count(*) FILTER (WHERE EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = sqlc.arg('user_id')::uuid)))::integer AS mine
FROM tasks t JOIN board_statuses st ON st.id = t.status_id
WHERE t.board_id = ANY(sqlc.arg('board_ids')::uuid[]) AND t.archived_at IS NULL AND st.type NOT IN ('completed', 'cancelled')
GROUP BY t.board_id;

-- ---- statuses, labels, milestones ----

-- name: ListBoardStatuses :many
SELECT * FROM board_statuses WHERE board_id = ANY(sqlc.arg('board_ids')::uuid[]) ORDER BY board_id, position, id;

-- name: CreateBoardStatus :one
INSERT INTO board_statuses (board_id, name, type, color, position, is_default, icon)
VALUES ($1, $2, $3, $4, $5, $6, $7)
RETURNING *;

-- name: UpdateBoardStatus :one
UPDATE board_statuses SET
    name  = coalesce(sqlc.narg('name'), name),
    type  = coalesce(sqlc.narg('type'), type),
    color = coalesce(sqlc.narg('color'), color),
    icon  = coalesce(sqlc.narg('icon'), icon)
WHERE id = sqlc.arg('id') AND board_id = sqlc.arg('board_id')
RETURNING *;

-- name: SetBoardStatusPosition :exec
UPDATE board_statuses SET position = $2 WHERE id = $1;

-- name: SetDefaultBoardStatus :exec
-- Call ClearDefaultBoardStatus first (the partial unique index allows one default per board).
UPDATE board_statuses SET is_default = true WHERE id = $1 AND board_id = $2;

-- name: ClearDefaultBoardStatus :exec
UPDATE board_statuses SET is_default = false WHERE board_id = $1 AND is_default;

-- name: MoveStatusTasks :many
-- Moves every task of a status (archived ones too) to another status of the board, at the end.
UPDATE tasks t SET status_id = sqlc.arg('to_id'), updated_at = now(),
    position = coalesce((SELECT max(x.position) FROM tasks x WHERE x.status_id = sqlc.arg('to_id')), 0) + 1024 * t.number
WHERE t.status_id = sqlc.arg('from_id')
RETURNING t.id;

-- name: DeleteBoardStatus :execrows
DELETE FROM board_statuses WHERE id = $1 AND board_id = $2;

-- name: ListBoardLabels :many
SELECT * FROM board_labels WHERE board_id = ANY(sqlc.arg('board_ids')::uuid[]) ORDER BY board_id, position, id;

-- name: CreateBoardLabel :one
INSERT INTO board_labels (board_id, name, color, position) VALUES ($1, $2, $3, $4) RETURNING *;

-- name: UpdateBoardLabel :one
UPDATE board_labels SET
    name  = coalesce(sqlc.narg('name'), name),
    color = coalesce(sqlc.narg('color'), color)
WHERE id = sqlc.arg('id') AND board_id = sqlc.arg('board_id')
RETURNING *;

-- name: SetBoardLabelPosition :exec
UPDATE board_labels SET position = $2 WHERE id = $1;

-- name: DeleteBoardLabel :execrows
DELETE FROM board_labels WHERE id = $1 AND board_id = $2;

-- name: ListBoardMilestones :many
SELECT * FROM board_milestones WHERE board_id = ANY(sqlc.arg('board_ids')::uuid[]) ORDER BY board_id, position, id;

-- name: CreateBoardMilestone :one
INSERT INTO board_milestones (board_id, name, due_on, position) VALUES ($1, $2, $3, $4) RETURNING *;

-- name: UpdateBoardMilestone :one
UPDATE board_milestones SET
    name   = coalesce(sqlc.narg('name'), name),
    due_on = CASE WHEN sqlc.arg('set_due')::boolean THEN sqlc.narg('due_on')::date ELSE due_on END
WHERE id = sqlc.arg('id') AND board_id = sqlc.arg('board_id')
RETURNING *;

-- name: SetBoardMilestonePosition :exec
UPDATE board_milestones SET position = $2 WHERE id = $1;

-- name: DeleteBoardMilestone :execrows
DELETE FROM board_milestones WHERE id = $1 AND board_id = $2;

-- ---- projects (ADR-0175) ----

-- name: ListBoardProjects :many
-- Without the description (up to 10000 characters each, ≤ 500 per board): READY, board answers and
-- task writes need ids, names and positions only. ListBoardProjectsFull carries it.
SELECT id, board_id, name, ''::text AS description, status, lead_id, start_on, target_on, position, created_by, created_at, updated_at
FROM board_projects WHERE board_id = ANY(sqlc.arg('board_ids')::uuid[]) ORDER BY board_id, position, id;

-- name: ListBoardProjectsFull :many
SELECT * FROM board_projects WHERE board_id = $1 ORDER BY position, id;

-- name: GetBoardProject :one
SELECT * FROM board_projects WHERE id = $1;

-- name: CreateBoardProject :one
INSERT INTO board_projects (board_id, name, description, status, lead_id, start_on, target_on, position, created_by)
VALUES (sqlc.arg('board_id'), sqlc.arg('name'), sqlc.arg('description'), sqlc.arg('status'), sqlc.narg('lead_id'),
        sqlc.narg('start_on'), sqlc.narg('target_on'), sqlc.arg('position'), sqlc.narg('created_by'))
RETURNING *;

-- name: UpdateBoardProject :one
-- Writes the whole mutable row (internal/boards merges the request into the current values).
UPDATE board_projects SET
    name = sqlc.arg('name'), description = sqlc.arg('description'), status = sqlc.arg('status'),
    lead_id = sqlc.narg('lead_id'), start_on = sqlc.narg('start_on'), target_on = sqlc.narg('target_on'),
    updated_at = now()
WHERE id = sqlc.arg('id') AND board_id = sqlc.arg('board_id')
RETURNING *;

-- name: SetBoardProjectPosition :exec
UPDATE board_projects SET position = $2 WHERE id = $1;

-- name: ListProjectTaskIDs :many
SELECT id FROM tasks WHERE project_id = $1;

-- name: DeleteBoardProject :exec
-- Its tasks keep living without a project (the foreign key clears project_id).
DELETE FROM board_projects WHERE id = $1 AND board_id = $2;

-- name: BoardProjectProgress :many
-- Tasks of the board's projects by status type (ADR-0175 §5): live tasks and archived finished ones.
SELECT t.project_id::uuid AS project_id, st.type, count(*)::integer AS n
FROM tasks t JOIN board_statuses st ON st.id = t.status_id
WHERE t.board_id = $1 AND t.project_id IS NOT NULL
  AND (t.archived_at IS NULL OR st.type IN ('completed', 'cancelled'))
GROUP BY t.project_id, st.type;

-- name: MoveSubtasksToProject :many
-- ADR-0175 §7: the subtasks of a task (archived ones too) go into a project and lose the parent
-- and its milestone (ADR-0063).
UPDATE tasks SET project_id = sqlc.arg('project_id'), parent_id = NULL, task_milestone_id = NULL, updated_at = now()
WHERE parent_id = sqlc.arg('parent_id')
RETURNING id, board_id, archived_at;

-- ---- project documents (CBF-293) ----

-- name: ListBoardProjectDocuments :many
-- The documents of a project with the page's metadata (title, icon, updated_at: the client never
-- loads the pages themselves), live pages only: a page in the trash keeps its row but is not
-- listed until restored. Access (WIKI_VIEW) is filtered in internal/boards over the chains.
SELECT d.project_id, d.wiki_page_id, d.position, wp.title, wp.icon, wp.updated_at
FROM board_project_documents d
JOIN wiki_page_heads wp ON wp.id = d.wiki_page_id
WHERE d.board_id = $1 AND d.project_id = $2 AND wp.trashed_at IS NULL
ORDER BY d.position, d.wiki_page_id;

-- name: ListBoardProjectDocumentIDs :many
-- Every row of a project (a trashed page's too): the count limit and the reorder.
SELECT wiki_page_id FROM board_project_documents
WHERE board_id = $1 AND project_id = $2
ORDER BY position, wiki_page_id;

-- name: AddBoardProjectDocument :execrows
-- Idempotent: attaching a page again is a no-op (execrows 0).
INSERT INTO board_project_documents (board_id, project_id, wiki_page_id, position)
VALUES ($1, $2, $3, $4)
ON CONFLICT (project_id, wiki_page_id) DO NOTHING;

-- name: RemoveBoardProjectDocument :execrows
DELETE FROM board_project_documents
WHERE board_id = $1 AND project_id = $2 AND wiki_page_id = $3;

-- name: SetBoardProjectDocumentPosition :exec
UPDATE board_project_documents SET position = $4
WHERE board_id = $1 AND project_id = $2 AND wiki_page_id = $3;

-- ---- views ----

-- name: ListBoardViews :many
-- Shared views of the boards and the user's own (user_id NULL: shared only).
SELECT * FROM board_views
WHERE board_id = ANY(sqlc.arg('board_ids')::uuid[])
  AND (shared OR created_by = sqlc.narg('user_id')::uuid)
ORDER BY board_id, position, id;

-- name: ListBoardFavorites :many
-- The user's favourite boards among the given ones (CBF-242) with their folder and place in the
-- user's own «Избранное» (ADR-0180).
SELECT board_id, position, folder_id FROM board_favorites
WHERE user_id = sqlc.arg('user_id') AND board_id = ANY(sqlc.arg('board_ids')::uuid[]);

-- name: LockBoardFavorites :exec
-- Serializes changes of one user's «Избранное» (order, folders) and hidden boards (ADR-0180):
-- concurrent reorders, stars and hides neither deadlock on each other's rows nor hand out one
-- "last" place.
SELECT pg_advisory_xact_lock(hashtextextended('calaba.board_favorites:' || sqlc.arg('user_id')::uuid::text, 0));

-- name: AddBoardFavorite :one
-- Stars a board at the end of the root of the user's «Избранное» (after every folder and root
-- star); already starred: unchanged. Returns its place.
WITH ins AS (
    INSERT INTO board_favorites (user_id, board_id, position)
    SELECT sqlc.arg('user_id')::uuid, sqlc.arg('board_id')::uuid, coalesce(greatest(
        (SELECT max(f.position) FROM board_favorites f WHERE f.user_id = sqlc.arg('user_id')::uuid),
        (SELECT max(d.position) FROM board_favorite_folders d WHERE d.user_id = sqlc.arg('user_id')::uuid)
    ) + 1, 0)::integer
    ON CONFLICT DO NOTHING
    RETURNING position
)
SELECT ins.position FROM ins
UNION ALL
SELECT f.position FROM board_favorites f WHERE f.user_id = sqlc.arg('user_id')::uuid AND f.board_id = sqlc.arg('board_id')::uuid
LIMIT 1;

-- name: RemoveBoardFavorite :execrows
DELETE FROM board_favorites WHERE user_id = sqlc.arg('user_id') AND board_id = sqlc.arg('board_id');

-- name: PutBoardFavorite :exec
-- One place of the user's «Избранное» (ADR-0180): the folder (NULL = the root) and the place in
-- it; not starred yet: starred there.
INSERT INTO board_favorites (user_id, board_id, position, folder_id)
VALUES (sqlc.arg('user_id'), sqlc.arg('board_id'), sqlc.arg('position'), sqlc.narg('folder_id'))
ON CONFLICT (user_id, board_id) DO UPDATE SET position = EXCLUDED.position, folder_id = EXCLUDED.folder_id;

-- name: ListWorkspaceFavorites :many
-- The user's favourite live boards of a workspace with their folder, in the user's order
-- (ADR-0180).
SELECT f.board_id, f.folder_id, f.position FROM board_favorites f JOIN boards b ON b.id = f.board_id
WHERE f.user_id = sqlc.arg('user_id') AND b.workspace_id = sqlc.arg('workspace_id') AND b.archived_at IS NULL
ORDER BY f.position, f.created_at, f.board_id;

-- name: ListFavoriteFolders :many
-- The user's folders in «Избранное» of a workspace (ADR-0180), in order.
SELECT * FROM board_favorite_folders
WHERE user_id = sqlc.arg('user_id') AND workspace_id = sqlc.arg('workspace_id')
ORDER BY position, created_at, id;

-- name: GetFavoriteFolder :one
SELECT * FROM board_favorite_folders
WHERE id = sqlc.arg('id') AND user_id = sqlc.arg('user_id') AND workspace_id = sqlc.arg('workspace_id');

-- name: CountFavoriteFolders :one
SELECT count(*)::integer FROM board_favorite_folders
WHERE user_id = sqlc.arg('user_id') AND workspace_id = sqlc.arg('workspace_id');

-- name: CreateFavoriteFolder :one
INSERT INTO board_favorite_folders (user_id, workspace_id, name, position)
VALUES (sqlc.arg('user_id'), sqlc.arg('workspace_id'), sqlc.arg('name'), sqlc.arg('position'))
RETURNING *;

-- name: RenameFavoriteFolder :one
UPDATE board_favorite_folders SET name = sqlc.arg('name')
WHERE id = sqlc.arg('id') AND user_id = sqlc.arg('user_id')
RETURNING *;

-- name: SetFavoriteFolderPosition :exec
UPDATE board_favorite_folders SET position = sqlc.arg('position')
WHERE id = sqlc.arg('id') AND user_id = sqlc.arg('user_id');

-- name: DeleteFavoriteFolder :execrows
DELETE FROM board_favorite_folders WHERE id = sqlc.arg('id') AND user_id = sqlc.arg('user_id');

-- name: ListBoardPlacements :many
-- Where the user put the given boards in their own column (ADR-0180): a shared category or
-- neither (the boards without a category), and the place there. A board without a row follows
-- the shared layout.
SELECT board_id, category_id, position FROM board_placements
WHERE user_id = sqlc.arg('user_id') AND board_id = ANY(sqlc.arg('board_ids')::uuid[]);

-- name: ListWorkspacePlacements :many
SELECT p.board_id, p.category_id, p.position FROM board_placements p JOIN boards b ON b.id = p.board_id
WHERE p.user_id = sqlc.arg('user_id') AND b.workspace_id = sqlc.arg('workspace_id') AND b.archived_at IS NULL
ORDER BY p.position, p.board_id;

-- name: LockBoardProjectFavorites :exec
-- Serializes changes of one user's pinned board projects (ADR-0184): concurrent pins, unpins and
-- reorders neither deadlock on each other's rows nor hand out one "last" place.
SELECT pg_advisory_xact_lock(hashtextextended('calaba.board_project_favorites:' || sqlc.arg('user_id')::uuid::text, 0));

-- name: ListWorkspaceProjectFavorites :many
-- The user's pinned projects of a workspace (ADR-0184), in the user's order; archived boards'
-- projects are not listed (the pin stays and comes back when the board does). board_id names the
-- project's board, to keep only the boards the reader sees.
SELECT f.project_id, p.board_id, f.folder_id, f.position FROM board_project_favorites f
JOIN board_projects p ON p.id = f.project_id
JOIN boards b ON b.id = p.board_id
WHERE f.user_id = sqlc.arg('user_id') AND b.workspace_id = sqlc.arg('workspace_id') AND b.archived_at IS NULL
ORDER BY f.position, f.created_at, f.project_id;

-- name: ListUserProjectFavorites :many
-- All the user's pinned projects, every workspace at once (ADR-0184): the READY batch fill — one
-- query instead of a per-workspace join on every snapshot. board_id and workspace_id let the
-- caller keep only the boards the snapshot itself lists (its visibility already applied);
-- archived boards drop out here, the pin stays and comes back when the board does.
SELECT f.project_id, p.board_id, b.workspace_id, f.folder_id, f.position FROM board_project_favorites f
JOIN board_projects p ON p.id = f.project_id
JOIN boards b ON b.id = p.board_id AND b.archived_at IS NULL
WHERE f.user_id = sqlc.arg('user_id')
ORDER BY b.workspace_id, f.position, f.created_at, f.project_id;

-- name: AddBoardProjectFavorite :one
-- Pins a project at the end of the root of the user's pins of the workspace (ADR-0184): after
-- every root pin and every folder of theirs; already pinned: unchanged. Returns its place.
WITH ins AS (
    INSERT INTO board_project_favorites (user_id, project_id, position)
    SELECT sqlc.arg('user_id')::uuid, sqlc.arg('project_id')::uuid, coalesce(greatest((
        SELECT max(f.position) FROM board_project_favorites f
        JOIN board_projects p ON p.id = f.project_id
        JOIN boards b ON b.id = p.board_id
        WHERE f.user_id = sqlc.arg('user_id')::uuid AND b.workspace_id = sqlc.arg('workspace_id')::uuid
    ), (
        SELECT max(d.position) FROM board_project_folders d
        WHERE d.user_id = sqlc.arg('user_id')::uuid AND d.workspace_id = sqlc.arg('workspace_id')::uuid
    )) + 1, 0)::integer
    ON CONFLICT DO NOTHING
    RETURNING position
)
SELECT ins.position FROM ins
UNION ALL
SELECT f.position FROM board_project_favorites f WHERE f.user_id = sqlc.arg('user_id')::uuid AND f.project_id = sqlc.arg('project_id')::uuid
LIMIT 1;

-- name: RemoveBoardProjectFavorite :execrows
DELETE FROM board_project_favorites WHERE user_id = sqlc.arg('user_id') AND project_id = sqlc.arg('project_id');

-- name: PutBoardProjectFavorite :exec
-- One place of the user's pinned projects (ADR-0184): the folder (NULL = the group root) and the
-- place in it; not pinned yet: pinned there.
INSERT INTO board_project_favorites (user_id, project_id, position, folder_id)
VALUES (sqlc.arg('user_id'), sqlc.arg('project_id'), sqlc.arg('position'), sqlc.narg('folder_id'))
ON CONFLICT (user_id, project_id) DO UPDATE SET position = EXCLUDED.position, folder_id = EXCLUDED.folder_id;

-- name: ListProjectFolders :many
-- The user's folders of the «Проекты» group of a workspace (ADR-0184 addendum), in order.
SELECT * FROM board_project_folders
WHERE user_id = sqlc.arg('user_id') AND workspace_id = sqlc.arg('workspace_id')
ORDER BY position, created_at, id;

-- name: ListUserProjectFolders :many
-- All the user's folders of the «Проекты» group, every workspace at once (the READY batch fill).
SELECT * FROM board_project_folders
WHERE user_id = sqlc.arg('user_id')
ORDER BY workspace_id, position, created_at, id;

-- name: GetProjectFolder :one
SELECT * FROM board_project_folders
WHERE id = sqlc.arg('id') AND user_id = sqlc.arg('user_id') AND workspace_id = sqlc.arg('workspace_id');

-- name: CountProjectFolders :one
SELECT count(*)::integer FROM board_project_folders
WHERE user_id = sqlc.arg('user_id') AND workspace_id = sqlc.arg('workspace_id');

-- name: CreateProjectFolder :one
INSERT INTO board_project_folders (user_id, workspace_id, name, position)
VALUES (sqlc.arg('user_id'), sqlc.arg('workspace_id'), sqlc.arg('name'), sqlc.arg('position'))
RETURNING *;

-- name: RenameProjectFolder :one
UPDATE board_project_folders SET name = sqlc.arg('name')
WHERE id = sqlc.arg('id') AND user_id = sqlc.arg('user_id')
RETURNING *;

-- name: SetProjectFolderPosition :exec
UPDATE board_project_folders SET position = sqlc.arg('position')
WHERE id = sqlc.arg('id') AND user_id = sqlc.arg('user_id');

-- name: DeleteProjectFolder :execrows
DELETE FROM board_project_folders WHERE id = sqlc.arg('id') AND user_id = sqlc.arg('user_id');

-- name: PutBoardPlacement :exec
INSERT INTO board_placements (user_id, board_id, category_id, position)
VALUES (sqlc.arg('user_id'), sqlc.arg('board_id'), sqlc.narg('category_id'), sqlc.arg('position'))
ON CONFLICT (user_id, board_id) DO UPDATE SET category_id = EXCLUDED.category_id, position = EXCLUDED.position;

-- name: DeleteWorkspacePlacements :exec
-- «Сбросить к общему виду» (ADR-0180): every board of the workspace follows the shared layout again.
DELETE FROM board_placements p USING boards b
WHERE b.id = p.board_id AND p.user_id = sqlc.arg('user_id') AND b.workspace_id = sqlc.arg('workspace_id');

-- name: ListBoardHidden :many
-- The boards among the given ones the user hid from their sidebar (ADR-0180).
SELECT board_id FROM board_hidden
WHERE user_id = sqlc.arg('user_id') AND board_id = ANY(sqlc.arg('board_ids')::uuid[]);

-- name: AddBoardHidden :execrows
INSERT INTO board_hidden (user_id, board_id) VALUES (sqlc.arg('user_id'), sqlc.arg('board_id'))
ON CONFLICT DO NOTHING;

-- name: RemoveBoardHidden :execrows
DELETE FROM board_hidden WHERE user_id = sqlc.arg('user_id') AND board_id = sqlc.arg('board_id');

-- name: GetBoardView :one
SELECT * FROM board_views WHERE id = $1 AND board_id = $2;

-- name: CountBoardViews :one
SELECT count(*)::integer FROM board_views WHERE board_id = $1;

-- name: CreateBoardView :one
INSERT INTO board_views (board_id, name, kind, filter, group_by, sort, shared, created_by, position)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
        coalesce(sqlc.narg('position')::integer, (SELECT coalesce(max(position) + 1, 0) FROM board_views WHERE board_id = $1)))
RETURNING *;

-- name: UpdateBoardView :one
UPDATE board_views SET
    name     = coalesce(sqlc.narg('name'), name),
    kind     = coalesce(sqlc.narg('kind'), kind),
    filter   = coalesce(sqlc.narg('filter'), filter),
    group_by = coalesce(sqlc.narg('group_by'), group_by),
    sort     = coalesce(sqlc.narg('sort'), sort),
    shared   = coalesce(sqlc.narg('shared'), shared),
    position = coalesce(sqlc.narg('position'), position)
WHERE id = sqlc.arg('id')
RETURNING *;

-- name: DeleteBoardView :execrows
DELETE FROM board_views WHERE id = $1 AND board_id = $2;

-- ---- tasks ----

-- name: CountLiveTasks :one
SELECT count(*)::integer FROM tasks WHERE board_id = $1 AND archived_at IS NULL;

-- name: CountLiveSubtasks :one
SELECT count(*)::integer FROM tasks WHERE parent_id = $1 AND archived_at IS NULL;

-- name: BoardHasTasks :one
SELECT (next_number > 1)::boolean FROM boards WHERE id = $1;

-- name: CreateTaskRoom :one
INSERT INTO rooms (workspace_id, type, name, position) VALUES ($1, 'task', $2, 0) RETURNING id;

-- name: InsertTask :one
INSERT INTO tasks (board_id, number, title, description, status_id, priority, created_by, estimate,
                   start_on, due_on, parent_id, milestone_id, position, room_id, started_at, completed_at, completed_by,
                   approval_required, project_id)
VALUES (sqlc.arg('board_id'), sqlc.arg('number'), sqlc.arg('title'), sqlc.arg('description'), sqlc.arg('status_id'),
        sqlc.arg('priority'), sqlc.arg('created_by'), sqlc.narg('estimate'), sqlc.narg('start_on'), sqlc.narg('due_on'),
        sqlc.narg('parent_id'), sqlc.narg('milestone_id'), sqlc.arg('position'), sqlc.arg('room_id'),
        sqlc.narg('started_at'), sqlc.narg('completed_at'), sqlc.narg('completed_by'), sqlc.arg('approval_required'),
        sqlc.narg('project_id'))
RETURNING id;

-- name: GetTaskRow :one
SELECT * FROM tasks WHERE id = $1;

-- name: GetTaskRowForUpdate :one
SELECT * FROM tasks WHERE id = $1 FOR UPDATE;

-- name: GetTaskByNumber :one
SELECT t.* FROM tasks t JOIN boards b ON b.id = t.board_id
WHERE b.workspace_id = $1 AND b.key = $2 AND t.number = $3 AND b.archived_at IS NULL;

-- name: ListTasksByFormerKey :many
-- The tasks a key named before they moved to another board (CBF-349), at most one per workspace,
-- in the order of workspace_ids. A key some task has now never counts as a former one, even when
-- that task is out of the caller's reach (an archived board, no access).
SELECT t.id FROM task_former_keys f
JOIN tasks t ON t.id = f.task_id
JOIN boards b ON b.id = t.board_id
WHERE f.workspace_id = ANY(sqlc.arg('workspace_ids')::uuid[]) AND f.board_key = sqlc.arg('board_key') AND f.number = sqlc.arg('number')
  AND b.archived_at IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM boards cb JOIN tasks ct ON ct.board_id = cb.id
      WHERE cb.workspace_id = f.workspace_id AND cb.key = f.board_key AND ct.number = f.number)
ORDER BY array_position(sqlc.arg('workspace_ids')::uuid[], f.workspace_id);

-- name: SaveTaskFormerKey :exec
-- The key a task leaves behind on a move (CBF-349). A conflict needs the board purged and its key
-- given to a new board: the later task keeps the key.
INSERT INTO task_former_keys (workspace_id, board_key, number, task_id) VALUES ($1, $2, $3, $4)
ON CONFLICT (workspace_id, board_key, number) DO UPDATE SET task_id = EXCLUDED.task_id, created_at = now();

-- name: UpdateTaskFields :exec
-- Writes the whole mutable row (internal/boards computes the new values).
UPDATE tasks SET
    title = sqlc.arg('title'), description = sqlc.arg('description'), status_id = sqlc.arg('status_id'),
    priority = sqlc.arg('priority'), estimate = sqlc.narg('estimate'), start_on = sqlc.narg('start_on'),
    due_on = sqlc.narg('due_on'), parent_id = sqlc.narg('parent_id'), milestone_id = sqlc.narg('milestone_id'),
    task_milestone_id = sqlc.narg('task_milestone_id'), project_id = sqlc.narg('project_id'), position = sqlc.arg('position'),
    started_at = sqlc.narg('started_at'), completed_at = sqlc.narg('completed_at'), completed_by = sqlc.narg('completed_by'), updated_at = now()
WHERE id = sqlc.arg('id');

-- name: MoveTaskToBoard :exec
UPDATE tasks SET board_id = sqlc.arg('board_id'), number = sqlc.arg('number'), status_id = sqlc.arg('status_id'),
    milestone_id = NULL, parent_id = NULL, task_milestone_id = NULL, project_id = NULL, position = sqlc.arg('position'), updated_at = now()
WHERE id = sqlc.arg('id');

-- name: DetachSubtasks :exec
-- The subtasks lose their parent and its milestone (ADR-0063).
UPDATE tasks SET parent_id = NULL, task_milestone_id = NULL, updated_at = now() WHERE parent_id = $1;

-- name: TouchTask :exec
UPDATE tasks SET updated_at = now() WHERE id = $1;

-- name: SetTaskArchived :exec
UPDATE tasks SET archived_at = CASE WHEN sqlc.arg('archived')::boolean THEN now() ELSE NULL END, updated_at = now()
WHERE id = sqlc.arg('id');

-- name: StatusPositions :many
-- Live tasks of a status by position (the neighbours of a kanban move, renormalisation).
SELECT id, position FROM tasks WHERE status_id = $1 AND archived_at IS NULL ORDER BY position, id;

-- name: MaxStatusPosition :one
SELECT coalesce(max(position), 0)::double precision FROM tasks WHERE status_id = $1 AND archived_at IS NULL;

-- name: SetTaskPosition :exec
UPDATE tasks SET position = $2 WHERE id = $1;

-- name: ListTaskAssignees :many
SELECT * FROM task_assignees WHERE task_id = ANY(sqlc.arg('task_ids')::uuid[])
ORDER BY task_id, is_lead DESC, assigned_at, user_id;

-- name: DeleteTaskAssignees :exec
DELETE FROM task_assignees WHERE task_id = $1;

-- name: InsertTaskAssignee :exec
INSERT INTO task_assignees (task_id, user_id, is_lead, note, assigned_by, assigned_at)
VALUES ($1, $2, $3, $4, $5, $6);

-- name: ListTaskLabelIDs :many
SELECT task_id, label_id FROM task_labels WHERE task_id = ANY(sqlc.arg('task_ids')::uuid[]);

-- name: DeleteTaskLabels :exec
DELETE FROM task_labels WHERE task_id = $1;

-- name: InsertTaskLabels :exec
INSERT INTO task_labels (task_id, label_id) SELECT sqlc.arg('task_id'), unnest(sqlc.arg('label_ids')::uuid[]);

-- name: ListTaskRelations :many
SELECT task_id, related_id, kind FROM task_relations
WHERE task_id = ANY(sqlc.arg('task_ids')::uuid[]) OR related_id = ANY(sqlc.arg('task_ids')::uuid[]);

-- name: DeleteTaskMentions :many
-- CBF-311, ADR-0194: the mentions of one text (a description: source_id = the task; a comment:
-- its message id), before they are written again or when the comment is deleted. Returns the
-- targets it had: a later save keeps those its text still names.
DELETE FROM task_mentions WHERE task_id = $1 AND source_id = $2 RETURNING target_id;

-- name: InsertTaskMentions :exec
INSERT INTO task_mentions (task_id, source_id, target_id, created_by)
SELECT sqlc.arg('task_id')::uuid, sqlc.arg('source_id')::uuid, x, sqlc.narg('created_by')::uuid
FROM unnest(sqlc.arg('target_ids')::uuid[]) AS x
WHERE x <> sqlc.arg('task_id')::uuid
ON CONFLICT DO NOTHING;

-- name: ListTaskMentionPairs :many
-- The «Упоминания» of a task, both ways (the task mentions / is mentioned by), one row per pair;
-- a pair the two tasks already have a manual relation for is left out (ADR-0194). The newest
-- sqlc.arg('max') pairs: a task half the workspace mentions must not make its GET unbounded.
SELECT m.task_id, m.target_id FROM task_mentions m
WHERE (m.task_id = sqlc.arg('id')::uuid OR m.target_id = sqlc.arg('id')::uuid)
  AND NOT EXISTS (SELECT 1 FROM task_relations r
                  WHERE (r.task_id = m.task_id AND r.related_id = m.target_id)
                     OR (r.task_id = m.target_id AND r.related_id = m.task_id))
GROUP BY m.task_id, m.target_id
ORDER BY max(m.created_at) DESC, m.task_id, m.target_id
LIMIT sqlc.arg('max')::int;

-- name: ListTasksByKeys :many
-- Candidate tasks of a workspace for task keys (CBF-311): any of the board keys (upper case)
-- with any of the numbers — the caller keeps the exact pairs and filters by access. Archived
-- boards are left out like GetTaskByNumber.
SELECT t.id, b.key AS board_key, t.number FROM tasks t JOIN boards b ON b.id = t.board_id
WHERE b.workspace_id = sqlc.arg('workspace_id') AND b.archived_at IS NULL
  AND b.key = ANY(sqlc.arg('board_keys')::text[]) AND t.number = ANY(sqlc.arg('numbers')::int[]);

-- name: ListRelationStubs :many
-- The other sides of relations the caller cannot open (CBF-248, ADR-0182): the board setting
-- «названия в связях» and the status to draw the icon. Only boards with relation_titles on.
SELECT t.id, b.key AS board_key, t.number, t.title,
       s.name AS status_name, s.type AS status_type, s.color AS status_color, s.icon AS status_icon
FROM tasks t
JOIN boards b ON b.id = t.board_id
JOIN board_statuses s ON s.id = t.status_id
WHERE t.id = ANY(sqlc.arg('ids')::uuid[]) AND b.relation_titles;

-- name: InsertTaskRelation :execrows
INSERT INTO task_relations (task_id, related_id, kind, created_by) VALUES ($1, $2, $3, $4)
ON CONFLICT DO NOTHING;

-- name: DeleteTaskRelation :execrows
-- relates / duplicates read both ways: either direction is removed.
DELETE FROM task_relations
WHERE kind = sqlc.arg('kind') AND ((task_id = sqlc.arg('a') AND related_id = sqlc.arg('b'))
    OR (kind <> 'blocks' AND task_id = sqlc.arg('b') AND related_id = sqlc.arg('a')));

-- name: TaskCounts :many
-- Per task: live subtasks and finished ones, live comments, attachments, checklist items and
-- done ones (ADR-0058 §2), Git links (ADR-0060).
SELECT t.id,
    (SELECT count(*) FROM tasks s WHERE s.parent_id = t.id AND s.archived_at IS NULL)::integer AS subtasks,
    (SELECT count(*) FROM tasks s JOIN board_statuses st ON st.id = s.status_id
        WHERE s.parent_id = t.id AND s.archived_at IS NULL AND st.type IN ('completed', 'cancelled'))::integer AS subtasks_done,
    (SELECT count(*) FROM messages m WHERE m.room_id = t.room_id AND m.deleted_at IS NULL)::integer AS comments,
    (SELECT count(*) FROM task_attachments a WHERE a.task_id = t.id)::integer AS attachments,
    (SELECT count(*) FROM task_checklist_items ci WHERE ci.task_id = t.id)::integer AS checklist_total,
    (SELECT count(*) FROM task_checklist_items ci WHERE ci.task_id = t.id AND ci.done)::integer AS checklist_done,
    (SELECT count(*) FROM task_git_links g WHERE g.task_id = t.id)::integer AS git_links
FROM tasks t WHERE t.id = ANY(sqlc.arg('task_ids')::uuid[]);

-- name: ListTaskAttachments :many
SELECT f.* FROM task_attachments a JOIN files f ON f.id = a.file_id WHERE a.task_id = $1 ORDER BY a.position;

-- name: TaskAttachmentIDs :many
SELECT file_id FROM task_attachments WHERE task_id = $1 ORDER BY position;

-- name: DeleteTaskAttachments :exec
DELETE FROM task_attachments WHERE task_id = $1;

-- name: InsertTaskAttachment :exec
INSERT INTO task_attachments (task_id, file_id, position) VALUES ($1, $2, $3);

-- name: FilesAttachable :many
-- Uploads of the user in the workspace that are neither attached to a message nor to another
-- task (task_id's own ones count as free), nor files of the Disk (ADR-0094).
SELECT f.id FROM files f
WHERE f.id = ANY(sqlc.arg('ids')::uuid[]) AND f.uploader_id = sqlc.arg('user_id') AND f.workspace_id = sqlc.arg('workspace_id')::uuid
  AND NOT EXISTS (SELECT 1 FROM message_attachments ma WHERE ma.file_id = f.id)
  AND NOT EXISTS (SELECT 1 FROM task_attachments ta WHERE ta.file_id = f.id AND ta.task_id <> sqlc.arg('task_id')::uuid)
  AND NOT EXISTS (SELECT 1 FROM disk_items di WHERE di.file_id = f.id);

-- ---- subscriptions, notifications ----

-- name: ListTaskSubscribers :many
SELECT * FROM task_subscribers WHERE task_id = $1;

-- name: ListViewerSubscriptions :many
SELECT * FROM task_subscribers WHERE user_id = $1 AND task_id = ANY(sqlc.arg('task_ids')::uuid[]);

-- name: ListTaskWatchers :many
-- The watchers of tasks (ADR-0076), in a stable order.
SELECT task_id, user_id FROM task_subscribers WHERE task_id = ANY(sqlc.arg('task_ids')::uuid[]) AND watcher
ORDER BY task_id, user_id;

-- name: AddTaskWatchers :exec
-- Makes users watchers (and subscribers) of a task; an existing row keeps its muted flag.
INSERT INTO task_subscribers (task_id, user_id, watcher) SELECT sqlc.arg('task_id'), unnest(sqlc.arg('user_ids')::uuid[]), true
ON CONFLICT (task_id, user_id) DO UPDATE SET watcher = true;

-- name: UnsetTaskWatcher :one
-- Removes the watcher role (the subscription stays); false when the user was not a watcher.
WITH upd AS (
    UPDATE task_subscribers SET watcher = false WHERE task_id = sqlc.arg('task_id') AND user_id = sqlc.arg('user_id') AND watcher
    RETURNING 1
)
SELECT EXISTS (SELECT 1 FROM upd)::boolean;

-- name: DeleteTaskSubscription :exec
DELETE FROM task_subscribers WHERE task_id = $1 AND user_id = $2;

-- name: ListBoardInvitees :many
-- The humans who are assignees, approvers or watchers of the live tasks of a board (ADR-0076:
-- «Позванные по карточкам» counts those of them without VIEW_BOARD).
SELECT DISTINCT x.user_id FROM tasks t
JOIN (SELECT a.task_id, a.user_id FROM task_assignees a
      UNION ALL SELECT p.task_id, p.user_id FROM task_approvers p
      UNION ALL SELECT w.task_id, w.user_id FROM task_subscribers w WHERE w.watcher) x ON x.task_id = t.id
JOIN users u ON u.id = x.user_id AND NOT u.is_bot
WHERE t.board_id = $1 AND t.archived_at IS NULL;

-- name: Subscribe :exec
-- Auto-subscription: keeps an existing row (a muted one stays muted).
INSERT INTO task_subscribers (task_id, user_id) SELECT sqlc.arg('task_id'), unnest(sqlc.arg('user_ids')::uuid[])
ON CONFLICT DO NOTHING;

-- name: SetSubscription :one
INSERT INTO task_subscribers (task_id, user_id, muted) VALUES ($1, $2, $3)
ON CONFLICT (task_id, user_id) DO UPDATE SET muted = EXCLUDED.muted
RETURNING *;

-- name: MarkNotified :exec
UPDATE task_subscribers SET notified_at = now() WHERE task_id = $1 AND user_id = ANY(sqlc.arg('user_ids')::uuid[]);

-- name: MarkTaskSeen :one
-- Opening the task (PUT /api/tasks/{id}/read): reads it and records the open (opened_at, the
-- «Недавние» order, CBF-223) — also when it was read already. Returns whether it was unread.
WITH old AS (
    SELECT (o.notified_at IS NOT NULL AND (o.seen_at IS NULL OR o.notified_at > o.seen_at)) AS unread
    FROM task_subscribers o WHERE o.task_id = sqlc.arg('task_id') AND o.user_id = sqlc.arg('user_id')
), upd AS (
    UPDATE task_subscribers u SET seen_at = now(), opened_at = now() WHERE u.task_id = sqlc.arg('task_id') AND u.user_id = sqlc.arg('user_id')
)
SELECT coalesce((SELECT old.unread FROM old), false)::boolean;

-- name: UnreadTaskIDs :many
-- Open tasks with something unseen for the user on live boards of the workspace (≤ 999); the
-- caller keeps those on boards the user sees. Closed ones are left out: the badge counts what
-- «Мои задачи» lists (GET /api/me/tasks?open=1), a closed task keeps its own unread mark.
SELECT t.id, t.board_id FROM task_subscribers s
JOIN tasks t ON t.id = s.task_id AND t.archived_at IS NULL
JOIN board_statuses st ON st.id = t.status_id AND st.type NOT IN ('completed', 'cancelled')
JOIN boards b ON b.id = t.board_id AND b.archived_at IS NULL AND b.workspace_id = sqlc.arg('workspace_id')
WHERE s.user_id = sqlc.arg('user_id') AND s.notified_at IS NOT NULL AND (s.seen_at IS NULL OR s.notified_at > s.seen_at)
ORDER BY s.notified_at DESC
LIMIT 999;

-- name: GetTaskLevel :many
-- The users' task notification level and workspace mute in the workspace ('all' when unset)
-- and the task notification kinds they switched off (ADR-0089).
SELECT u.id::uuid AS user_id, coalesce(s.task_level, 'all')::text AS task_level,
    (s.muted_until IS NOT NULL AND s.muted_until > now())::boolean AS muted,
    coalesce(usr.task_notify_off, '{}')::text[] AS task_notify_off
FROM unnest(sqlc.arg('user_ids')::uuid[]) AS u (id)
LEFT JOIN users usr ON usr.id = u.id
LEFT JOIN workspace_notification_settings s ON s.user_id = u.id AND s.workspace_id = sqlc.arg('workspace_id');

-- ---- activity ----

-- name: InsertTaskActivity :one
-- via_bot_id: the actor's bot made the change on the actor's behalf (ADR-0106).
-- via: the channel, 'mcp' through the MCP endpoint (ADR-0156); NULL otherwise.
INSERT INTO task_activity (task_id, board_id, actor_id, kind, before, after, rule_id, via_bot_id, via)
VALUES ($1, $2, $3, $4, $5, $6, sqlc.narg('rule_id'), sqlc.narg('via_bot_id'), sqlc.narg('via'))
RETURNING *;

-- name: LastTaskActivityOfKind :one
-- The newest journal entry of a kind of the task and whether it is younger than the window: the
-- candidate a repeated change of the same field by the same user is merged into (ADR-0081).
-- message_id: a kind with a merge key (comment_edit, ADR-0091) — only entries of that comment.
SELECT id, board_id, actor_id, rule_id, via_bot_id, via, before,
    (created_at > now() - make_interval(secs => sqlc.arg('window_secs')::float8))::boolean AS recent
FROM task_activity WHERE task_id = sqlc.arg('task_id') AND kind = sqlc.arg('kind')
  AND (sqlc.narg('message_id')::text IS NULL OR after->>'message_id' = sqlc.narg('message_id')::text)
ORDER BY id DESC LIMIT 1;

-- name: DeleteTaskActivity :one
-- Removes a journal entry being merged (ADR-0081); no row when another transaction removed it.
DELETE FROM task_activity WHERE id = sqlc.arg('id') RETURNING id;

-- name: ListTaskActivity :many
-- skip_kind: leave out one kind (the mixed feed has the comments as messages, ADR-0091).
SELECT * FROM task_activity WHERE task_id = sqlc.arg('task_id')
  AND (sqlc.narg('before')::uuid IS NULL OR id < sqlc.narg('before')::uuid)
  AND (sqlc.narg('skip_kind')::text IS NULL OR kind <> sqlc.narg('skip_kind')::text)
ORDER BY id DESC LIMIT sqlc.arg('lim');

-- name: TaskRefs :many
-- Key parts and titles of tasks, for the snapshots of journal entries (ADR-0091).
SELECT t.id, t.number, t.title, b.key AS board_key FROM tasks t JOIN boards b ON b.id = t.board_id
WHERE t.id = ANY(sqlc.arg('ids')::uuid[]);

-- name: FilesByID :many
-- Names of files, for the snapshots of journal entries (ADR-0091).
SELECT id, name, size, mime FROM files WHERE id = ANY(sqlc.arg('ids')::uuid[]);

-- name: ListTaskRoomMessages :many
SELECT * FROM messages WHERE room_id = sqlc.arg('room_id') AND deleted_at IS NULL
  AND (sqlc.narg('before')::uuid IS NULL OR id < sqlc.narg('before')::uuid)
ORDER BY id DESC LIMIT sqlc.arg('lim');

-- name: ListTaskStatusHistory :many
-- The journal entries that open a status period (GET /tasks/{id}/status-spans), oldest first
-- (id is uuidv7: its order is the time order).
SELECT * FROM task_activity WHERE task_id = sqlc.arg('task_id')
  AND kind IN ('created', 'status', 'moved_board')
ORDER BY id;

-- name: ListBoardActivity :many
SELECT a.*, b.key AS board_key, t.number AS task_number FROM task_activity a
JOIN tasks t ON t.id = a.task_id
JOIN boards b ON b.id = t.board_id
WHERE a.board_id = sqlc.arg('board_id')
  AND (sqlc.narg('since')::timestamptz IS NULL OR a.created_at >= sqlc.narg('since')::timestamptz)
  AND (sqlc.narg('until')::timestamptz IS NULL OR a.created_at < sqlc.narg('until')::timestamptz)
  AND (sqlc.narg('actor')::uuid IS NULL OR a.actor_id = sqlc.narg('actor')::uuid)
  AND (sqlc.narg('kind')::text IS NULL OR a.kind = sqlc.narg('kind')::text)
  AND (sqlc.narg('after_id')::uuid IS NULL OR a.id > sqlc.narg('after_id')::uuid)
ORDER BY a.id
LIMIT sqlc.arg('lim');

-- ---- sweeper ----

-- name: DueAutoArchive :many
-- Live tasks finished longer ago than their board's auto_archive_days (0 = never), oldest first.
SELECT t.id, t.board_id, b.workspace_id FROM tasks t
JOIN boards b ON b.id = t.board_id AND b.archived_at IS NULL AND b.auto_archive_days > 0
JOIN board_statuses st ON st.id = t.status_id AND st.type IN ('completed', 'cancelled')
WHERE t.archived_at IS NULL AND t.completed_at IS NOT NULL
  AND t.completed_at < now() - make_interval(days => b.auto_archive_days)
ORDER BY t.completed_at
LIMIT sqlc.arg('lim');

-- name: ArchiveTasks :many
UPDATE tasks SET archived_at = now(), updated_at = now()
WHERE id = ANY(sqlc.arg('ids')::uuid[]) AND archived_at IS NULL
RETURNING id, board_id;

-- ---- approvals (ADR-0049) ----

-- name: ListTaskApprovers :many
SELECT * FROM task_approvers WHERE task_id = ANY(sqlc.arg('task_ids')::uuid[])
ORDER BY task_id, added_at, user_id;

-- name: InsertTaskApprover :exec
-- clock_timestamp: approvers added in one request keep their order (added_at).
INSERT INTO task_approvers (task_id, user_id, added_by, added_at) VALUES ($1, $2, $3, clock_timestamp())
ON CONFLICT DO NOTHING;

-- name: DeleteTaskApprovers :exec
DELETE FROM task_approvers WHERE task_id = $1 AND user_id = ANY(sqlc.arg('user_ids')::uuid[]);

-- name: SetTaskApprovalRequired :exec
UPDATE tasks SET approval_required = $2, updated_at = now() WHERE id = $1;

-- name: SetApproverVote :exec
-- A vote; pending (withdraw) asks for it again: the reminders start over. A cast vote drops its
-- notice not sent yet (ADR-0082): a later reset or delay-0 request is then never sent twice.
-- on_behalf / recorded_by: an approval a manager records on the approver's behalf and who did
-- (ADR-0108); false / NULL for the approver's own vote and for every withdrawal.
UPDATE task_approvers SET state = sqlc.arg('state')::text, comment = sqlc.arg('comment')::text,
    on_behalf = sqlc.arg('on_behalf')::boolean, recorded_by = sqlc.narg('recorded_by')::uuid,
    notify_due_at = CASE WHEN sqlc.arg('state')::text = 'pending' THEN notify_due_at ELSE NULL END,
    decided_at = CASE WHEN sqlc.arg('state')::text = 'pending' THEN NULL ELSE now() END,
    requested_at = CASE WHEN sqlc.arg('state')::text = 'pending' THEN now() ELSE requested_at END,
    reminders = CASE WHEN sqlc.arg('state')::text = 'pending' THEN 0 ELSE reminders END,
    reminded_at = CASE WHEN sqlc.arg('state')::text = 'pending' THEN NULL ELSE reminded_at END
WHERE task_id = sqlc.arg('task_id') AND user_id = sqlc.arg('user_id');

-- name: ResetTaskApprovals :many
-- The task changed (title / description / its attachments): every decided vote is asked for
-- again; pending ones keep their notice and reminder schedule (ADR-0082). Returns the
-- approvers whose vote was reset.
UPDATE task_approvers SET state = 'pending', comment = '', decided_at = NULL, requested_at = now(),
    reminders = 0, reminded_at = NULL, notify_due_at = NULL, on_behalf = false, recorded_by = NULL
WHERE task_id = $1 AND state <> 'pending'
RETURNING user_id;

-- name: BoardApprovalNotifyDelay :one
SELECT approval_notify_delay_seconds FROM boards WHERE id = $1;

-- name: BoardApprovalGateOff :one
-- ADR-0160: the board's approval does not hold status changes.
SELECT approval_gate_off FROM boards WHERE id = $1;

-- name: ScheduleApprovalNotices :exec
-- The approval notice of these approvers goes out in delay seconds (ADR-0082, DB time).
UPDATE task_approvers SET notify_due_at = now() + make_interval(secs => sqlc.arg('delay')::integer),
    notify_reason = sqlc.arg('reason')::text
WHERE task_id = sqlc.arg('task_id') AND user_id = ANY(sqlc.arg('user_ids')::uuid[]);

-- name: DueApprovalNoticeTasks :many
-- The tasks with an approval notice due (the partial index; cheap while none is due).
SELECT DISTINCT task_id FROM (
    SELECT task_id FROM task_approvers
    WHERE notify_due_at IS NOT NULL AND notify_due_at <= now()
    ORDER BY notify_due_at
    LIMIT sqlc.arg('lim')
) d;

-- name: ClaimApprovalNotices :many
-- Claims the due approval notices of one task: clears notify_due_at under the row locks
-- (SKIP LOCKED: another server instance's pass takes them, never both). A vote still pending
-- is asked for from now on: the daily reminders count from the notice (ADR-0082). The caller
-- sends only to pending votes.
WITH due AS (
    SELECT a.task_id, a.user_id FROM task_approvers a
    WHERE a.task_id = sqlc.arg('task_id') AND a.notify_due_at IS NOT NULL AND a.notify_due_at <= now()
    FOR UPDATE SKIP LOCKED
)
UPDATE task_approvers a SET notify_due_at = NULL,
    requested_at = CASE WHEN a.state = 'pending' THEN now() ELSE a.requested_at END,
    reminders = CASE WHEN a.state = 'pending' THEN 0 ELSE a.reminders END,
    reminded_at = CASE WHEN a.state = 'pending' THEN NULL ELSE a.reminded_at END
FROM due WHERE a.task_id = due.task_id AND a.user_id = due.user_id
RETURNING a.user_id, a.state, a.notify_reason, a.added_by;

-- name: DueApprovalReminders :many
-- Votes pending for 24 h since they were asked for or last reminded (≤ 3 reminders), on live
-- tasks of live boards that are neither finished nor rejected.
SELECT a.task_id, a.user_id FROM task_approvers a
JOIN tasks t ON t.id = a.task_id AND t.archived_at IS NULL
JOIN boards b ON b.id = t.board_id AND b.archived_at IS NULL
    AND b.disabled_features & 512 = 0 -- BOARD_FEATURE_APPROVALS (9) off: no reminders (ADR-0058 §3)
JOIN board_statuses st ON st.id = t.status_id AND st.type NOT IN ('completed', 'cancelled')
WHERE a.state = 'pending' AND a.reminders < 3 AND a.notify_due_at IS NULL
  AND coalesce(a.reminded_at, a.requested_at) <= now() - interval '24 hours'
  AND NOT EXISTS (SELECT 1 FROM task_approvers r WHERE r.task_id = a.task_id AND r.state = 'rejected')
ORDER BY a.task_id, a.user_id
LIMIT sqlc.arg('lim');

-- name: ClaimApprovalReminders :many
-- Claims the reminders of one task: re-checks DueApprovalReminders' conditions under the row
-- locks, so a vote cast since, or another server instance's pass, never gets a second notice.
UPDATE task_approvers a SET reminders = a.reminders + 1, reminded_at = now()
FROM tasks t JOIN board_statuses st ON st.id = t.status_id JOIN boards b ON b.id = t.board_id
WHERE a.task_id = sqlc.arg('task_id') AND a.user_id = ANY(sqlc.arg('user_ids')::uuid[])
  AND t.id = a.task_id AND t.archived_at IS NULL AND st.type NOT IN ('completed', 'cancelled')
  AND b.disabled_features & 512 = 0
  AND a.state = 'pending' AND a.reminders < 3 AND a.notify_due_at IS NULL
  AND coalesce(a.reminded_at, a.requested_at) <= now() - interval '24 hours'
  AND NOT EXISTS (SELECT 1 FROM task_approvers r WHERE r.task_id = a.task_id AND r.state = 'rejected')
RETURNING a.user_id;

-- ---- due notices (ADR-0089) ----

-- name: ClaimTaskDueNotices :many
-- Claims the due notices of today (the sweep's date in TASKS_DUE_TZ) for up to lim live tasks:
-- due tomorrow and today to the assignees (the lead is one), overdue since yesterday to them and
-- the creator. A live task: not archived, its status not finished, its board not archived, its
-- workspace not suspended. The insert is the claim (another instance's pass inserts nothing);
-- a task being changed right now is skipped until the next pass (SKIP LOCKED).
WITH cand AS (
    SELECT t.id, t.due_on, t.created_by, k.kind FROM tasks t
    JOIN boards b ON b.id = t.board_id AND b.archived_at IS NULL
    JOIN workspaces w ON w.id = b.workspace_id AND w.suspended_at IS NULL
    JOIN board_statuses st ON st.id = t.status_id AND st.type NOT IN ('completed', 'cancelled')
    CROSS JOIN LATERAL (SELECT CASE t.due_on
        WHEN sqlc.arg('today')::date + 1 THEN 'due_tomorrow'
        WHEN sqlc.arg('today')::date THEN 'due_today'
        ELSE 'overdue' END::text AS kind) k
    WHERE t.archived_at IS NULL AND t.due_on BETWEEN sqlc.arg('today')::date - 1 AND sqlc.arg('today')::date + 1
      AND EXISTS (
        SELECT 1 FROM (
            SELECT a.user_id FROM task_assignees a WHERE a.task_id = t.id
            UNION SELECT t.created_by WHERE k.kind = 'overdue' AND t.created_by IS NOT NULL
        ) r
        WHERE NOT EXISTS (SELECT 1 FROM task_due_notices n
            WHERE n.task_id = t.id AND n.kind = k.kind AND n.due_on = t.due_on AND n.user_id = r.user_id))
    ORDER BY t.id
    LIMIT sqlc.arg('lim')
    FOR SHARE OF t SKIP LOCKED
), rcpt AS (
    SELECT c.id AS task_id, a.user_id, c.kind, c.due_on FROM cand c JOIN task_assignees a ON a.task_id = c.id
    UNION
    SELECT c.id, c.created_by, c.kind, c.due_on FROM cand c WHERE c.kind = 'overdue' AND c.created_by IS NOT NULL
)
INSERT INTO task_due_notices (task_id, user_id, kind, due_on)
SELECT task_id, user_id, kind, due_on FROM rcpt
ON CONFLICT DO NOTHING
RETURNING task_id, user_id, kind, due_on;

-- name: DeleteTaskDueNotices :exec
-- The due notices of a task whose due date changed, or that was finished or archived.
DELETE FROM task_due_notices WHERE task_id = $1;

-- name: PurgeTaskDueNotices :execrows
-- The dedup rows older than any notice they could still prevent.
DELETE FROM task_due_notices WHERE sent_at < now() - interval '30 days';

-- name: SetBoardCreator :one
-- «Сделать меня владельцем» (addendum 2026-10-14): the workspace owner takes over a private board
-- whose creator left the workspace.
UPDATE boards SET created_by = sqlc.arg('created_by') WHERE id = sqlc.arg('id') RETURNING *;

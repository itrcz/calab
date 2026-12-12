-- Ownership of bot-created content (ADR-0190): a bot never stays the sole access basis of an
-- object. The recorder at a bot's creation and the hand-over at the bot's deletion live in
-- internal/botowner; the migration is 00191_bot_content_ownership.sql.

-- name: GetBotOwnerRow :one
-- The bot's author and home workspace (bots is keyed by the bot's user id).
SELECT owner_user_id, workspace_id FROM bots WHERE user_id = sqlc.arg('user_id');

-- name: GetWorkspaceOwnerID :one
SELECT owner_id FROM workspaces WHERE id = sqlc.arg('workspace_id');

-- name: MemberWithCreateBit :one
-- Whether the user is a member of the workspace, not a guest, with the given workspace-level bit.
-- Every role of a member (the built-in one included, with its live permissions) is a
-- member_roles row; ADMINISTRATOR (1024) expands to every bit, as perm.ComputeOrdered does.
SELECT EXISTS (
    SELECT 1
    FROM workspace_members m
    WHERE m.workspace_id = sqlc.arg('workspace_id') AND m.user_id = sqlc.arg('user_id')
      AND m.role <> 'guest'
      AND EXISTS (
            SELECT 1 FROM member_roles mr
            JOIN workspace_roles wr ON wr.id = mr.role_id
            WHERE mr.workspace_id = m.workspace_id AND mr.user_id = m.user_id
              AND (wr.permissions & 1024 != 0 OR wr.permissions & sqlc.arg('bit')::bigint != 0)
          )
)::boolean;

-- name: MemberNotGuest :one
-- Whether the user is a current member of the workspace and not a guest (a guest cannot hold
-- what is handed over — the workspace owner takes it instead).
SELECT EXISTS (
    SELECT 1 FROM workspace_members
    WHERE workspace_id = sqlc.arg('workspace_id') AND user_id = sqlc.arg('user_id') AND role <> 'guest'
)::boolean;

-- name: BoardsCreatedBy :many
-- Boards the user is recorded as the creator of (ADR-0190 §4: transferred when a bot is deleted).
SELECT id, workspace_id, is_private, restricted FROM boards WHERE created_by = sqlc.arg('user_id');

-- name: PersistentRoomsCreatedBy :many
-- Persistent voice/text rooms created by the user (temporary rooms die with their TTL; task, dm
-- and notes rooms are governed by their own rules, not the creator).
SELECT id, workspace_id, is_private, restricted FROM rooms
WHERE created_by = sqlc.arg('user_id') AND expires_at IS NULL AND type IN ('voice', 'text');

-- name: WikiPagesOwnedBy :many
SELECT id, workspace_id, restricted FROM wiki_pages WHERE owner_id = sqlc.arg('user_id');

-- name: DiskItemsOwnedBy :many
SELECT id, workspace_id, restricted FROM disk_items WHERE owner_id = sqlc.arg('user_id');

-- name: GrantWikiUserOverride :exec
-- A personal allow on a wiki page (the access ownership gave the bot, ADR-0190 §5): added to an
-- existing override, never lifting its denies.
INSERT INTO wiki_permissions (page_id, target_type, target_id, allow, deny)
VALUES (sqlc.arg('page_id'), 'user', sqlc.arg('user_id')::text, sqlc.arg('allow'), 0)
ON CONFLICT (page_id, target_type, target_id) DO UPDATE
    SET allow = wiki_permissions.allow | (EXCLUDED.allow & ~wiki_permissions.deny);

-- name: GrantDiskUserOverride :exec
-- A personal allow on a disk item, the same merge.
INSERT INTO disk_permissions (item_id, target_type, target_id, allow, deny)
VALUES (sqlc.arg('item_id'), 'user', sqlc.arg('user_id')::text, sqlc.arg('allow'), 0)
ON CONFLICT (item_id, target_type, target_id) DO UPDATE
    SET allow = disk_permissions.allow | (EXCLUDED.allow & ~disk_permissions.deny);

-- name: DeleteBoardUserOverridesEverywhere :exec
-- A deleted account's personal board overrides (mirrors DeleteUserOverridesEverywhere for rooms).
DELETE FROM board_permissions WHERE target_type = 'user' AND target_id = sqlc.arg('user_id')::text;

-- name: DeleteWikiUserOverridesEverywhere :exec
DELETE FROM wiki_permissions WHERE target_type = 'user' AND target_id = sqlc.arg('user_id')::text;

-- name: DeleteDiskUserOverridesEverywhere :exec
DELETE FROM disk_permissions WHERE target_type = 'user' AND target_id = sqlc.arg('user_id')::text;

-- name: DeleteCanvasUserOverridesEverywhere :exec
DELETE FROM canvas_permissions WHERE target_type = 'user' AND target_id = sqlc.arg('user_id')::text;

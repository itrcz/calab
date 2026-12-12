-- Content created by a bot belongs to its author (CBF-267, ADR-0190). One-time hand-over of
-- what bots — live and already deleted — still own: boards, persistent rooms, wiki pages, disk
-- items. After it, no object's sole access basis is a bot.
--
-- Rules (ADR-0190 §5):
--   - a live bot's boards and persistent rooms go to its author when the author is a member of
--     the workspace (not a guest), else to the workspace owner;
--   - a wiki page or a disk item goes to the author only outside restricted sections: a closed
--     section always goes to the workspace owner (conservative — the exact tree walk of the
--     deletion path is not worth a one-time SQL; an author who saw a restricted node through a
--     personal override keeps that access, only the ownership moves on);
--   - a deleted bot's rows (no bots row left: the author cannot be recovered) all go to the
--     workspace owner;
--   - the recipient of a private board or room gets the creator's bits (BOARD_ONLY 1966080 /
--     ROOM_ONLY 23095807) like a take-over; a live bot keeps what ownership gave it: a personal
--     WIKI_VIEW | WIKI_WRITE (824633720832) on every page it owned, DISK_VIEW | DISK_WRITE |
--     DISK_MANAGE (240518168576) on every item, VIEW_ROOM (1) on its private rooms;
--   - every transfer of a private board or room, and of anything in a restricted wiki/disk
--     section, is recorded in workspace_audit as a take_over from the bot (no actor: migration);
--   - the dead bots' personal rows in the permission tables are dropped (live bots keep theirs).
--
-- Idempotent by construction: every step moves rows off the bot, so a re-run finds nothing.
-- Live bots run first: their boards leave created_by before the deleted-bots steps could see
-- them as orphans.

-- +goose Up
SET LOCAL lock_timeout = '10s';

-- 1. Boards of live bots → the author (a member, not a guest) or the workspace owner; the
-- recipient gets the creator's BOARD_ONLY (1 << 17..20 = 1966080); private boards are journaled.
WITH moved AS (
    SELECT b.id, b.workspace_id, b.is_private, b.restricted, b.created_by AS bot,
           CASE WHEN EXISTS (
                    SELECT 1 FROM workspace_members m
                    WHERE m.workspace_id = b.workspace_id AND m.user_id = bt.owner_user_id
                      AND m.role <> 'guest'
                ) THEN bt.owner_user_id ELSE w.owner_id END AS recipient
    FROM boards b
    JOIN bots bt ON bt.user_id = b.created_by
    JOIN workspaces w ON w.id = b.workspace_id
),
grants AS (
    INSERT INTO board_permissions (board_id, target_type, target_id, allow, deny)
    SELECT id, 'user', recipient::text, 1966080::bigint, 0 FROM moved
    ON CONFLICT (board_id, target_type, target_id) DO UPDATE
        SET allow = board_permissions.allow | (EXCLUDED.allow & ~board_permissions.deny)
    RETURNING board_id
),
audit AS (
    INSERT INTO workspace_audit (workspace_id, kind, subject_type, subject_id, previous_owner_id)
    SELECT workspace_id, 'take_over', 'board', id, bot FROM moved
    WHERE is_private OR restricted
    RETURNING id
)
UPDATE boards b SET created_by = m.recipient
FROM moved m WHERE m.id = b.id AND b.created_by IS DISTINCT FROM m.recipient;

-- 2. Boards of deleted bots → the workspace owner (the author cannot be recovered); the same
-- grant, journaled when private.
WITH moved AS (
    SELECT b.id, b.workspace_id, b.is_private, b.restricted, b.created_by AS bot, w.owner_id AS recipient
    FROM boards b
    JOIN users u ON u.id = b.created_by AND u.is_bot
    JOIN workspaces w ON w.id = b.workspace_id
    WHERE NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = b.created_by)
),
grants AS (
    INSERT INTO board_permissions (board_id, target_type, target_id, allow, deny)
    SELECT id, 'user', recipient::text, 1966080::bigint, 0 FROM moved
    ON CONFLICT (board_id, target_type, target_id) DO UPDATE
        SET allow = board_permissions.allow | (EXCLUDED.allow & ~board_permissions.deny)
    RETURNING board_id
),
audit AS (
    INSERT INTO workspace_audit (workspace_id, kind, subject_type, subject_id, previous_owner_id)
    SELECT workspace_id, 'take_over', 'board', id, bot FROM moved
    WHERE is_private OR restricted
    RETURNING id
)
UPDATE boards b SET created_by = m.recipient
FROM moved m WHERE m.id = b.id AND b.created_by IS DISTINCT FROM m.recipient;

-- 3. Wiki of live bots: the bot first keeps what ownership gave it — WIKI_VIEW | WIKI_WRITE
-- (1 << 38 | 1 << 39 = 824633720832) personally on every page it owned; then the page goes to
-- the author (a member, not a guest) outside restricted chains, else to the workspace owner;
-- restricted chains are journaled.
INSERT INTO wiki_permissions (page_id, target_type, target_id, allow, deny)
SELECT p.id, 'user', bt.user_id::text, 824633720832::bigint, 0
FROM wiki_pages p JOIN bots bt ON bt.user_id = p.owner_id
ON CONFLICT (page_id, target_type, target_id) DO UPDATE
    SET allow = wiki_permissions.allow | (EXCLUDED.allow & ~wiki_permissions.deny);

WITH RECURSIVE up AS (       -- every bot-owned page and its ancestors (chains are acyclic)
    SELECT p.id AS leaf, p.parent_id, p.restricted
    FROM wiki_pages p
    WHERE p.owner_id IN (SELECT user_id FROM bots)
    UNION
    SELECT up.leaf, parent.parent_id, parent.restricted
    FROM wiki_pages parent JOIN up ON parent.id = up.parent_id
),
restricted_leaf AS (
    SELECT DISTINCT leaf FROM up WHERE restricted
),
moved AS (
    SELECT p.id, p.workspace_id, p.owner_id AS bot,
           CASE
               WHEN r.leaf IS NOT NULL THEN w.owner_id
               WHEN EXISTS (
                    SELECT 1 FROM workspace_members m
                    WHERE m.workspace_id = p.workspace_id AND m.user_id = bt.owner_user_id
                      AND m.role <> 'guest'
                ) THEN bt.owner_user_id
               ELSE w.owner_id
           END AS recipient
    FROM wiki_pages p
    JOIN bots bt ON bt.user_id = p.owner_id
    JOIN workspaces w ON w.id = p.workspace_id
    LEFT JOIN restricted_leaf r ON r.leaf = p.id
),
audit AS (
    INSERT INTO workspace_audit (workspace_id, kind, subject_type, subject_id, previous_owner_id)
    SELECT m.workspace_id, 'take_over', 'wiki_page', m.id, m.bot FROM moved m
    JOIN restricted_leaf r ON r.leaf = m.id
    RETURNING id
)
UPDATE wiki_pages p SET owner_id = m.recipient, updated_by = m.recipient
FROM moved m WHERE m.id = p.id AND p.owner_id IS DISTINCT FROM m.recipient;

-- 4. Wiki orphaned by deleted bots → the workspace owner; restricted chains are journaled.
WITH RECURSIVE up AS (
    SELECT p.id AS leaf, p.parent_id, p.restricted
    FROM wiki_pages p
    WHERE p.owner_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = p.owner_id AND u.is_bot
                  AND NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = u.id))
    UNION
    SELECT up.leaf, parent.parent_id, parent.restricted
    FROM wiki_pages parent JOIN up ON parent.id = up.parent_id
),
restricted_leaf AS (
    SELECT DISTINCT leaf FROM up WHERE restricted
),
moved AS (
    SELECT p.id, p.workspace_id, w.owner_id AS recipient, p.owner_id AS bot
    FROM wiki_pages p
    JOIN users u ON u.id = p.owner_id AND u.is_bot
    JOIN workspaces w ON w.id = p.workspace_id
    WHERE NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = p.owner_id)
),
audit AS (
    INSERT INTO workspace_audit (workspace_id, kind, subject_type, subject_id, previous_owner_id)
    SELECT m.workspace_id, 'take_over', 'wiki_page', m.id, m.bot FROM moved m
    JOIN restricted_leaf r ON r.leaf = m.id
    RETURNING id
)
UPDATE wiki_pages p SET owner_id = m.recipient, updated_by = m.recipient
FROM moved m WHERE m.id = p.id AND p.owner_id IS DISTINCT FROM m.recipient;

-- 5. Disk of live bots: the bot first keeps DISK_VIEW | DISK_WRITE | DISK_MANAGE
-- (1 << 35 | 1 << 36 | 1 << 37 = 240518168576) personally on every item it owned; the item goes
-- to the author outside restricted chains, else to the workspace owner; restricted journaled.
INSERT INTO disk_permissions (item_id, target_type, target_id, allow, deny)
SELECT i.id, 'user', bt.user_id::text, 240518168576::bigint, 0
FROM disk_items i JOIN bots bt ON bt.user_id = i.owner_id
ON CONFLICT (item_id, target_type, target_id) DO UPDATE
    SET allow = disk_permissions.allow | (EXCLUDED.allow & ~disk_permissions.deny);

WITH RECURSIVE up AS (       -- every bot-owned item and its ancestors
    SELECT i.id AS leaf, i.parent_id, i.restricted
    FROM disk_items i
    WHERE i.owner_id IN (SELECT user_id FROM bots)
    UNION
    SELECT up.leaf, parent.parent_id, parent.restricted
    FROM disk_items parent JOIN up ON parent.id = up.parent_id
),
restricted_leaf AS (
    SELECT DISTINCT leaf FROM up WHERE restricted
),
moved AS (
    SELECT i.id, i.workspace_id, i.owner_id AS bot,
           CASE
               WHEN r.leaf IS NOT NULL THEN w.owner_id
               WHEN EXISTS (
                    SELECT 1 FROM workspace_members m
                    WHERE m.workspace_id = i.workspace_id AND m.user_id = bt.owner_user_id
                      AND m.role <> 'guest'
                ) THEN bt.owner_user_id
               ELSE w.owner_id
           END AS recipient
    FROM disk_items i
    JOIN bots bt ON bt.user_id = i.owner_id
    JOIN workspaces w ON w.id = i.workspace_id
    LEFT JOIN restricted_leaf r ON r.leaf = i.id
),
audit AS (
    INSERT INTO workspace_audit (workspace_id, kind, subject_type, subject_id, previous_owner_id)
    SELECT m.workspace_id, 'take_over', 'disk_item', m.id, m.bot FROM moved m
    JOIN restricted_leaf r ON r.leaf = m.id
    RETURNING id
)
UPDATE disk_items i SET owner_id = m.recipient, updated_at = now()
FROM moved m WHERE m.id = i.id AND i.owner_id IS DISTINCT FROM m.recipient;

-- 6. Disk orphaned by deleted bots → the workspace owner; restricted chains are journaled.
WITH RECURSIVE up AS (
    SELECT i.id AS leaf, i.parent_id, i.restricted
    FROM disk_items i
    WHERE i.owner_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = i.owner_id AND u.is_bot
                  AND NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = u.id))
    UNION
    SELECT up.leaf, parent.parent_id, parent.restricted
    FROM disk_items parent JOIN up ON parent.id = up.parent_id
),
restricted_leaf AS (
    SELECT DISTINCT leaf FROM up WHERE restricted
),
moved AS (
    SELECT i.id, i.workspace_id, w.owner_id AS recipient, i.owner_id AS bot
    FROM disk_items i
    JOIN users u ON u.id = i.owner_id AND u.is_bot
    JOIN workspaces w ON w.id = i.workspace_id
    WHERE NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = i.owner_id)
),
audit AS (
    INSERT INTO workspace_audit (workspace_id, kind, subject_type, subject_id, previous_owner_id)
    SELECT m.workspace_id, 'take_over', 'disk_item', m.id, m.bot FROM moved m
    JOIN restricted_leaf r ON r.leaf = m.id
    RETURNING id
)
UPDATE disk_items i SET owner_id = m.recipient, updated_at = now()
FROM moved m WHERE m.id = i.id AND i.owner_id IS DISTINCT FROM m.recipient;

-- 7. Persistent voice/text rooms of live bots → the author (a member, not a guest) or the
-- workspace owner; the recipient of a private room gets ROOM_ONLY (23095807) and the bot keeps
-- VIEW_ROOM (1); private rooms are journaled.
INSERT INTO room_permissions (room_id, target_type, target_id, allow, deny)
SELECT r.id, 'user', bt.user_id::text, 1::bigint, 0
FROM rooms r JOIN bots bt ON bt.user_id = r.created_by
WHERE r.expires_at IS NULL AND r.type IN ('voice', 'text')
  AND (r.is_private OR r.restricted)
ON CONFLICT (room_id, target_type, target_id) DO UPDATE
    SET allow = room_permissions.allow | (EXCLUDED.allow & ~room_permissions.deny);

WITH moved AS (
    SELECT r.id, r.workspace_id, r.is_private, r.restricted, r.created_by AS bot,
           CASE WHEN EXISTS (
                    SELECT 1 FROM workspace_members m
                    WHERE m.workspace_id = r.workspace_id AND m.user_id = bt.owner_user_id
                      AND m.role <> 'guest'
                ) THEN bt.owner_user_id ELSE w.owner_id END AS recipient
    FROM rooms r
    JOIN bots bt ON bt.user_id = r.created_by
    JOIN workspaces w ON w.id = r.workspace_id
    WHERE r.expires_at IS NULL AND r.type IN ('voice', 'text')
),
grants AS (
    INSERT INTO room_permissions (room_id, target_type, target_id, allow, deny)
    SELECT id, 'user', recipient::text, 23095807::bigint, 0 FROM moved
    WHERE is_private OR restricted
    ON CONFLICT (room_id, target_type, target_id) DO UPDATE
        SET allow = room_permissions.allow | (EXCLUDED.allow & ~room_permissions.deny)
    RETURNING room_id
),
audit AS (
    INSERT INTO workspace_audit (workspace_id, kind, subject_type, subject_id, previous_owner_id)
    SELECT workspace_id, 'take_over', 'room', id, bot FROM moved
    WHERE is_private OR restricted
    RETURNING id
)
UPDATE rooms r SET created_by = m.recipient
FROM moved m WHERE m.id = r.id AND r.created_by IS DISTINCT FROM m.recipient;

-- 8. Persistent rooms orphaned by deleted bots → the workspace owner; private rooms get
-- ROOM_ONLY and are journaled.
WITH moved AS (
    SELECT r.id, r.workspace_id, r.is_private, r.restricted, r.created_by AS bot, w.owner_id AS recipient
    FROM rooms r
    JOIN users u ON u.id = r.created_by AND u.is_bot
    JOIN workspaces w ON w.id = r.workspace_id
    WHERE r.expires_at IS NULL AND r.type IN ('voice', 'text')
      AND NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = r.created_by)
),
grants AS (
    INSERT INTO room_permissions (room_id, target_type, target_id, allow, deny)
    SELECT id, 'user', recipient::text, 23095807::bigint, 0 FROM moved
    WHERE is_private OR restricted
    ON CONFLICT (room_id, target_type, target_id) DO UPDATE
        SET allow = room_permissions.allow | (EXCLUDED.allow & ~room_permissions.deny)
    RETURNING room_id
),
audit AS (
    INSERT INTO workspace_audit (workspace_id, kind, subject_type, subject_id, previous_owner_id)
    SELECT workspace_id, 'take_over', 'room', id, bot FROM moved
    WHERE is_private OR restricted
    RETURNING id
)
UPDATE rooms r SET created_by = m.recipient
FROM moved m WHERE m.id = r.id AND r.created_by IS DISTINCT FROM m.recipient;

-- 9. The dead bots' personal rows in the permission tables (a live bot keeps its preserved
-- access; board, wiki, disk and canvas rows were never covered by the account removal — the old
-- leftovers go too).
DELETE FROM board_permissions p WHERE p.target_type = 'user'
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = p.target_id::uuid AND u.is_bot
                AND NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = u.id));
DELETE FROM wiki_permissions p WHERE p.target_type = 'user'
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = p.target_id::uuid AND u.is_bot
                AND NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = u.id));
DELETE FROM disk_permissions p WHERE p.target_type = 'user'
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = p.target_id::uuid AND u.is_bot
                AND NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = u.id));
DELETE FROM canvas_permissions p WHERE p.target_type = 'user'
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = p.target_id::uuid AND u.is_bot
                AND NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = u.id));
DELETE FROM room_permissions p WHERE p.target_type = 'user'
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = p.target_id::uuid AND u.is_bot
                AND NOT EXISTS (SELECT 1 FROM bots bt WHERE bt.user_id = u.id));

-- +goose Down
SET LOCAL lock_timeout = '10s';
-- Irreversible: the previous owners (the bots) may be gone, and ADR-0190 exists precisely so
-- that a bot is never the sole access basis. The workspace_audit rows keep what was moved.

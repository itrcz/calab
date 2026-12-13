-- Folders of the boards sidebar exist only inside «Избранное» (CBF-265): one kind of folder, and
-- a board of a folder is always starred — the star is what holds it there. The two same-looking
-- kinds of ADR-0180 (a folder of «Избранное» and a top-level group of the column) answered the
-- question «why did my starred board leave favourites when I put it in a folder» with a shrug.
--
-- board_favorite_folders.top_level goes: every folder becomes a folder of «Избранное», placed
-- after the section's current items (per person and workspace), in the folders' previous order.
-- board_placements.folder_id goes: the column's own groups are the shared categories and the
-- boards without a category. Boards a person had placed in a top-level folder are starred into
-- that folder (a folder of «Избранное» holds starred boards only); a board already starred
-- elsewhere moves into the folder — the folder is the person's latest say.
--
-- Safe on a populated database: the data moves first in two small statements (favorites and
-- folders are per-person lists, thousands of rows at most), the drops are metadata only.
-- lock_timeout makes the DDL fail fast instead of queueing reads behind a long transaction.

-- +goose Up
SET lock_timeout = '10s';

-- The placed boards become starred in the folder (its order keeps the placement's positions).
INSERT INTO board_favorites (user_id, board_id, position, folder_id)
SELECT p.user_id, p.board_id, p.position, p.folder_id
FROM board_placements p
WHERE p.folder_id IS NOT NULL
ON CONFLICT (user_id, board_id) DO UPDATE SET folder_id = EXCLUDED.folder_id, position = EXCLUDED.position;

-- Their placements go (the board lives in «Избранное» now).
DELETE FROM board_placements WHERE folder_id IS NOT NULL;

-- Top-level folders join «Избранное»: after every item the section has (the starred boards of
-- the workspace and the folders already in it), keeping their own order.
WITH base AS (
    SELECT f.id,
           greatest(
               (SELECT max(x.position) FROM board_favorites x JOIN boards b ON b.id = x.board_id
                 WHERE x.user_id = f.user_id AND b.workspace_id = f.workspace_id),
               (SELECT max(x.position) FROM board_favorite_folders x
                 WHERE x.user_id = f.user_id AND x.workspace_id = f.workspace_id AND NOT x.top_level),
               -1) AS last,
           row_number() OVER (PARTITION BY f.user_id, f.workspace_id ORDER BY f.position, f.created_at, f.id) AS rn
    FROM board_favorite_folders f
    WHERE f.top_level
)
UPDATE board_favorite_folders f
SET top_level = false, position = base.last + base.rn
FROM base
WHERE f.id = base.id;

ALTER TABLE board_placements DROP COLUMN folder_id;
ALTER TABLE board_favorite_folders DROP COLUMN top_level;
RESET lock_timeout;

-- +goose Down
SET lock_timeout = '10s';

-- The kinds cannot be told apart any more: the folders come back as folders of «Избранное» (a
-- person's arrangement survives; the old column groups do not).
ALTER TABLE board_favorite_folders ADD COLUMN top_level boolean NOT NULL DEFAULT false;
ALTER TABLE board_placements ADD COLUMN folder_id uuid REFERENCES board_favorite_folders (id) ON DELETE CASCADE;
CREATE INDEX board_placements_folder_idx ON board_placements (folder_id) WHERE folder_id IS NOT NULL;
RESET lock_timeout;

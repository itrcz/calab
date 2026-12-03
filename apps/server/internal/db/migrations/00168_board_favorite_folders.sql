-- A person's own arrangement of the boards sidebar over the shared one (ADR-0180, second part):
-- their folders, where they put boards, and the sidebar items they chose not to show. Personal,
-- never visible to anyone else.
--
-- board_favorite_folders: a folder of one person in one workspace — inside «Избранное»
-- (top_level = false; `position` is its place among the section root's items, folders and
-- starred boards share one order) or a group of the column next to the shared categories
-- (top_level = true; `position` among those folders). board_favorites.folder_id: the folder of
-- «Избранное» holding a starred board (NULL = the section root); its `position` is then the place
-- inside the folder. Deleting such a folder leaves its boards starred at the root (ON DELETE SET
-- NULL; the server re-places them at the end).
-- board_placements: where a person put a board in their own column — a shared category, a
-- top-level folder of theirs or neither (the boards without a category) — and its place there.
-- A board without a row follows the shared layout. Deleting the category or the folder deletes
-- the row (the board goes back to the shared layout).
-- users.board_sidebar_hidden: keys of the sidebar items the person moved into «Ещё».
--
-- Safe on a populated database: new empty tables; a nullable column without a default and a
-- column with a constant default are metadata only (PostgreSQL 11+); the foreign key of the new
-- column is checked against a column of NULLs (board_favorites is small). lock_timeout makes the
-- DDL fail fast instead of queueing reads behind a long transaction.

-- +goose Up
SET lock_timeout = '10s';
CREATE TABLE board_favorite_folders (
    id           uuid PRIMARY KEY DEFAULT uuidv7(),
    user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    position     integer NOT NULL DEFAULT 0,
    top_level    boolean NOT NULL DEFAULT false,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX board_favorite_folders_user_idx ON board_favorite_folders (user_id, workspace_id, position);
CREATE INDEX board_favorite_folders_workspace_idx ON board_favorite_folders (workspace_id);

CREATE TABLE board_placements (
    user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    board_id    uuid NOT NULL REFERENCES boards (id) ON DELETE CASCADE,
    category_id uuid REFERENCES board_categories (id) ON DELETE CASCADE,
    folder_id   uuid REFERENCES board_favorite_folders (id) ON DELETE CASCADE,
    position    integer NOT NULL DEFAULT 0,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, board_id),
    CHECK (category_id IS NULL OR folder_id IS NULL)
);
CREATE INDEX board_placements_board_idx ON board_placements (board_id);
CREATE INDEX board_placements_category_idx ON board_placements (category_id) WHERE category_id IS NOT NULL;
CREATE INDEX board_placements_folder_idx ON board_placements (folder_id) WHERE folder_id IS NOT NULL;

ALTER TABLE board_favorites ADD COLUMN folder_id uuid REFERENCES board_favorite_folders (id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN board_sidebar_hidden text[] NOT NULL DEFAULT '{}';
RESET lock_timeout;
CREATE INDEX board_favorites_folder_idx ON board_favorites (folder_id) WHERE folder_id IS NOT NULL;

-- +goose Down
ALTER TABLE users DROP COLUMN board_sidebar_hidden;
DROP TABLE board_placements;
DROP INDEX board_favorites_folder_idx;
ALTER TABLE board_favorites DROP COLUMN folder_id;
DROP TABLE board_favorite_folders;

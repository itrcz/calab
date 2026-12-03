-- A person's own folders in «Избранное» of the boards sidebar and the sidebar items they chose
-- not to show (ADR-0180, second part). Personal, never visible to anyone else.
--
-- board_favorite_folders: a folder of one person in one workspace; `position` is its place among
-- the section root's items (folders and starred boards share one order). board_favorites.folder_id:
-- the folder holding a starred board (NULL = the section root); its `position` is then the place
-- inside the folder. Deleting a folder leaves its boards starred at the root (ON DELETE SET NULL;
-- the server re-places them at the end). users.board_sidebar_hidden: keys of the sidebar items the
-- person moved into «Ещё» («Мои задачи», saved searches, sections).
--
-- Safe on a populated database: a new empty table; a nullable column without a default and a
-- column with a constant default are metadata only (PostgreSQL 11+); the foreign key of the new
-- column is checked against a column of NULLs (board_favorites is small). lock_timeout makes the
-- ALTERs fail fast instead of queueing reads behind a long transaction.

-- +goose Up
CREATE TABLE board_favorite_folders (
    id           uuid PRIMARY KEY DEFAULT uuidv7(),
    user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    position     integer NOT NULL DEFAULT 0,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX board_favorite_folders_user_idx ON board_favorite_folders (user_id, workspace_id, position);
CREATE INDEX board_favorite_folders_workspace_idx ON board_favorite_folders (workspace_id);

SET lock_timeout = '10s';
ALTER TABLE board_favorites ADD COLUMN folder_id uuid REFERENCES board_favorite_folders (id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN board_sidebar_hidden text[] NOT NULL DEFAULT '{}';
RESET lock_timeout;
CREATE INDEX board_favorites_folder_idx ON board_favorites (folder_id) WHERE folder_id IS NOT NULL;

-- +goose Down
ALTER TABLE users DROP COLUMN board_sidebar_hidden;
DROP INDEX board_favorites_folder_idx;
ALTER TABLE board_favorites DROP COLUMN folder_id;
DROP TABLE board_favorite_folders;

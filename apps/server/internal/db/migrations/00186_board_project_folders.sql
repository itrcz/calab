-- A person's own folders in the «Проекты» group of the boards column (ADR-0184 addendum, the
-- same pattern as the folders of «Избранное», ADR-0180 / 00168). Personal, never visible to
-- anyone else, one set per person per workspace.
--
-- board_project_folders: a folder of one person in one workspace; `position` is its place among
-- the group root's items — folders and root pins share one order.
-- board_project_favorites.folder_id: the folder holding a pinned project (NULL = the group root);
-- its `position` is then the place inside the folder. Deleting the folder leaves its projects
-- pinned at the root (ON DELETE SET NULL; the server re-places them at the end).
--
-- Safe on a populated database: a new empty table; a nullable column without a default is
-- metadata only (PostgreSQL 11+), and its foreign key is checked against a column of NULLs
-- (board_project_favorites is small). lock_timeout makes the DDL fail fast instead of queueing
-- reads behind a long transaction. The partial index is built after: the table is small and only
-- new rows have a folder.

-- +goose Up
SET lock_timeout = '10s';
CREATE TABLE board_project_folders (
    id           uuid PRIMARY KEY DEFAULT uuidv7(),
    user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    position     integer NOT NULL DEFAULT 0,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX board_project_folders_user_idx ON board_project_folders (user_id, workspace_id, position);
CREATE INDEX board_project_folders_workspace_idx ON board_project_folders (workspace_id);

ALTER TABLE board_project_favorites ADD COLUMN folder_id uuid REFERENCES board_project_folders (id) ON DELETE SET NULL;
RESET lock_timeout;
CREATE INDEX board_project_favorites_folder_idx ON board_project_favorites (folder_id) WHERE folder_id IS NOT NULL;

-- +goose Down
DROP INDEX board_project_favorites_folder_idx;
ALTER TABLE board_project_favorites DROP COLUMN folder_id;
DROP TABLE board_project_folders;

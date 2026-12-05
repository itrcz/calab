-- Pinned board projects (ADR-0184): a person's own shortcut to a project in the «Проекты» group
-- of the boards column. Personal, never visible to anyone else; a project whose board the person
-- no longer sees (or that is archived) is simply not listed — the row stays and comes back with
-- access. Deleting the project or the user deletes the row. The position is the person's own
-- order among their pins of one workspace (the workspace is the project's board's).
--
-- Safe on a populated database: a new empty table.

-- +goose Up
CREATE TABLE board_project_favorites (
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES board_projects (id) ON DELETE CASCADE,
    position   integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, project_id)
);
CREATE INDEX board_project_favorites_project_idx ON board_project_favorites (project_id);

-- +goose Down
DROP TABLE board_project_favorites;

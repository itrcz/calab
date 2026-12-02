-- +goose NO TRANSACTION
-- Projects of a board (ADR-0175).
--
-- board_projects    groups of a board's tasks with a description, a status, a lead and dates
--                   (≤ 500 per board, enforced by the API); the name is unique per board
--                   ignoring case.
-- tasks.project_id  the task's project: the composite key keeps it on the task's own board, and
--                   deleting a project leaves its tasks without one. No limit of tasks per project.
--
-- Safe on a populated database (as 00066): tasks only gets a nullable column without a default
-- (metadata only); its foreign key is added NOT VALID and validated without blocking writes; its
-- index is built CONCURRENTLY (hence NO TRANSACTION: every statement is idempotent).

-- +goose Up
SET lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS board_projects (
    id          uuid PRIMARY KEY DEFAULT uuidv7(),
    board_id    uuid NOT NULL REFERENCES boards (id) ON DELETE CASCADE,
    name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
    description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 10000),
    status      text NOT NULL DEFAULT 'backlog'
                CHECK (status IN ('backlog', 'planned', 'started', 'completed', 'cancelled')),
    lead_id     uuid REFERENCES users (id) ON DELETE SET NULL,
    start_on    date,
    target_on   date,
    position    integer NOT NULL DEFAULT 0,
    created_by  uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (board_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS board_projects_board_name_idx ON board_projects (board_id, lower(name));
CREATE INDEX IF NOT EXISTS board_projects_lead_idx ON board_projects (lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS board_projects_created_by_idx ON board_projects (created_by) WHERE created_by IS NOT NULL;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_id uuid;

-- +goose StatementBegin
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tasks_project_fk') THEN
        ALTER TABLE tasks ADD CONSTRAINT tasks_project_fk FOREIGN KEY (board_id, project_id)
            REFERENCES board_projects (board_id, id) ON DELETE SET NULL (project_id) NOT VALID;
    END IF;
END $$;
-- +goose StatementEnd

ALTER TABLE tasks VALIDATE CONSTRAINT tasks_project_fk;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY IF NOT EXISTS tasks_project_idx ON tasks (project_id) WHERE project_id IS NOT NULL;

-- +goose Down
DROP INDEX CONCURRENTLY IF EXISTS tasks_project_idx;
ALTER TABLE tasks DROP COLUMN IF EXISTS project_id;
DROP TABLE IF EXISTS board_projects;

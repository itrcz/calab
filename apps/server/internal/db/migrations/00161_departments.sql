-- Departments of a workspace (ADR-0174): named groups of members that the members column is
-- split by. A name is unique within the workspace ignoring case; at most 100 per workspace
-- (enforced by the API). A member is in at most one department; the composite key keeps it in
-- the member's own workspace, and deleting a department leaves its members without one.

-- +goose Up
CREATE TABLE departments (
    id           uuid PRIMARY KEY DEFAULT uuidv7(),
    workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, id)
);
CREATE UNIQUE INDEX departments_workspace_name_idx ON departments (workspace_id, lower(name));

ALTER TABLE workspace_members
    ADD COLUMN department_id uuid,
    ADD CONSTRAINT workspace_members_department_fk FOREIGN KEY (workspace_id, department_id)
        REFERENCES departments (workspace_id, id) ON DELETE SET NULL (department_id);
CREATE INDEX workspace_members_department_idx ON workspace_members (department_id) WHERE department_id IS NOT NULL;

-- +goose Down
ALTER TABLE workspace_members DROP COLUMN department_id;
DROP TABLE departments;

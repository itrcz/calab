-- «Роль сотрудника» (CBF-345, ADR-0199): the custom role that marks employees of the company in a
-- workspace. NULL = not set. Deleting the role resets the setting. The handler checks that the
-- role belongs to the workspace and is not built in. Additive: old pods do not read it.

-- +goose Up
ALTER TABLE workspaces ADD COLUMN employee_role_id uuid REFERENCES workspace_roles (id) ON DELETE SET NULL;

-- +goose Down
ALTER TABLE workspaces DROP COLUMN employee_role_id;

-- Departments (ADR-0174).

-- name: LockWorkspaceDepartments :exec
-- Serializes department creation of one workspace between the count and the insert.
SELECT pg_advisory_xact_lock(hashtext('calaba.departments.' || sqlc.arg('workspace_id')::uuid::text));

-- name: ListDepartments :many
SELECT * FROM departments WHERE workspace_id = $1 ORDER BY lower(name), id;

-- name: GetDepartment :one
SELECT * FROM departments WHERE id = $1 AND workspace_id = $2;

-- name: CountDepartments :one
SELECT count(*)::integer FROM departments WHERE workspace_id = $1;

-- name: InsertDepartment :one
INSERT INTO departments (workspace_id, name) VALUES ($1, $2)
RETURNING *;

-- name: RenameDepartment :one
UPDATE departments SET name = sqlc.arg('name')
WHERE id = sqlc.arg('id') AND workspace_id = sqlc.arg('workspace_id')
RETURNING *;

-- name: ClearDepartmentFromMembers :many
-- The members that were in the department, now without one (before the department row goes).
UPDATE workspace_members SET department_id = NULL
WHERE workspace_id = sqlc.arg('workspace_id') AND department_id = sqlc.arg('department_id')
RETURNING *;

-- name: DeleteDepartment :execrows
DELETE FROM departments WHERE id = $1 AND workspace_id = $2;

-- name: SetMemberDepartment :one
UPDATE workspace_members SET department_id = sqlc.narg('department_id')
WHERE workspace_id = sqlc.arg('workspace_id') AND user_id = sqlc.arg('user_id')
RETURNING *;

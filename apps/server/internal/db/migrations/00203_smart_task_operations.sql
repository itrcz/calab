-- CBF-340: idempotent smart tasks (create_smart_task of MCP, POST /api/workspaces/{id}/smart-tasks
-- with operation_id). One row per (user, workspace, operation_id): a retry after a lost answer
-- returns the first result instead of a second card.
--
-- fingerprint  SHA-256 of the request (text, priority, attachments): the same id with another
--              request is a conflict, never the other result.
-- state        running (an attempt holds the lease), done (task_id is the result; NULL once the
--              task is deleted), failed (nothing was saved: the id may be retried).
-- attempt      grows with every claim; only the attempt that holds it may finish the row, in the
--              task's own transaction (a stale attempt whose lease ran out rolls its task back).
-- lease_until  a running attempt that crashed stops blocking the id once it passes.
-- Rows are deleted 7 days after their last change (boards.Service.Run, hourly).

-- +goose Up
CREATE TABLE smart_task_operations (
    user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    operation_id text NOT NULL CHECK (char_length(operation_id) BETWEEN 1 AND 128),
    fingerprint  bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    state        text NOT NULL CHECK (state IN ('running', 'done', 'failed')),
    attempt      integer NOT NULL DEFAULT 1,
    task_id      uuid REFERENCES tasks (id) ON DELETE SET NULL,
    error        text NOT NULL DEFAULT '' CHECK (char_length(error) <= 64),
    lease_until  timestamptz NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, workspace_id, operation_id)
);

CREATE INDEX smart_task_operations_updated_at ON smart_task_operations (updated_at);
CREATE INDEX smart_task_operations_task ON smart_task_operations (task_id) WHERE task_id IS NOT NULL;

-- +goose Down
DROP TABLE smart_task_operations;

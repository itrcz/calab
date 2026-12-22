-- Idempotent smart tasks (CBF-340, migration 00203).

-- name: GetSmartTaskOperation :one
-- live: the lease of a running attempt has not run out (the database's clock, one for all pods).
SELECT o.state, o.fingerprint, o.task_id, o.attempt, (o.lease_until > now())::boolean AS live,
    GREATEST(0, EXTRACT(EPOCH FROM (o.lease_until - now())))::int AS lease_left
FROM smart_task_operations o
WHERE o.user_id = $1 AND o.workspace_id = $2 AND o.operation_id = $3;

-- name: ClaimSmartTaskOperation :one
-- A new id, a failed one or a running one whose lease ran out, with the same fingerprint: this
-- attempt holds it (the returned attempt). Otherwise no row: read it with GetSmartTaskOperation.
-- Two requests at once: the unique key lets one insert, the other waits for it and finds it
-- running.
INSERT INTO smart_task_operations AS o (user_id, workspace_id, operation_id, fingerprint, state, attempt, lease_until)
VALUES ($1, $2, $3, $4, 'running', 1, now() + make_interval(secs => sqlc.arg(lease_seconds)::float8))
ON CONFLICT (user_id, workspace_id, operation_id) DO UPDATE
SET state = 'running', attempt = o.attempt + 1, lease_until = EXCLUDED.lease_until, error = '', updated_at = now()
WHERE o.fingerprint = EXCLUDED.fingerprint
    AND (o.state = 'failed' OR (o.state = 'running' AND o.lease_until <= now()))
RETURNING o.attempt;

-- name: FinishSmartTaskOperation :execrows
-- In the task's transaction: 0 rows = the attempt no longer holds the id (the task rolls back).
UPDATE smart_task_operations
SET state = 'done', task_id = $5, updated_at = now()
WHERE user_id = $1 AND workspace_id = $2 AND operation_id = $3 AND attempt = $4 AND state = 'running';

-- name: FailSmartTaskOperation :exec
-- Nothing was saved: the id may be retried at once.
UPDATE smart_task_operations
SET state = 'failed', error = $5, updated_at = now()
WHERE user_id = $1 AND workspace_id = $2 AND operation_id = $3 AND attempt = $4 AND state = 'running';

-- name: DeleteOldSmartTaskOperations :execrows
-- Retention: 7 days after the last change, bounded per call.
DELETE FROM smart_task_operations
WHERE (user_id, workspace_id, operation_id) IN (
    SELECT s.user_id, s.workspace_id, s.operation_id FROM smart_task_operations s
    WHERE s.updated_at < now() - interval '7 days'
    LIMIT 1000
);

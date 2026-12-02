-- When the user last opened a task (CBF-223): the «по времени просмотра» order of «Недавние».
-- Kept apart from seen_at, the read marker (ADR-0176): «Прочитать всё» and MCP `inbox read`
-- move seen_at without the task being opened, so seen_at cannot say when it was looked at.
-- Only PUT /api/tasks/{id}/read (opening the task) sets opened_at.
--
-- Safe on a populated database: a nullable column without a default is metadata only; the
-- backfill takes seen_at (until now set by opening a task, apart from the recent «Прочитать
-- всё») for the rows that have one. lock_timeout makes the ALTER fail fast instead of queueing
-- subscriber reads behind a long transaction.

-- +goose Up
SET lock_timeout = '10s';
ALTER TABLE task_subscribers ADD COLUMN opened_at timestamptz;
RESET lock_timeout;
UPDATE task_subscribers SET opened_at = seen_at WHERE seen_at IS NOT NULL;

-- +goose Down
ALTER TABLE task_subscribers DROP COLUMN opened_at;

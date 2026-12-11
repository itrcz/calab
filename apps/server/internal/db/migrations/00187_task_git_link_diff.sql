-- The size of a pull request on its task link (ADR-0060 §4): files changed and lines added /
-- removed, as the last GitHub / Gitea pull_request delivery stated them. NULL = no delivery
-- carried them (GitLab, review events, rows written before this column); never fetched from the
-- provider's API.
--
-- Safe on a populated table: three nullable columns without defaults (metadata only, no rewrite).

-- +goose Up
SET LOCAL lock_timeout = '10s';
ALTER TABLE task_git_links ADD COLUMN changed_files integer;
ALTER TABLE task_git_links ADD COLUMN additions integer;
ALTER TABLE task_git_links ADD COLUMN deletions integer;

-- +goose Down
ALTER TABLE task_git_links DROP COLUMN deletions;
ALTER TABLE task_git_links DROP COLUMN additions;
ALTER TABLE task_git_links DROP COLUMN changed_files;

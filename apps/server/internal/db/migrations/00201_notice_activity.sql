-- CBF-322: a task notice about a status or assignee change remembers the history entry it is
-- about (TaskNotice.activity_id), so the «Упоминания» inbox opens «История» on that entry. No
-- foreign key: the entry may merge into a later one of the same actor (ADR-0081, the notice
-- then follows it: RelinkNoticeActivity) or go; the client reports a missing one. Nullable
-- without a default: metadata only, no rewrite; a short lock_timeout so a long reader cannot
-- queue notice inserts behind the ACCESS EXCLUSIVE lock. Old pods during the rollout ignore it.

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE task_notice_log ADD COLUMN activity_id uuid;

-- +goose Down
ALTER TABLE task_notice_log DROP COLUMN activity_id;

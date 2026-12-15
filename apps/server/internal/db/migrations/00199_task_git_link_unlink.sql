-- Git links a person removed from a task, and links that only mention it (CBF-315).
--
-- task_git_links.mention  the task is only named in passing: a key in a merge request's
--                         description without «Fixes», or a commit on another task's branch
--                         («dev-7196-…: merge main (DEV-7296)»). Shown on the task, fires no rule
--                         and never brings the task into a release. A later delivery that names
--                         the task as its own clears it.
-- task_git_link_dismissals  links removed from a task by hand: a redelivery or a new event of the
--                         same branch / merge request / commit does not bring them back.
-- New column with a default and a new table: old pods neither read nor write them.

-- +goose Up
ALTER TABLE task_git_links ADD COLUMN mention boolean NOT NULL DEFAULT false;

CREATE TABLE task_git_link_dismissals (
    task_id    uuid NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    kind       text NOT NULL CHECK (kind IN ('branch', 'pr', 'commit')),
    provider   text NOT NULL CHECK (provider IN ('github', 'gitlab', 'gitea')),
    repo       text NOT NULL CHECK (char_length(repo) BETWEEN 1 AND 300),
    ref        text NOT NULL CHECK (char_length(ref) BETWEEN 1 AND 300),
    created_by uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (task_id, kind, provider, repo, ref)
);
CREATE INDEX task_git_link_dismissals_created_by_idx ON task_git_link_dismissals (created_by) WHERE created_by IS NOT NULL;

-- +goose Down
DROP TABLE task_git_link_dismissals;
ALTER TABLE task_git_links DROP COLUMN mention;

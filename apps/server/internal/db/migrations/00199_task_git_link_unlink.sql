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
--
-- Backfill: a stored commit link whose title (the commit's subject line) does not name its task —
-- the key was only in the body («after DEV-7355», a squash commit's description) — becomes a
-- mention, so it no longer brings the task into a release. A merge commit's subject names the
-- merged branch («Merge branch 'dev-12-x'»), matched in any case. Keys after a closing word in a
-- body cannot be told apart here (the body is not stored): such a link turns into a mention; the
-- task's merge request still brings it into its release. Same for a merge commit of a branch
-- without a key whose merge request title (line 3) names the task. Links written by old pods
-- during the rollout are not backfilled: they only add a task to a release it already belongs to
-- through its merge request.

-- +goose Up
ALTER TABLE task_git_links ADD COLUMN mention boolean NOT NULL DEFAULT false;

UPDATE task_git_links l SET mention = true
FROM tasks t JOIN boards b ON b.id = t.board_id
WHERE l.task_id = t.id AND l.kind = 'commit'
  AND l.title !~* ('(^|[^a-z0-9_])' || b.key || '-0*' || t.number || '([^a-z0-9_]|$)');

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

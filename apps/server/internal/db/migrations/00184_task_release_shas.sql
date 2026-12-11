-- A task re-enters a later release of an environment (CBF-285, ADR-0060 §4).
--
-- task_releases.shas   the task's own commits (commit links, merge / squash / head SHAs of merged
--                      pull requests) already deployed to the environment: those matched by every
--                      release the task entered there. A later release moves the task only for a
--                      commit not in this list, so a range sent twice (or a whole history after
--                      the previous release fell out of CI's clone) does not re-enter old tasks.
--
-- Backfill of the rows made before: the task's link SHAs known when it entered its release (link
-- updated_at <= the row's created_at). A pull request merged after that release (the stuck case
-- of CBF-285) is left out, so the next release containing it moves the task.
--
-- Safe on a populated database: a column with a constant default (metadata only), then one UPDATE
-- of task_releases (one row per task and environment; each row reads the task's ≤ 50 links by the
-- task_git_links (task_id, …) unique index).

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE task_releases ADD COLUMN shas text[] NOT NULL DEFAULT '{}';

UPDATE task_releases tr SET shas = x.shas
FROM (
    SELECT r.task_id, r.environment, array_agg(DISTINCT s.sha ORDER BY s.sha) AS shas
    FROM task_releases r
    JOIN task_git_links l ON l.task_id = r.task_id AND l.kind IN ('commit', 'pr') AND l.updated_at <= r.created_at
    CROSS JOIN LATERAL unnest(CASE WHEN l.kind = 'commit' THEN ARRAY[l.ref] ELSE l.merge_shas END) s(sha)
    GROUP BY r.task_id, r.environment
) x
WHERE tr.task_id = x.task_id AND tr.environment = x.environment;

-- +goose Down
ALTER TABLE task_releases DROP COLUMN shas;

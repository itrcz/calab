-- A task re-enters a later release of an environment (CBF-285, ADR-0060 §4).
--
-- task_releases.shas   the task's own commits (commit links, merge / squash / head SHAs of merged
--                      pull requests) already deployed to the environment: those matched by every
--                      release the task entered there. A later release moves the task only for a
--                      commit not in this list, so a range sent twice (or a whole history after
--                      the previous release fell out of CI's clone) does not re-enter old tasks.
--
-- Backfill of the rows made before: the task's link SHAs deployed when it entered its release —
-- a commit link seen by then, a pull request merged by then. The merge time is the first journal
-- entry of the pull request in state merged (task_activity kind git); the link's updated_at only
-- when the journal has none, since any later delivery (an approval or a title edit after the
-- merge) moves updated_at, and a merged pull request left out would move its task on the next
-- overlapping range or whole history. A pull request merged after that release (the stuck case of
-- CBF-285) is left out, so the next release containing it moves the task.
--
-- Safe on a populated database: a column with a constant default (metadata only), then one UPDATE
-- of task_releases (one row per task and environment; each row reads the task's ≤ 50 links by the
-- task_git_links (task_id, …) unique index and its journal by task_activity (task_id, id)).
--
-- task_git_links_merge_shas_idx without fastupdate: a release probes the GIN index once per SHA
-- (up to 5000), and every probe reads the whole pending list (up to gin_pending_list_limit, 4 MB);
-- on a seed with 250 pending pages a probe took 3.4 ms (a whole-history POST: 16 s) and 0.01 ms
-- with the list merged. A link upsert from a webhook then writes its ≤ 3 keys at once.

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE task_releases ADD COLUMN shas text[] NOT NULL DEFAULT '{}';

UPDATE task_releases tr SET shas = x.shas
FROM (
    SELECT r.task_id, r.environment, array_agg(DISTINCT s.sha ORDER BY s.sha) AS shas
    FROM task_releases r
    JOIN task_git_links l ON l.task_id = r.task_id AND l.kind IN ('commit', 'pr')
    CROSS JOIN LATERAL (SELECT CASE WHEN l.kind = 'commit' THEN l.updated_at ELSE coalesce((
        SELECT min(a.created_at) FROM task_activity a
        WHERE a.task_id = l.task_id AND a.kind = 'git' AND a.after->>'kind' = 'pr' AND a.after->>'state' = 'merged'
          AND a.after->>'provider' = l.provider AND a.after->>'repo' = l.repo AND a.after->>'ref' = l.ref), l.updated_at) END AS at) k
    CROSS JOIN LATERAL unnest(CASE WHEN l.kind = 'commit' THEN ARRAY[l.ref] ELSE l.merge_shas END) s(sha)
    WHERE k.at <= r.created_at
    GROUP BY r.task_id, r.environment
) x
WHERE tr.task_id = x.task_id AND tr.environment = x.environment;

ALTER INDEX task_git_links_merge_shas_idx SET (fastupdate = off);
SELECT gin_clean_pending_list('task_git_links_merge_shas_idx');

-- +goose Down
ALTER INDEX task_git_links_merge_shas_idx RESET (fastupdate);
ALTER TABLE task_releases DROP COLUMN shas;

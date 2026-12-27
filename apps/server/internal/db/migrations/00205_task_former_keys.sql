-- Former task keys (CBF-349): a task moved to another board gets a new key; links with the old one
-- (chats, mail, wiki) keep opening it.
--
-- workspace_id, board_key, number  the key as it was. The text of the board key, not the board's
--            id: the link outlives a purged source board. A board's key is locked once it has
--            given out a number and next_number never goes back, so the text stays true.
-- task_id    the task, not its next key: any chain of moves is one step. Deleted with the task.
--
-- The backfill reads the journal's moved_board entries (before.key); after a purge and a reuse of
-- a board key the later move keeps the key. New table: old pods neither read nor write it.

-- +goose Up
CREATE TABLE task_former_keys (
    workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    board_key    text NOT NULL,
    number       integer NOT NULL,
    task_id      uuid NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, board_key, number)
);
CREATE INDEX task_former_keys_task_idx ON task_former_keys (task_id);

INSERT INTO task_former_keys (workspace_id, board_key, number, task_id, created_at)
SELECT DISTINCT ON (b.workspace_id, k.m[1], k.m[2]::integer)
       b.workspace_id, k.m[1], k.m[2]::integer, a.task_id, a.created_at
FROM task_activity a
JOIN tasks t ON t.id = a.task_id
JOIN boards b ON b.id = t.board_id
CROSS JOIN LATERAL regexp_match(a.before ->> 'key', '^([A-Z][A-Z0-9]{1,5})-([1-9][0-9]{0,8})$') AS k(m)
WHERE a.kind = 'moved_board' AND k.m IS NOT NULL
ORDER BY b.workspace_id, k.m[1], k.m[2]::integer, a.created_at DESC, a.id DESC;

-- +goose Down
DROP TABLE task_former_keys;

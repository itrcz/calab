-- A person's own arrangement of the boards sidebar (ADR-0180): the order of their favourite
-- boards (board_favorites.position) and the boards they hid from the list (board_hidden).
-- Personal, never visible to anyone else. A board the person no longer sees is not listed (the
-- rows stay and come back with access). Deleting the board or the user deletes the rows.
--
-- Safe on a populated database: a NOT NULL column with a constant default is metadata only
-- (PostgreSQL 11+); the backfill numbers each person's stars by created_at (board_favorites
-- is days old and small); board_hidden is a new empty table. lock_timeout makes the ALTER fail
-- fast instead of queueing reads behind a long transaction.

-- +goose Up
SET lock_timeout = '10s';
ALTER TABLE board_favorites ADD COLUMN position integer NOT NULL DEFAULT 0;
RESET lock_timeout;
UPDATE board_favorites f SET position = n.pos
FROM (
    SELECT user_id, board_id, (row_number() OVER (PARTITION BY user_id ORDER BY created_at, board_id) - 1)::integer AS pos
    FROM board_favorites
) n
WHERE f.user_id = n.user_id AND f.board_id = n.board_id AND f.position <> n.pos;

CREATE TABLE board_hidden (
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    board_id   uuid NOT NULL REFERENCES boards (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, board_id)
);
CREATE INDEX board_hidden_board_idx ON board_hidden (board_id);

-- +goose Down
DROP TABLE board_hidden;
ALTER TABLE board_favorites DROP COLUMN position;

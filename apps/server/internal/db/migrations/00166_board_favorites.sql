-- Favourite boards (CBF-242): a person's own star on a board, shown in the «Доски» block of the
-- sidebar in «Избранные» mode. Personal: never visible to anyone else; a board the person no
-- longer sees is simply not listed (the row stays and comes back with access). Deleting the
-- board or the user deletes the row.
--
-- Safe on a populated database: a new empty table.

-- +goose Up
CREATE TABLE board_favorites (
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    board_id   uuid NOT NULL REFERENCES boards (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, board_id)
);
CREATE INDEX board_favorites_board_idx ON board_favorites (board_id);

-- +goose Down
DROP TABLE board_favorites;

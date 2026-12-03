-- More of a person's own boards sidebar (ADR-0180, final pass): the items shown only while their
-- count is above zero («Когда есть счётчик») and the person's order of the column's items.
-- users.board_sidebar_counted: item keys like users.board_sidebar_hidden.
-- users.board_sidebar_order: "<workspace id>/<item key>" in the person's order; an item not
-- listed keeps its shared place.
--
-- Safe on a populated database: columns with a constant default are metadata only
-- (PostgreSQL 11+); lock_timeout makes the ALTER fail fast instead of queueing reads behind a
-- long transaction.

-- +goose Up
SET lock_timeout = '10s';
ALTER TABLE users
    ADD COLUMN board_sidebar_counted text[] NOT NULL DEFAULT '{}',
    ADD COLUMN board_sidebar_order text[] NOT NULL DEFAULT '{}';
RESET lock_timeout;

-- +goose Down
ALTER TABLE users DROP COLUMN board_sidebar_order, DROP COLUMN board_sidebar_counted;

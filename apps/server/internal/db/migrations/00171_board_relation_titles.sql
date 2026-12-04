-- Relation titles without access (CBF-248, ADR-0182): «Показывать название задач этой доски в
-- связях тем, у кого нет доступа» of the board access settings. MANAGE_BOARD writes it.
--
-- boards.relation_titles  true (the default) = a person who sees a task related to a task of
--                         this board, but not that task, gets its key, title and status in the
--                         task's «Связи» (TaskResponse.locked_related); false = nothing of it.
-- A column with a constant default: no table rewrite; old pods neither read nor write it.

-- +goose Up
ALTER TABLE boards
    ADD COLUMN relation_titles boolean NOT NULL DEFAULT true;

-- +goose Down
ALTER TABLE boards
    DROP COLUMN relation_titles;

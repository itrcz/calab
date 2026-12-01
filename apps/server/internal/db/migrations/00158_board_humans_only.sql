-- Boards of people (ADR-0171): «Только люди» and «Оценка и срок до начала работы» of the board
-- settings. MANAGE_BOARD writes both.
--
-- boards.humans_only    true = agents (a bot, a bot on behalf of a person, a person's MCP
--                       session) read the board but do not create its top-level tasks, edit them
--                       or comment on them; subtasks stay open to anyone with the board rights.
-- boards.plan_required  true = a top-level task enters a STARTED status only with an estimate
--                       and a due date (create and PATCH; rules and Git events are not held).

-- +goose Up
ALTER TABLE boards
    ADD COLUMN humans_only boolean NOT NULL DEFAULT false,
    ADD COLUMN plan_required boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE boards
    DROP COLUMN plan_required,
    DROP COLUMN humans_only;

-- Task key mentions (CBF-311, ADR-0194): a key «DEV-12» or a /t/DEV-12 link in a task's
-- description or in one of its comments relates the two tasks as «Упоминания». Derived from the
-- text: one row per (task, text, mentioned task), rewritten whenever that text is saved, deleted
-- with it; a relation exists while any row of the pair does.
--
-- task_id    the task whose text mentions (the source).
-- source_id  the text: the task's own id for its description, else the comment's message id
--            (no foreign key: a comment's deletion removes its rows in the comment hook; a
--            deleted task room goes with its task).
-- target_id  the mentioned task. A row is written only when the text's author saw it then.
-- New table: old pods neither read nor write it.

-- +goose Up
CREATE TABLE task_mentions (
    task_id    uuid NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    source_id  uuid NOT NULL,
    target_id  uuid NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    created_by uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (task_id, source_id, target_id),
    CHECK (task_id <> target_id)
);
CREATE INDEX task_mentions_target_idx ON task_mentions (target_id);

-- +goose Down
DROP TABLE task_mentions;

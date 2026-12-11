-- Documents of a board project (CBF-293): wiki pages attached to a project, in an order. The
-- page itself stays a Wiki page (ADR-0096); the link is board data (ADR-0175): whoever sees the
-- board reads the list, EDIT_TASKS changes it, and every reader gets only the rows of pages they
-- have WIKI_VIEW on (no right, no row - not even its title; the API filters, the gateway filters
-- the event per recipient). A page in the trash keeps its row but is not listed until restored;
-- deleting the page, the project or the board deletes the row.
--
-- Safe on a populated database: a new empty table.

-- +goose Up
SET LOCAL lock_timeout = '10s';

CREATE TABLE board_project_documents (
    board_id     uuid NOT NULL,
    project_id   uuid NOT NULL,
    wiki_page_id uuid NOT NULL REFERENCES wiki_pages (id) ON DELETE CASCADE,
    position     integer NOT NULL DEFAULT 0,
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, wiki_page_id),
    FOREIGN KEY (board_id, project_id) REFERENCES board_projects (board_id, id) ON DELETE CASCADE
);
-- The wiki side («where is this page used») and the CASCADE.
CREATE INDEX board_project_documents_page_idx ON board_project_documents (wiki_page_id);

-- +goose Down
DROP TABLE board_project_documents;

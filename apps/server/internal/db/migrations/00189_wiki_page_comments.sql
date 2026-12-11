-- Inline comments of wiki pages (CBF-302, ADR-0189): a server entity next to the Yjs document,
-- like the canvas comments (00117). The page is not a room: task comments would not fit.
--
-- wiki_page_comments  one row per comment. A thread is a root (parent_id NULL) with the anchor
--                      and its replies (parent_id = the root; one level: the API attaches a
--                      reply to a reply to the root). The anchor is the range the commenting
--                      client selected, as a pair of Yjs RelativePositions the server never
--                      interprets: jsonb {v, start, end} (base64), roots only, NULL for replies.
--                      body ≤ 4000 characters (markdown-lite, mentions "@<user_id>"); mentions
--                      ≤ 10 user ids (the ones the server accepted: members who see the page);
--                      notified: everyone a notice was ever sent to for this comment (an edit
--                      notifies only the new ones). resolved_at / resolved_by on roots only.
--                      Deleting is a hard delete of one's own comment; a root with replies is
--                      kept (409) — the thread stays. Deleting the page forever deletes its
--                      comments (CASCADE); the trash keeps them.
--
-- Safe on a populated database: one new table, nothing else.

-- +goose Up
SET LOCAL lock_timeout = '10s';

CREATE TABLE wiki_page_comments (
    id          uuid PRIMARY KEY DEFAULT uuidv7(),
    page_id     uuid NOT NULL REFERENCES wiki_pages (id) ON DELETE CASCADE,
    parent_id   uuid REFERENCES wiki_page_comments (id) ON DELETE CASCADE,
    author_id   uuid REFERENCES users (id) ON DELETE SET NULL,
    body        text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
    anchor      jsonb CHECK (octet_length(anchor::text) BETWEEN 2 AND 2048),
    mentions    uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(mentions) <= 10),
    notified    uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(notified) <= 100),
    resolved_at timestamptz,
    resolved_by uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    edited_at   timestamptz,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT wiki_page_comments_parent_check CHECK (parent_id IS DISTINCT FROM id),
    -- A reply carries neither the anchor nor the resolution; a root has the anchor.
    CONSTRAINT wiki_page_comments_reply_check CHECK (parent_id IS NULL OR (anchor IS NULL AND resolved_at IS NULL)),
    CONSTRAINT wiki_page_comments_root_check CHECK (parent_id IS NOT NULL OR anchor IS NOT NULL)
);
-- A page's threads by time (the listing) and the CASCADE from wiki_pages.
CREATE INDEX wiki_page_comments_page_idx ON wiki_page_comments (page_id, created_at);
-- The replies of a thread and the CASCADE from the root.
CREATE INDEX wiki_page_comments_parent_idx ON wiki_page_comments (parent_id) WHERE parent_id IS NOT NULL;
-- The live roots of a page (the ≤ 500 limit, the open count).
CREATE INDEX wiki_page_comments_roots_idx ON wiki_page_comments (page_id, id) WHERE parent_id IS NULL;
-- ON DELETE SET NULL from users.
CREATE INDEX wiki_page_comments_author_idx ON wiki_page_comments (author_id) WHERE author_id IS NOT NULL;
CREATE INDEX wiki_page_comments_resolved_by_idx ON wiki_page_comments (resolved_by) WHERE resolved_by IS NOT NULL;

-- +goose Down
SET LOCAL lock_timeout = '10s';
DROP TABLE wiki_page_comments;

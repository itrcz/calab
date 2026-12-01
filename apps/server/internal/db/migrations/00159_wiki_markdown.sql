-- The Markdown of a wiki page (CBF-196, ADR-0096 §4 addendum): the client that posts a snapshot
-- also sends the page as Markdown (@calaba/wiki-doc toMarkdown), like plain_text; the server
-- stores it for readers that do not run Yjs (the MCP tool open_link).
--
-- wiki_pages.markdown  the page's Markdown as of the last snapshot (≤ 256 KiB, page links as the
--                      bare /wiki/<id> path); NULL = the last snapshot carried none (posted
--                      before this column, or by an older client): readers fall back to
--                      plain_text.
--
-- Safe on a populated database: a nullable column without a default (metadata only).

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE wiki_pages
    ADD COLUMN markdown text CHECK (markdown IS NULL OR octet_length(markdown) <= 262144);

-- +goose Down
ALTER TABLE wiki_pages DROP COLUMN markdown;

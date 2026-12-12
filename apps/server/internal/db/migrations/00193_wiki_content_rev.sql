-- Content writes without Yjs (CBF-276): an API writer (the MCP tools) puts a page's content as
-- Markdown straight into wiki_pages (markdown, plain_text, preview) — the server still never
-- executes Yjs. content_rev says that Markdown is ahead of the stored Yjs document: the page's
-- editors import it into the document when they see the flag (the next SNAPSHOT_POST absorbs it,
-- which resets the counter to 0). A reader without Yjs (open_link, search) reads the columns
-- either way.
--
-- wiki_pages.content_rev  bumped by every API content write; 0 = the stored Markdown is the last
--                         snapshot's own (nothing to import).
-- wiki_activity.kind      one more journal kind: 'content' — a content write through the API.

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE wiki_pages
    ADD COLUMN content_rev integer NOT NULL DEFAULT 0 CHECK (content_rev >= 0);

CREATE OR REPLACE VIEW wiki_page_heads AS
    SELECT id, workspace_id, parent_id, title, icon, cover_file_id, position, owner_id, restricted, preview,
           doc_size, next_seq, edited_at, notified_seq, updated_by, created_at, updated_at,
           trashed_at, trashed_by, trashed_root, template, content_rev
    FROM wiki_pages;

ALTER TABLE wiki_activity DROP CONSTRAINT wiki_activity_kind_check;
ALTER TABLE wiki_activity ADD CONSTRAINT wiki_activity_kind_check CHECK (kind IN (
    'create', 'rename', 'move', 'share', 'link_on', 'link_off', 'trash', 'restore', 'delete', 'icon', 'cover',
    'version', 'template_on', 'template_off', 'content'));

-- +goose Down
SET LOCAL lock_timeout = '10s';

-- The view first, rebuilt whole: CREATE OR REPLACE cannot drop a column, and while the view
-- selects content_rev the column below cannot be dropped either.
DROP VIEW wiki_page_heads;
CREATE VIEW wiki_page_heads AS
    SELECT id, workspace_id, parent_id, title, icon, cover_file_id, position, owner_id, restricted, preview,
           doc_size, next_seq, edited_at, notified_seq, updated_by, created_at, updated_at, trashed_at, trashed_by, trashed_root, template
    FROM wiki_pages;

ALTER TABLE wiki_pages DROP COLUMN content_rev;

ALTER TABLE wiki_activity DROP CONSTRAINT wiki_activity_kind_check;
ALTER TABLE wiki_activity ADD CONSTRAINT wiki_activity_kind_check CHECK (kind IN (
    'create', 'rename', 'move', 'share', 'link_on', 'link_off', 'trash', 'restore', 'delete', 'icon', 'cover',
    'version', 'template_on', 'template_off'));

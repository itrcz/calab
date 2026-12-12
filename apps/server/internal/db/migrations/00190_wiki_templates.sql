-- Document templates of the Wiki (CBF-304, ADR-0096 §1 addendum): a template is an ordinary page
-- with a flag, not a separate entity — its access, content, search and versions stay the page's
-- own machinery. A template is hidden from the section's tree (the live children queries filter
-- it), opens by its link, is found by search, and creating from it copies the content (the
-- snapshot, the updates after it, the text fields and the page's files) into a new page.
--
-- wiki_pages.template  the page is offered as a template at creation (≤ 50 live per workspace,
--                      409 WIKI_TEMPLATE_LIMIT; toggled by WIKI_WRITE on the page)
-- wiki_page_heads      the view grows the column (listings and access checks read it)
-- wiki_activity        two journal kinds: template_on / template_off
--
-- Safe on a populated database: a boolean with a default and one partial index that starts
-- empty (every row is template = false, so nothing matches it yet).

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE wiki_pages ADD COLUMN template boolean NOT NULL DEFAULT false;

CREATE INDEX wiki_pages_templates_idx ON wiki_pages (workspace_id, updated_at DESC, id)
    WHERE template AND trashed_at IS NULL;

-- The view grows the column (lists, paths and access checks keep ignoring it); CREATE OR REPLACE
-- may only append at the end, which is exactly what the flag is.
CREATE OR REPLACE VIEW wiki_page_heads AS
    SELECT id, workspace_id, parent_id, title, icon, cover_file_id, position, owner_id, restricted, preview,
           doc_size, next_seq, edited_at, notified_seq, updated_by, created_at, updated_at, trashed_at, trashed_by, trashed_root, template
    FROM wiki_pages;

ALTER TABLE wiki_activity DROP CONSTRAINT wiki_activity_kind_check;
ALTER TABLE wiki_activity ADD CONSTRAINT wiki_activity_kind_check CHECK (kind IN (
    'create', 'rename', 'move', 'share', 'link_on', 'link_off', 'trash', 'restore', 'delete', 'icon', 'cover',
    'version', 'template_on', 'template_off'));

-- +goose Down
SET LOCAL lock_timeout = '10s';

ALTER TABLE wiki_activity DROP CONSTRAINT wiki_activity_kind_check;
ALTER TABLE wiki_activity ADD CONSTRAINT wiki_activity_kind_check CHECK (kind IN (
    'create', 'rename', 'move', 'share', 'link_on', 'link_off', 'trash', 'restore', 'delete', 'icon', 'cover',
    'version'));

-- CREATE OR REPLACE cannot drop a view column: the view is rebuilt whole, in its form after
-- 00188 (the subscribers' edited_at / notified_seq stay).
DROP VIEW wiki_page_heads;
CREATE VIEW wiki_page_heads AS
    SELECT id, workspace_id, parent_id, title, icon, cover_file_id, position, owner_id, restricted, preview,
           doc_size, next_seq, edited_at, notified_seq, updated_by, created_at, updated_at, trashed_at, trashed_by, trashed_root
    FROM wiki_pages;

DROP INDEX wiki_pages_templates_idx;
ALTER TABLE wiki_pages DROP COLUMN template;

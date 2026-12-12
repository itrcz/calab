-- Wiki subscriptions and change notices (CBF-303, ADR-0096 §7): a subscriber of a page reads its
-- change notices in the inbox, like a task watcher (ADR-0076). One row per (page, user); the
-- creator of a page is its first subscriber (the backfill below); anyone with WIKI_VIEW may
-- subscribe themselves or — only a member who also sees the page — someone else; at most 50 a page.
--
-- wiki_page_subscribers  the subscribers; notified_at / seen_at carry the unread mark of the
--                        page's notices (the same pair task_subscribers has, ADR-0176).
-- wiki_notice_log        the notice history (like task_notice_log, ADR-0141): kind WikiNoticeKind,
--                        the page's title as it was; page_id has no FK — a DELETED entry outlives
--                        the page. Rows older than 90 days are pruned by the notify sweep.
-- wiki_pages.edited_at   the last content activity (an update frame or a snapshot): the notify
--                        sweep waits for SilenceWindow after it before notifying.
-- wiki_pages.notified_seq the seq the subscribers were last notified through: updates with a
--                        greater seq are pending; next_seq - 1 is the current top.
-- workspace_notification_settings.wiki_level  «Вики» notices level (like task_level): all
--                        (default) | mentions (only «вас подписали») | none.
--
-- Safe on a populated database: two new tables, two NOT NULL columns with defaults (metadata
-- only), one backfill of existing rows (idempotent INSERT … ON CONFLICT).

-- +goose Up
SET LOCAL lock_timeout = '10s';

CREATE TABLE wiki_page_subscribers (
    page_id     uuid NOT NULL REFERENCES wiki_pages (id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    added_by    uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    notified_at timestamptz, -- the last change notice written for the user about the page
    seen_at     timestamptz, -- the user last saw the page at or after notified_at = read
    PRIMARY KEY (page_id, user_id)
);
-- The inbox badge and the notice history: a user's rows; the partial one is the unread scan.
CREATE INDEX wiki_page_subscribers_user_idx ON wiki_page_subscribers (user_id);
CREATE INDEX wiki_page_subscribers_unread_idx ON wiki_page_subscribers (user_id) WHERE notified_at IS NOT NULL;

CREATE TABLE wiki_notice_log (
    id           uuid PRIMARY KEY,
    user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    page_id      uuid NOT NULL, -- no FK: a DELETED entry outlives the page
    kind         smallint NOT NULL,
    actor_id     uuid,
    page_title   text NOT NULL DEFAULT '',
    created_at   timestamptz NOT NULL DEFAULT now(),
    dismissed    boolean NOT NULL DEFAULT false
);
CREATE INDEX wiki_notice_log_user_idx ON wiki_notice_log (user_id, id DESC);
CREATE INDEX wiki_notice_log_page_idx ON wiki_notice_log (page_id);
CREATE INDEX wiki_notice_log_created_idx ON wiki_notice_log (created_at);

ALTER TABLE wiki_pages ADD COLUMN edited_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE wiki_pages ADD COLUMN notified_seq bigint NOT NULL DEFAULT 0 CHECK (notified_seq >= 0);

-- The view grows the two columns (lists, paths and access checks keep ignoring them). Postgres
-- cannot replace a view with renamed leading columns, so it is recreated.
DROP VIEW wiki_page_heads;
CREATE VIEW wiki_page_heads AS
    SELECT id, workspace_id, parent_id, title, icon, cover_file_id, position, owner_id, restricted, preview,
           doc_size, next_seq, edited_at, notified_seq, updated_by, created_at, updated_at, trashed_at, trashed_by, trashed_root
    FROM wiki_pages;

-- No notices about history: existing pages start fully notified, their authors subscribed.
UPDATE wiki_pages SET notified_seq = next_seq - 1;
INSERT INTO wiki_page_subscribers (page_id, user_id, added_by, seen_at)
SELECT p.id, p.owner_id, p.owner_id, now() FROM wiki_pages p WHERE p.owner_id IS NOT NULL
ON CONFLICT DO NOTHING;

ALTER TABLE workspace_notification_settings
    ADD COLUMN wiki_level text NOT NULL DEFAULT 'all' CHECK (wiki_level IN ('all', 'mentions', 'none'));

-- +goose Down
SET LOCAL lock_timeout = '10s';
-- The view loses the two columns: recreated (Postgres cannot replace a view dropping columns).
DROP VIEW wiki_page_heads;
CREATE VIEW wiki_page_heads AS
    SELECT id, workspace_id, parent_id, title, icon, cover_file_id, position, owner_id, restricted, preview,
           doc_size, next_seq, updated_by, created_at, updated_at, trashed_at, trashed_by, trashed_root
    FROM wiki_pages;
ALTER TABLE workspace_notification_settings DROP COLUMN wiki_level;
ALTER TABLE wiki_pages DROP COLUMN notified_seq;
ALTER TABLE wiki_pages DROP COLUMN edited_at;
DROP TABLE wiki_notice_log;
DROP TABLE wiki_page_subscribers;

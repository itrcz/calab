-- Message threads (ADR-0192 §1-§2, CBF-258): a reply is a row of messages with thread_root_id (its
-- root) and thread_broadcast («Также отправить в комнату»: the same row is also in the feed). The
-- feed is "thread_root_id IS NULL OR thread_broadcast"; a reply outside the feed never reaches the
-- room's history, unread counts or previews (messages_feed_idx, 00196).
--
-- message_threads is the aggregate of a thread: a row exists iff the root has at least one live
-- reply; every change of a thread first locks the root row (FOR NO KEY UPDATE). The counter is a
-- narrow table so a reply does not rewrite the wide root row and its search index.
-- thread_subscriptions (§2) is created here so the next stages need no migration; its rows go with
-- the thread (FK to the aggregate).
-- message_mentions.thread_root_id: set only for a mention inside a reply outside the feed — the
-- room's mention counter and the inbox count the feed only.
--
-- Safe on a populated database: no backfill (every existing row is an ordinary message); the
-- new columns are nullable or have a constant default (metadata only); the CHECK on messages is
-- NOT VALID here (no scan under the ALTER's lock) and validated in 00196 outside a transaction;
-- the new tables are empty. The self-reference of thread_root_id is added in 00196, after its
-- index: an ON DELETE CASCADE without one would scan messages for every deleted message.
-- lock_timeout (SET LOCAL: the connection goes back to the pool, and 00196 builds indexes on it)
-- makes the DDL fail fast instead of queueing reads behind a long transaction.

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE messages ADD COLUMN thread_root_id uuid;
ALTER TABLE messages ADD COLUMN thread_broadcast boolean NOT NULL DEFAULT false;
ALTER TABLE messages ADD CONSTRAINT messages_thread_broadcast_check
    CHECK (thread_root_id IS NOT NULL OR NOT thread_broadcast) NOT VALID;

ALTER TABLE message_mentions ADD COLUMN thread_root_id uuid;

CREATE TABLE message_threads (
    root_id       uuid PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
    room_id       uuid NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    reply_count   integer NOT NULL CHECK (reply_count > 0),
    last_reply_id uuid NOT NULL,
    last_reply_at timestamptz NOT NULL,
    participants  uuid[] NOT NULL, -- at most 5 authors of the latest replies, the most recent first
    root_deleted  boolean NOT NULL DEFAULT false
);
-- Placeholders of deleted roots on a history page, and the cascade from rooms.
CREATE INDEX message_threads_room_idx ON message_threads (room_id, root_id) INCLUDE (root_deleted);

CREATE TABLE thread_subscriptions (
    user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    root_id      uuid NOT NULL REFERENCES message_threads (root_id) ON DELETE CASCADE,
    room_id      uuid NOT NULL, -- for the filter by visible rooms without a join
    subscribed   boolean NOT NULL, -- false = switched off by hand
    last_read_id uuid,             -- the read marker: a reply id
    unread       boolean NOT NULL DEFAULT false,
    mentioned    boolean NOT NULL DEFAULT false,
    PRIMARY KEY (user_id, root_id)
);
CREATE INDEX thread_subscriptions_root_idx ON thread_subscriptions (root_id) INCLUDE (user_id) WHERE subscribed;
CREATE INDEX thread_subscriptions_unread_idx ON thread_subscriptions (user_id, root_id) WHERE unread;

-- +goose Down
SET LOCAL lock_timeout = '10s';
DROP TABLE thread_subscriptions;
DROP TABLE message_threads;
ALTER TABLE message_mentions DROP COLUMN thread_root_id;
ALTER TABLE messages DROP COLUMN thread_broadcast;
ALTER TABLE messages DROP COLUMN thread_root_id;

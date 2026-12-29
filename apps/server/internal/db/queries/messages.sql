-- name: InsertMessage :one
-- Idempotent by (author_id, nonce): no row = a message with this nonce already exists.
-- via_bot_id: the bot that wrote it on behalf of its owner, the author (ADR-0106).
-- via: the channel, 'mcp' through the MCP endpoint (ADR-0156); NULL otherwise.
-- thread_root_id / thread_broadcast: a reply in a thread (ADR-0192); the caller holds the root's
-- lock (LockThreadRoot) and updates the aggregate (UpsertThreadOnReply) in the same transaction.
INSERT INTO messages (room_id, author_id, content, reply_to_id, nonce, sticker_id, inline_keyboard, keyboard_revision, via_bot_id, via, thread_root_id, thread_broadcast)
VALUES ($1, $2, $3, $4, $5, $6, sqlc.narg('inline_keyboard')::jsonb, CASE WHEN sqlc.narg('inline_keyboard')::jsonb IS NULL THEN 0 ELSE 1 END, sqlc.narg('via_bot_id'), sqlc.narg('via'),
        sqlc.narg('thread_root_id'), sqlc.arg('thread_broadcast'))
ON CONFLICT (author_id, nonce) WHERE nonce IS NOT NULL DO NOTHING
RETURNING *;

-- name: GetMessageByNonce :one
SELECT * FROM messages WHERE author_id = $1 AND nonce = $2;

-- name: GetMessage :one
SELECT * FROM messages WHERE id = $1 AND deleted_at IS NULL;

-- name: GetMessageBotOwner :one
-- The current owner of the bot that wrote a message, for the author rule (perm.MessageAuthor,
-- ADR-0162). Only in the bot's home workspace (ADR-0151 §1): a workspace room or task room
-- counts when it is the bot's workspace_id; a DM (workspace_id NULL) when the owner is still a
-- member of the bot's home workspace (where they control the bot, ADR-0106). No row: not a bot,
-- the bot was deleted, or outside its home.
SELECT b.owner_user_id FROM bots b
WHERE b.user_id = sqlc.arg('author_id')
  AND CASE WHEN sqlc.narg('workspace_id')::uuid IS NULL
        THEN EXISTS (SELECT FROM workspace_members hm WHERE hm.workspace_id = b.workspace_id AND hm.user_id = b.owner_user_id)
        ELSE b.workspace_id = sqlc.narg('workspace_id')::uuid END;

-- name: ListMessagesBefore :many
-- Newest first. NULL before = from the newest message; since = only after this id (a DM the
-- caller cleared, dm_state.cleared_before).
-- Plan-proof shape (docs/14 «Лента на 20 тыс. сообщений»): pgx prepares statements and
-- PostgreSQL switches to a generic plan after five runs. "$2 IS NULL OR id < $2" kept the cursor
-- as a Filter there and walked the room from its newest message (1.7-2.7 s at 1.5M rows); a
-- plain "room_id = $1 AND id < $2" lets the generic plan walk messages_pkey across all rooms
-- (the start of a small room's history: the whole table). Row comparisons bound the scan to
-- this room's slice of the (room_id, id) index on both ends; no real id equals the nil/max uuid.
-- The feed only (ADR-0192): the predicate of messages_feed_idx, word for word.
SELECT * FROM messages
WHERE deleted_at IS NULL AND (thread_root_id IS NULL OR thread_broadcast)
  AND (room_id, id) < (sqlc.arg('room_id')::uuid, coalesce(sqlc.narg('before')::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid))
  AND (room_id, id) > (sqlc.arg('room_id')::uuid, coalesce(sqlc.narg('since')::uuid, '00000000-0000-0000-0000-000000000000'::uuid))
ORDER BY room_id DESC, id DESC
LIMIT sqlc.arg('lim');

-- name: ListMessagesAfter :many
-- Oldest first. The same plan-proof shape as ListMessagesBefore ("room_id = $1 AND id > $2"
-- walked messages_pkey from the cursor to the newest message of the whole table near a small
-- room's end). The feed only (ADR-0192), as ListMessagesBefore.
SELECT * FROM messages
WHERE deleted_at IS NULL AND (thread_root_id IS NULL OR thread_broadcast)
  AND (room_id, id) > (sqlc.arg('room_id')::uuid, sqlc.arg('after')::uuid)
  AND (room_id, id) <= (sqlc.arg('room_id')::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
ORDER BY room_id, id
LIMIT sqlc.arg('lim');

-- name: UpdateMessageContent :one
UPDATE messages SET content = coalesce(sqlc.narg('content')::text, content), edited_at = now(),
    inline_keyboard = CASE WHEN sqlc.arg('set_keyboard')::boolean THEN sqlc.narg('inline_keyboard')::jsonb ELSE inline_keyboard END,
    keyboard_revision = keyboard_revision + 1
WHERE id = $1 AND deleted_at IS NULL
RETURNING *;

-- name: SoftDeleteMessage :execrows
-- A deleted recording card (the original or a forwarded copy) keeps only the recording's id: its
-- summary must not stay in a row no later update of the card reaches (CBF-353).
UPDATE messages SET deleted_at = now(), content = '',
    payload = CASE WHEN kind = 'system' AND payload ? 'recording'
        THEN jsonb_build_object('recording', jsonb_build_object('recordingId', payload -> 'recording' -> 'recordingId')) ELSE payload END
WHERE id = $1 AND deleted_at IS NULL;

-- name: DetachMessageFiles :exec
DELETE FROM message_attachments WHERE message_id = $1;

-- name: InsertAttachment :exec
INSERT INTO message_attachments (message_id, file_id, position) VALUES ($1, $2, $3);

-- name: ListAttachments :many
SELECT ma.message_id, sqlc.embed(f)
FROM message_attachments ma JOIN files f ON f.id = ma.file_id
WHERE ma.message_id = ANY(sqlc.arg('ids')::uuid[])
ORDER BY ma.message_id, ma.position;

-- name: UpsertReadState :one
-- The marker only moves forward (uuidv7 order = message order).
INSERT INTO read_states (user_id, room_id, last_read_message_id)
VALUES ($1, $2, $3)
ON CONFLICT (user_id, room_id) DO UPDATE
    SET last_read_message_id = GREATEST(read_states.last_read_message_id, EXCLUDED.last_read_message_id)
RETURNING *;

-- name: AdvanceReadState :one
-- UpsertReadState that also reports whether the marker moved (PUT /api/rooms/{id}/read:
-- docs/09 #92). With seen (ADR-0140) the seen marker moves too; seen_advanced and prev_seen
-- (the seen marker before) drive read receipts and read_spans. prev sees the row before the upsert.
WITH prev AS (
    SELECT p.last_read_message_id, p.seen_message_id FROM read_states p
    WHERE p.user_id = sqlc.arg('user_id') AND p.room_id = sqlc.arg('room_id')
)
INSERT INTO read_states (user_id, room_id, last_read_message_id, seen_message_id)
VALUES (sqlc.arg('user_id'), sqlc.arg('room_id'), sqlc.arg('message_id'),
        CASE WHEN sqlc.arg('seen')::boolean THEN sqlc.arg('message_id')::uuid END)
ON CONFLICT (user_id, room_id) DO UPDATE
    SET last_read_message_id = GREATEST(read_states.last_read_message_id, EXCLUDED.last_read_message_id),
        seen_message_id = GREATEST(read_states.seen_message_id, EXCLUDED.seen_message_id)
RETURNING read_states.last_read_message_id,
    (NOT EXISTS (SELECT 1 FROM prev WHERE prev.last_read_message_id >= sqlc.arg('message_id')))::boolean AS advanced,
    (sqlc.arg('seen')::boolean AND NOT EXISTS (
        SELECT 1 FROM prev WHERE prev.seen_message_id >= sqlc.arg('message_id')))::boolean AS seen_advanced,
    (SELECT prev.seen_message_id FROM prev) AS prev_seen_message_id;

-- name: ExtendReadSpan :execrows
-- ADR-0140 §3: the seen marker moved on from prev within 5 minutes of the run that ended there —
-- that run grows (a primary-key probe). 0 rows → InsertReadSpan.
UPDATE read_spans SET upto_id = sqlc.arg('upto_id'), last_at = now()
WHERE room_id = sqlc.arg('room_id') AND upto_id = sqlc.arg('prev_id')::uuid AND user_id = sqlc.arg('user_id')
  AND last_at > now() - interval '5 minutes';

-- name: InsertReadSpan :exec
-- A new run of the seen marker: (after_id, upto_id] seen from now (after_id NULL — from the start).
INSERT INTO read_spans (room_id, upto_id, user_id, after_id)
VALUES (sqlc.arg('room_id'), sqlc.arg('upto_id'), sqlc.arg('user_id'), sqlc.narg('after_id'))
ON CONFLICT DO NOTHING;

-- name: ListReadSpansCovering :many
-- ADR-0140 §3: the runs of the seen marker that may cover messages first_id..last_id of a room
-- (the caller picks per message the run with after_id < M <= upto_id): per person whose seen
-- marker reached first_id (the given author and bots left out), the runs from first_id up to the
-- first run that reaches last_id. Two ranges of the primary key per person: the work is bounded
-- by the room's readers, never by its history.
SELECT s.user_id, s.after_id, s.upto_id, s.first_at, s.last_at
FROM read_states rs
JOIN users u ON u.id = rs.user_id AND NOT u.is_bot
LEFT JOIN LATERAL (
    SELECT e.upto_id FROM read_spans e
    WHERE e.room_id = rs.room_id AND e.user_id = rs.user_id AND e.upto_id >= sqlc.arg('last_id')::uuid
    ORDER BY e.upto_id
    LIMIT 1
) stop ON true
JOIN read_spans s ON s.room_id = rs.room_id AND s.user_id = rs.user_id
     AND s.upto_id >= sqlc.arg('first_id')::uuid AND (stop.upto_id IS NULL OR s.upto_id <= stop.upto_id)
WHERE rs.room_id = sqlc.arg('room_id') AND rs.seen_message_id >= sqlc.arg('first_id')::uuid
  AND rs.user_id <> sqlc.arg('author_id')::uuid
ORDER BY s.user_id, s.upto_id;

-- name: GetFeatureEpoch :one
-- When a feature started (ADR-0140 §5: 'read_receipts').
SELECT started_at FROM feature_epochs WHERE name = $1;

-- name: TopRoomReads :many
-- The three furthest seen markers of a room among people (bots' reads do not count): read
-- receipts of workspace rooms (docs/09 #92, ADR-0140). A probe of read_states_room_id_idx over
-- the room's markers (one per member who ever read it) and a top-3 sort.
SELECT rs.user_id, rs.seen_message_id::uuid AS last_read_message_id
FROM read_states rs JOIN users u ON u.id = rs.user_id
WHERE rs.room_id = $1 AND NOT u.is_bot AND rs.seen_message_id IS NOT NULL
ORDER BY rs.seen_message_id DESC
LIMIT 3;

-- name: ListPeerReads :many
-- READY (docs/09 #92, ADR-0140): per given room, the furthest seen marker of the other people
-- (bots' reads do not count); rooms nobody else saw are absent.
SELECT DISTINCT ON (rs.room_id) rs.room_id, rs.seen_message_id::uuid AS last_read_message_id
FROM read_states rs JOIN users u ON u.id = rs.user_id
WHERE rs.room_id = ANY(sqlc.arg('room_ids')::uuid[]) AND rs.user_id <> sqlc.arg('user_id')::uuid AND NOT u.is_bot
  AND rs.seen_message_id IS NOT NULL
ORDER BY rs.room_id, rs.seen_message_id DESC;

-- name: ListReadStates :many
-- One row per given (visible) room: the read marker (NULL if the user never read the
-- room) and the unread / mention counts after it, both capped at 999. Without a marker
-- the counts start at the user's joining of the workspace (a uuidv7 lower bound from
-- joined_at). Every count is a bounded range scan: index-only over messages_feed_idx
-- (room_id, id) INCLUDE (author_id) WHERE <the feed> (00196 — replies outside the feed never make
-- a room unread, ADR-0192), and message_mentions_user_room_idx (user_id, room_id, message_id,
-- 00007) where mentions inside threads (thread_root_id set) are left out.
SELECT b.room_id::uuid AS room_id,
    b.marker AS last_read_message_id,
    (SELECT count(*) FROM (
        SELECT 1 FROM messages m
        WHERE m.room_id = b.room_id AND m.id > b.after
          AND m.deleted_at IS NULL AND (m.thread_root_id IS NULL OR m.thread_broadcast) AND m.author_id <> sqlc.arg('user_id')::uuid
        LIMIT 999) u)::integer AS unread_count,
    (SELECT count(*) FROM (
        SELECT mm.message_id FROM message_mentions mm
        WHERE mm.user_id = sqlc.arg('user_id')::uuid AND mm.room_id = b.room_id AND mm.message_id > b.after
          AND mm.thread_root_id IS NULL
        UNION
        SELECT e.message_id FROM message_everyone_mentions e
        JOIN messages em ON em.id = e.message_id AND em.author_id <> sqlc.arg('user_id')::uuid
        WHERE e.room_id = b.room_id AND e.message_id > b.after
        LIMIT 999) x)::integer AS mention_count
FROM (
    SELECT v.room_id, rs.last_read_message_id AS marker,
        coalesce(rs.last_read_message_id, (
            substr(lpad(to_hex((extract(epoch FROM wm.joined_at) * 1000)::bigint), 12, '0'), 1, 8) || '-' ||
            substr(lpad(to_hex((extract(epoch FROM wm.joined_at) * 1000)::bigint), 12, '0'), 9, 4) ||
            '-0000-0000-000000000000')::uuid) AS after
    FROM unnest(sqlc.arg('room_ids')::uuid[]) AS v (room_id)
    JOIN rooms r ON r.id = v.room_id
    JOIN workspace_members wm ON wm.workspace_id = r.workspace_id AND wm.user_id = sqlc.arg('user_id')::uuid
    LEFT JOIN read_states rs ON rs.user_id = sqlc.arg('user_id')::uuid AND rs.room_id = v.room_id
) b;

-- name: LastMessages :many
-- Newest live message of the feed (ADR-0192) per room with its list preview (ADR-0073 §5; the
-- same fields and 200-character cut as ListDMs): one backwards probe of messages_feed_idx per
-- room (LATERAL … LIMIT 1; the row-comparison shape of ListMessagesBefore keeps a generic plan off
-- messages_pkey),
-- independent of history size, plus a primary-key probe for the attachment count and the
-- sticker. Rooms without live messages have no row. system_payload: a system message's card
-- (DmLastMessage.system, ADR-0092), NULL for a user's message.
SELECT r.id::uuid AS room_id, lm.id, lm.created_at, lm.author_id,
       left(lm.content, 200)::text AS preview,
       (SELECT count(*) FROM message_attachments ma WHERE ma.message_id = lm.id)::integer AS attachments,
       coalesce((SELECT st.emoji FROM stickers st WHERE st.id = lm.sticker_id), '')::text AS sticker_emoji,
       (CASE WHEN lm.kind = 'system' THEN lm.payload END)::jsonb AS system_payload
FROM unnest(sqlc.arg('room_ids')::uuid[]) AS r(id)
CROSS JOIN LATERAL (
    SELECT m.id, m.created_at, m.author_id, m.content, m.sticker_id, m.kind, m.payload FROM messages m
    WHERE m.deleted_at IS NULL AND (m.thread_root_id IS NULL OR m.thread_broadcast)
      AND (m.room_id, m.id) <= (r.id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
      AND (m.room_id, m.id) > (r.id, '00000000-0000-0000-0000-000000000000'::uuid)
    ORDER BY m.room_id DESC, m.id DESC
    LIMIT 1
) lm;

-- name: ListMessagesByIDs :many
-- The live messages of ids (a search page, searchq.MessageIDs), newest first; one deleted
-- since the ids were found is left out.
SELECT * FROM messages WHERE id = ANY(sqlc.arg('ids')::uuid[]) AND deleted_at IS NULL ORDER BY id DESC;

-- name: AddReaction :execrows
INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, $3)
ON CONFLICT DO NOTHING;

-- name: RemoveReaction :execrows
DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3;

-- name: LockMessageReactions :exec
-- Serializes reaction writes on one message (inside a transaction) so the per-message and
-- per-user caps cannot be exceeded by concurrent requests. NO KEY UPDATE does not block
-- foreign-key checks of other transactions.
SELECT id FROM messages WHERE id = $1 FOR NO KEY UPDATE;

-- name: ReactionEmojiStats :one
-- Distinct emojis on a message and whether this emoji is among them (per-message cap), plus
-- the same for the given user (per-user cap, MaxReactionsPerUser).
SELECT count(DISTINCT emoji)::integer AS distinct_emojis,
       coalesce(bool_or(emoji = sqlc.arg('emoji')), false)::boolean AS has_emoji,
       count(*) FILTER (WHERE user_id = sqlc.arg('user_id'))::integer AS user_emojis,
       coalesce(bool_or(emoji = sqlc.arg('emoji') AND user_id = sqlc.arg('user_id')), false)::boolean AS user_has_emoji
FROM message_reactions WHERE message_id = sqlc.arg('message_id');

-- name: ListReactions :many
-- Aggregates per message and emoji, in order of first use; me = the viewer reacted.
SELECT message_id, emoji, count(*)::integer AS count,
       bool_or(user_id = sqlc.arg('viewer'))::boolean AS me, min(created_at)::timestamptz AS first_at
FROM message_reactions
WHERE message_id = ANY(sqlc.arg('ids')::uuid[])
GROUP BY message_id, emoji
ORDER BY message_id, first_at;

-- name: ListReactionUsers :many
-- Who reacted with an emoji, by user id — a stable keyset for the `after` cursor (the PK
-- order, index-only for the reaction rows; ≤ lim lookups of users). The cursor is coalesced to
-- the nil uuid so a generic plan keeps it in the index condition (see ListMessagesBefore).
SELECT sqlc.embed(u)
FROM message_reactions mr JOIN users u ON u.id = mr.user_id
WHERE mr.message_id = sqlc.arg('message_id') AND mr.emoji = sqlc.arg('emoji')
  AND mr.user_id > coalesce(sqlc.narg('after')::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
ORDER BY mr.user_id
LIMIT sqlc.arg('lim');

-- name: PinMessage :one
UPDATE messages SET pinned_at = now(), pinned_by = sqlc.arg('pinned_by')
WHERE id = sqlc.arg('id') AND deleted_at IS NULL AND pinned_at IS NULL
RETURNING *;

-- name: UnpinMessage :one
UPDATE messages SET pinned_at = NULL, pinned_by = NULL
WHERE id = $1 AND deleted_at IS NULL AND pinned_at IS NOT NULL
RETURNING *;

-- name: CountPins :one
SELECT count(*)::integer FROM messages WHERE room_id = $1 AND pinned_at IS NOT NULL AND deleted_at IS NULL;

-- name: ListPins :many
SELECT * FROM messages
WHERE room_id = $1 AND pinned_at IS NOT NULL AND deleted_at IS NULL
ORDER BY pinned_at DESC
LIMIT 50;

-- name: SetEmbedsHidden :one
UPDATE messages SET embeds_hidden = $2 WHERE id = $1 AND deleted_at IS NULL
RETURNING *;

-- name: InsertForwardedMessage :one
-- A forwarded copy (ADR-0033): no nonce, reply or mentions; kind/payload copy a recording card.
-- via_bot_id: forwarded by a bot on behalf of its owner (ADR-0106).
INSERT INTO messages (room_id, author_id, content, sticker_id, embeds_hidden, kind, payload,
    forwarded_from, forward_author_id, forward_sent_at, via_bot_id)
VALUES (sqlc.arg('room_id'), sqlc.arg('author_id'), sqlc.arg('content'), sqlc.narg('sticker_id'),
    sqlc.arg('embeds_hidden'), sqlc.arg('kind'), sqlc.narg('payload'),
    sqlc.narg('forwarded_from'), sqlc.narg('forward_author_id'), sqlc.narg('forward_sent_at'), sqlc.narg('via_bot_id'))
RETURNING *;

-- name: GetMessageShared :one
-- The source of a forward, read under a share lock: what a recording card gets meanwhile (payload,
-- audio) is either seen here or applied to the copy once it exists (UpdateSystemMessage waits for it).
SELECT * FROM messages WHERE id = $1 AND deleted_at IS NULL FOR SHARE;

-- name: LockMessage :exec
-- Waits for the forwards in flight of the message and keeps new ones off until commit.
SELECT 1 FROM messages WHERE id = $1 FOR NO KEY UPDATE;

-- name: CopyAttachments :exec
-- The copy shows the same files as the source (no blob copy, no quota: ADR-0033 §3).
INSERT INTO message_attachments (message_id, file_id, position, forwarded)
SELECT sqlc.arg('to_id')::uuid, file_id, position, true FROM message_attachments
WHERE message_id = sqlc.arg('from_id')::uuid;

-- name: ForwardSources :many
-- Rooms of original messages for Message.forward.room_id: a DM's or a notes shelf's is not disclosed.
SELECT m.id, (CASE WHEN r.workspace_id IS NULL THEN NULL ELSE m.room_id END)::uuid AS room_id
FROM messages m JOIN rooms r ON r.id = m.room_id
WHERE m.id = ANY(sqlc.arg('ids')::uuid[]);

-- name: ListRoomAuthors :many
-- Distinct authors of the live messages of rooms (what a guest may see of them, ADR-0016);
-- an index-only scan of messages_live_room_id_idx.
SELECT DISTINCT room_id, author_id FROM messages
WHERE room_id = ANY(sqlc.arg('room_ids')::uuid[]) AND deleted_at IS NULL;

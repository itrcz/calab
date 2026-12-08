-- Recording cards posted before RecordingCard.auto (4.34.0) carry no "auto" in messages.payload,
-- so the clients show «Начал: неизвестный» instead of «Автозапись» (backlog, ADR-0181 §2).
-- room_recordings.auto (00177) knows which recordings the autorecord started: copy it onto the
-- card and its forwarded copies.
--
-- 00177 set auto on every row without a starter, and that is also a manual recording whose
-- starter's account was deleted (any time before 00177, not only an autorecord). The card of such
-- a recording still names its starter ("startedBy" in the payload, written while the account
-- existed), an autorecord's card never does: a card with a starter is left alone. What remains
-- mislabelled is a manual card re-rendered after its starter was deleted — rare, not tellable.
--
-- Safe on a populated database: only the cards of autorecords are touched (a handful per room
-- that ever had the autorecord, found by primary key from room_recordings / through the partial
-- messages_forwarded_from_idx), nothing else is scanned or rewritten, and a row already carrying
-- the flag is skipped (so the statements can run twice).

-- +goose Up
UPDATE messages m SET payload = jsonb_set(m.payload, '{recording,auto}', 'true'::jsonb)
FROM room_recordings r
WHERE r.auto AND r.message_id = m.id AND m.kind = 'system'
  AND m.payload ? 'recording' AND NOT (m.payload -> 'recording' ? 'auto')
  AND coalesce(m.payload -> 'recording' ->> 'startedBy', '') = '';

UPDATE messages m SET payload = jsonb_set(m.payload, '{recording,auto}', 'true'::jsonb)
FROM room_recordings r
WHERE r.auto AND r.message_id IS NOT NULL
  AND m.forwarded_from IS NOT NULL AND m.forwarded_from = r.message_id AND m.kind = 'system'
  AND m.payload ? 'recording' AND NOT (m.payload -> 'recording' ? 'auto')
  AND coalesce(m.payload -> 'recording' ->> 'startedBy', '') = '';

-- +goose Down
-- The flag cannot be told from a card that had it from the start: nothing to undo.
SELECT 1;

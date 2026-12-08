-- Recording cards posted before RecordingCard.auto (4.34.0) carry no "auto" in messages.payload,
-- so the clients show «Начал: неизвестный» instead of «Автозапись» (backlog, ADR-0181 §2).
-- room_recordings.auto (00177) knows which recordings the autorecord started: copy it onto the
-- card and its forwarded copies.
--
-- Safe on a populated database: only the cards of autorecords are touched (a handful per room
-- that ever had the autorecord, found through room_recordings_message_id_idx / the partial
-- forwarded_from index), nothing else is scanned or rewritten, and a row already carrying the
-- flag is skipped. A manual recording of a deleted account that was running when 00177 ran has
-- auto = true too (00177) and gets the label as well; that is the known, rare imprecision.

-- +goose Up
UPDATE messages m SET payload = jsonb_set(m.payload, '{recording,auto}', 'true'::jsonb)
FROM room_recordings r
WHERE r.auto AND r.message_id = m.id AND m.kind = 'system'
  AND m.payload ? 'recording' AND NOT (m.payload -> 'recording' ? 'auto');

UPDATE messages m SET payload = jsonb_set(m.payload, '{recording,auto}', 'true'::jsonb)
FROM room_recordings r
WHERE r.auto AND r.message_id IS NOT NULL AND m.forwarded_from = r.message_id AND m.kind = 'system'
  AND m.payload ? 'recording' AND NOT (m.payload -> 'recording' ? 'auto');

-- +goose Down
-- The flag cannot be told from a card that had it from the start: nothing to undo.
SELECT 1;

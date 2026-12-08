-- The recorder's speech timeline of meeting recordings (ADR-0181 addendum 2026-12-08, option (a)).

-- name: TrackSpeechRecordings :many
-- The recordings of the room that overlap [from, until): in progress, or stopped (a recording that
-- failed before it stopped has no end and is never matched).
SELECT id, started_at, stopped_at FROM room_recordings
WHERE room_id = sqlc.arg('room_id') AND deleted_at IS NULL AND status <> 'pending'
  AND (status = 'recording' OR stopped_at IS NOT NULL)
  AND started_at < sqlc.arg('until')::timestamptz AND coalesce(stopped_at, now()) > sqlc.arg('from')::timestamptz
ORDER BY started_at;

-- name: InsertTrackBatch :one
-- Counts a recorder batch for a recording once (idempotent by the batch id). No row: counted before.
INSERT INTO room_recording_track_batches (recording_id, batch_id, covered_ms) VALUES ($1, $2, $3)
ON CONFLICT DO NOTHING
RETURNING covered_ms;

-- name: AddRecordingSpeechCovered :exec
UPDATE room_recordings SET speech_covered_ms = speech_covered_ms + sqlc.arg('ms')::integer WHERE id = $1;

-- name: InsertTrackSpeech :exec
-- A batch's spans of one recording (ms from its started_at; user_ids / sip_call_ids: uuid.Nil elements
-- = none); a recording keeps at most 50000.
INSERT INTO room_recording_track_speech (recording_id, identity, kind, user_id, sip_call_id, start_ms, end_ms)
SELECT sqlc.arg('recording_id')::uuid, unnest(sqlc.arg('identities')::text[]), unnest(sqlc.arg('kinds')::text[]),
    nullif(unnest(sqlc.arg('user_ids')::uuid[]), '00000000-0000-0000-0000-000000000000'::uuid),
    nullif(unnest(sqlc.arg('sip_call_ids')::uuid[]), '00000000-0000-0000-0000-000000000000'::uuid),
    unnest(sqlc.arg('starts')::integer[]), unnest(sqlc.arg('ends')::integer[])
WHERE (SELECT count(*) FROM room_recording_track_speech s WHERE s.recording_id = sqlc.arg('recording_id')::uuid) < 50000
ON CONFLICT DO NOTHING;

-- name: SipCallOfIdentity :one
-- The phone call whose line joined LiveKit as identity (sip_calls.participant_identity), the newest
-- one started after since.
SELECT id FROM sip_calls
WHERE workspace_id = $1 AND participant_identity = sqlc.arg('identity')::text AND started_at > sqlc.arg('since')::timestamptz
ORDER BY started_at DESC
LIMIT 1;

-- name: ListRecordingTrackSpeech :many
-- The recorder's timeline of a recording: a person (user_id) or a phone line (its call's number,
-- '' when the call is gone), in ms from started_at.
SELECT s.kind, s.user_id, coalesce(c.number, '')::text AS number, s.start_ms, s.end_ms
FROM room_recording_track_speech s LEFT JOIN sip_calls c ON c.id = s.sip_call_id
WHERE s.recording_id = $1
ORDER BY s.start_ms;

-- name: SetRecordingSpeechSource :exec
UPDATE room_recordings SET speech_source = $2 WHERE id = $1;

-- «Перезапустить транскрибацию и саммари» of a finished meeting recording (CBF-280): the audio
-- is sent to GPTunneL again as a new recording there (the device API has no re-run method,
-- docs/17 §3), and the new result replaces the stored one once it is in — the old summary and
-- transcript stay until then. The GPTunneL recording the re-run supersedes is deleted there only
-- after the new result is stored, never before.
--
-- room_recordings.prev_gptunnel_id  the superseded GPTunneL recording: set when the re-run
--                                   starts, cleared when its result lands (SetRecordingResult)
--                                   or the row is deleted; '' = none.
--
-- Safe on a populated database: one text column with a default, no index (read by id).

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE room_recordings ADD COLUMN prev_gptunnel_id text NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE room_recordings DROP COLUMN prev_gptunnel_id;

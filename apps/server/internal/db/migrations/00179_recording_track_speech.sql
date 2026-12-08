-- The recorder's speech timeline for meeting recordings (ADR-0181, addendum 2026-12-08, option (a)).
--
-- room_recording_track_speech     when each identity of the room spoke during a recording, as the
--                                 room recorder (cmd/recorder) heard it on the SFU — no audio, only
--                                 times; start_ms / end_ms from room_recordings.started_at, like
--                                 room_recording_speech. kind user: user_id from the device's
--                                 identity; kind sip: a phone line, sip_call_id from
--                                 sip_calls.participant_identity (the raw number is never copied
--                                 here). Cleared with the recording's result when it is deleted.
-- room_recording_track_batches    the recorder's batches already counted for a recording (the
--                                 upload is idempotent by the batch's uuidv7) and the part of the
--                                 recording each one covered.
-- room_recordings.speech_covered_ms  how much of the recording the recorder was subscribed for
--                                 (the sum of the batches' windows clipped to the recording).
-- room_recordings.speech_source   which timeline named the speakers: client (RecordingSpeech,
--                                 ADR-0169) or recorder; '' = not matched yet.
-- crr_room_leases.audio           the lease's agent generation records phrases (mode A); false = a
--                                 meeting room where the recorder only reports speech times. The
--                                 phrase intake refuses phrases of a lease without audio.
-- crr_room_leases.audio_from      the first generation of the run of generations that share audio:
--                                 an older generation's tail is refused (it may be a meeting's).

-- +goose Up
SET LOCAL lock_timeout = '10s';

CREATE TABLE room_recording_track_speech (
    recording_id uuid NOT NULL REFERENCES room_recordings (id) ON DELETE CASCADE,
    identity     text NOT NULL,
    kind         text NOT NULL CHECK (kind IN ('user', 'sip')),
    user_id      uuid REFERENCES users (id) ON DELETE CASCADE,
    sip_call_id  uuid REFERENCES sip_calls (id) ON DELETE SET NULL,
    start_ms     integer NOT NULL CHECK (start_ms >= 0),
    end_ms       integer NOT NULL CHECK (end_ms > start_ms),
    PRIMARY KEY (recording_id, identity, start_ms),
    CHECK (kind = 'sip' OR user_id IS NOT NULL)
);

CREATE TABLE room_recording_track_batches (
    recording_id uuid NOT NULL REFERENCES room_recordings (id) ON DELETE CASCADE,
    batch_id     uuid NOT NULL,
    covered_ms   integer NOT NULL CHECK (covered_ms >= 0),
    PRIMARY KEY (recording_id, batch_id)
);

ALTER TABLE room_recordings
    ADD COLUMN speech_covered_ms integer NOT NULL DEFAULT 0,
    ADD COLUMN speech_source text NOT NULL DEFAULT '' CHECK (speech_source IN ('', 'client', 'recorder'));

ALTER TABLE crr_room_leases
    ADD COLUMN audio boolean NOT NULL DEFAULT true,
    ADD COLUMN audio_from bigint NOT NULL DEFAULT 0;

-- +goose Down
SET LOCAL lock_timeout = '10s';

ALTER TABLE crr_room_leases DROP COLUMN audio_from, DROP COLUMN audio;
ALTER TABLE room_recordings DROP COLUMN speech_source, DROP COLUMN speech_covered_ms;
DROP TABLE room_recording_track_batches;
DROP TABLE room_recording_track_speech;

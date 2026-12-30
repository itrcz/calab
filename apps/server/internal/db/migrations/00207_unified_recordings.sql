-- One recording — «Переговоры»; hidden remarks (CBF-353, ADR-0200), the schema of every stage.
-- Additive: older pods read none of it (their queries name their columns), and nothing here
-- changes what they write.
--
-- crr_conversations.kind        what the conversation is a recording of: continuous (ADR-0181),
--                               manual («Запись встречи») or meeting_auto (the autorecord of a
--                               temporary room). Decides the reading rule (conversations.Bound).
-- crr_conversations.session_id  the recording session it is a part of (a session longer than the
--                               conversation limit continues in the next conversation).
-- crr_phrases.hidden_at / hidden_by   a hidden remark (both NULL = visible). The text and the
--                               audio stay: hidden, not deleted. hidden_by NULL with hidden_at set
--                               = the account of who hid it is gone.
-- crr_phrases.speaker_label     «Спикер N» of a migrated meeting recording matched to nobody;
--                               author_kind 'speaker' goes with it and with nothing else.
-- crr_sessions                  a manual or automatic meeting recording: starting → active (the
--                               recorder subscribed) → stopped, or starting → failed (the recorder
--                               did not come). At most one live session per room.
--                               conversation_id: the part being recorded now (the last one once
--                               stopped). stop_reason as RoomRecording.stop_reason.
-- crr_legacy_recordings         the idempotency key of the migration of room_recordings into
--                               conversations: one row per migrated recording. No reference to
--                               room_recordings (that table goes away at the cleanup); the row
--                               outlives its conversation (conversation_id NULL), so a deleted
--                               conversation is not migrated again. file_id: the recording's one
--                               audio file, kept until its term (GET /api/conversations/{id}/audio).
--                               migrated_at starts the text retention of the migrated conversation.
-- event_conversations           the conversation an occurrence of a calendar event was recorded
--                               into (replaces event_recordings at the cleanup).
-- room_recording_policy_log     kinds remark_hide, remark_unhide, remark_reveal (ids only, never
--                               the text).

-- +goose Up
SET LOCAL lock_timeout = '10s';

CREATE TABLE crr_sessions (
    id              uuid PRIMARY KEY DEFAULT uuidv7(),
    workspace_id    uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    room_id         uuid NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    kind            text NOT NULL CHECK (kind IN ('manual', 'meeting_auto')),
    status          text NOT NULL DEFAULT 'starting'
                    CHECK (status IN ('starting', 'active', 'stopped', 'failed')),
    started_by      uuid REFERENCES users (id) ON DELETE SET NULL,
    started_at      timestamptz NOT NULL DEFAULT now(),
    active_at       timestamptz,
    stopped_at      timestamptz,
    stopped_by      uuid REFERENCES users (id) ON DELETE SET NULL,
    stop_reason     text NOT NULL DEFAULT '',
    conversation_id uuid REFERENCES crr_conversations (id) ON DELETE SET NULL,
    CHECK ((status IN ('stopped', 'failed')) = (stopped_at IS NOT NULL))
);
CREATE UNIQUE INDEX crr_sessions_live_idx ON crr_sessions (room_id) WHERE status IN ('starting', 'active');
CREATE INDEX crr_sessions_room_idx ON crr_sessions (room_id, started_at DESC);
CREATE INDEX crr_sessions_workspace_idx ON crr_sessions (workspace_id);
CREATE INDEX crr_sessions_conversation_idx ON crr_sessions (conversation_id) WHERE conversation_id IS NOT NULL;

ALTER TABLE crr_conversations
    ADD COLUMN kind text NOT NULL DEFAULT 'continuous'
        CHECK (kind IN ('continuous', 'manual', 'meeting_auto')),
    ADD COLUMN session_id uuid REFERENCES crr_sessions (id) ON DELETE SET NULL;
CREATE INDEX crr_conversations_session_idx ON crr_conversations (session_id) WHERE session_id IS NOT NULL;

-- crr_phrases is the intake's table: its three CHECKs are added NOT VALID (no scan of every
-- partition under the ALTER's ACCESS EXCLUSIVE lock; new and changed rows are checked at once) and
-- validated in 00208 outside a transaction (the pattern of 00195 / 00196). The column's foreign
-- key needs no scan: a new column without a default is NULL in every row.
ALTER TABLE crr_phrases
    ADD COLUMN hidden_at timestamptz,
    ADD COLUMN hidden_by uuid REFERENCES users (id) ON DELETE SET NULL,
    ADD COLUMN speaker_label text,
    DROP CONSTRAINT crr_phrases_author_kind_check,
    ADD CONSTRAINT crr_phrases_hidden_check CHECK (hidden_by IS NULL OR hidden_at IS NOT NULL) NOT VALID,
    ADD CONSTRAINT crr_phrases_author_kind_check
        CHECK (author_kind IN ('user', 'guest', 'sip', 'speaker')) NOT VALID,
    ADD CONSTRAINT crr_phrases_speaker_label_check
        CHECK ((author_kind = 'speaker') = (speaker_label IS NOT NULL)) NOT VALID;

CREATE TABLE crr_legacy_recordings (
    recording_id    uuid PRIMARY KEY,
    conversation_id uuid REFERENCES crr_conversations (id) ON DELETE SET NULL,
    file_id         uuid REFERENCES files (id) ON DELETE SET NULL,
    migrated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX crr_legacy_recordings_conversation_idx ON crr_legacy_recordings (conversation_id)
    WHERE conversation_id IS NOT NULL;
CREATE INDEX crr_legacy_recordings_file_idx ON crr_legacy_recordings (file_id) WHERE file_id IS NOT NULL;

CREATE TABLE event_conversations (
    event_id        uuid NOT NULL REFERENCES events (id) ON DELETE CASCADE,
    occurrence_at   timestamptz NOT NULL,
    conversation_id uuid NOT NULL REFERENCES crr_conversations (id) ON DELETE CASCADE,
    PRIMARY KEY (event_id, occurrence_at)
);
CREATE INDEX event_conversations_conversation_idx ON event_conversations (conversation_id);

ALTER TABLE room_recording_policy_log DROP CONSTRAINT room_recording_policy_log_kind_check;
ALTER TABLE room_recording_policy_log ADD CONSTRAINT room_recording_policy_log_kind_check
    CHECK (kind IN ('workspace_key', 'default_new_rooms', 'retention', 'meeting_autorecord', 'room',
                    'room_meeting_autorecord', 'grant', 'conversation_delete', 'conversation_audio_delete',
                    'remark_hide', 'remark_unhide', 'remark_reveal'));

-- +goose Down
-- Not a way back once the stages are in use, only a clean undo of the schema. What the older
-- schema cannot express must not turn into something readable: the text of hidden remarks is
-- erased (older code would show it), migrated meeting recordings are deleted with their
-- conversations (room_recordings still has them), and conversations of sessions stay as plain
-- conversations — the older reading rule («what was spoken while you were there») is the
-- stricter one.
SET LOCAL lock_timeout = '10s';

ALTER TABLE room_recording_policy_log DROP CONSTRAINT room_recording_policy_log_kind_check;
DELETE FROM room_recording_policy_log WHERE kind IN ('remark_hide', 'remark_unhide', 'remark_reveal');
ALTER TABLE room_recording_policy_log ADD CONSTRAINT room_recording_policy_log_kind_check
    CHECK (kind IN ('workspace_key', 'default_new_rooms', 'retention', 'meeting_autorecord', 'room',
                    'room_meeting_autorecord', 'grant', 'conversation_delete', 'conversation_audio_delete'));

DROP TABLE event_conversations;

DELETE FROM crr_conversations WHERE id IN
    (SELECT conversation_id FROM crr_legacy_recordings WHERE conversation_id IS NOT NULL);
DROP TABLE crr_legacy_recordings;

UPDATE crr_phrases SET text = '', asr_status = 'skipped' WHERE hidden_at IS NOT NULL;
DELETE FROM crr_phrases WHERE author_kind = 'speaker';
ALTER TABLE crr_phrases
    DROP CONSTRAINT crr_phrases_speaker_label_check,
    DROP CONSTRAINT crr_phrases_author_kind_check,
    DROP CONSTRAINT crr_phrases_hidden_check,
    DROP COLUMN speaker_label,
    DROP COLUMN hidden_by,
    DROP COLUMN hidden_at;
ALTER TABLE crr_phrases
    ADD CONSTRAINT crr_phrases_author_kind_check CHECK (author_kind IN ('user', 'guest', 'sip'));

DROP INDEX crr_conversations_session_idx;
ALTER TABLE crr_conversations DROP COLUMN session_id, DROP COLUMN kind;
DROP TABLE crr_sessions;

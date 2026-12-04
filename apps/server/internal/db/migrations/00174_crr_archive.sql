-- Continuous room recording, stage 3c (ADR-0181 §5.5, §6.3, §6.6): reading the archive. The
-- journal of recording settings also keeps the deletions of conversations and of their audio
-- (DELETE /api/conversations/{id}[?audio_only=1], MANAGE_RECORDINGS): who deleted what and when.
-- The reads use the indexes of 00172 (conversations by room and start, presence by person,
-- phrases by conversation, author and text): no new index for them.
--
-- crr_conversations_deleted_idx  conversations a person deleted whose rows wait for their audio to
--                                leave the store (the retention pass finishes them): normally empty.

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE room_recording_policy_log DROP CONSTRAINT room_recording_policy_log_kind_check;
ALTER TABLE room_recording_policy_log ADD CONSTRAINT room_recording_policy_log_kind_check
    CHECK (kind IN ('workspace_key', 'default_new_rooms', 'retention', 'meeting_autorecord', 'room',
                    'room_meeting_autorecord', 'grant', 'conversation_delete', 'conversation_audio_delete'));

CREATE INDEX crr_conversations_deleted_idx ON crr_conversations (id) WHERE deleted_at IS NOT NULL;

-- +goose Down
SET LOCAL lock_timeout = '10s';

DROP INDEX crr_conversations_deleted_idx;
DELETE FROM room_recording_policy_log WHERE kind IN ('conversation_delete', 'conversation_audio_delete');
ALTER TABLE room_recording_policy_log DROP CONSTRAINT room_recording_policy_log_kind_check;
ALTER TABLE room_recording_policy_log ADD CONSTRAINT room_recording_policy_log_kind_check
    CHECK (kind IN ('workspace_key', 'default_new_rooms', 'retention', 'meeting_autorecord', 'room',
                    'room_meeting_autorecord', 'grant'));

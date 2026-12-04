-- Continuous room recording, stage 3b (ADR-0181 §4, §5, §7): what the pipeline needs beside the
-- stage 3a schema.
--
-- crr_conversations.attempts / next_at   the summary job's retries (a failed LLM call is tried
--                                        again with backoff) and its lease (summarizing until
--                                        next_at: another replica takes it over after that).
-- crr_room_leases.updated_at             from now on: when the generation last changed (assign,
--                                        revoke, kill switch) — renewals do not touch it. A phrase
--                                        of an older generation is a tail only if it started before.
-- Indexes: the conversation pipeline (non-final statuses), the audio retention sweep (phrases that
-- still have audio, per workspace by age) and the text retention sweep (ended conversations).

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE crr_conversations
    ADD COLUMN attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    ADD COLUMN next_at timestamptz;

CREATE INDEX crr_conversations_pipeline_idx ON crr_conversations (status, next_at)
    WHERE status IN ('open', 'closed', 'transcribing', 'summarizing');
CREATE INDEX crr_conversations_retention_idx ON crr_conversations (workspace_id, last_speech_at);
CREATE INDEX crr_phrases_audio_idx ON crr_phrases (workspace_id, started_at) WHERE blob_key IS NOT NULL;

-- +goose Down
SET LOCAL lock_timeout = '10s';

DROP INDEX crr_phrases_audio_idx;
DROP INDEX crr_conversations_retention_idx;
DROP INDEX crr_conversations_pipeline_idx;
ALTER TABLE crr_conversations DROP COLUMN next_at, DROP COLUMN attempts;

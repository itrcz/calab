-- Continuous room recording, stage 3a (ADR-0181 §6, §7, §11, §12.1): the settings, the archive
-- schema and the policy journal. Nothing writes the archive yet (the recorder, the phrase intake,
-- ASR and conversations come in later stages); the schema is complete so they land without
-- another migration of these tables.
--
-- workspaces.crr_enabled            the workspace key of continuous recording (mode A); the
--                                   workspace owner alone changes it, Business only.
-- workspaces.crr_default_new_rooms  public permanent voice rooms without their own setting
--                                   (rooms.continuous_recording NULL) are recorded.
-- workspaces.crr_audio_keep_days    days the phrase audio is kept (30).
-- workspaces.crr_text_keep_days     days the text is kept (365); NULL = forever. Audio never
--                                   outlives the text (CHECK).
-- workspaces.meeting_autorecord     mode B: temporary rooms record their meetings by default.
-- rooms.continuous_recording        NULL = the workspace default (public rooms only; a private
--                                   room without its own value is not recorded), true / false.
--                                   Existing permanent voice rooms are fixed to false here: no
--                                   room starts recording by surprise when the key goes on.
-- rooms.meeting_autorecord          temporary rooms: NULL = the workspace default, true / false.
--
-- crr_conversations                 a conversation: continuous speech of a room with pauses
--                                   shorter than the gap; transcript_text feeds the FTS index.
-- crr_phrases                       one phrase of one author (uuidv7 of the recorder, stable:
--                                   never recreated by a new recognition); everything RAG needs is
--                                   in the row (ADR-0181 §12.1). Partitioned by the month of
--                                   started_at (UTC): the retention sweeper drops a whole month;
--                                   crr_ensure_phrase_partitions(n) creates the previous, current
--                                   and n next months (called here and by the sweeper). Rows
--                                   outside every partition are refused: the recorder spools and
--                                   retries. The primary key includes started_at (a partitioned
--                                   table's keys must): the intake writes id and started_at both.
-- crr_room_leases                   who records a room; generation is the fencing token and only
--                                   grows (a released lease keeps its row: agent_id NULL); off_at
--                                   = when recording was switched off (phrases are cut there).
-- crr_agents                        the live recorders (heartbeat, load).
-- crr_presence                      intervals of each person in the voice of a conversation's room
--                                   (guests included): who heard what (ADR-0181 §6.4, §12).
-- room_recording_policy_log         the journal of recording settings and VIEW_CONVERSATIONS
--                                   grants (ADR-0181 §6.6): before / after as JSON.

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE workspaces
    ADD COLUMN crr_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN crr_default_new_rooms boolean NOT NULL DEFAULT false,
    ADD COLUMN crr_audio_keep_days integer NOT NULL DEFAULT 30 CHECK (crr_audio_keep_days BETWEEN 1 AND 3650),
    ADD COLUMN crr_text_keep_days integer DEFAULT 365 CHECK (crr_text_keep_days BETWEEN 1 AND 3650),
    ADD COLUMN meeting_autorecord boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT workspaces_crr_audio_within_text
        CHECK (crr_text_keep_days IS NULL OR crr_audio_keep_days <= crr_text_keep_days);

ALTER TABLE rooms
    ADD COLUMN continuous_recording boolean,
    ADD COLUMN meeting_autorecord boolean;

UPDATE rooms SET continuous_recording = false
WHERE type = 'voice' AND expires_at IS NULL AND workspace_id IS NOT NULL;

CREATE TABLE crr_conversations (
    id               uuid PRIMARY KEY DEFAULT uuidv7(),
    workspace_id     uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    room_id          uuid NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    started_at       timestamptz NOT NULL,
    ended_at         timestamptz,
    last_speech_at   timestamptz NOT NULL,
    speech_ms        bigint NOT NULL DEFAULT 0 CHECK (speech_ms >= 0),
    participant_ids  uuid[] NOT NULL DEFAULT '{}',
    has_external     boolean NOT NULL DEFAULT false,
    status           text NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open', 'closed', 'transcribing', 'summarizing', 'done', 'failed')),
    summary          text,
    summary_model    text,
    transcript_text  text,
    audio_deleted_at timestamptz,
    deleted_at       timestamptz,
    deleted_by       uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crr_conversations_room_idx ON crr_conversations (workspace_id, room_id, started_at);
-- At most one open conversation per room: the intake attaches a phrase to it or opens one.
CREATE UNIQUE INDEX crr_conversations_open_idx ON crr_conversations (room_id) WHERE status = 'open';
CREATE INDEX crr_conversations_search_idx ON crr_conversations
    USING gin ((to_tsvector('russian', coalesce(transcript_text, '')) || to_tsvector('simple', coalesce(transcript_text, ''))))
    WHERE deleted_at IS NULL;

CREATE TABLE crr_phrases (
    id              uuid NOT NULL,
    conversation_id uuid NOT NULL REFERENCES crr_conversations (id) ON DELETE CASCADE,
    workspace_id    uuid NOT NULL,
    room_id         uuid NOT NULL,
    author_user_id  uuid REFERENCES users (id) ON DELETE SET NULL,
    author_kind     text NOT NULL CHECK (author_kind IN ('user', 'guest', 'sip')),
    sip_label       text,
    track_sid       text NOT NULL,
    started_at      timestamptz NOT NULL,
    duration_ms     integer NOT NULL CHECK (duration_ms > 0),
    blob_key        text,
    bytes           integer NOT NULL DEFAULT 0 CHECK (bytes >= 0),
    asr_status      text NOT NULL DEFAULT 'pending'
                    CHECK (asr_status IN ('pending', 'leased', 'done', 'failed', 'skipped')),
    asr_suspect     boolean NOT NULL DEFAULT false,
    asr_attempts    smallint NOT NULL DEFAULT 0 CHECK (asr_attempts >= 0),
    asr_next_at     timestamptz NOT NULL DEFAULT now(),
    asr_lease_until timestamptz,
    text            text,
    asr_model       text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (id, started_at)
) PARTITION BY RANGE (started_at);
CREATE INDEX crr_phrases_conversation_idx ON crr_phrases (conversation_id, started_at);
-- The ASR queue: round robin over workspaces, oldest first; expired leases.
CREATE INDEX crr_phrases_asr_queue_idx ON crr_phrases (workspace_id, asr_next_at) WHERE asr_status = 'pending';
CREATE INDEX crr_phrases_asr_lease_idx ON crr_phrases (asr_lease_until) WHERE asr_status = 'leased';
CREATE INDEX crr_phrases_author_idx ON crr_phrases (author_user_id, started_at) WHERE author_user_id IS NOT NULL;
CREATE INDEX crr_phrases_search_idx ON crr_phrases
    USING gin ((to_tsvector('russian', coalesce(text, '')) || to_tsvector('simple', coalesce(text, ''))));

-- +goose StatementBegin
CREATE FUNCTION crr_ensure_phrase_partitions(ahead integer) RETURNS integer
LANGUAGE plpgsql VOLATILE
AS $$
DECLARE
    m    date := (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month')::date;
    made integer := 0;
    part text;
BEGIN
    -- Replicas may call it at once: one creates, the others see the tables.
    PERFORM pg_advisory_xact_lock(hashtext('crr_ensure_phrase_partitions'));
    FOR i IN 0..ahead + 1 LOOP
        part := 'crr_phrases_' || to_char(m, 'YYYYMM');
        IF to_regclass(part) IS NULL THEN
            EXECUTE format('CREATE TABLE %I PARTITION OF crr_phrases FOR VALUES FROM (%L) TO (%L)',
                           part, to_char(m, 'YYYY-MM-DD') || ' 00:00:00+00',
                           to_char((m + interval '1 month')::date, 'YYYY-MM-DD') || ' 00:00:00+00');
            made := made + 1;
        END IF;
        m := (m + interval '1 month')::date;
    END LOOP;
    RETURN made;
END
$$;
-- +goose StatementEnd

SELECT crr_ensure_phrase_partitions(2);

CREATE TABLE crr_room_leases (
    room_id     uuid PRIMARY KEY REFERENCES rooms (id) ON DELETE CASCADE,
    agent_id    text,
    generation  bigint NOT NULL DEFAULT 1 CHECK (generation > 0),
    lease_until timestamptz,
    off_at      timestamptz,
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crr_room_leases_until_idx ON crr_room_leases (lease_until) WHERE agent_id IS NOT NULL;

CREATE TABLE crr_agents (
    agent_id  text PRIMARY KEY,
    last_seen timestamptz NOT NULL DEFAULT now(),
    rooms     integer NOT NULL DEFAULT 0 CHECK (rooms >= 0),
    capacity  integer NOT NULL DEFAULT 0 CHECK (capacity >= 0)
);

CREATE TABLE crr_presence (
    conversation_id uuid NOT NULL REFERENCES crr_conversations (id) ON DELETE CASCADE,
    user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    joined_at       timestamptz NOT NULL,
    left_at         timestamptz,
    PRIMARY KEY (conversation_id, user_id, joined_at),
    CHECK (left_at IS NULL OR left_at >= joined_at)
);
CREATE INDEX crr_presence_user_idx ON crr_presence (user_id, conversation_id);

CREATE TABLE room_recording_policy_log (
    id           uuid PRIMARY KEY DEFAULT uuidv7(),
    workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    room_id      uuid REFERENCES rooms (id) ON DELETE SET NULL,
    actor_id     uuid REFERENCES users (id) ON DELETE SET NULL,
    kind         text NOT NULL CHECK (kind IN ('workspace_key', 'default_new_rooms', 'retention',
                                               'meeting_autorecord', 'room', 'room_meeting_autorecord', 'grant')),
    before       jsonb,
    after        jsonb,
    at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX room_recording_policy_log_workspace_idx ON room_recording_policy_log (workspace_id, id DESC);

-- +goose Down
SET LOCAL lock_timeout = '10s';

DROP TABLE room_recording_policy_log;
DROP TABLE crr_presence;
DROP TABLE crr_agents;
DROP TABLE crr_room_leases;
DROP TABLE crr_phrases;
DROP FUNCTION crr_ensure_phrase_partitions(integer);
DROP TABLE crr_conversations;
ALTER TABLE rooms DROP COLUMN meeting_autorecord, DROP COLUMN continuous_recording;
ALTER TABLE workspaces
    DROP CONSTRAINT workspaces_crr_audio_within_text,
    DROP COLUMN meeting_autorecord,
    DROP COLUMN crr_text_keep_days,
    DROP COLUMN crr_audio_keep_days,
    DROP COLUMN crr_default_new_rooms,
    DROP COLUMN crr_enabled;

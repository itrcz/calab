-- The continuous recording pipeline (ADR-0181 stage 3b, internal/conversations): recorder agents
-- and room leases (§4), the phrase intake and conversations (§5.4), presence (§6.4), the ASR
-- queue (§5.1–5.2), summaries and retention (§7).

-- ---- Agents and leases (§4) ----

-- name: CrrUpsertAgent :exec
INSERT INTO crr_agents (agent_id, last_seen, rooms, capacity, no_audio)
VALUES (sqlc.arg('agent_id'), now(), sqlc.arg('rooms'), sqlc.arg('capacity'), sqlc.arg('no_audio'))
ON CONFLICT (agent_id) DO UPDATE SET last_seen = now(), rooms = EXCLUDED.rooms, capacity = EXCLUDED.capacity,
    no_audio = EXCLUDED.no_audio;

-- name: CrrLiveAgents :many
-- Agents seen within ttl seconds with their live leases, least loaded first.
SELECT a.agent_id, a.capacity, a.no_audio,
    (SELECT count(*) FROM crr_room_leases l WHERE l.agent_id = a.agent_id AND l.lease_until > now())::integer AS leased
FROM crr_agents a
WHERE a.last_seen > now() - make_interval(secs => sqlc.arg('ttl_seconds')::float8)
ORDER BY leased, a.agent_id;

-- name: CrrDeleteStaleAgents :exec
DELETE FROM crr_agents WHERE last_seen < now() - interval '1 hour';

-- name: CrrRenewLeases :many
-- An agent's batch renewal: the leases it still holds (same agent and generation) live ttl seconds
-- more; the rooms not returned are no longer its own.
UPDATE crr_room_leases l SET lease_until = now() + make_interval(secs => sqlc.arg('ttl_seconds')::float8)
FROM (SELECT unnest(sqlc.arg('room_ids')::uuid[]) AS room_id, unnest(sqlc.arg('generations')::bigint[]) AS generation) r
WHERE l.room_id = r.room_id AND l.generation = r.generation AND l.agent_id = sqlc.arg('agent_id')::text
RETURNING l.room_id;

-- name: CrrLiveLeases :many
SELECT room_id, agent_id::text AS agent_id, generation, audio FROM crr_room_leases
WHERE agent_id IS NOT NULL AND lease_until > now();

-- name: CrrHeldLeases :many
-- Every lease with an agent, live or expired (the kill switch revokes them all).
SELECT room_id FROM crr_room_leases WHERE agent_id IS NOT NULL;

-- name: CrrAssignLease :one
-- Gives a room to an agent unless another agent holds a live lease; the generation grows (the
-- fencing token). audio: the generation records phrases (mode A); false = speech times only (a
-- meeting recording, ADR-0181 addendum 2026-12-08); audio_from: the first generation since which
-- audio has not changed — the intake takes no tail of an older one (a meeting's generation must
-- not pass as mode A's once the room is in mode A again). No row: the room is taken.
INSERT INTO crr_room_leases AS l (room_id, agent_id, generation, lease_until, off_at, updated_at, audio, audio_from)
VALUES (sqlc.arg('room_id'), sqlc.arg('agent_id')::text, 1, now() + make_interval(secs => sqlc.arg('ttl_seconds')::float8), NULL, now(),
    sqlc.arg('audio')::boolean, 1)
ON CONFLICT (room_id) DO UPDATE SET agent_id = EXCLUDED.agent_id, generation = l.generation + 1,
    lease_until = EXCLUDED.lease_until, off_at = NULL, updated_at = now(), audio = EXCLUDED.audio,
    audio_from = CASE WHEN l.audio = EXCLUDED.audio THEN l.audio_from ELSE l.generation + 1 END
WHERE l.agent_id IS NULL OR l.lease_until IS NULL OR l.lease_until <= now()
RETURNING generation;

-- name: CrrRevokeLease :one
-- Recording of the room is switched off (the room's setting, the workspace key, the kill switch),
-- or changes between phrases and speech times only: off_at = now, the generation grows, the agent
-- loses the room; audio stays that of the revoked generation (its tails are judged by it). Returns
-- the agent and generation it had. No row: nobody held it.
WITH old AS (
    SELECT o.room_id AS old_room, o.agent_id AS old_agent, o.generation AS old_generation FROM crr_room_leases o
    WHERE o.room_id = sqlc.arg('room_id') AND o.agent_id IS NOT NULL
    FOR UPDATE
)
UPDATE crr_room_leases l SET agent_id = NULL, lease_until = NULL, generation = l.generation + 1,
    off_at = now(), updated_at = now()
FROM old WHERE l.room_id = old.old_room
RETURNING old.old_agent::text AS agent_id, old.old_generation AS generation;

-- name: CrrReleaseLease :exec
-- The agent left the room by itself (its last person left): the lease ends, the generation stays.
UPDATE crr_room_leases SET agent_id = NULL, lease_until = NULL
WHERE room_id = sqlc.arg('room_id') AND agent_id = sqlc.arg('agent_id')::text AND generation = sqlc.arg('generation');

-- name: CrrRecordsCalls :one
-- Phone lines in a room are recorded only where the workspace records its calls (ADR-0131: the
-- same legal decision, ADR-0181 §3.2).
SELECT coalesce((SELECT record_inbound OR record_outbound FROM sip_accounts WHERE workspace_id = $1), false)::boolean AS on;

-- name: CrrRecordingRooms :many
-- The rooms with a recording of ADR-0025 in progress (manual or the meeting autorecord) in the
-- given workspaces: the recorder reports their speech times (ADR-0181 addendum 2026-12-08).
SELECT workspace_id, room_id FROM room_recordings
WHERE status = 'recording' AND deleted_at IS NULL AND workspace_id = ANY (sqlc.arg('workspace_ids')::uuid[]);

-- name: CrrRoomRecording :one
-- A recording of the room is in progress.
SELECT EXISTS (SELECT 1 FROM room_recordings WHERE room_id = $1 AND status = 'recording' AND deleted_at IS NULL)::boolean AS recording;

-- name: CrrKeyedWorkspaces :many
-- Which of the given workspaces have the key of continuous recording on: the sweeper reads the
-- voice of these only, so a pass costs by the workspaces that record, not by all with a call.
SELECT id FROM workspaces WHERE crr_enabled AND id = ANY (sqlc.arg('ids')::uuid[]);

-- name: CrrTryLockNamed :one
-- One holder at a time across the replicas (transaction-scoped).
SELECT pg_try_advisory_xact_lock(hashtext(sqlc.arg('name')::text)) AS locked;

-- name: CrrLease :one
SELECT * FROM crr_room_leases WHERE room_id = $1;

-- ---- Intake and conversations (§5.4) ----

-- name: CrrLockRoom :exec
-- Serializes the intake of one room's phrases (conversation choice).
SELECT pg_advisory_xact_lock(hashtextextended(sqlc.arg('room_id')::uuid::text, 81));

-- name: CrrLockQuota :exec
-- The workspace's quota row, locked before any conversation row an intake writes: the order of
-- Reserve (quota) then the attach (conversation), of retention and of uploads.
SELECT 1 FROM workspaces WHERE id = $1 FOR NO KEY UPDATE;

-- name: CrrPhraseExists :one
SELECT EXISTS (SELECT 1 FROM crr_phrases WHERE id = sqlc.arg('id') AND started_at = sqlc.arg('started_at')) AS found;

-- name: CrrConversationNear :one
-- The room's conversation a phrase belongs to: one whose speech is within gap of the phrase, the
-- open one first.
SELECT * FROM crr_conversations
WHERE room_id = sqlc.arg('room_id') AND deleted_at IS NULL
  AND started_at <= sqlc.arg('phrase_end')::timestamptz + make_interval(secs => sqlc.arg('gap_seconds')::float8)
  AND last_speech_at >= sqlc.arg('phrase_start')::timestamptz - make_interval(secs => sqlc.arg('gap_seconds')::float8)
ORDER BY (status = 'open') DESC, last_speech_at DESC
LIMIT 1;

-- name: CrrOpenConversationOf :one
SELECT * FROM crr_conversations WHERE room_id = $1 AND status = 'open';

-- name: CrrCloseConversation :exec
UPDATE crr_conversations SET status = 'closed', ended_at = last_speech_at WHERE id = $1 AND status = 'open';

-- name: CrrInsertConversation :one
INSERT INTO crr_conversations (workspace_id, room_id, started_at, last_speech_at, status, ended_at)
VALUES (sqlc.arg('workspace_id'), sqlc.arg('room_id'), sqlc.arg('started_at'), sqlc.arg('last_speech_at'),
        sqlc.arg('status'), sqlc.narg('ended_at'))
RETURNING *;

-- name: CrrAttachPhrase :exec
-- A phrase joined the conversation: its bounds, speech and people grow; a finished conversation
-- that gets a late phrase goes through the pipeline again (transcript, summary).
UPDATE crr_conversations SET
    started_at = least(started_at, sqlc.arg('started_at')::timestamptz),
    last_speech_at = greatest(last_speech_at, sqlc.arg('ended_at')::timestamptz),
    ended_at = CASE WHEN status = 'open' THEN NULL ELSE greatest(ended_at, sqlc.arg('ended_at')::timestamptz) END,
    speech_ms = speech_ms + sqlc.arg('speech_ms')::bigint,
    participant_ids = CASE WHEN sqlc.narg('author')::uuid IS NULL OR sqlc.narg('author')::uuid = ANY (participant_ids)
        THEN participant_ids ELSE participant_ids || sqlc.narg('author')::uuid END,
    has_external = has_external OR sqlc.arg('external')::boolean,
    status = CASE WHEN status = 'open' THEN 'open' ELSE 'closed' END,
    attempts = CASE WHEN status = 'open' THEN attempts ELSE 0 END,
    next_at = CASE WHEN status = 'open' THEN next_at ELSE NULL END
WHERE id = sqlc.arg('id');

-- name: CrrInsertPhrase :exec
INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind, track_sid,
                         started_at, duration_ms, blob_key, bytes)
VALUES (sqlc.arg('id'), sqlc.arg('conversation_id'), sqlc.arg('workspace_id'), sqlc.arg('room_id'),
        sqlc.narg('author_user_id'), sqlc.arg('author_kind'), sqlc.arg('track_sid'), sqlc.arg('started_at'),
        sqlc.arg('duration_ms'), sqlc.narg('blob_key'), sqlc.arg('bytes'));

-- name: CrrPeople :many
-- The people of a workspace as the recorder sees them: bots are never recorded, guests (by the
-- account or the role, ADR-0016) make a conversation external.
SELECT u.id, u.is_bot, (u.is_guest OR coalesce(m.role, 'guest') = 'guest')::boolean AS guest
FROM users u
LEFT JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = sqlc.arg('workspace_id')
WHERE u.id = ANY (sqlc.arg('ids')::uuid[]);

-- name: CrrCloseIdleConversations :many
-- Open conversations without speech for gap seconds are closed.
UPDATE crr_conversations SET status = 'closed', ended_at = last_speech_at
WHERE status = 'open' AND last_speech_at < now() - make_interval(secs => sqlc.arg('gap_seconds')::float8)
RETURNING id;

-- name: CrrStartTranscribing :exec
UPDATE crr_conversations SET status = 'transcribing' WHERE status = 'closed';

-- name: CrrTranscribed :many
-- Conversations whose phrases are all recognized (done, failed or skipped).
SELECT c.* FROM crr_conversations c
WHERE c.status = 'transcribing'
  AND NOT EXISTS (SELECT 1 FROM crr_phrases p WHERE p.conversation_id = c.id AND p.asr_status IN ('pending', 'leased'))
ORDER BY c.last_speech_at
LIMIT sqlc.arg('lim');

-- name: CrrLockConversation :one
-- Serializes what rebuilds a conversation's text from its phrases: the assembly, the chunk pass
-- (its FOR UPDATE SKIP LOCKED) and hiding a remark. A phrase's insert (KEY SHARE) does not wait.
SELECT * FROM crr_conversations WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE;

-- name: CrrConversationPhrases :many
SELECT * FROM crr_phrases WHERE conversation_id = $1 ORDER BY started_at, id;

-- name: CrrSetTranscript :exec
-- The transcript is assembled; next: summarizing (next_at = now) or done (no summary). Its chunks
-- are cut again (a late phrase re-assembles it: ADR-0186 §1). speech_ms is counted again from the
-- phrases left (the ones recognized as empty — silence the recorder took for speech — are gone).
UPDATE crr_conversations SET transcript_text = sqlc.arg('transcript_text'), status = sqlc.arg('status')::text, chunked_at = NULL,
    speech_ms = sqlc.arg('speech_ms')::bigint,
    attempts = 0, next_at = CASE WHEN sqlc.arg('status')::text = 'summarizing' THEN now() END
WHERE id = sqlc.arg('id') AND status = 'transcribing';

-- name: CrrDropEmptyConversation :execrows
-- A recognized conversation without a word (no phrase left — the empty ones are deleted — or only
-- phrases whose audio went before recognition; none failed) is nobody's: marked deleted like a
-- person's deletion (every read of the archive filters deleted_at), its rows and audio go right
-- after. Being assembled (transcribing), or finished and emptied by the backfill of empty phrases
-- (done, failed). The caller holds the room's intake lock (CrrLockRoom), so a phrase being
-- attached is either in (pending, or the conversation is closed again: not dropped) or goes to a
-- new conversation.
UPDATE crr_conversations c SET deleted_at = now(), status = 'done', ended_at = coalesce(c.ended_at, c.last_speech_at)
WHERE c.id = sqlc.arg('id') AND c.status IN ('transcribing', 'done', 'failed') AND c.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM crr_phrases p WHERE p.conversation_id = c.id
                  AND (p.asr_status NOT IN ('done', 'skipped') OR btrim(coalesce(p.text, '')) <> ''));

-- name: CrrClaimSummaries :many
-- Summary jobs due, leased for lease_seconds (a crashed replica's job comes back after it).
UPDATE crr_conversations c SET next_at = now() + make_interval(secs => sqlc.arg('lease_seconds')::float8), attempts = c.attempts + 1
WHERE c.id IN (
    SELECT id FROM crr_conversations
    WHERE status = 'summarizing' AND (next_at IS NULL OR next_at <= now())
    ORDER BY next_at NULLS FIRST
    LIMIT sqlc.arg('lim')
    FOR UPDATE SKIP LOCKED
)
RETURNING c.*;

-- name: CrrSummaryDone :execrows
-- The outcome of a claimed job. lease: the next_at of the claim — a job claimed again, or a
-- transcript changed since (a late phrase, a remark hidden or brought back), has another one, and
-- the outcome is of an older text.
UPDATE crr_conversations SET status = sqlc.arg('status'), summary = sqlc.narg('summary'), summary_model = sqlc.narg('summary_model'), next_at = NULL
WHERE id = sqlc.arg('id') AND status = 'summarizing' AND next_at = sqlc.arg('lease');

-- name: CrrSummaryRetry :exec
UPDATE crr_conversations SET next_at = sqlc.arg('next_at')
WHERE id = sqlc.arg('id') AND status = 'summarizing' AND next_at = sqlc.arg('lease');

-- name: CrrAuthorNames :many
-- Labels of the people of a transcript: the nickname in the workspace, else the display name.
SELECT u.id, u.display_name, coalesce(m.nickname, '')::text AS nickname, (u.deleted_at IS NOT NULL)::boolean AS deleted
FROM users u
LEFT JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = sqlc.arg('workspace_id')
WHERE u.id = ANY (sqlc.arg('ids')::uuid[]);

-- ---- Presence (§6.4, §12.1) ----

-- name: CrrOpenPresence :exec
-- The person is in the voice of the conversation's room from joined_at (no-op while an interval is
-- open); they join participant_ids, and a guest makes the conversation external.
WITH ins AS (
    INSERT INTO crr_presence (conversation_id, user_id, joined_at)
    SELECT sqlc.arg('conversation_id'), sqlc.arg('user_id'), sqlc.arg('joined_at')
    WHERE NOT EXISTS (SELECT 1 FROM crr_presence p WHERE p.conversation_id = sqlc.arg('conversation_id')
                      AND p.user_id = sqlc.arg('user_id') AND p.left_at IS NULL)
    ON CONFLICT DO NOTHING
    RETURNING user_id
)
UPDATE crr_conversations c SET
    participant_ids = CASE WHEN sqlc.arg('user_id')::uuid = ANY (c.participant_ids) THEN c.participant_ids
        ELSE c.participant_ids || sqlc.arg('user_id')::uuid END,
    has_external = c.has_external OR sqlc.arg('external')::boolean
WHERE c.id = sqlc.arg('conversation_id') AND EXISTS (SELECT 1 FROM ins);

-- name: CrrClosePresence :exec
UPDATE crr_presence SET left_at = greatest(joined_at, sqlc.arg('left_at')::timestamptz)
WHERE conversation_id = sqlc.arg('conversation_id') AND user_id = sqlc.arg('user_id') AND left_at IS NULL;

-- name: CrrOpenPresenceOfRoom :many
-- The open conversation of each given room with the people whose presence interval is open.
SELECT c.id AS conversation_id, c.room_id, c.workspace_id, p.user_id
FROM crr_conversations c
LEFT JOIN crr_presence p ON p.conversation_id = c.id AND p.left_at IS NULL
WHERE c.status = 'open' AND c.room_id = ANY (sqlc.arg('room_ids')::uuid[]);

-- name: CrrOpenConversations :many
SELECT id, room_id, workspace_id FROM crr_conversations WHERE status = 'open';

-- name: CrrClosePresenceOfClosed :exec
-- A closed conversation has no open presence: whoever stayed was present to its end.
UPDATE crr_presence p SET left_at = greatest(p.joined_at, c.ended_at)
FROM crr_conversations c
WHERE c.id = p.conversation_id AND c.status <> 'open' AND p.left_at IS NULL AND c.ended_at IS NOT NULL;

-- ---- ASR queue (§5.1–5.2) ----

-- name: CrrClaimPhrases :many
-- Up to lim due phrases, at most per_workspace of each workspace (round robin over workspaces,
-- the oldest first), leased for lease_seconds.
WITH ws AS (
    SELECT DISTINCT workspace_id FROM crr_phrases WHERE asr_status = 'pending' AND asr_next_at <= now()
), pick AS (
    SELECT q.id, q.started_at, q.asr_next_at
    FROM ws CROSS JOIN LATERAL (
        SELECT p.id, p.started_at, p.asr_next_at FROM crr_phrases p
        WHERE p.workspace_id = ws.workspace_id AND p.asr_status = 'pending' AND p.asr_next_at <= now()
        ORDER BY p.asr_next_at
        LIMIT sqlc.arg('per_workspace')::integer
        FOR UPDATE SKIP LOCKED
    ) q
    ORDER BY q.asr_next_at
    LIMIT sqlc.arg('lim')::integer
)
UPDATE crr_phrases c SET asr_status = 'leased', asr_attempts = c.asr_attempts + 1,
    asr_lease_until = now() + make_interval(secs => sqlc.arg('lease_seconds')::float8)
FROM pick WHERE c.id = pick.id AND c.started_at = pick.started_at
RETURNING c.*;

-- name: CrrPhraseResult :execrows
-- The outcome of a leased phrase: done | failed | skipped with its text, or pending again at
-- next_at (a retry, or the second ask of a suspect answer whose text is kept meanwhile).
UPDATE crr_phrases SET asr_status = sqlc.arg('status'), text = sqlc.narg('text'), asr_model = sqlc.narg('asr_model'),
    asr_suspect = sqlc.arg('asr_suspect'), asr_next_at = sqlc.arg('next_at'), asr_lease_until = NULL
WHERE id = sqlc.arg('id') AND started_at = sqlc.arg('started_at') AND asr_status = 'leased';

-- name: CrrEmptyPhrases :many
-- The phrases of the given conversations recognized as empty (done, no text): they go with their
-- audio (ADR-0181, note of 2026-12-16).
SELECT p.id, p.started_at, p.conversation_id, p.blob_key
FROM crr_phrases p
WHERE p.conversation_id = ANY (sqlc.arg('ids')::uuid[]) AND p.asr_status = 'done' AND btrim(coalesce(p.text, '')) = '';

-- name: CrrDeleteEmptyPhrases :many
-- Phrases recognized as empty are deleted once their objects are gone from the store. Only a
-- phrase still done and empty goes; the bytes of a key still set come back to the quota (a key
-- forgotten by retention or a purge was given back there — never twice).
DELETE FROM crr_phrases p
USING (SELECT unnest(sqlc.arg('ids')::uuid[]) AS id, unnest(sqlc.arg('starts')::timestamptz[]) AS started_at) x
WHERE p.id = x.id AND p.started_at = x.started_at AND p.asr_status = 'done' AND btrim(coalesce(p.text, '')) = ''
RETURNING p.workspace_id, (CASE WHEN p.blob_key IS NULL THEN 0 ELSE p.bytes END)::integer AS bytes;

-- name: CrrEmptyBackfill :many
-- A batch of the queue of conversations with empty phrases stored before they were deleted on
-- recognition (00200), after the last one a pass took (one that failed waits for the next pass).
SELECT conversation_id FROM crr_empty_backfill WHERE conversation_id > sqlc.arg('after')::uuid
ORDER BY conversation_id LIMIT sqlc.arg('lim');

-- name: CrrEmptyBackfillDone :execrows
-- The conversations of the queue left without an empty phrase leave it.
DELETE FROM crr_empty_backfill b
WHERE b.conversation_id = ANY (sqlc.arg('ids')::uuid[])
  AND NOT EXISTS (SELECT 1 FROM crr_phrases p WHERE p.conversation_id = b.conversation_id
                  AND p.asr_status = 'done' AND btrim(coalesce(p.text, '')) = '');

-- name: CrrForgetTransientAudio :exec
-- Audio stored outside the quota (the workspace had no room) goes once the phrase is recognized.
UPDATE crr_phrases SET blob_key = NULL WHERE id = sqlc.arg('id') AND started_at = sqlc.arg('started_at') AND bytes = 0;

-- name: CrrExpireASRLeases :exec
UPDATE crr_phrases SET asr_status = 'pending', asr_lease_until = NULL
WHERE asr_status = 'leased' AND asr_lease_until < now();

-- name: CrrASRQueue :one
-- One branch per status so each reads its partial index (asr_queue_idx, asr_lease_idx): with
-- IN (...) the planner matches neither and reads every partition whole, every 15 s on each replica.
SELECT count(*)::bigint AS depth,
    coalesce(extract(epoch FROM now() - min(q.created_at)), 0)::float8 AS oldest_seconds
FROM (
    SELECT created_at FROM crr_phrases WHERE asr_status = 'pending'
    UNION ALL
    SELECT created_at FROM crr_phrases WHERE asr_status = 'leased'
) q;

-- ---- Retention (§7) ----

-- name: CrrExpiredAudio :many
-- Phrases whose audio is older than the workspace keeps it.
SELECT p.id, p.started_at, p.workspace_id, p.conversation_id, p.blob_key::text AS blob_key, p.bytes
FROM crr_phrases p
JOIN workspaces w ON w.id = p.workspace_id
WHERE p.blob_key IS NOT NULL AND p.started_at < now() - make_interval(days => w.crr_audio_keep_days)
LIMIT sqlc.arg('lim');

-- name: CrrConversationAudio :many
-- The audio left in the given conversations (their text is being deleted).
SELECT p.id, p.started_at, p.workspace_id, p.conversation_id, p.blob_key::text AS blob_key, p.bytes
FROM crr_phrases p
WHERE p.conversation_id = ANY (sqlc.arg('ids')::uuid[]) AND p.blob_key IS NOT NULL;

-- name: CrrForgetAudio :many
-- Only the keys still set are forgotten and returned: two passes over the same phrases (the purge
-- of a deleted room and the retention pass) give their bytes back to the quota once.
UPDATE crr_phrases p SET blob_key = NULL
FROM (SELECT unnest(sqlc.arg('ids')::uuid[]) AS id, unnest(sqlc.arg('starts')::timestamptz[]) AS started_at) x
WHERE p.id = x.id AND p.started_at = x.started_at AND p.blob_key IS NOT NULL
RETURNING p.workspace_id, p.bytes;

-- name: CrrMarkAudioDeleted :exec
UPDATE crr_conversations c SET audio_deleted_at = now()
WHERE c.id = ANY (sqlc.arg('ids')::uuid[]) AND c.audio_deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM crr_phrases p WHERE p.conversation_id = c.id AND p.blob_key IS NOT NULL);

-- name: CrrExpiredConversations :many
-- Closed conversations whose text is older than the workspace keeps it (NULL = forever).
SELECT c.id FROM crr_conversations c
JOIN workspaces w ON w.id = c.workspace_id
WHERE w.crr_text_keep_days IS NOT NULL AND c.status <> 'open'
  AND c.last_speech_at < now() - make_interval(days => w.crr_text_keep_days)
LIMIT sqlc.arg('lim');

-- name: CrrDeleteConversations :execrows
-- Only conversations whose audio is gone: a phrase whose object could not be deleted keeps its
-- conversation (and the quota it counts in) for the next pass, or the object would stay in the
-- store with nothing pointing at it.
DELETE FROM crr_conversations c WHERE c.id = ANY (sqlc.arg('ids')::uuid[])
  AND NOT EXISTS (SELECT 1 FROM crr_phrases p WHERE p.conversation_id = c.id AND p.blob_key IS NOT NULL);

-- name: CrrConversationsToChunk :many
-- The chunk pass's batch (ADR-0186 §1): assembled, not cut yet, not deleted, in the RAG workspaces.
SELECT id FROM crr_conversations
WHERE workspace_id = ANY (sqlc.arg('workspace_ids')::uuid[]) AND chunked_at IS NULL AND transcript_text IS NOT NULL AND deleted_at IS NULL
LIMIT sqlc.arg('lim');

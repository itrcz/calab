-- Reading the archive of continuous recording (ADR-0181 stage 3c, internal/conversations
-- archive.go). The visibility rule itself is SQL built by conversations.Visible (access.go) and
-- runs in the reads' own statements; these are the plain lookups around it.

-- name: CrrConversationWorkspace :one
-- The workspace of a conversation (the identity policy's scope of /api/conversations/{id}).
SELECT workspace_id FROM crr_conversations WHERE id = $1;

-- name: CrrGetConversation :one
SELECT * FROM crr_conversations WHERE id = $1 AND deleted_at IS NULL;

-- name: CrrConversationHearers :many
-- The people a conversation's events go to besides the bit holders (guests are filtered by the
-- gateway, which knows the roles): who of its voice heard any of its remarks (ADR-0181 §6.4), and
-- whether every one (heard_all: a full participant; else a partial one). «Heard» is conversations.Bound.heard: a
-- presence interval overlaps the remark. Those who heard nothing read nothing and are left out.
SELECT u.user_id, (NOT EXISTS (
    SELECT 1 FROM crr_phrases ap WHERE ap.conversation_id = sqlc.arg('id')::uuid AND NOT EXISTS (
        SELECT 1 FROM crr_presence hp WHERE hp.conversation_id = ap.conversation_id AND hp.user_id = u.user_id
          AND hp.joined_at < ap.started_at + ap.duration_ms * interval '1 millisecond'
          AND (hp.left_at IS NULL OR hp.left_at > ap.started_at))))::boolean AS heard_all
FROM (SELECT DISTINCT pr.user_id FROM crr_presence pr WHERE pr.conversation_id = sqlc.arg('id')::uuid) u
WHERE EXISTS (
    SELECT 1 FROM crr_phrases sp WHERE sp.conversation_id = sqlc.arg('id')::uuid AND EXISTS (
        SELECT 1 FROM crr_presence hp WHERE hp.conversation_id = sp.conversation_id AND hp.user_id = u.user_id
          AND hp.joined_at < sp.started_at + sp.duration_ms * interval '1 millisecond'
          AND (hp.left_at IS NULL OR hp.left_at > sp.started_at)));

-- name: CrrConversationsByIDs :many
SELECT * FROM crr_conversations WHERE id = ANY (sqlc.arg('ids')::uuid[]);

-- name: CrrMarkConversationDeleted :execrows
-- A person deletes a conversation (DELETE /api/conversations/{id}): it is nobody's from this
-- commit on, whatever happens to its objects in the store — every read of the archive filters
-- deleted_at. The pipeline is done with it (no summary of a deleted text); the rows and the
-- audio go right after (DeleteConversations) or with the retention pass (CrrDeletedConversations).
UPDATE crr_conversations SET deleted_at = now(), deleted_by = sqlc.narg('actor'), status = 'done',
    ended_at = coalesce(ended_at, last_speech_at)
WHERE id = sqlc.arg('id') AND deleted_at IS NULL;

-- name: CrrDeletedConversations :many
-- Conversations deleted by a person whose rows are still there: an object of theirs could not be
-- deleted from the store then.
SELECT id FROM crr_conversations WHERE deleted_at IS NOT NULL ORDER BY id LIMIT sqlc.arg('lim');

-- name: CrrMarkRoomConversationsDeleted :many
-- The room is deleted (a permanent room's DELETE hides it for good, ADR-0181 §12.1): its
-- conversations are nobody's from this commit on, like a person's deletion; the rows, the audio
-- and the quota go right after (Service.Purge) or with the retention pass
-- (CrrDeletedConversations).
UPDATE crr_conversations SET deleted_at = now(), deleted_by = sqlc.narg('actor'), status = 'done',
    ended_at = coalesce(ended_at, last_speech_at)
WHERE room_id = sqlc.arg('room_id') AND deleted_at IS NULL
RETURNING id;

-- name: CrrLockWorkspaceConversations :exec
-- The conversations of a workspace being deleted, locked: a phrase's intake holds a KEY SHARE lock
-- of its conversation row until it commits, so the deletion waits for it and then sees its audio.
SELECT id FROM crr_conversations WHERE workspace_id = $1 FOR UPDATE;

-- name: CrrWorkspaceAudioKeys :many
-- The audio objects of a workspace being deleted: its rows go by cascade, the objects are removed
-- from the store after the commit (as its files).
SELECT blob_key::text AS blob_key FROM crr_phrases WHERE workspace_id = $1 AND blob_key IS NOT NULL;

-- ---- Hidden remarks (ADR-0200 §7, internal/conversations/hidden.go) ----

-- name: CrrHideRemark :execrows
UPDATE crr_phrases SET hidden_at = now(), hidden_by = sqlc.arg('actor')::uuid
WHERE id = sqlc.arg('id') AND started_at = sqlc.arg('started_at') AND hidden_at IS NULL;

-- name: CrrUnhideRemark :execrows
UPDATE crr_phrases SET hidden_at = NULL, hidden_by = NULL
WHERE id = sqlc.arg('id') AND started_at = sqlc.arg('started_at') AND hidden_at IS NOT NULL;

-- name: CrrDeleteChunksOver :exec
-- The chunks with the remark in their range (conversations.ChunkRemarks): their full-text vectors
-- have its words. Their points go through the outbox (the trigger of crr_chunks).
DELETE FROM crr_chunks k
WHERE k.conversation_id = sqlc.arg('conversation_id')
  AND (k.started_at, k.first_phrase_id) <= (sqlc.arg('started_at')::timestamptz, sqlc.arg('id')::uuid)
  AND (k.last_started_at, k.last_phrase_id) >= (sqlc.arg('started_at')::timestamptz, sqlc.arg('id')::uuid);

-- name: CrrRemarksChanged :exec
-- A remark was hidden or brought back: everything made of the conversation's text is made again.
-- The transcript (only if there was one: a conversation still in the pipeline gets it there), the
-- chunks (chunked_at) and the summary, which may retell the remark: gone now whatever the status,
-- and for a finished conversation queued (summarize) delay_seconds later — or, when a change has
-- queued it already (attempts = 0: not claimed), when it was going to be: one summary for all.
UPDATE crr_conversations SET
    transcript_text = CASE WHEN transcript_text IS NULL THEN NULL ELSE sqlc.arg('transcript_text')::text END,
    chunked_at = NULL, summary = NULL, summary_model = NULL,
    status = CASE WHEN status NOT IN ('summarizing', 'done', 'failed') THEN status
        WHEN sqlc.arg('summarize')::boolean THEN 'summarizing' ELSE 'done' END,
    attempts = CASE WHEN status IN ('summarizing', 'done', 'failed') THEN 0 ELSE attempts END,
    next_at = CASE WHEN status NOT IN ('summarizing', 'done', 'failed') THEN next_at
        WHEN NOT sqlc.arg('summarize')::boolean THEN NULL
        WHEN status = 'summarizing' AND attempts = 0 AND next_at > now() THEN next_at
        ELSE now() + make_interval(secs => sqlc.arg('delay_seconds')::float8) END
WHERE id = sqlc.arg('id') AND deleted_at IS NULL;

-- Continuous room recording (ADR-0181), stage 3a: settings and their journal.

-- name: GetWorkspaceForUpdate :one
-- The workspace row locked: recording settings compare against it and journal the change.
SELECT * FROM workspaces WHERE id = $1 FOR UPDATE;

-- name: FreezeInheritedRecording :many
-- The workspace key went on: the permanent voice rooms that existed before keep recording off
-- unless set explicitly (ADR-0181 §6.2, «никаких сюрпризов»); rooms created later inherit
-- crr_default_new_rooms. Returns the rooms it changed (their ROOM_UPDATE).
UPDATE rooms SET continuous_recording = false
WHERE workspace_id = sqlc.arg('workspace_id') AND continuous_recording IS NULL
  AND type = 'voice' AND expires_at IS NULL
RETURNING id;

-- name: ListConversationOverrideRoles :many
-- The roles a room override of the workspace allows or denies VIEW_CONVERSATIONS (1 << 44) to:
-- holding such a role changes who reads a room's conversations, so giving and taking it is the
-- workspace owner's alone, like a role with the bit itself (ADR-0181 §6.4).
SELECT DISTINCT rp.target_id
FROM room_permissions rp
JOIN rooms r ON r.id = rp.room_id
WHERE r.workspace_id = sqlc.arg('workspace_id')::uuid AND rp.target_type = 'role'
  AND ((rp.allow | rp.deny) & 17592186044416) <> 0;

-- name: InsertRecordingPolicyLog :exec
INSERT INTO room_recording_policy_log (workspace_id, room_id, actor_id, kind, before, after)
VALUES (sqlc.arg('workspace_id'), sqlc.narg('room_id'), sqlc.narg('actor_id'), sqlc.arg('kind'),
        sqlc.narg('before'), sqlc.narg('after'));

-- name: ListRecordingPolicyLog :many
-- The journal of recording settings (ADR-0181 §6.6), newest first; before = the last id of the
-- previous page (NULL = from the top).
SELECT * FROM room_recording_policy_log
WHERE workspace_id = sqlc.arg('workspace_id')
  AND (sqlc.narg('before')::uuid IS NULL OR id < sqlc.narg('before')::uuid)
ORDER BY id DESC
LIMIT sqlc.arg('lim');

-- name: CrrKeyWasOn :one
-- Whether the workspace key of continuous recording has ever been switched (the journal keeps
-- every switch and the first one is always «on»): only the first switch-on freezes the rooms
-- that follow the workspace (ADR-0181 §6.2).
SELECT EXISTS (
    SELECT 1 FROM room_recording_policy_log
    WHERE workspace_id = sqlc.arg('workspace_id') AND kind = 'workspace_key'
) AS was_on;

-- name: EnsurePhrasePartitions :one
-- Monthly partitions of crr_phrases from the previous month to `ahead` months on (the
-- retention sweeper calls it daily); returns how many it created.
SELECT crr_ensure_phrase_partitions(sqlc.arg('ahead')::integer)::integer AS made;

-- Reading the archive of continuous recording (ADR-0181 stage 3c, internal/conversations
-- archive.go). The visibility rule itself is SQL built by conversations.Visible (access.go) and
-- runs in the reads' own statements; these are the plain lookups around it.

-- name: CrrConversationWorkspace :one
-- The workspace of a conversation (the identity policy's scope of /api/conversations/{id}).
SELECT workspace_id FROM crr_conversations WHERE id = $1;

-- name: CrrGetConversation :one
SELECT * FROM crr_conversations WHERE id = $1 AND deleted_at IS NULL;

-- name: CrrConversationAudience :many
-- The people a conversation's events go to besides the bit holders: whoever was in its voice
-- (guests are filtered by the gateway, which knows the roles).
SELECT DISTINCT user_id FROM crr_presence WHERE conversation_id = $1;

-- name: CrrConversationsByIDs :many
SELECT * FROM crr_conversations WHERE id = ANY (sqlc.arg('ids')::uuid[]);

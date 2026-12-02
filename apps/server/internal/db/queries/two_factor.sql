-- Two-factor authentication (ADR-0178).

-- name: GetUserTwoFactor :one
SELECT * FROM user_two_factor WHERE user_id = $1;

-- name: GetUserTwoFactorForUpdate :one
SELECT * FROM user_two_factor WHERE user_id = $1 FOR UPDATE;

-- name: PutPendingTwoFactor :execrows
-- A new setup replaces only a setup in progress: a confirmed factor stays until disable.
INSERT INTO user_two_factor (user_id, secret_sealed) VALUES ($1, $2)
ON CONFLICT (user_id) DO UPDATE SET secret_sealed = EXCLUDED.secret_sealed, last_step = 0, created_at = now()
WHERE user_two_factor.confirmed_at IS NULL;

-- name: ConfirmTwoFactor :execrows
-- Confirms exactly the pending secret the code was checked against, recording its step.
UPDATE user_two_factor SET confirmed_at = now(), last_step = sqlc.arg(step)
WHERE user_id = sqlc.arg(user_id) AND confirmed_at IS NULL AND secret_sealed = sqlc.arg(secret_sealed)
AND last_step < sqlc.arg(step);

-- name: AcceptTwoFactorStep :execrows
-- Replay protection: a time step is accepted once, also when two requests race.
UPDATE user_two_factor SET last_step = sqlc.arg(step)
WHERE user_id = sqlc.arg(user_id) AND confirmed_at IS NOT NULL AND last_step < sqlc.arg(step);

-- name: DeleteUserTwoFactor :execrows
DELETE FROM user_two_factor WHERE user_id = $1;

-- name: DeleteRecoveryCodes :exec
DELETE FROM user_recovery_codes WHERE user_id = $1;

-- name: InsertRecoveryCode :exec
INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2);

-- name: UseRecoveryCode :execrows
-- Burns a recovery code once, also when two requests race.
UPDATE user_recovery_codes SET used_at = now()
WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL;

-- name: CountRecoveryCodesLeft :one
SELECT count(*)::integer FROM user_recovery_codes WHERE user_id = $1 AND used_at IS NULL;

-- name: TwoFactorRequiredBy :many
-- Workspaces of the user that require two-factor authentication of the user: not those where
-- the user is an exempt guest (identitypolicy.TwoFactorExempt: the guest role and no role with a
-- bit outside perm.GuestMax = 16503; a unit test pins the number).
SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
WHERE m.user_id = $1 AND w.require_two_factor
  AND (m.role <> 'guest' OR EXISTS(SELECT FROM member_roles mr JOIN workspace_roles wr ON wr.id = mr.role_id
      WHERE mr.workspace_id = m.workspace_id AND mr.user_id = m.user_id AND (wr.permissions & ~16503::bigint) <> 0))
ORDER BY w.id;

-- name: MarkSessionSecondFactor :one
-- The session presented the second factor now; only a live local-account session of the user.
UPDATE sessions SET second_factor_at = now()
WHERE id = sqlc.arg(id) AND user_id = sqlc.arg(user_id) AND revoked_at IS NULL AND authority_kind = 'local_account'
RETURNING *;

-- name: InheritSessionSecondFactor :exec
-- An MCP session inherits the mark of the session in which the person consented (ADR-0178 §8).
UPDATE sessions SET second_factor_at = (SELECT c.second_factor_at FROM sessions c
    WHERE c.id = sqlc.arg(consent_session) AND c.user_id = sqlc.arg(user_id) AND c.revoked_at IS NULL)
WHERE sessions.id = sqlc.arg(id) AND sessions.user_id = sqlc.arg(user_id);

-- name: InsertAccountSecurityEvent :exec
INSERT INTO account_security_events (user_id, kind, session_id, ip, user_agent)
VALUES (sqlc.arg(user_id), sqlc.arg(kind), sqlc.narg(session_id), sqlc.arg(ip), sqlc.arg(user_agent));

-- name: ListAccountSecurityEvents :many
SELECT * FROM account_security_events WHERE user_id = $1 ORDER BY id DESC LIMIT $2;

-- name: SetWorkspaceRequireTwoFactor :execrows
UPDATE workspaces SET require_two_factor = sqlc.arg('on') WHERE id = sqlc.arg(id) AND require_two_factor <> sqlc.arg('on');

-- name: WorkspaceTwoFactorSummary :many
-- The people the requirement applies to (no bots, no exempt guests of the workspace:
-- identitypolicy.TwoFactorExempt, the rule of TwoFactorRequiredBy) and whether each has a
-- confirmed factor (the warning before the switch, the member list of an administrator). A
-- promoted guest account counts, a guest with a role beyond the guest set too.
SELECT m.user_id, (t.confirmed_at IS NOT NULL)::boolean AS enabled
FROM workspace_members m JOIN users u ON u.id = m.user_id
LEFT JOIN user_two_factor t ON t.user_id = m.user_id
WHERE m.workspace_id = $1 AND NOT u.is_bot AND u.disabled_at IS NULL
  AND (m.role <> 'guest' OR EXISTS(SELECT FROM member_roles mr JOIN workspace_roles wr ON wr.id = mr.role_id
      WHERE mr.workspace_id = m.workspace_id AND mr.user_id = m.user_id AND (wr.permissions & ~16503::bigint) <> 0))
ORDER BY m.user_id;

-- CBF-209 (ADR-0159): sessions opened before 2.0 have no local authentication time.
--
-- Migration 00055 left local_authenticated_at NULL on every existing session. Since then the
-- password sign-in and registration record it (auth.newSessionTTL), but a desktop session from
-- before 2.0 lives on with sliding refresh, and the OAuth provider needs an authentication time
-- for every code (auth_time of the ID token, oauth_grants.authenticated_at): such a session got
-- login_required on «Sign in with Calab» forever, so a workspace web app fell back to the
-- provider's sign-in form inside its view.
--
-- Those sessions were opened by the password sign-in or registration of an account that has a
-- password: their authentication time is created_at. A months-old time grants no recency (the
-- 5-minute management window, max_age, prompt=login stay closed). Guest and bot accounts,
-- accounts without a password, MCP sessions (scope, ADR-0158), scoped SSO / recovery sessions,
-- and ended sessions are left as they are.

-- +goose Up
SET LOCAL lock_timeout = '10s';
UPDATE sessions s SET local_authenticated_at = s.created_at
FROM users u
WHERE u.id = s.user_id
  AND s.authority_kind = 'local_account'
  AND s.local_authenticated_at IS NULL
  AND s.scope IS NULL
  AND s.revoked_at IS NULL
  AND s.expires_at > now()
  AND NOT u.is_guest
  AND NOT u.is_bot
  AND u.password_hash IS NOT NULL;

-- +goose Down
-- The backfilled times are the sessions' real sign-in times: nothing to undo.
SELECT 1;

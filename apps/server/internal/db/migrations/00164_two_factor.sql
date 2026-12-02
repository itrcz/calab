-- Two-factor authentication (ADR-0178, CBF-226): a TOTP factor of the account, its one-time
-- recovery codes, the mark of a session that presented the second factor, the workspace switch
-- that requires it and the account security journal.
--
-- Safe on a live database: new tables; the new columns are nullable or have a constant default
-- (metadata only, no rewrite); the workspace_audit kind check is added NOT VALID and validated
-- separately (SHARE UPDATE EXCLUSIVE, no write lock). A short lock_timeout so a long reader of
-- sessions / workspaces cannot queue every login behind the ACCESS EXCLUSIVE lock of ALTER.

-- +goose Up
SET LOCAL lock_timeout = '10s';

-- The factor of an account. confirmed_at IS NULL: a setup in progress — it never affects sign-in
-- and a new setup replaces it; a confirmed row is replaced only after disable (ADR-0178 §4).
-- secret_sealed: the 160-bit secret sealed by the identity keyring or the server sealbox (the
-- first byte of the envelope says which); last_step: the last accepted TOTP time step (replay).
CREATE TABLE user_two_factor (
    user_id       uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    secret_sealed bytea NOT NULL,
    confirmed_at  timestamptz,
    last_step     bigint NOT NULL DEFAULT 0,
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- One-time recovery codes: HMAC-SHA-256 of the normalized code under a server key, never the code.
CREATE TABLE user_recovery_codes (
    user_id   uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    code_hash bytea NOT NULL,
    used_at   timestamptz,
    PRIMARY KEY (user_id, code_hash)
);

-- When this session presented the second factor (the 2FA login step, or confirming the factor in it).
ALTER TABLE sessions ADD COLUMN second_factor_at timestamptz;

-- Members of the workspace must use two-factor authentication (identitypolicy.Evaluate).
ALTER TABLE workspaces ADD COLUMN require_two_factor boolean NOT NULL DEFAULT false;

-- The account security journal. Never a code, a secret or a recovery code.
CREATE TABLE account_security_events (
    id         uuid PRIMARY KEY DEFAULT uuidv7(),
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    kind       text NOT NULL CHECK (kind IN ('enabled', 'disabled', 'failed', 'recovery_used', 'recovery_regenerated', 'operator_reset')),
    session_id uuid,
    ip         text NOT NULL DEFAULT '',
    user_agent text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_security_events_user_idx ON account_security_events (user_id, id DESC);

-- The workspace journal records the switch.
ALTER TABLE workspace_audit DROP CONSTRAINT workspace_audit_kind_check;
ALTER TABLE workspace_audit ADD CONSTRAINT workspace_audit_kind_check
    CHECK (kind IN ('owner_sees_private_on', 'owner_sees_private_off', 'take_over', 'two_factor_required_on', 'two_factor_required_off')) NOT VALID;
ALTER TABLE workspace_audit VALIDATE CONSTRAINT workspace_audit_kind_check;

-- +goose Down
SET LOCAL lock_timeout = '10s';

DELETE FROM workspace_audit WHERE kind IN ('two_factor_required_on', 'two_factor_required_off');
ALTER TABLE workspace_audit DROP CONSTRAINT workspace_audit_kind_check;
ALTER TABLE workspace_audit ADD CONSTRAINT workspace_audit_kind_check
    CHECK (kind IN ('owner_sees_private_on', 'owner_sees_private_off', 'take_over'));
DROP TABLE account_security_events;
ALTER TABLE workspaces DROP COLUMN require_two_factor;
ALTER TABLE sessions DROP COLUMN second_factor_at;
DROP TABLE user_recovery_codes;
DROP TABLE user_two_factor;

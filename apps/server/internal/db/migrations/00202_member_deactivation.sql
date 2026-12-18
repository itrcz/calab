-- ADR-0197 (CBF-329): the owner / an admin disables the access of a dismissed employee — not a
-- ban. One blocking row per (workspace, user) stays in workspace_bans, now with a kind: every
-- check that keeps a banned account out (moderation.CheckBan on every way in, the identity
-- gate's `suspended`, the bot-on-behalf state) keeps a disabled one out too, without a second
-- list to forget. kind 'ban' is a ban (settings «Забаненные», 403 BANNED); 'deactivated' is the
-- disabled access (settings «Отключённые», 403 MEMBER_DEACTIVATED, reason '' always).
-- workspace_former_members.reason gets 'deactivated'.
--
-- A constant default is metadata only (no rewrite); both tables are small and the CHECKs scan
-- them once; a short lock_timeout keeps writers from queueing behind the ACCESS EXCLUSIVE lock.
-- Old pods during the rollout treat a 'deactivated' row as a ban (still refused) and leave kind
-- alone on a re-ban (ON CONFLICT does not name it).

-- +goose Up
SET LOCAL lock_timeout = '10s';

ALTER TABLE workspace_bans
    ADD COLUMN kind text NOT NULL DEFAULT 'ban' CONSTRAINT workspace_bans_kind_check CHECK (kind IN ('ban', 'deactivated'));

ALTER TABLE workspace_former_members
    DROP CONSTRAINT workspace_former_members_reason_check,
    ADD CONSTRAINT workspace_former_members_reason_check
        CHECK (reason IN ('left', 'removed', 'banned', 'guest_expired', 'directory_disabled', 'account_deleted', 'deactivated'));

-- +goose Down
SET LOCAL lock_timeout = '10s';

-- A disabled account stays out after a rollback: its row becomes an ordinary ban.
ALTER TABLE workspace_bans DROP COLUMN kind;

UPDATE workspace_former_members SET reason = 'removed' WHERE reason = 'deactivated';
ALTER TABLE workspace_former_members
    DROP CONSTRAINT workspace_former_members_reason_check,
    ADD CONSTRAINT workspace_former_members_reason_check
        CHECK (reason IN ('left', 'removed', 'banned', 'guest_expired', 'directory_disabled', 'account_deleted'));

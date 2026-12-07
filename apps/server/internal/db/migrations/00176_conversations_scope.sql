-- The `conversations` scope of agents (ADR-0181 addendum 2026-12-07): reading the archive of
-- recorded conversations through MCP or a bot acting on behalf of a person needs the person's
-- own explicit grant, never a default. One flag per grant:
--   sessions.mcp_conversations       — the person's MCP connection (OAuth, ADR-0158);
--   bots.owner_conversations         — the owner's bot acting on their behalf (ADR-0106);
--   bot_delegations.conversations    — a member's consent for a bot (ADR-0111), per workspace.
--
-- Safe on a populated database: ADD COLUMN … NOT NULL DEFAULT false is a catalog change (no
-- rewrite, PostgreSQL ≥ 11); existing tokens, sessions and bots get false.

-- +goose Up
ALTER TABLE sessions ADD COLUMN mcp_conversations boolean NOT NULL DEFAULT false;
ALTER TABLE bots ADD COLUMN owner_conversations boolean NOT NULL DEFAULT false;
ALTER TABLE bot_delegations ADD COLUMN conversations boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE bot_delegations DROP COLUMN conversations;
ALTER TABLE bots DROP COLUMN owner_conversations;
ALTER TABLE sessions DROP COLUMN mcp_conversations;

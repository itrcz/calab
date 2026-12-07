package conversations

import (
	"context"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
)

// The `conversations` scope of agents (ADR-0181 §12.6, addendum 2026-12-07). A person reads the
// archive by the visibility rule (access.go); an agent of the person — their MCP connection
// (OAuth, ADR-0158) or a bot acting on their behalf (ADR-0106 owner, ADR-0111 member) — reads
// exactly the same, but only after the person's own explicit grant, kept on the grant itself:
// sessions.mcp_conversations, bots.owner_conversations, bot_delegations.conversations. Nothing
// has it by default. A bot as itself never reads the archive (VIEW_CONVERSATIONS is never a
// bot's). The flag is read on every archive request: taking it back works at once.

// ReasonNotGranted marks the archive refused to an agent without the scope (403).
const ReasonNotGranted = "CONVERSATIONS_NOT_GRANTED"

// ErrNotGranted answers an agent of a person who has not granted it the archive.
var ErrNotGranted = httpx.Forbidden("reading recorded conversations needs the person's own grant: «conversations» in Settings → MCP (MCP connection) or in the bot's «Делегировать права» (bot on behalf)").
	WithDetails(ReasonNotGranted, 0, 0)

// Agent reports a request made by an agent rather than by the person in the app: an MCP
// connection, a bot (itself or on behalf of someone).
func Agent(ctx context.Context) bool {
	id, ok := auth.FromContext(ctx)
	return ok && (id.MCP || id.Machine())
}

// Granted reports whether the request's identity may read the archive at all: a person in the
// app — yes (the visibility rule decides the rest); a bot as itself — never; an MCP connection or
// a bot on behalf — only with the person's `conversations` grant (for a member's consent: the
// one of workspace ws).
func Granted(ctx context.Context, q *sqlc.Queries, ws uuid.UUID) (bool, error) {
	id, ok := auth.FromContext(ctx)
	switch {
	case !ok || id.IsBot:
		return false, nil
	case id.OnBehalf() && id.ForMember:
		return q.BotDelegationConversations(ctx, sqlc.BotDelegationConversationsParams{WorkspaceID: ws, BotID: id.ViaBot, UserID: id.UserID})
	case id.OnBehalf():
		return q.BotOwnerConversations(ctx, sqlc.BotOwnerConversationsParams{BotID: id.ViaBot, UserID: id.UserID})
	case id.MCP:
		return q.SessionMCPConversations(ctx, sqlc.SessionMCPConversationsParams{ID: id.SessionID, UserID: id.UserID})
	}
	return true, nil
}

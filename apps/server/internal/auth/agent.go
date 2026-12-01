package auth

import (
	"context"

	"github.com/calaba/calaba/server/internal/httpx"
)

// ReasonHumansOnly marks a write an agent may not make on a board of people (ADR-0171).
const ReasonHumansOnly = "HUMANS_ONLY"

// ErrHumansOnly answers an agent that writes a top-level task of a board of people (ADR-0171):
// creating one, editing it, voting on it or commenting on it. The message tells the agent what it
// may do instead, since an MCP client shows it to the model as is.
var ErrHumansOnly = httpx.Forbidden("this board is for people: agents read its tasks and may add subtasks "+
	"to them (parent_id), but do not create top-level tasks, edit them or comment on them").
	WithDetails(ReasonHumansOnly, 0, 0)

// Agent reports a request made by an agent rather than by a person in an app (ADR-0171): a bot,
// a bot on behalf of a person (ADR-0106 / ADR-0111), a person's MCP session (ADR-0158) or an MCP
// tool's in-process call (channel mcp, ADR-0156). A request without an identity (the server's
// own work: rules, Git events, sweeps) is not an agent.
func Agent(ctx context.Context) bool {
	if Channel(ctx) != nil {
		return true
	}
	id, ok := FromContext(ctx)
	return ok && (id.Machine() || id.MCP)
}

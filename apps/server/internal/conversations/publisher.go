package conversations

import (
	"context"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/events"
)

// Publisher passes events through and runs the sweeper at once after a ROOM_UPDATE: a recording
// setting (the room's, the workspace key or default, allow_recording, archiving) changes a
// room's recording only with one, so switching recording off reaches the recorder within a
// second instead of the next pass (ADR-0181 §6.5: phrases after off_at are refused).
type Publisher struct {
	events.Publisher
	S *Service
}

func (p Publisher) kickOn(ws uuid.UUID, evs ...*v1.DispatchEvent) {
	if !p.S.policy.Gate().Allows(ws) { // off, or not a workspace of the rollout: nothing to lease
		return
	}
	for _, e := range evs {
		if e.GetRoomUpdate() != nil {
			p.S.Kick()
			return
		}
	}
}

// Workspace publishes and kicks the sweeper on a ROOM_UPDATE.
func (p Publisher) Workspace(ctx context.Context, id uuid.UUID, e *v1.DispatchEvent) {
	p.Publisher.Workspace(ctx, id, e)
	p.kickOn(id, e)
}

// WorkspaceEvents publishes and kicks the sweeper on a ROOM_UPDATE among the events.
func (p Publisher) WorkspaceEvents(ctx context.Context, id uuid.UUID, evs []*v1.DispatchEvent) {
	p.Publisher.WorkspaceEvents(ctx, id, evs)
	p.kickOn(id, evs...)
}

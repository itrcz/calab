package gateway

import (
	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/perm"
)

// routeConversation delivers ROOM_CONVERSATION (ADR-0181 §11) to those who may see the
// conversation: VIEW_CONVERSATIONS or MANAGE_RECORDINGS in its room — with its times and status —,
// and its people without the times: a participant knows only the bounds of what they heard
// (ADR-0181 §6.4), GET /api/conversations/{id} decides what they read. Of the people, the
// audience (heard every remark) gets the status; the partial_audience (heard a part) does not —
// the publisher names it only for a person's deletion, never for the opening, closing or summary.
// Never guests or bots. Both audiences are stripped before delivery. remarks_changed (a remark was
// hidden or brought back, ADR-0200 §7) goes to all of them: it names no remark.
func (h *Hub) routeConversation(st *wsState, wid, id uuid.UUID, sessions []*Session, e *v1.RoomConversation) {
	rid := parseID(e.GetRoomId())
	room := st.rooms[rid]
	if room == nil {
		return // not a room of the workspace (the archive has no task or DM rooms)
	}
	audience := make(map[uuid.UUID]bool, len(e.GetAudience()))
	for _, u := range e.GetAudience() {
		audience[parseID(u)] = true
	}
	partial := make(map[uuid.UUID]bool, len(e.GetPartialAudience()))
	for _, u := range e.GetPartialAudience() {
		partial[parseID(u)] = true
	}
	event := func(c *v1.Conversation) *encEvent {
		return newScopedEnc(wid, &v1.DispatchEvent{Event: &v1.DispatchEvent_RoomConversation{RoomConversation: &v1.RoomConversation{
			WorkspaceId: e.GetWorkspaceId(), RoomId: e.GetRoomId(), Conversation: c, RemarksChanged: e.GetRemarksChanged(),
		}}})
	}
	var times, bare, blind *encEvent // built on first use
	flags := pbconv.RoomFlags(room)
	for _, s := range sessions {
		if s.bot || st.role(s.user) == perm.RoleGuest {
			continue
		}
		b := st.bits(rid, s.user)
		if !b.Has(perm.ViewRoom) {
			continue
		}
		// MANAGE_RECORDINGS by the one rule of REST (perm.ManagesRecordings).
		switch {
		case b&perm.ViewConversations != 0 || perm.ManagesRecordings(st.members[s.user], flags):
			if times == nil {
				times = event(e.GetConversation())
			}
			s.dispatchEnc(id, times)
		case audience[s.user]:
			if bare == nil {
				c := e.GetConversation()
				bare = event(&v1.Conversation{Id: c.GetId(), WorkspaceId: c.GetWorkspaceId(), RoomId: c.GetRoomId(), Status: c.GetStatus(),
					AudioDeleted: c.GetAudioDeleted(), Deleted: c.GetDeleted()})
			}
			s.dispatchEnc(id, bare)
		case partial[s.user]:
			if blind == nil {
				c := e.GetConversation()
				blind = event(&v1.Conversation{Id: c.GetId(), WorkspaceId: c.GetWorkspaceId(), RoomId: c.GetRoomId(),
					AudioDeleted: c.GetAudioDeleted(), Deleted: c.GetDeleted()})
			}
			s.dispatchEnc(id, blind)
		}
	}
}

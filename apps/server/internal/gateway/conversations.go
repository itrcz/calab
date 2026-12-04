package gateway

import (
	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// routeConversation delivers ROOM_CONVERSATION (ADR-0181 §11) to those who may see the
// conversation: VIEW_CONVERSATIONS or MANAGE_RECORDINGS in its room, and its people (the event's
// audience: whoever was in its voice, a partial participant included — what they read is decided
// by GET /api/conversations/{id}). Never guests or bots. The audience is stripped before
// delivery; the conversation itself carries the times and the status only.
func (h *Hub) routeConversation(st *wsState, wid, id uuid.UUID, sessions []*Session, e *v1.RoomConversation) {
	rid := parseID(e.GetRoomId())
	audience := make(map[uuid.UUID]bool, len(e.GetAudience()))
	for _, u := range e.GetAudience() {
		audience[parseID(u)] = true
	}
	enc := newScopedEnc(wid, &v1.DispatchEvent{Event: &v1.DispatchEvent_RoomConversation{RoomConversation: &v1.RoomConversation{
		WorkspaceId: e.GetWorkspaceId(), RoomId: e.GetRoomId(), Conversation: e.GetConversation(),
	}}})
	for _, s := range sessions {
		if s.bot || st.role(s.user) == perm.RoleGuest {
			continue
		}
		b := st.bits(rid, s.user)
		if !b.Has(perm.ViewRoom) {
			continue
		}
		if b&perm.ViewConversations != 0 || b.Has(perm.ManageRecordings) || audience[s.user] {
			s.dispatchEnc(id, enc)
		}
	}
}

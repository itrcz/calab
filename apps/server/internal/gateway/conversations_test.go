package gateway

import (
	"strings"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// TestRouteConversationRemarksChanged (ADR-0200 §7): remarks_changed reaches the audience of a
// deletion — the bit's holder and MANAGE_RECORDINGS with the times, who heard everything with the
// status, who heard a part with neither —, never a guest, a bot or a member who heard nothing, and
// nobody learns the audiences.
func TestRouteConversationRemarksChanged(t *testing.T) {
	wid, rid := uuid.New(), uuid.New()
	h, auditor := stateTestHub(t, wid)
	join := func() *Session {
		s := testSession()
		s.hub, s.ready, s.conn = h, true, liveConn(t)
		h.register(s, []uuid.UUID{wid})
		return s
	}
	manager, full, part, silent, guest, bot := join(), join(), join(), join(), join(), join()
	bot.bot = true
	st := &wsState{ws: &v1.Workspace{Id: wid.String()}, rooms: map[uuid.UUID]*v1.Room{}, roleDefs: perm.Roles{
		"member":  {ID: "member", Position: perm.PosMember, Permissions: perm.RoleDefaults[perm.RoleMember]},
		"guest":   {ID: "guest", Position: perm.PosGuest, Permissions: perm.RoleDefaults[perm.RoleGuest] | perm.ViewRoom},
		"auditor": {ID: "auditor", Position: 50, Permissions: perm.ViewConversations},
		"manager": {ID: "manager", Position: 51, Permissions: perm.ManageRecordings},
	}}
	st.setMember(auditor.user, perm.RoleMember, []string{"member", "auditor"})
	st.setMember(manager.user, perm.RoleMember, []string{"member", "manager"})
	st.setMember(guest.user, perm.RoleGuest, []string{"guest"})
	for _, s := range []*Session{full, part, silent, bot} {
		st.setMember(s.user, perm.RoleMember, []string{"member"})
	}
	st.setRoom(rid, &v1.Room{Id: rid.String(), WorkspaceId: wid.String(), Type: v1.RoomType_ROOM_TYPE_VOICE})
	h.mu.Lock()
	h.states[wid] = st
	h.mu.Unlock()
	all := map[string]*Session{"auditor": auditor, "manager": manager, "full": full, "part": part, "silent": silent, "guest": guest, "bot": bot}

	// got sends the event and returns what each session received of it.
	got := func(conv *v1.Conversation, remarks bool) map[string]*v1.RoomConversation {
		t.Helper()
		for _, s := range all {
			drain(s)
		}
		ev := &v1.DispatchEvent{Event: &v1.DispatchEvent_RoomConversation{RoomConversation: &v1.RoomConversation{
			WorkspaceId: wid.String(), RoomId: rid.String(), Conversation: conv, RemarksChanged: remarks,
			Audience: []string{full.user.String(), guest.user.String(), bot.user.String()}, PartialAudience: []string{part.user.String()}}}}
		st.mu.Lock()
		h.routeLocked(st, wid, uuid.New(), ev)
		st.mu.Unlock()
		out := map[string]*v1.RoomConversation{}
		for name, s := range all {
			for _, e := range drain(s) {
				out[name] = decode(t, e).GetDispatch().GetRoomConversation()
			}
		}
		return out
	}
	conv := func(deleted bool) *v1.Conversation {
		return &v1.Conversation{Id: uuid.NewString(), WorkspaceId: wid.String(), RoomId: rid.String(), StartedAt: timestamppb.Now(), SpeechMs: 5,
			Status: v1.ConversationStatus_CONVERSATION_STATUS_PROCESSING, Deleted: deleted}
	}
	changed, deleted := got(conv(false), true), got(conv(true), false)
	if len(changed) != 4 || len(deleted) != 4 {
		t.Fatalf("receivers: changed %v deleted %v", changed, deleted)
	}
	for name, e := range changed {
		if deleted[name] == nil || deleted[name].GetRemarksChanged() {
			t.Errorf("%s: not of a deletion's audience, or its event says remarks_changed", name)
		}
		b, err := protojson.Marshal(e)
		if err != nil {
			t.Fatal(err)
		}
		if !e.GetRemarksChanged() || strings.Contains(strings.ToLower(string(b)), "audience") {
			t.Errorf("%s: %s", name, b)
		}
		times := name == "auditor" || name == "manager"
		status := e.GetConversation().GetStatus() != v1.ConversationStatus_CONVERSATION_STATUS_UNSPECIFIED
		if (e.GetConversation().GetStartedAt() != nil) != times || status != (name != "part") {
			t.Errorf("%s: %s", name, b)
		}
	}
}

package gateway

import (
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// CBF-314 R6: SIP_JOURNAL_ENTRY carries the recording's access chain inside the server only.
// Every recipient gets exactly {entry} — has_recording by its own DISK_VIEW on the file, never
// the chain or the «stored» mark — and the event of a stored recording reaches only those who
// may play it: the others get nothing (its arrival alone would tell of the recording).
func TestSipJournalEntryRecordingPerRecipient(t *testing.T) {
	wid := uuid.New()
	h, viewer := stateTestHub(t, wid)
	add := func(bot bool) *Session {
		s := testSession()
		s.hub, s.ready, s.conn, s.bot = h, true, liveConn(t), bot
		h.register(s, []uuid.UUID{wid})
		return s
	}
	journals, party, guest, bot := add(false), add(false), add(false), add(true)
	fileOwner := uuid.New()
	st := &wsState{ws: &v1.Workspace{Id: wid.String()}, rooms: map[uuid.UUID]*v1.Room{}, roleDefs: perm.Roles{
		"member":   {ID: "member", Position: perm.PosMember, Permissions: perm.RoleDefaults[perm.RoleMember]},
		"guest":    {ID: "guest", Position: perm.PosGuest, Permissions: perm.RoleDefaults[perm.RoleGuest]},
		"journals": {ID: "journals", Position: perm.PosMember + 1, Permissions: perm.ViewJournals},
	}}
	st.setMember(viewer.user, perm.RoleMember, []string{"member", "journals"})
	st.setMember(journals.user, perm.RoleMember, []string{"member", "journals"})
	st.setMember(party.user, perm.RoleMember, []string{"member"})
	st.setMember(guest.user, perm.RoleGuest, []string{"guest"})
	st.setMember(bot.user, perm.RoleMember, []string{"member", "journals"})
	h.mu.Lock()
	h.states[wid] = st
	h.mu.Unlock()

	// /phone_recordings (restricted; the viewer, the guest and the bot let in by name) / the file.
	allow := func(u uuid.UUID) *v1.DiskPermissionEntry {
		return &v1.DiskPermissionEntry{TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_USER, TargetId: u.String(), Allow: uint64(perm.DiskView)}
	}
	access := []*v1.DiskAccessLevel{
		{Restricted: true, OwnerId: fileOwner.String(), Overrides: []*v1.DiskPermissionEntry{allow(viewer.user), allow(guest.user), allow(bot.user)}},
		{OwnerId: fileOwner.String()},
	}
	entry := &v1.SipJournalEntry{Call: &v1.SipCall{Id: uuid.NewString()}, Parties: []*v1.SipCallParty{
		{UserId: party.user.String()}, {UserId: guest.user.String()}, {UserId: bot.user.String()}}}
	all := []*Session{viewer, journals, party, guest, bot}
	route := func(ch *v1.SipJournalChange) {
		t.Helper()
		for _, s := range all {
			drain(s)
		}
		st.mu.Lock()
		h.routeLocked(st, wid, uuid.New(), &v1.DispatchEvent{Event: &v1.DispatchEvent_SipJournalEntry{SipJournalEntry: ch}})
		st.mu.Unlock()
	}
	// got: "none", or the flag of the one entry the session received — which must be the bare
	// {entry}, byte for byte what a server without the internal fields would send.
	got := func(s *Session) string {
		t.Helper()
		es := drain(s)
		if len(es) == 0 {
			return "none"
		}
		if len(es) != 1 {
			t.Fatalf("%d events for one change", len(es))
		}
		ch := decode(t, es[0]).GetDispatch().GetSipJournalEntry()
		if ch == nil {
			t.Fatal("not a SIP_JOURNAL_ENTRY")
		}
		want := proto.CloneOf(entry)
		want.HasRecording = ch.GetEntry().GetHasRecording()
		if len(ch.GetRecordingAccess()) != 0 || ch.GetRecordingStored() || len(ch.ProtoReflect().GetUnknown()) != 0 ||
			!proto.Equal(ch, &v1.SipJournalChange{Entry: want}) {
			t.Fatalf("server-internal routing reached a client: %v", ch)
		}
		if want.GetHasRecording() {
			return "rec"
		}
		return "plain"
	}
	check := func(name string, want ...string) {
		t.Helper()
		for i, s := range all {
			if g := got(s); g != want[i] {
				t.Fatalf("%s: session %d got %q, want %q", name, i, g, want[i])
			}
		}
	}

	// An ordinary change of a recorded call: the journal's audience (VIEW_JOURNALS, the parties;
	// never a guest or a bot), the flag only with DISK_VIEW on the file.
	route(&v1.SipJournalChange{Entry: entry, RecordingAccess: access})
	check("change", "rec", "plain", "plain", "none", "none")
	// The recording was stored: only those who may play it hear of it.
	route(&v1.SipJournalChange{Entry: entry, RecordingAccess: access, RecordingStored: true})
	check("stored", "rec", "none", "none", "none", "none")
	// No recording (or its file is in the trash): the same entry for everyone, and no «stored».
	route(&v1.SipJournalChange{Entry: entry})
	check("no recording", "plain", "plain", "plain", "none", "none")
	route(&v1.SipJournalChange{Entry: entry, RecordingStored: true})
	check("stored without a chain", "none", "none", "none", "none", "none")
	// The source entry is never changed by the fan-out (it is shared with the publisher).
	if entry.GetHasRecording() {
		t.Fatal("the fan-out changed the event's entry")
	}
}

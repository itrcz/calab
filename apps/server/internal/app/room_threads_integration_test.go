//go:build integration

package app_test

import (
	"slices"
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// «Треды комнаты» (CBF-337): GET /api/rooms/{id}/threads lists every thread of a room by the
// room's history rules.

func roomThreads(t *testing.T, u *user, room, query string, want int) *v1.ListThreadsResponse {
	t.Helper()
	var r v1.ListThreadsResponse
	u.must(want, "GET", "/api/rooms/"+room+"/threads"+query, nil, &r)
	return &r
}

func rootIDs(l *v1.ListThreadsResponse) []string {
	out := make([]string, len(l.GetItems()))
	for i, it := range l.GetItems() {
		out[i] = it.GetRoot().GetId()
	}
	return out
}

// TestRoomThreadsList: every thread of the room — followed or not — the latest reply first, with
// the root, the last reply, the caller's state and unread count; pages by last_reply_id meet
// without a gap; a deleted root's thread and a message without replies are not listed.
func TestRoomThreadsList(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carol := register(t, invite(t, o, wid))
	room := textRoom(t, o, wid, uniq("rthreads"), false)
	r1 := sendRetry(t, o, room, "first root")
	r2 := sendRetry(t, o, room, "second root")
	r3 := sendRetry(t, o, room, "third root")
	sendRetry(t, o, room, "no replies here")
	gone := sendRetry(t, o, room, "a root deleted later")
	threadReply(t, bob, room, r1.GetId(), "bob in 1", false)
	threadReply(t, carol, room, r2.GetId(), "carol in 2", false)
	threadReply(t, bob, room, gone.GetId(), "bob in gone", false)
	b3 := threadReply(t, bob, room, r3.GetId(), "bob in 3", false)
	last1 := threadReply(t, o, room, r1.GetId(), "owner in 1", false)
	o.must(204, "DELETE", "/api/messages/"+gone.GetId(), nil, nil)

	// carol follows only the thread she answered; she still sees all three, newest activity first.
	l := roomThreads(t, carol, room, "", 200)
	if got, want := rootIDs(l), []string{r1.GetId(), r3.GetId(), r2.GetId()}; !slices.Equal(got, want) || l.GetHasMore() {
		t.Fatalf("carol's room threads: %v (more %v), want %v", got, l.GetHasMore(), want)
	}
	first := l.GetItems()[0]
	if first.GetRoot().GetContent() != "first root" || first.GetLastReply().GetId() != last1.GetId() ||
		first.GetRoot().GetThread().GetReplyCount() != 2 || first.GetRoot().GetThread().GetSubscribed() {
		t.Fatalf("an item carol does not follow: %v", first)
	}
	if st := first.GetState(); st.GetRoomId() != room || st.GetRootId() != r1.GetId() || st.GetSubscribed() || st.GetUnread() || first.GetUnreadCount() != 0 {
		t.Fatalf("the state of a thread carol does not follow: %v", st)
	}
	if it := l.GetItems()[2]; !it.GetState().GetSubscribed() || !it.GetRoot().GetThread().GetSubscribed() {
		t.Fatalf("the thread carol answered: %v", it)
	}
	for _, it := range l.GetItems() {
		if strings.Contains(it.GetRoot().GetContent(), "deleted") || it.GetRoot().GetDeleted() {
			t.Fatalf("a deleted root's thread is listed: %v", it)
		}
	}
	// The root's author follows all of them; bob's reply in 3 is unread for him, 1 is read (his own reply last).
	ol := roomThreads(t, o, room, "", 200)
	for _, it := range ol.GetItems() {
		switch it.GetRoot().GetId() {
		case r3.GetId():
			if !it.GetState().GetUnread() || it.GetUnreadCount() != 1 || it.GetLastReply().GetId() != b3.GetId() {
				t.Fatalf("owner's unread thread: %v", it)
			}
		case r1.GetId():
			if it.GetState().GetUnread() || it.GetUnreadCount() != 0 {
				t.Fatalf("owner's read thread: %v", it)
			}
		}
	}

	// Pages: limit 2, then before = the last item's last reply.
	p1 := roomThreads(t, carol, room, "?limit=2", 200)
	if got := rootIDs(p1); !slices.Equal(got, []string{r1.GetId(), r3.GetId()}) || !p1.GetHasMore() {
		t.Fatalf("page 1: %v more %v", got, p1.GetHasMore())
	}
	p2 := roomThreads(t, carol, room, "?limit=2&before="+p1.GetItems()[1].GetRoot().GetThread().GetLastReplyId(), 200)
	if got := rootIDs(p2); !slices.Equal(got, []string{r2.GetId()}) || p2.GetHasMore() {
		t.Fatalf("page 2: %v more %v", got, p2.GetHasMore())
	}
	for _, q := range []string{"?limit=0", "?limit=51", "?limit=x", "?before=nope"} {
		roomThreads(t, carol, room, q, 400)
	}
	// A room without threads: an empty list.
	empty := textRoom(t, o, wid, uniq("quiet"), false)
	if l := roomThreads(t, carol, empty, "", 200); len(l.GetItems()) != 0 || l.GetHasMore() {
		t.Fatalf("a room without threads: %v", l)
	}
}

// TestRoomThreadsRights: the right is the history's — VIEW_ROOM through the permission resolver:
// a non-member (of another workspace), a guest without the room and members of the workspace who
// are not in a private room get 404; a guest with view only (no SEND_MESSAGES) reads the list. In a
// DM the caller who cleared the chat does not see threads whose root is before the mark; the peer
// does, and an outsider gets 404.
func TestRoomThreadsRights(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	gus := register(t, invite(t, o, wid))
	guest := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+gus.id, &v1.UpdateMemberRequest{Role: &guest}, nil)
	other := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	stranger := register(t, invite(t, o, other.GetId()))

	room := textRoom(t, o, wid, uniq("rights"), false)
	root := sendRetry(t, o, room, "root")
	threadReply(t, bob, room, root.GetId(), "reply", false)

	roomThreads(t, stranger, room, "", 404)
	roomThreads(t, gus, room, "", 404)
	o.must(200, "PUT", "/api/rooms/"+room+"/permissions", &v1.SetRoomPermissionsRequest{Overrides: []*v1.RoomPermissionOverride{
		{TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_ROLE, TargetId: "guest", Allow: uint64(perm.ViewRoom)},
	}}, nil)
	if l := roomThreads(t, gus, room, "", 200); !slices.Equal(rootIDs(l), []string{root.GetId()}) {
		t.Fatalf("a read-only guest's room threads: %v", l)
	}

	// A private room: bob is not in it, the owner who created it is (ADR-0078: no bypass otherwise).
	private := textRoom(t, o, wid, uniq("secret"), true)
	proot := sendRetry(t, o, private, "private root")
	threadReply(t, o, private, proot.GetId(), "private reply", false)
	if l := roomThreads(t, o, private, "", 200); !slices.Equal(rootIDs(l), []string{proot.GetId()}) {
		t.Fatalf("the private room's threads for its member: %v", l)
	}
	for _, u := range []*user{bob, gus, stranger} {
		roomThreads(t, u, private, "", 404)
	}

	// A DM: the owner clears it — threads under roots before the mark are gone for him only.
	dm := openDM(t, o, bob.id, 201).GetRoom().GetId()
	droot := sendRetry(t, o, dm, "dm root")
	threadReply(t, bob, dm, droot.GetId(), "dm reply", false)
	if l := roomThreads(t, o, dm, "", 200); !slices.Equal(rootIDs(l), []string{droot.GetId()}) {
		t.Fatalf("the DM's threads: %v", l)
	}
	o.must(200, "PATCH", "/api/dms/"+dm+"/state", &v1.UpdateDmStateRequest{Cleared: true}, nil)
	if l := roomThreads(t, o, dm, "", 200); len(l.GetItems()) != 0 {
		t.Fatalf("threads before the cleared mark: %v", l)
	}
	if l := roomThreads(t, bob, dm, "", 200); !slices.Equal(rootIDs(l), []string{droot.GetId()}) {
		t.Fatalf("the peer's DM threads after the other cleared it: %v", l)
	}
	roomThreads(t, stranger, dm, "", 404)
}

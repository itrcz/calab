//go:build integration

package app_test

import (
	"net/url"
	"slices"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// Search and the inbox over thread replies (ADR-0192 §6, CBF-258 S5): with threads=1 a reply
// outside the feed is found by the room's rights in all four routes — the room's ?q=, the
// workspace search, GET /api/search (messages and files) and GET /api/me/mentions — and carries
// its root; without threads=1 nothing outside the feed is returned.

// threadHits is what one user finds for word with threads=1 (or without, threads false) in each
// route: message ids per route; room "" skips the room route, wid "" the workspace route.
type threadHits struct {
	room, workspace, unified, files, inbox []string
	// roots: the root each found message opens in — thread_root_id of a reply outside the feed,
	// "" for a feed message (a broadcast reply too); all routes agree or the test fails.
	roots map[string]string
}

func findThreads(t *testing.T, u *user, room, wid, scope, word string, threads bool) threadHits {
	t.Helper()
	q := ""
	if threads {
		q = "&threads=1"
	}
	h := threadHits{roots: map[string]string{}}
	msgRoot := func(m *v1.Message) string {
		if m.GetThreadBroadcast() {
			return ""
		}
		return m.GetThreadRootId()
	}
	root := func(id, r string) {
		if old, ok := h.roots[id]; ok && old != r {
			t.Fatalf("%s: thread_root_id %q in one route, %q in another", id, old, r)
		}
		h.roots[id] = r
	}
	var ms v1.ListMessagesResponse
	if room != "" {
		if st := u.do("GET", "/api/rooms/"+room+"/messages?q="+url.QueryEscape(word)+q, nil, &ms); st == 200 {
			for _, m := range ms.GetMessages() {
				h.room = append(h.room, m.GetId())
				root(m.GetId(), msgRoot(m))
			}
		} else if st != 404 {
			t.Fatalf("room search as %s: %d", u.id, st)
		}
	}
	if wid != "" {
		ms.Reset()
		if st := u.do("GET", "/api/workspaces/"+wid+"/messages/search?q="+url.QueryEscape(word)+q, nil, &ms); st == 200 {
			for _, m := range ms.GetMessages() {
				h.workspace = append(h.workspace, m.GetId())
				root(m.GetId(), msgRoot(m))
			}
		} else if st != 404 {
			t.Fatalf("workspace search as %s: %d", u.id, st)
		}
	}
	var sr v1.SearchResponse
	u.must(200, "GET", "/api/search?q="+url.QueryEscape(word)+"&scope="+scope+q, nil, &sr)
	for _, sec := range sr.GetSections() {
		for _, it := range sec.GetItems() {
			switch sec.GetType() {
			case v1.SearchType_SEARCH_TYPE_MESSAGES:
				h.unified = append(h.unified, it.GetMessage().GetMessageId())
				root(it.GetMessage().GetMessageId(), it.GetMessage().GetThreadRootId())
			case v1.SearchType_SEARCH_TYPE_FILES:
				h.files = append(h.files, it.GetFile().GetMessageId())
				root(it.GetFile().GetMessageId(), it.GetFile().GetThreadRootId())
			}
		}
	}
	ms.Reset()
	u.must(200, "GET", "/api/me/mentions?limit=100"+q, nil, &ms)
	for _, m := range ms.GetMessages() {
		h.inbox = append(h.inbox, m.GetId())
		root(m.GetId(), msgRoot(m))
	}
	return h
}

// none fails when id is in any route of h.
func (h threadHits) none(t *testing.T, who, id string) {
	t.Helper()
	for name, l := range map[string][]string{"room": h.room, "workspace": h.workspace, "unified": h.unified, "files": h.files, "inbox": h.inbox} {
		if slices.Contains(l, id) {
			t.Errorf("%s: %s found %s in %s", who, who, id, name)
		}
	}
}

// TestThreadSearch: a reply outside the feed is found with threads=1 in the four routes and its
// attachment in the files section, each hit naming the root; a broadcast reply is a feed message
// (no root); without threads=1 neither is a thread hit. A deleted reply is gone; the replies of a
// thread whose root was deleted are found while the thread lives (it opens with the placeholder);
// a deleted room takes its threads along.
func TestThreadSearch(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	room := textRoom(t, o, wid, uniq("tsearch"), false)
	root := sendRetry(t, o, room, "the root")
	st, file, _ := upload(t, o, "/api/workspaces/"+wid+"/files", "zephyrfile.txt", []byte("hello"))
	if st != 201 {
		t.Fatalf("upload: %d", st)
	}
	var cr v1.CreateMessageResponse
	if st, reason := postMessage(t, o, room, &v1.CreateMessageRequest{
		Content: "zephyrword in a thread <@" + bob.id + ">", ThreadRootId: root.GetId(), AttachmentIds: []string{file.GetId()},
	}, &cr); st != 201 {
		t.Fatalf("reply: %d %s", st, reason)
	}
	r := cr.GetMessage()
	bc := threadReply(t, o, room, root.GetId(), "zephyrword also to the room <@"+bob.id+">", true)

	off := findThreads(t, bob, room, wid, wid, "zephyrword", false)
	off.none(t, "bob without threads=1", r.GetId())
	if !slices.Contains(off.unified, bc.GetId()) || off.roots[bc.GetId()] != "" {
		t.Fatalf("broadcast reply without threads=1: %v", off)
	}
	if fs := findThreads(t, bob, "", "", wid, "zephyrfile", false); len(fs.files) != 0 {
		t.Fatalf("a reply's file without threads=1: %v", fs.files)
	}

	on := findThreads(t, bob, room, wid, wid, "zephyrword", true)
	for name, l := range map[string][]string{"room": on.room, "workspace": on.workspace, "unified": on.unified, "inbox": on.inbox} {
		if !slices.Contains(l, r.GetId()) || !slices.Contains(l, bc.GetId()) {
			t.Errorf("%s with threads=1: %v, want the reply %s and the broadcast %s", name, l, r.GetId(), bc.GetId())
		}
	}
	if on.roots[bc.GetId()] != "" {
		t.Errorf("the broadcast hit names a root in the unified search: %q", on.roots[bc.GetId()])
	}
	if on.roots[r.GetId()] != root.GetId() {
		t.Errorf("the reply's root: %q, want %s", on.roots[r.GetId()], root.GetId())
	}
	if fs := findThreads(t, bob, "", "", wid, "zephyrfile", true); !slices.Equal(fs.files, []string{r.GetId()}) || fs.roots[r.GetId()] != root.GetId() {
		t.Fatalf("a reply's file with threads=1: %v %v", fs.files, fs.roots)
	}

	// The root deleted: the thread lives (placeholder), its replies are still found.
	o.must(204, "DELETE", "/api/messages/"+root.GetId(), nil, nil)
	if h := findThreads(t, bob, room, wid, wid, "zephyrword", true); !slices.Contains(h.unified, r.GetId()) || !slices.Contains(h.room, r.GetId()) {
		t.Fatalf("a reply under a deleted root with its thread alive: %v", h)
	}
	// The reply deleted: gone everywhere.
	o.must(204, "DELETE", "/api/messages/"+r.GetId(), nil, nil)
	findThreads(t, bob, room, wid, wid, "zephyrword", true).none(t, "bob", r.GetId())
	if fs := findThreads(t, bob, "", "", wid, "zephyrfile", true); len(fs.files) != 0 {
		t.Fatalf("a deleted reply's file: %v", fs.files)
	}

	// A deleted room: its threads go with it.
	room2 := textRoom(t, o, wid, uniq("tsearch2"), false)
	root2 := sendRetry(t, o, room2, "another root")
	r2 := threadReply(t, o, room2, root2.GetId(), "quillword <@"+bob.id+">", false)
	if h := findThreads(t, bob, room2, wid, wid, "quillword", true); !slices.Contains(h.unified, r2.GetId()) {
		t.Fatalf("before the room is deleted: %v", h)
	}
	o.must(204, "DELETE", "/api/rooms/"+room2, nil, nil)
	findThreads(t, bob, room2, wid, wid, "quillword", true).none(t, "bob", r2.GetId())

	// THREADS_ENABLED off: threads=1 is ignored.
	r3 := threadReply(t, o, room, sendRetry(t, o, room, "third root").GetId(), "flagword <@"+bob.id+">", false)
	testApp.Threads.Store(false)
	h := findThreads(t, bob, room, wid, wid, "flagword", true)
	testApp.Threads.Store(true)
	h.none(t, "bob with threads off", r3.GetId())
}

// TestThreadSearchPrivacy: in a private room the owner and an admin who are not invited find a
// reply (and its mention of them) in none of the four routes, with threads=1; an invited member
// does. A DM's reply is found by its two people only; «Удалить чат» hides the replies of a thread
// rooted before the mark — older ones and ones written after it alike.
func TestThreadSearchPrivacy(t *testing.T) {
	o := owner(t)
	ws := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	wid := ws.GetId()
	code := invite(t, o, wid)
	creator, admin, invited, plain := register(t, code), register(t, code), register(t, code), register(t, code)
	adminR := v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+admin.id, &v1.UpdateMemberRequest{Role: &adminR}, nil)
	member := builtinRole(t, o, wid, v1.WorkspaceRole_WORKSPACE_ROLE_MEMBER)
	if st, _ := setMemberRoles(o, wid, creator.id, member.GetId(), newRole(t, o, wid, "rooms", perm.ManageRoom).GetId()); st != 200 {
		t.Fatalf("creator role: %d", st)
	}
	var cr v1.CreateRoomResponse
	creator.must(201, "POST", "/api/workspaces/"+wid+"/rooms", &v1.CreateRoomRequest{
		Type: v1.RoomType_ROOM_TYPE_TEXT, Name: "secret", IsPrivate: true, MemberIds: []string{invited.id},
	}, &cr)
	room := cr.GetRoom().GetId()
	root := sendRetry(t, creator, room, "private root")
	st, file, _ := upload(t, creator, "/api/workspaces/"+wid+"/files", "secretfile.txt", []byte("x"))
	if st != 201 {
		t.Fatalf("upload: %d", st)
	}
	var mr v1.CreateMessageResponse
	if st, reason := postMessage(t, creator, room, &v1.CreateMessageRequest{
		Content:      "secretword <@" + o.id + "> <@" + admin.id + "> <@" + invited.id + "> <@" + plain.id + ">",
		ThreadRootId: root.GetId(), AttachmentIds: []string{file.GetId()},
	}, &mr); st != 201 {
		t.Fatalf("reply: %d %s", st, reason)
	}
	r := mr.GetMessage()
	for _, u := range []*user{o, admin, plain} {
		for _, scope := range []string{wid, "all"} {
			findThreads(t, u, room, wid, scope, "secretword", true).none(t, u.id, r.GetId())
			findThreads(t, u, "", "", scope, "secretfile", true).none(t, u.id, r.GetId())
		}
	}
	in := findThreads(t, invited, room, wid, "all", "secretword", true)
	for name, l := range map[string][]string{"room": in.room, "workspace": in.workspace, "unified": in.unified, "inbox": in.inbox} {
		if !slices.Contains(l, r.GetId()) {
			t.Errorf("invited, %s: %v", name, l)
		}
	}
	if fs := findThreads(t, invited, "", "", "all", "secretfile", true); !slices.Contains(fs.files, r.GetId()) {
		t.Errorf("invited, files: %v", fs.files)
	}

	// A DM: its two people only.
	dm := openDM(t, creator, invited.id, 201).GetRoom().GetId()
	droot := sendRetry(t, creator, dm, "dm root")
	old := threadReply(t, invited, dm, droot.GetId(), "dmword before", false)
	for _, u := range []*user{o, admin, plain} {
		findThreads(t, u, dm, "", "all", "dmword", true).none(t, u.id, old.GetId())
	}
	for _, u := range []*user{creator, invited} {
		if h := findThreads(t, u, dm, "", "all", "dmword", true); !slices.Contains(h.room, old.GetId()) || !slices.Contains(h.unified, old.GetId()) || h.roots[old.GetId()] != droot.GetId() {
			t.Errorf("%s in the DM: %v", u.id, h)
		}
	}
	// «Удалить чат» by invited, then creator replies again in the same (older) thread. The server
	// forces that reply into the DM feed (ADR-0192, S6 addendum), so invited finds it as an ordinary
	// message newer than the mark and still does not find the old reply; creator finds both.
	invited.must(200, "PATCH", "/api/dms/"+dm+"/state", &v1.UpdateDmStateRequest{Cleared: true}, nil)
	var nr v1.CreateMessageResponse
	if st, reason := postMessage(t, creator, dm, &v1.CreateMessageRequest{Content: "dmword after", ThreadRootId: droot.GetId()}, &nr); st != 201 {
		t.Fatalf("reply after the peer cleared: %d %s", st, reason)
	}
	newer := nr.GetMessage()
	if !newer.GetThreadBroadcast() {
		t.Fatalf("a reply into a thread older than the peer's mark must be forced into the feed: %v", newer)
	}
	h := findThreads(t, invited, dm, "", "all", "dmword", true)
	h.none(t, "invited after clearing", old.GetId())
	if !slices.Contains(h.room, newer.GetId()) || !slices.Contains(h.unified, newer.GetId()) {
		t.Errorf("invited after clearing, the forced feed reply: %v", h)
	}
	if h := findThreads(t, creator, dm, "", "all", "dmword", true); !slices.Contains(h.unified, old.GetId()) || !slices.Contains(h.unified, newer.GetId()) || !slices.Contains(h.room, newer.GetId()) {
		t.Errorf("creator after the peer cleared: %v", h)
	}
	// A thread started after the mark is found by invited.
	root2 := sendRetry(t, creator, dm, "dm root after")
	fresh := threadReply(t, creator, dm, root2.GetId(), "dmword fresh", false)
	if h := findThreads(t, invited, dm, "", "all", "dmword", true); !slices.Contains(h.room, fresh.GetId()) || !slices.Contains(h.unified, fresh.GetId()) {
		t.Errorf("invited, a thread after the mark: %v", h)
	}
}

// TestThreadSearchLostAccess (the S5 review): the rights are the room's at the moment of the
// search. The author filter of the workspace search follows threads=1 like the plain one; a
// deleted root gives away neither its text nor its file while its thread is still found; a member
// removed from the workspace and a stranger find nothing in any route.
func TestThreadSearchLostAccess(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	stranger := register(t, invite(t, o, createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId())) // another workspace's member
	room := textRoom(t, o, wid, uniq("tlost"), false)
	st, file, _ := upload(t, o, "/api/workspaces/"+wid+"/files", "galleonfile.txt", []byte("x"))
	if st != 201 {
		t.Fatalf("upload: %d", st)
	}
	var cr v1.CreateMessageResponse
	if st, reason := postMessage(t, o, room, &v1.CreateMessageRequest{Content: "galleonroot", AttachmentIds: []string{file.GetId()}}, &cr); st != 201 {
		t.Fatalf("root: %d %s", st, reason)
	}
	root := cr.GetMessage()
	r := threadReply(t, o, room, root.GetId(), "galleonword <@"+bob.id+">", false)

	byAuthor := func(u *user, threads string) []string {
		var ms v1.ListMessagesResponse
		u.must(200, "GET", "/api/workspaces/"+wid+"/messages/search?q=galleonword&author_id="+o.id+threads, nil, &ms)
		var ids []string
		for _, m := range ms.GetMessages() {
			ids = append(ids, m.GetId())
		}
		return ids
	}
	if got := byAuthor(bob, ""); len(got) != 0 {
		t.Fatalf("the author filter without threads=1: %v", got)
	}
	if got := byAuthor(bob, "&threads=1"); !slices.Equal(got, []string{r.GetId()}) {
		t.Fatalf("the author filter with threads=1: %v", got)
	}

	// The root deleted: its text and its file are not found, the reply is.
	o.must(204, "DELETE", "/api/messages/"+root.GetId(), nil, nil)
	findThreads(t, bob, room, wid, "all", "galleonroot", true).none(t, "bob, a deleted root", root.GetId())
	if fs := findThreads(t, bob, "", "", "all", "galleonfile", true); len(fs.files) != 0 {
		t.Fatalf("a deleted root's file: %v", fs.files)
	}
	if h := findThreads(t, bob, room, wid, "all", "galleonword", true); !slices.Contains(h.unified, r.GetId()) || !slices.Contains(h.inbox, r.GetId()) {
		t.Fatalf("the reply under the deleted root: %v", h)
	}

	findThreads(t, stranger, room, wid, "all", "galleonword", true).none(t, "a stranger", r.GetId())
	o.must(204, "DELETE", "/api/workspaces/"+wid+"/members/"+bob.id, nil, nil)
	findThreads(t, bob, room, wid, "all", "galleonword", true).none(t, "bob, removed", r.GetId())
}

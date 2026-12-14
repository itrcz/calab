//go:build integration

package app_test

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/app"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/events"
	"github.com/calaba/calaba/server/internal/push"
)

// Thread subscriptions, read state, notifications and push (ADR-0192 §2, §5), stage S2 of CBF-258.

// sub is a user's subscription row of a thread; ok false = none.
type sub struct {
	ok, subscribed, unread, mentioned bool
	lastRead                          string
}

func subOf(t *testing.T, userID, root string) sub {
	t.Helper()
	var s sub
	var last *string
	err := testDB.Pool.QueryRow(context.Background(), `SELECT subscribed, unread, mentioned, last_read_id::text FROM thread_subscriptions WHERE user_id = $1 AND root_id = $2`, userID, root).
		Scan(&s.subscribed, &s.unread, &s.mentioned, &last)
	if err != nil {
		if strings.Contains(err.Error(), "no rows") {
			return sub{}
		}
		t.Fatal(err)
	}
	s.ok = true
	if last != nil {
		s.lastRead = *last
	}
	return s
}

func myThreads(t *testing.T, u *user, query string) *v1.ListThreadsResponse {
	t.Helper()
	var r v1.ListThreadsResponse
	u.must(200, "GET", "/api/me/threads"+query, nil, &r)
	return &r
}

func stateIn(states []*v1.ThreadState, root string) *v1.ThreadState {
	for _, s := range states {
		if s.GetRootId() == root {
			return s
		}
	}
	return nil
}

func setSubscription(t *testing.T, u *user, room, root string, on bool) *v1.ThreadState {
	t.Helper()
	var st v1.ThreadState
	u.must(200, "PUT", "/api/rooms/"+room+"/threads/"+root+"/subscription", &v1.UpdateThreadSubscriptionRequest{Subscribed: on}, &st)
	return &st
}

func readThread(t *testing.T, u *user, room, root, reply string, want int) {
	t.Helper()
	u.must(want, "PUT", "/api/rooms/"+room+"/threads/"+root+"/read", &v1.UpdateThreadReadRequest{ReplyId: reply}, nil)
}

func roomUnread(ready *v1.Ready, room string) uint32 {
	for _, rs := range ready.GetReadStates() {
		if rs.GetRoomId() == room {
			return rs.GetUnreadCount()
		}
	}
	return 0
}

// TestThreadFollowersUnread: after a reply the follower (the root's author) has the thread unread
// — in READY, in GET /api/me/threads with its unread count, in GetThreadResponse.state and
// ThreadSummary.subscribed — and gets THREAD_MESSAGE_CREATE as an addressee without the thread
// open; a member who does not follow has none of it; the room stays read for both. The read
// marker moves forward only, clears unread and tells the reader's other sessions; deleting the
// only unread reply clears unread too.
func TestThreadFollowersUnread(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carol, dave := register(t, invite(t, o, wid)), register(t, invite(t, o, wid))
	room := textRoom(t, o, wid, uniq("subs"), false)
	root := sendRetry(t, carol, room, "carol's root")
	for _, u := range []*user{carol, dave} {
		u.must(204, "PUT", "/api/rooms/"+room+"/read", &v1.UpdateReadStateRequest{MessageId: root.GetId()}, nil)
	}
	cg, cg2, dg := dialGW(t), dialGW(t), dialGW(t)
	cg.identifyTab(carol.token, "s1")
	cg2.identifyTab(carol.token, "s2")
	dg.identifyTab(dave.token, "s3")

	r1 := threadReply(t, bob, room, root.GetId(), "first", false)
	if e := cg.wait("THREAD_MESSAGE_CREATE to the root's author", func(e *v1.DispatchEvent) bool {
		return e.GetThreadMessageCreate().GetMessage().GetId() == r1.GetId()
	}).GetThreadMessageCreate(); !e.GetSubscribed() || len(e.GetNotifyUserIds()) != 0 {
		t.Fatalf("follower's event: %v", e)
	}
	dg.quiet("a reply to a member who does not follow", 400*time.Millisecond, func(e *v1.DispatchEvent) bool { return aboutMessage(e, r1.GetId()) })

	if s := subOf(t, bob.id, root.GetId()); !s.subscribed || s.unread || s.lastRead != r1.GetId() {
		t.Fatalf("the author's subscription: %+v", s)
	}
	if s := subOf(t, carol.id, root.GetId()); !s.subscribed || !s.unread || s.mentioned || s.lastRead != "" {
		t.Fatalf("the root author's subscription: %+v", s)
	}
	if s := subOf(t, dave.id, root.GetId()); s.ok {
		t.Fatalf("a member who does not follow has a row: %+v", s)
	}
	// READY: the follower's unread thread; the room read for both.
	cready := dialGW(t).identifyTab(carol.token, "s4")
	if st := stateIn(cready.GetThreadStates(), root.GetId()); st == nil || !st.GetUnread() || !st.GetSubscribed() || st.GetRoomId() != room || cready.GetThreadStatesTruncated() {
		t.Fatalf("READY thread state: %v", cready.GetThreadStates())
	}
	dready := dialGW(t).identifyTab(dave.token, "s5")
	if len(dready.GetThreadStates()) != 0 {
		t.Fatalf("READY thread states of a member who does not follow: %v", dready.GetThreadStates())
	}
	if n, m := roomUnread(cready, room), roomUnread(dready, room); n != 0 || m != 0 {
		t.Fatalf("the room is unread: %d %d", n, m)
	}
	// «Треды» and the REST views.
	list := myThreads(t, carol, "?workspace_id="+wid)
	if len(list.GetItems()) != 1 || list.GetHasMore() {
		t.Fatalf("carol's threads: %v", list)
	}
	it := list.GetItems()[0]
	if it.GetRoot().GetId() != root.GetId() || !it.GetRoot().GetThread().GetSubscribed() || it.GetLastReply().GetId() != r1.GetId() ||
		it.GetUnreadCount() != 1 || !it.GetState().GetUnread() {
		t.Fatalf("carol's thread item: %v", it)
	}
	if l := myThreads(t, dave, "?workspace_id="+wid); len(l.GetItems()) != 0 {
		t.Fatalf("dave's threads: %v", l)
	}
	if l := myThreads(t, bob, "?workspace_id="+wid); len(l.GetItems()) != 1 || l.GetItems()[0].GetUnreadCount() != 0 || l.GetItems()[0].GetState().GetUnread() {
		t.Fatalf("bob's threads: %v", l)
	}
	if m := messageByID(feed(t, carol, room, ""), root.GetId()); !m.GetThread().GetSubscribed() {
		t.Fatalf("carol's root: %v", m.GetThread())
	}
	if m := messageByID(feed(t, dave, room, ""), root.GetId()); m.GetThread() == nil || m.GetThread().GetSubscribed() {
		t.Fatalf("dave's root: %v", m.GetThread())
	}
	if st := getThread(t, carol, room, root.GetId(), "", 200).GetState(); !st.GetSubscribed() || !st.GetUnread() || st.GetLastReadReplyId() != "" {
		t.Fatalf("carol's thread state: %v", st)
	}
	if st := getThread(t, dave, room, root.GetId(), "", 200).GetState(); st.GetSubscribed() || st.GetUnread() || st.GetRootId() != root.GetId() {
		t.Fatalf("dave's thread state: %v", st)
	}

	// The read marker: forward only, unread cleared, the reader's other session told.
	r2 := threadReply(t, bob, room, root.GetId(), "second", false)
	readThread(t, carol, room, root.GetId(), r1.GetId(), 204)
	if s := subOf(t, carol.id, root.GetId()); !s.unread || s.lastRead != r1.GetId() {
		t.Fatalf("read up to r1 of r2: %+v", s)
	}
	readThread(t, carol, room, root.GetId(), r2.GetId(), 204)
	if e := cg2.wait("THREAD_STATE_UPDATE", func(e *v1.DispatchEvent) bool {
		return e.GetThreadStateUpdate().GetState().GetLastReadReplyId() == r2.GetId()
	}).GetThreadStateUpdate().GetState(); e.GetUnread() || e.GetRootId() != root.GetId() || e.GetRoomId() != room {
		t.Fatalf("THREAD_STATE_UPDATE: %v", e)
	}
	readThread(t, carol, room, root.GetId(), r1.GetId(), 204) // back: no change
	if s := subOf(t, carol.id, root.GetId()); s.unread || s.lastRead != r2.GetId() {
		t.Fatalf("the marker moved back: %+v", s)
	}
	readThread(t, dave, room, root.GetId(), r2.GetId(), 204) // not followed: a no-op
	if s := subOf(t, dave.id, root.GetId()); s.ok {
		t.Fatalf("reading made a row: %+v", s)
	}
	readThread(t, carol, room, root.GetId(), root.GetId(), 422) // the root is no reply
	// Deleting the only unread reply clears unread (and says so).
	r3 := threadReply(t, bob, room, root.GetId(), "third", false)
	if s := subOf(t, carol.id, root.GetId()); !s.unread {
		t.Fatalf("r3 not unread: %+v", s)
	}
	bob.must(204, "DELETE", "/api/messages/"+r3.GetId(), nil, nil)
	if s := subOf(t, carol.id, root.GetId()); s.unread || s.lastRead != r2.GetId() {
		t.Fatalf("after deleting the only unread reply: %+v", s)
	}
	cg2.wait("THREAD_STATE_UPDATE after the deletion", func(e *v1.DispatchEvent) bool {
		st := e.GetThreadStateUpdate().GetState()
		return st.GetRootId() == root.GetId() && !st.GetUnread() && st.GetLastReadReplyId() == r2.GetId()
	})
}

// TestThreadSubscriptionRules: who follows a thread automatically, the manual switch, mentions.
func TestThreadSubscriptionRules(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carol, dave := register(t, invite(t, o, wid)), register(t, invite(t, o, wid))
	room := textRoom(t, o, wid, uniq("rules"), false)
	root := sendRetry(t, carol, room, "root")
	dg := dialGW(t)
	dg.identifyTab(dave.token, "r1")

	// Mentioned: follows, unread with mentioned; the notification is an addressed event.
	r1 := threadReply(t, bob, room, root.GetId(), "hey <@"+dave.id+">", false)
	if s := subOf(t, dave.id, root.GetId()); !s.subscribed || !s.unread || !s.mentioned {
		t.Fatalf("the mentioned: %+v", s)
	}
	dg.wait("THREAD_MESSAGE_CREATE to the mentioned", func(e *v1.DispatchEvent) bool {
		return e.GetThreadMessageCreate().GetMessage().GetId() == r1.GetId() && e.GetThreadMessageCreate().GetSubscribed()
	})
	// Switched off by hand: unread and mentioned drop; a reply of someone else and a mention do not
	// switch it on again, the mention still notifies; the user's own reply does.
	if st := setSubscription(t, dave, room, root.GetId(), false); st.GetSubscribed() || st.GetUnread() || st.GetMentioned() {
		t.Fatalf("switched off: %v", st)
	}
	threadReply(t, bob, room, root.GetId(), "no mention", false)
	r3 := threadReply(t, carol, room, root.GetId(), "again <@"+dave.id+">", false)
	if s := subOf(t, dave.id, root.GetId()); s.subscribed || s.unread || s.mentioned {
		t.Fatalf("switched on by others: %+v", s)
	}
	dg.wait("a mention of someone who switched off", func(e *v1.DispatchEvent) bool {
		return e.GetThreadMessageCreate().GetMessage().GetId() == r3.GetId() && e.GetThreadMessageCreate().GetSubscribed()
	})
	if l := myThreads(t, dave, "?workspace_id="+wid); len(l.GetItems()) != 0 {
		t.Fatalf("an unfollowed thread in «Треды»: %v", l)
	}
	r4 := threadReply(t, dave, room, root.GetId(), "my own", false)
	if s := subOf(t, dave.id, root.GetId()); !s.subscribed || s.unread || s.lastRead != r4.GetId() {
		t.Fatalf("own reply: %+v", s)
	}
	// Switching on by hand catches the marker up: nothing of the time «off» is unread.
	setSubscription(t, carol, room, root.GetId(), false)
	threadReply(t, bob, room, root.GetId(), "while carol is off", false)
	if st := setSubscription(t, carol, room, root.GetId(), true); !st.GetSubscribed() || st.GetUnread() {
		t.Fatalf("switched on: %v", st)
	}
	// A subscription needs a thread: 404 on a message without replies.
	plain := sendRetry(t, carol, room, "no thread")
	if st := carol.do("PUT", "/api/rooms/"+room+"/threads/"+plain.GetId()+"/subscription", &v1.UpdateThreadSubscriptionRequest{Subscribed: true}, nil); st != 404 {
		t.Fatalf("subscription without a thread: %d", st)
	}

	// @everyone (and a role) in a reply outside the feed: no rows, nobody follows; with «also to
	// the room» it is a room mention.
	root2 := sendRetry(t, o, room, "root 2")
	e1 := threadReply(t, o, room, root2.GetId(), "@everyone look", false)
	var everyone, mentions int
	if err := testDB.Pool.QueryRow(context.Background(), `SELECT (SELECT count(*) FROM message_everyone_mentions WHERE message_id = $1), (SELECT count(*) FROM message_mentions WHERE message_id = $1)`, e1.GetId()).Scan(&everyone, &mentions); err != nil || everyone != 0 || mentions != 0 {
		t.Fatalf("@everyone in a reply outside the feed: %d everyone, %d mentions (%v)", everyone, mentions, err)
	}
	for _, u := range []*user{bob, carol, dave} {
		if s := subOf(t, u.id, root2.GetId()); s.ok {
			t.Fatalf("@everyone subscribed %s: %+v", u.id, s)
		}
	}
	e2 := threadReply(t, o, room, root2.GetId(), "@everyone look here too", true)
	if err := testDB.Pool.QueryRow(context.Background(), `SELECT count(*) FROM message_everyone_mentions WHERE message_id = $1`, e2.GetId()).Scan(&everyone); err != nil || everyone != 1 {
		t.Fatalf("@everyone in a broadcast reply: %d (%v)", everyone, err)
	}
	if s := subOf(t, bob.id, root2.GetId()); s.ok {
		t.Fatalf("a broadcast @everyone subscribed: %+v", s)
	}

	// A mention of someone who cannot see the room: no row, no event.
	private := textRoom(t, o, wid, uniq("hidden"), true)
	proot := sendRetry(t, o, private, "private root")
	bg := dialGW(t)
	bg.identifyTab(bob.token, "r2")
	pr := threadReply(t, o, private, proot.GetId(), "psst <@"+bob.id+">", false)
	if s := subOf(t, bob.id, proot.GetId()); s.ok {
		t.Fatalf("a non-viewer follows: %+v", s)
	}
	bg.quiet("a reply in a room bob cannot see", 400*time.Millisecond, func(e *v1.DispatchEvent) bool { return aboutMessage(e, pr.GetId()) })

	// A DM: both people follow a new thread.
	dm := openDM(t, o, bob.id, 201).GetRoom().GetId()
	droot := sendRetry(t, bob, dm, "dm root")
	dr := threadReply(t, bob, dm, droot.GetId(), "dm reply", false)
	if a, b := subOf(t, o.id, droot.GetId()), subOf(t, bob.id, droot.GetId()); !a.subscribed || !a.unread || !b.subscribed || b.unread || b.lastRead != dr.GetId() {
		t.Fatalf("DM subscriptions: %+v %+v", a, b)
	}
	if l := myThreads(t, o, "?dm=1"); stateIn(func() []*v1.ThreadState {
		var out []*v1.ThreadState
		for _, it := range l.GetItems() {
			out = append(out, it.GetState())
		}
		return out
	}(), droot.GetId()) == nil {
		t.Fatalf("the DM thread in «Треды» of the DMs: %v", l)
	}
	if l := myThreads(t, o, "?workspace_id="+wid); slices.ContainsFunc(l.GetItems(), func(it *v1.ThreadListItem) bool { return it.GetRoot().GetId() == droot.GetId() }) {
		t.Fatal("a DM thread in a workspace's «Треды»")
	}
	if st := o.do("GET", "/api/me/threads", nil, nil); st != 400 {
		t.Fatalf("GET /api/me/threads without a scope: %d", st)
	}
}

// TestThreadSubscriptionPrivacy (ADR-0029, ADR-0078, ADR-0154): a follower who lost VIEW_ROOM (the
// room went private) gets no event, no READY state and no «Треды» item of it, and finds them
// again with the access; an admin, hidden from a private room, sees none of its threads; a reply
// of a blocked author makes nothing unread and addresses nobody who blocked them.
func TestThreadSubscriptionPrivacy(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carol, adm := register(t, invite(t, o, wid)), register(t, invite(t, o, wid))
	adminR := v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+adm.id, &v1.UpdateMemberRequest{Role: &adminR}, nil)
	room := textRoom(t, o, wid, uniq("lost"), false)
	root := sendRetry(t, carol, room, "root")
	threadReply(t, bob, room, root.GetId(), "for <@"+adm.id+">", false)
	readThread(t, carol, room, root.GetId(), subOf(t, bob.id, root.GetId()).lastRead, 204)
	readThread(t, adm, room, root.GetId(), subOf(t, bob.id, root.GetId()).lastRead, 204)

	o.must(200, "PATCH", "/api/rooms/"+room, &v1.UpdateRoomRequest{IsPrivate: proto.Bool(true)}, nil)
	cg, ag := dialGW(t), dialGW(t)
	cg.identifyTab(carol.token, "p1")
	ag.identifyTab(adm.token, "p2")
	openThread(cg, room, root.GetId()) // a claim of the pair does not help
	r := threadReply(t, o, room, root.GetId(), "while hidden <@"+carol.id+">", false)
	for _, g := range []*gw{cg, ag} {
		g.quiet("thread events in a room the follower lost", 500*time.Millisecond, threadEvent)
	}
	for _, u := range []*user{carol, adm} {
		ready := dialGW(t).identifyTab(u.token, "p3")
		if st := stateIn(ready.GetThreadStates(), root.GetId()); st != nil {
			t.Fatalf("READY state of a lost room: %v", st)
		}
		if l := myThreads(t, u, "?workspace_id="+wid); len(l.GetItems()) != 0 {
			t.Fatalf("«Треды» of a lost room: %v", l)
		}
		for _, path := range []string{"/threads/" + root.GetId() + "/read", "/threads/" + root.GetId() + "/subscription"} {
			if st := u.do("PUT", "/api/rooms/"+room+path, &v1.UpdateThreadSubscriptionRequest{Subscribed: true}, nil); st != 404 {
				t.Fatalf("PUT %s without access: %d", path, st)
			}
		}
	}
	// Back to public: the subscription and its unread are there.
	o.must(200, "PATCH", "/api/rooms/"+room, &v1.UpdateRoomRequest{IsPrivate: proto.Bool(false)}, nil)
	ready := dialGW(t).identifyTab(carol.token, "p4")
	if st := stateIn(ready.GetThreadStates(), root.GetId()); st == nil || !st.GetUnread() {
		t.Fatalf("READY state after the access came back: %v", ready.GetThreadStates())
	}
	if l := myThreads(t, carol, "?workspace_id="+wid); len(l.GetItems()) != 1 || l.GetItems()[0].GetLastReply().GetId() != r.GetId() {
		t.Fatalf("«Треды» after the access came back: %v", l)
	}

	// A block: carol blocked bob — his reply leaves her thread read and her out of the addressees.
	readThread(t, carol, room, root.GetId(), r.GetId(), 204)
	carol.must(204, "POST", "/api/me/blocked-users/"+bob.id, nil, nil)
	cg2 := dialGW(t)
	cg2.identifyTab(carol.token, "p5")
	b := threadReply(t, bob, room, root.GetId(), "from the blocked <@"+carol.id+">", false)
	if s := subOf(t, carol.id, root.GetId()); s.unread || s.mentioned {
		t.Fatalf("a blocked author's reply: %+v", s)
	}
	cg2.quiet("a blocked author's reply", 400*time.Millisecond, func(e *v1.DispatchEvent) bool { return aboutMessage(e, b.GetId()) })
}

// pushPost posts a message through the push harness (its publisher observes the events).
func pushPost(t *testing.T, server *httptest.Server, u *user, room string, req *v1.CreateMessageRequest) *v1.Message {
	t.Helper()
	var r v1.CreateMessageResponse
	for range 20 {
		req.Nonce = uniq("pn")
		if st := pushStatus(t, server, u, "POST", "/api/rooms/"+room+"/messages", req, &r); st == 201 {
			return r.GetMessage()
		} else if st != 429 {
			t.Fatalf("post: %d", st)
		}
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatal("post: still rate limited")
	return nil
}

// pushStatus is pushHTTP returning the status instead of requiring one (out filled on 2xx).
func pushStatus(t *testing.T, server *httptest.Server, u *user, method, path string, in, out proto.Message) int {
	t.Helper()
	data, err := protojson.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, method, server.URL+path, bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+u.token)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Forwarded-For", u.ip)
	result, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = result.Body.Close() }()
	body, err := io.ReadAll(result.Body)
	if err != nil {
		t.Fatal(err)
	}
	if result.StatusCode/100 == 2 && out != nil {
		if err := protojson.Unmarshal(body, out); err != nil {
			t.Fatal(err)
		}
	}
	return result.StatusCode
}

// sentTo counts the payloads to device binding about message id.
func sentTo(rec *pushRecorder, binding, id string) []push.Payload {
	var out []push.Payload
	for _, p := range rec.sent() {
		if p.Binding == binding && p.ReferenceID == id {
			out = append(out, p)
		}
	}
	return out
}

// TestThreadPush (ADR-0192 §5): a reply outside the feed pushes only its addressees — the
// follower, by the rules of a mention («Ничего» and a mute silence it), never a member at «Все»
// who does not follow, never @everyone; the title says «тред»; push-resolve gives the root
// without threads and the reply with its root with them. A broadcast reply reaches a device once
// whichever intent comes first, with the same decision. A follower who lost the room or blocked
// the author gets nothing.
func TestThreadPush(t *testing.T) {
	s, server, rec := pushHarness(t)
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carol, dave, erin := register(t, invite(t, o, wid)), register(t, invite(t, o, wid)), register(t, invite(t, o, wid))
	room := textRoom(t, o, wid, uniq("push"), false)
	root := sendRetry(t, carol, room, "carol's root")
	pushAll(t, dave, room) // «Все», not following
	dev := map[*user]string{}
	for _, u := range []*user{carol, dave, erin, bob} {
		dev[u] = registerPush(t, server, u, uuid.NewString(), uuid.NewString(), 200).GetId()
	}

	r1 := pushPost(t, server, bob, room, &v1.CreateMessageRequest{Content: "hi <@" + erin.id + ">", ThreadRootId: root.GetId()})
	sqlExec(t, `INSERT INTO room_notification_settings (user_id, room_id, level) VALUES ($1, $2, 'none')`, erin.id, room) // after the mention made her follow
	deliverPush(t, s)
	if p := sentTo(rec, dev[carol], r1.GetId()); len(p) != 1 || !strings.HasSuffix(p[0].Title, " · thread") {
		t.Fatalf("the follower's push: %+v", p)
	}
	for _, u := range []*user{dave, bob} {
		if p := sentTo(rec, dev[u], r1.GetId()); len(p) != 0 {
			t.Fatalf("a push to a non-addressee %s: %+v", u.id, p)
		}
	}
	// erin was mentioned before her «Ничего»: the send-time decision silences it.
	if p := sentTo(rec, dev[erin], r1.GetId()); len(p) != 0 {
		t.Fatalf("a push at «Ничего»: %+v", p)
	}
	// push-resolve: the root for an older client, the reply and its root with threads.
	p := sentTo(rec, dev[carol], r1.GetId())[0]
	var res v1.ResolvePushResponse
	pushHTTP(t, server, carol, 200, "POST", "/api/me/push-resolve", &v1.ResolvePushRequest{Binding: p.Binding, EventId: p.EventID}, &res)
	if res.GetMessageId() != root.GetId() || res.GetThreadRootId() != "" || res.GetThreadMessageId() != "" || res.GetRoomId() != room {
		t.Fatalf("resolve without threads: %v", &res)
	}
	pushHTTP(t, server, carol, 200, "POST", "/api/me/push-resolve", &v1.ResolvePushRequest{Binding: p.Binding, EventId: p.EventID, Threads: true}, &res)
	if res.GetMessageId() != r1.GetId() || res.GetThreadRootId() != root.GetId() || res.GetThreadMessageId() != r1.GetId() {
		t.Fatalf("resolve with threads: %v", &res)
	}

	// @everyone in a reply outside the feed pushes nobody but the followers.
	ev := pushPost(t, server, o, room, &v1.CreateMessageRequest{Content: "@everyone in a thread", ThreadRootId: root.GetId()})
	deliverPush(t, s)
	if n := len(sentTo(rec, dev[dave], ev.GetId())); n != 0 {
		t.Fatalf("@everyone in a reply outside the feed pushed a non-follower: %d", n)
	}
	if n := len(sentTo(rec, dev[carol], ev.GetId())); n != 1 {
		t.Fatalf("the follower: %d", n)
	}

	// A broadcast reply: one push per device in either order of the two intents (one event key);
	// the follower at «Упоминания» (the default) and dave at «Все» both get it.
	for _, threadFirst := range []bool{true, false} {
		var cr v1.CreateMessageResponse
		bob.must(201, "POST", "/api/rooms/"+room+"/messages", &v1.CreateMessageRequest{Content: "to the room too", ThreadRootId: root.GetId(), ThreadBroadcast: true, Nonce: uniq("bc")}, &cr)
		m := cr.GetMessage()
		thread := &v1.DispatchEvent{Event: &v1.DispatchEvent_ThreadMessageCreate{ThreadMessageCreate: &v1.ThreadMessageCreate{WorkspaceId: wid, Message: m, NotifyUserIds: []string{carol.id}}}}
		order := []*v1.DispatchEvent{thread, pushMessage(m)}
		if !threadFirst {
			order = []*v1.DispatchEvent{pushMessage(m), thread}
		}
		for _, e := range order {
			s.Observe(context.Background(), uuid.Nil, e)
			deliverPush(t, s)
		}
		for _, u := range []*user{carol, dave} {
			if n := len(sentTo(rec, dev[u], m.GetId())); n != 1 {
				t.Fatalf("broadcast (thread first %v) to %s: %d pushes", threadFirst, u.id, n)
			}
		}
	}

	// A mute silences a follower too.
	sqlExec(t, `INSERT INTO room_notification_settings (user_id, room_id, level, muted_until) VALUES ($1, $2, 'inherit', now() + interval '1 hour')`, carol.id, room)
	mu := pushPost(t, server, bob, room, &v1.CreateMessageRequest{Content: "muted", ThreadRootId: root.GetId()})
	deliverPush(t, s)
	if n := len(sentTo(rec, dev[carol], mu.GetId())); n != 0 {
		t.Fatalf("a push to a muted follower: %d", n)
	}
	sqlExec(t, `DELETE FROM room_notification_settings WHERE user_id = $1 AND room_id = $2`, carol.id, room)

	// Lost VIEW_ROOM: nothing; a blocked author: nothing.
	pushHTTP(t, server, o, 200, "PATCH", "/api/rooms/"+room, &v1.UpdateRoomRequest{IsPrivate: proto.Bool(true)}, nil)
	hidden := pushPost(t, server, o, room, &v1.CreateMessageRequest{Content: "hidden", ThreadRootId: root.GetId()})
	deliverPush(t, s)
	if n := len(sentTo(rec, dev[carol], hidden.GetId())); n != 0 {
		t.Fatalf("a push in a room the follower lost: %d", n)
	}
	pushHTTP(t, server, o, 200, "PATCH", "/api/rooms/"+room, &v1.UpdateRoomRequest{IsPrivate: proto.Bool(false)}, nil)
	pushHTTP(t, server, carol, 204, "POST", "/api/me/blocked-users/"+bob.id, nil, nil)
	blocked := pushPost(t, server, bob, room, &v1.CreateMessageRequest{Content: "blocked", ThreadRootId: root.GetId()})
	deliverPush(t, s)
	if n := len(sentTo(rec, dev[carol], blocked.GetId())); n != 0 {
		t.Fatalf("a push from a blocked author: %d", n)
	}
}

// TestThreadPushBadge (ADR-0192 §5): the app badge counts the followed threads with unread
// replies; reading the thread takes it back.
func TestThreadPushBadge(t *testing.T) {
	rec := &pushRecorder{result: push.Result{Accepted: true}}
	a := app.New(app.Deps{Config: testCfg, DB: testDB, Redis: testRedis, Events: events.Nop{}, Blob: testStore, LiveKit: lkRec,
		Push: map[v1.PushProvider]push.Provider{v1.PushProvider_PUSH_PROVIDER_APNS: {AppID: "ru.calab.test", Environment: "production", Sender: rec}}})
	server := httptest.NewServer(a.Handler)
	defer server.Close()
	o, bob, ws, _ := setupTeam(t)
	carol := register(t, invite(t, o, ws.GetId()))
	room := textRoom(t, o, ws.GetId(), uniq("badge"), false)
	root := sendRetry(t, carol, room, "root")
	carol.must(204, "PUT", "/api/rooms/"+room+"/read", &v1.UpdateReadStateRequest{MessageId: root.GetId()}, nil)
	registerBadgeDevice(t, server, carol)
	r := threadReply(t, bob, room, root.GetId(), "reply", false)
	awaitBadge := func(want int) {
		t.Helper()
		deadline := time.Now().Add(4 * time.Second)
		for time.Now().Before(deadline) {
			if sent := rec.sent(); len(sent) > 0 {
				if p := sent[len(sent)-1]; p.Badge != nil && *p.Badge == want {
					return
				}
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("no badge %d: %+v", want, rec.sent())
	}
	a.Push.Observe(context.Background(), uuid.MustParse(carol.id), &v1.DispatchEvent{Event: &v1.DispatchEvent_ThreadStateUpdate{ThreadStateUpdate: &v1.ThreadStateUpdate{}}})
	awaitBadge(1)
	pushHTTP(t, server, carol, 204, "PUT", "/api/rooms/"+room+"/threads/"+root.GetId()+"/read", &v1.UpdateThreadReadRequest{ReplyId: r.GetId()}, nil)
	awaitBadge(0)
}

// TestMyThreadsBudget (ADR-0192 §2): GET /api/me/threads of a user following 5000 threads (500
// unread) answers within the 30 ms budget — the median of 15 requests over the test server.
func TestMyThreadsBudget(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	carol := register(t, invite(t, o, ws.GetId()))
	room := textRoom(t, o, ws.GetId(), uniq("budget"), false)
	sqlExec(t, `INSERT INTO messages (room_id, author_id, content) SELECT $1, $2, 'budget root ' || g FROM generate_series(1, 5000) g`, room, bob.id)
	sqlExec(t, `INSERT INTO messages (room_id, author_id, content, thread_root_id) SELECT room_id, author_id, 'budget reply', id FROM messages WHERE room_id = $1 AND thread_root_id IS NULL`, room)
	sqlExec(t, `INSERT INTO message_threads (root_id, room_id, reply_count, last_reply_id, last_reply_at, participants)
	    SELECT thread_root_id, room_id, 1, id, created_at, ARRAY[author_id] FROM messages WHERE room_id = $1 AND thread_root_id IS NOT NULL`, room)
	sqlExec(t, `INSERT INTO thread_subscriptions (user_id, root_id, room_id, subscribed, last_read_id, unread)
	    SELECT $2, root_id, room_id, true, CASE WHEN g % 10 = 0 THEN NULL ELSE last_reply_id END, g % 10 = 0
	    FROM (SELECT root_id, room_id, last_reply_id, row_number() OVER (ORDER BY root_id) AS g FROM message_threads WHERE room_id = $1) t`, room, carol.id)
	sqlExec(t, `ANALYZE messages, message_threads, thread_subscriptions`)
	var times []time.Duration
	for i := range 16 {
		start := time.Now()
		l := myThreads(t, carol, "?workspace_id="+ws.GetId()+"&limit=50")
		if i > 0 {
			times = append(times, time.Since(start))
		}
		if len(l.GetItems()) != 50 || !l.GetHasMore() {
			t.Fatalf("page: %d items, has_more %v", len(l.GetItems()), l.GetHasMore())
		}
	}
	slices.Sort(times)
	med := times[len(times)/2]
	t.Logf("GET /api/me/threads, 5000 followed, page of 50: median %v, max %v", med, times[len(times)-1])
	if med > 30*time.Millisecond && !raceEnabled {
		t.Fatalf("median %v over the 30 ms budget", med)
	}
}

// TestThreadAuthorStateAndClearedDM (review of S2). A reply changes its author's own subscription
// (follows again, unread cleared) and the author is no addressee of THREAD_MESSAGE_CREATE: their
// other sessions hear THREAD_STATE_UPDATE — once, a second reply in a row changes nothing. In a DM,
// a thread whose root is not after a participant's «Удалить чат» mark is 404 for them: it is not in
// READY's thread states, not counted by the badge's query, and a new reply of the peer does not
// address them as a thread reply: it goes to the DM too (S6).
func TestThreadAuthorStateAndClearedDM(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	room := textRoom(t, o, ws.GetId(), uniq("own"), false)
	root := sendRetry(t, o, room, "root")
	r1 := threadReply(t, bob, room, root.GetId(), "first", false) // o follows it, unread
	og := dialGW(t)
	if ready := og.identifyTab(o.token, "r1"); stateIn(ready.GetThreadStates(), root.GetId()) == nil {
		t.Fatalf("READY without the unread thread: %v", ready.GetThreadStates())
	}
	mine := threadReply(t, o, room, root.GetId(), "answer", false) // from another device, the thread closed here
	if st := og.wait("THREAD_STATE_UPDATE of the author's reply", func(e *v1.DispatchEvent) bool {
		return e.GetThreadStateUpdate().GetState().GetRootId() == root.GetId()
	}).GetThreadStateUpdate().GetState(); st.GetUnread() || !st.GetSubscribed() || st.GetLastReadReplyId() != mine.GetId() {
		t.Fatalf("the author's state after a reply over %s: %v", r1.GetId(), st)
	}
	threadReply(t, o, room, root.GetId(), "again", false)
	og.quiet("a state event of a reply that changed nothing", 400*time.Millisecond, func(e *v1.DispatchEvent) bool {
		return e.GetThreadStateUpdate() != nil
	})
	// The author's marker stays on «answer» (the second reply wrote nothing). Someone answers and
	// deletes it: the last reply is the author's own, after the marker — and nothing is unread.
	gone := threadReply(t, bob, room, root.GetId(), "oops", false)
	if s := subOf(t, o.id, root.GetId()); !s.unread || s.lastRead != mine.GetId() {
		t.Fatalf("a reply after the author's own: %+v", s)
	}
	bob.must(204, "DELETE", "/api/messages/"+gone.GetId(), nil, nil)
	if s := subOf(t, o.id, root.GetId()); s.unread {
		t.Fatalf("unread with only own replies after the marker: %+v", s)
	}
	og.wait("THREAD_STATE_UPDATE after the deletion", func(e *v1.DispatchEvent) bool {
		st := e.GetThreadStateUpdate().GetState()
		return st.GetRootId() == root.GetId() && !st.GetUnread()
	})

	dm := openDM(t, o, bob.id, 201).GetRoom().GetId()
	droot := sendRetry(t, o, dm, "dm root")
	threadReply(t, bob, dm, droot.GetId(), "dm first", false)
	if ready := dialGW(t).identifyTab(o.token, "r2"); stateIn(ready.GetThreadStates(), droot.GetId()) == nil {
		t.Fatalf("READY without the DM's unread thread: %v", ready.GetThreadStates())
	}
	unreadThreads := func() int {
		t.Helper()
		n, err := testDB.Q.CountUnreadThreads(context.Background(), sqlc.CountUnreadThreadsParams{UserID: uuid.MustParse(o.id), RoomIds: []uuid.UUID{uuid.MustParse(dm)}})
		if err != nil {
			t.Fatal(err)
		}
		return int(n)
	}
	if n := unreadThreads(); n != 1 {
		t.Fatalf("the badge's unread threads: %d, want 1", n)
	}
	o.must(200, "PATCH", "/api/dms/"+dm+"/state", &v1.UpdateDmStateRequest{Cleared: true}, nil)
	getThread(t, o, dm, droot.GetId(), "", 404)
	cg := dialGW(t)
	if ready := cg.identifyTab(o.token, "r3"); stateIn(ready.GetThreadStates(), droot.GetId()) != nil {
		t.Fatalf("READY shows a thread before the cleared mark: %v", ready.GetThreadStates())
	}
	if n := unreadThreads(); n != 0 {
		t.Fatalf("the badge counts a thread before the cleared mark: %d", n)
	}
	for _, it := range myThreads(t, o, "?dm=1").GetItems() {
		if it.GetRoot().GetId() == droot.GetId() {
			t.Fatalf("«Треды» shows a thread before the cleared mark: %v", it)
		}
	}
	// bob still sees the thread; a reply only in it would never reach o, so it goes to the DM too
	// (S6): o gets it as a DM message, never as a thread event.
	var cr v1.CreateMessageResponse
	if st, reason := postMessage(t, bob, dm, &v1.CreateMessageRequest{Content: "dm second", ThreadRootId: droot.GetId()}, &cr); st != 201 || !cr.GetMessage().GetThreadBroadcast() {
		t.Fatalf("the peer's reply in a thread before the cleared mark: %d %s %v", st, reason, cr.GetMessage())
	}
	d2 := cr.GetMessage()
	cg.wait("the forced reply in the DM", func(e *v1.DispatchEvent) bool {
		if e.GetThreadMessageCreate().GetMessage().GetId() == d2.GetId() {
			t.Fatalf("a thread event of a thread before the cleared mark: %v", e)
		}
		return e.GetMessageCreate().GetMessage().GetId() == d2.GetId()
	})
	if ready := dialGW(t).identifyTab(o.token, "r4"); stateIn(ready.GetThreadStates(), droot.GetId()) != nil {
		t.Fatalf("READY shows the thread after the peer's reply: %v", ready.GetThreadStates())
	}
}

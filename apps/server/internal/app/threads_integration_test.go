//go:build integration

package app_test

import (
	"context"
	"fmt"
	"net/url"
	"slices"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/messages"
	"github.com/calaba/calaba/server/internal/perm"
)

// Message threads (ADR-0192), stage S1 of CBF-258: replies, the aggregate, the thread page,
// events and the rule that a reply outside the feed reaches no pre-thread read.

func threadReply(t *testing.T, u *user, roomID, rootID, text string, broadcast bool) *v1.Message {
	t.Helper()
	var r v1.CreateMessageResponse
	if st, reason := postMessage(t, u, roomID, &v1.CreateMessageRequest{
		Content: text, ThreadRootId: rootID, ThreadBroadcast: broadcast,
	}, &r); st != 201 {
		t.Fatalf("reply as %s: %d %s", u.id, st, reason)
	}
	if r.GetMessage().GetThreadRootId() != rootID || r.GetMessage().GetThreadBroadcast() != broadcast {
		t.Fatalf("reply: %v", r.GetMessage())
	}
	return r.GetMessage()
}

// threadReplyErr posts a reply that must fail; returns the status and ApiError.reason.
func threadReplyErr(t *testing.T, u *user, roomID string, req *v1.CreateMessageRequest) (int, string) {
	t.Helper()
	return postMessage(t, u, roomID, req, nil)
}

// postMessage posts, waiting out the per-user message rate limit like sendRetry.
func postMessage(t *testing.T, u *user, roomID string, req *v1.CreateMessageRequest, out proto.Message) (int, string) {
	t.Helper()
	for range 20 {
		req.Nonce = uniq("n")
		st := u.do("POST", "/api/rooms/"+roomID+"/messages", req, out)
		if st != 429 {
			return st, apiErr(u.client).GetReason()
		}
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatal("post: still rate limited")
	return 0, ""
}

func getThread(t *testing.T, u *user, roomID, rootID, query string, want int) *v1.GetThreadResponse {
	t.Helper()
	var r v1.GetThreadResponse
	u.must(want, "GET", "/api/rooms/"+roomID+"/threads/"+rootID+query, nil, &r)
	return &r
}

func feed(t *testing.T, u *user, roomID, query string) []*v1.Message {
	t.Helper()
	var r v1.ListMessagesResponse
	u.must(200, "GET", "/api/rooms/"+roomID+"/messages"+query, nil, &r)
	return r.GetMessages()
}

func ids(ms []*v1.Message) []string {
	out := make([]string, len(ms))
	for i, m := range ms {
		out[i] = m.GetId()
	}
	return out
}

func messageByID(ms []*v1.Message, id string) *v1.Message {
	for _, m := range ms {
		if m.GetId() == id {
			return m
		}
	}
	return nil
}

// openThread subscribes a gateway session to a room and one open thread (Subscribe.threads).
func openThread(g *gw, roomID, rootID string) {
	sub := &v1.Subscribe{RoomIds: []string{roomID}}
	if rootID != "" {
		sub.Threads = []*v1.ThreadRef{{RoomId: roomID, RootId: rootID}}
	}
	g.send(&v1.GatewayFrame{Op: v1.GatewayOpcode_GATEWAY_OPCODE_SUBSCRIBE, Payload: &v1.GatewayFrame_Subscribe{Subscribe: sub}})
	time.Sleep(100 * time.Millisecond) // the frame is applied by the session's reader
}

// aboutMessage reports whether an event carries message id in any message-shaped field.
func aboutMessage(e *v1.DispatchEvent, id string) bool {
	return e.GetMessageCreate().GetMessage().GetId() == id || e.GetMessageUpdate().GetMessage().GetId() == id ||
		e.GetMessageDelete().GetMessageId() == id || e.GetMessageReactionAdd().GetMessageId() == id ||
		e.GetMessageReactionRemove().GetMessageId() == id || e.GetThreadMessageCreate().GetMessage().GetId() == id ||
		e.GetThreadMessageUpdate().GetMessage().GetId() == id || e.GetThreadMessageDelete().GetMessageId() == id
}

func threadEvent(e *v1.DispatchEvent) bool {
	return e.GetThreadUpdate() != nil || e.GetThreadMessageCreate() != nil || e.GetThreadMessageUpdate() != nil ||
		e.GetThreadMessageDelete() != nil || e.GetThreadStateUpdate() != nil ||
		e.GetMessageReactionAdd().GetThreadRootId() != "" || e.GetTypingStart().GetThreadRootId() != ""
}

// TestThreadReplyInvisibleToOldRoutes: a reply outside the feed is in no read an older client can
// make — history pages (before / after, threads=1 included), READY unread and mention counts, the
// room preview, the DM list's count and preview, pins, the inbox, every search — the author's room
// marker does not move and a DM does not leave the recipient's archive. It travels only as
// THREAD_UPDATE to the room; the thread page has it.
func TestThreadReplyInvisibleToOldRoutes(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	room := textRoom(t, o, wid, uniq("threads"), false)
	root := sendRetry(t, o, room, "the root of a thread")
	bob.must(204, "PUT", "/api/rooms/"+room+"/read", &v1.UpdateReadStateRequest{MessageId: root.GetId()}, nil)
	g := dialGW(t)
	g.identifyTab(bob.token, "t1")
	openThread(g, room, "")

	st, file, _ := upload(t, o, "/api/workspaces/"+wid+"/files", "threadneedlefile.txt", []byte("hello"))
	if st != 201 {
		t.Fatalf("upload: %d", st)
	}
	var cr v1.CreateMessageResponse
	if st, reason := postMessage(t, o, room, &v1.CreateMessageRequest{
		Content: "threadneedle only here <@" + bob.id + "> @everyone", ThreadRootId: root.GetId(), AttachmentIds: []string{file.GetId()},
	}, &cr); st != 201 {
		t.Fatalf("reply: %d %s", st, reason)
	}
	r := cr.GetMessage()
	if r.GetThreadRootId() != root.GetId() || r.GetThreadBroadcast() {
		t.Fatalf("reply: %v", r)
	}

	// The room hears THREAD_UPDATE only: no MESSAGE_*; bob, mentioned, gets THREAD_MESSAGE_CREATE
	// as an addressee (CBF-258 S2) without the thread open.
	ev := g.wait("THREAD_UPDATE", func(e *v1.DispatchEvent) bool {
		if aboutMessage(e, r.GetId()) && !e.GetThreadMessageCreate().GetSubscribed() {
			t.Fatalf("the reply reached a session without the thread open: %v", e)
		}
		return e.GetThreadUpdate().GetRootId() == root.GetId()
	}).GetThreadUpdate()
	if s := ev.GetThread(); s.GetReplyCount() != 1 || s.GetLastReplyId() != r.GetId() || !slices.Equal(s.GetParticipantIds(), []string{o.id}) || ev.GetWorkspaceId() != wid {
		t.Fatalf("THREAD_UPDATE: %v", ev)
	}
	g.quiet("the reply as a room event", 300*time.Millisecond, func(e *v1.DispatchEvent) bool {
		return aboutMessage(e, r.GetId()) && e.GetThreadMessageCreate() == nil
	})

	// History pages, with and without threads=1.
	for _, q := range []string{"", "?threads=1", "?after=" + root.GetId(), "?after=" + root.GetId() + "&threads=1", "?before=" + r.GetId()} {
		page := feed(t, bob, room, q)
		if slices.Contains(ids(page), r.GetId()) {
			t.Fatalf("feed %q has the reply", q)
		}
		if q == "" {
			rm := messageByID(page, root.GetId())
			if rm.GetThread().GetReplyCount() != 1 || rm.GetThread().GetLastReplyId() != r.GetId() {
				t.Fatalf("the root's thread summary: %v", rm.GetThread())
			}
		}
	}
	// The reply itself and its thread are readable.
	bob.must(200, "GET", "/api/rooms/"+room+"/messages/"+r.GetId(), nil, nil)
	th := getThread(t, bob, room, root.GetId(), "", 200)
	if th.GetRoot().GetId() != root.GetId() || !slices.Equal(ids(th.GetReplies()), []string{r.GetId()}) || th.GetHasMore() {
		t.Fatalf("thread page: %v", th)
	}

	// READY: no unread, no mention, the preview is the root.
	g2 := dialGW(t)
	ready := g2.identifyTab(bob.token, "t2")
	if !ready.GetThreadsEnabled() {
		t.Fatal("Ready.threads_enabled is false with THREADS_ENABLED")
	}
	for _, rs := range ready.GetReadStates() {
		if rs.GetRoomId() == room && (rs.GetUnreadCount() != 0 || rs.GetMentionCount() != 0) {
			t.Fatalf("READY read state of the room: %v", rs)
		}
	}
	for _, snap := range ready.GetWorkspaces() {
		if snap.GetWorkspace().GetId() == wid {
			if lm := snap.GetRoomLastMessages()[room]; lm.GetId() != root.GetId() {
				t.Fatalf("room preview: %v, want the root", lm)
			}
		}
	}

	// Pins, inbox, searches.
	if st := o.do("PUT", "/api/messages/"+r.GetId()+"/pin", nil, nil); st != 422 || apiErr(o.client).GetReason() != messages.ReasonThreadReplyNotPinnable {
		t.Fatalf("pin a reply: %d %s", st, o.lastBody)
	}
	var inbox v1.ListMessagesResponse
	bob.must(200, "GET", "/api/me/mentions", nil, &inbox)
	if slices.Contains(ids(inbox.GetMessages()), r.GetId()) {
		t.Fatal("the inbox has the reply")
	}
	var found v1.ListMessagesResponse
	bob.must(200, "GET", "/api/workspaces/"+wid+"/messages/search?q=threadneedle", nil, &found)
	if len(found.GetMessages()) != 0 {
		t.Fatalf("workspace search found the reply: %v", ids(found.GetMessages()))
	}
	bob.must(200, "GET", "/api/rooms/"+room+"/messages?q=threadneedle", nil, &found)
	if len(found.GetMessages()) != 0 {
		t.Fatalf("room search found the reply: %v", ids(found.GetMessages()))
	}
	for _, q := range []string{"threadneedle", "threadneedlefile"} {
		var sr v1.SearchResponse
		bob.must(200, "GET", "/api/search?q="+url.QueryEscape(q)+"&scope="+wid, nil, &sr)
		for _, sec := range sr.GetSections() {
			if (sec.GetType() == v1.SearchType_SEARCH_TYPE_MESSAGES || sec.GetType() == v1.SearchType_SEARCH_TYPE_FILES) && len(sec.GetItems()) != 0 {
				t.Fatalf("unified search %q, %v: %v", q, sec.GetType(), sec.GetItems())
			}
		}
	}

	// The author's room marker stays at the root; the reply is no marker.
	var marker string
	if err := testDB.Pool.QueryRow(context.Background(), `SELECT last_read_message_id::text FROM read_states WHERE user_id = $1 AND room_id = $2`, o.id, room).Scan(&marker); err != nil || marker != root.GetId() {
		t.Fatalf("author's marker %s (%v), want the root", marker, err)
	}
	if st := bob.do("PUT", "/api/rooms/"+room+"/read", &v1.UpdateReadStateRequest{MessageId: r.GetId()}, nil); st != 422 {
		t.Fatalf("a reply as a room marker: %d", st)
	}

	// A DM: the reply neither counts nor previews, and the DM stays in the recipient's archive.
	dm := openDM(t, o, bob.id, 201).GetRoom().GetId()
	droot := sendRetry(t, o, dm, "dm root")
	bob.must(204, "PUT", "/api/rooms/"+dm+"/read", &v1.UpdateReadStateRequest{MessageId: droot.GetId()}, nil)
	archived := true
	bob.must(200, "PATCH", "/api/dms/"+dm+"/state", &v1.UpdateDmStateRequest{Archived: &archived}, nil)
	threadReply(t, o, dm, droot.GetId(), "dm reply", false)
	var dl v1.ListDmsResponse
	bob.must(200, "GET", "/api/dms", nil, &dl)
	for _, d := range dl.GetDms() {
		if d.GetRoom().GetId() == dm {
			if d.GetArchivedAt() == nil || d.GetReadState().GetUnreadCount() != 0 || d.GetLastMessage().GetId() != droot.GetId() {
				t.Fatalf("DM after a reply: archived %v unread %d last %v", d.GetArchivedAt(), d.GetReadState().GetUnreadCount(), d.GetLastMessage())
			}
		}
	}
}

// TestThreadBroadcast: a reply «also sent to the room» is one row — in the feed and in the thread,
// counted unread in the room; an edit, a reaction and the deletion from either side show on the
// other. The session with the thread open gets THREAD_MESSAGE_CREATE before MESSAGE_CREATE.
func TestThreadBroadcast(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	room := textRoom(t, o, ws.GetId(), uniq("bc"), false)
	root := sendRetry(t, o, room, "root")
	bob.must(204, "PUT", "/api/rooms/"+room+"/read", &v1.UpdateReadStateRequest{MessageId: root.GetId()}, nil)
	g := dialGW(t)
	g.identifyTab(bob.token, "t3")
	openThread(g, room, root.GetId())

	b := threadReply(t, o, room, root.GetId(), "broadcast reply", true)
	first := g.wait("the reply", func(e *v1.DispatchEvent) bool { return aboutMessage(e, b.GetId()) })
	if first.GetThreadMessageCreate() == nil {
		t.Fatalf("first event of a broadcast reply: %v, want THREAD_MESSAGE_CREATE", first)
	}
	if tm := first.GetThreadMessageCreate(); len(tm.GetNotifyUserIds()) != 0 || tm.GetSubscribed() || tm.GetMessage().GetThread() != nil {
		t.Fatalf("THREAD_MESSAGE_CREATE on the wire: %v", tm)
	}
	g.wait("MESSAGE_CREATE of the broadcast reply", func(e *v1.DispatchEvent) bool { return e.GetMessageCreate().GetMessage().GetId() == b.GetId() })

	if !slices.Contains(ids(feed(t, bob, room, "")), b.GetId()) || !slices.Contains(ids(getThread(t, bob, room, root.GetId(), "", 200).GetReplies()), b.GetId()) {
		t.Fatal("a broadcast reply is in the feed and the thread")
	}
	ready := dialGW(t).identifyTab(bob.token, "t4")
	for _, rs := range ready.GetReadStates() {
		if rs.GetRoomId() == room && rs.GetUnreadCount() != 1 {
			t.Fatalf("unread after a broadcast reply: %v", rs)
		}
	}
	// Quotes: a feed message may quote it, it is not pinnable.
	if st, reason := threadReplyErr(t, o, room, &v1.CreateMessageRequest{Content: "q", ReplyToId: b.GetId()}); st != 201 {
		t.Fatalf("quoting a broadcast reply in the room: %d %s", st, reason)
	}
	if st := o.do("PUT", "/api/messages/"+b.GetId()+"/pin", nil, nil); st != 422 {
		t.Fatalf("pin a broadcast reply: %d", st)
	}
	// Edit and reaction: one row.
	o.must(200, "PATCH", "/api/messages/"+b.GetId(), &v1.UpdateMessageRequest{Content: "edited"}, nil)
	bob.must(204, "PUT", "/api/messages/"+b.GetId()+"/reactions/"+url.PathEscape("👍"), nil, nil)
	if m := messageByID(getThread(t, bob, room, root.GetId(), "", 200).GetReplies(), b.GetId()); m.GetContent() != "edited" || len(m.GetReactions()) != 1 {
		t.Fatalf("thread view after edit + reaction: %v", m)
	}
	if m := messageByID(feed(t, bob, room, ""), b.GetId()); m.GetContent() != "edited" || len(m.GetReactions()) != 1 {
		t.Fatalf("feed view after edit + reaction: %v", m)
	}
	g.wait("THREAD_MESSAGE_UPDATE", func(e *v1.DispatchEvent) bool { return e.GetThreadMessageUpdate().GetMessage().GetId() == b.GetId() })
	// Deleting it removes it from both; the thread is gone with its last reply.
	o.must(204, "DELETE", "/api/messages/"+b.GetId(), nil, nil)
	if slices.Contains(ids(feed(t, bob, room, "")), b.GetId()) {
		t.Fatal("deleted broadcast reply in the feed")
	}
	g.wait("MESSAGE_DELETE", func(e *v1.DispatchEvent) bool { return e.GetMessageDelete().GetMessageId() == b.GetId() })
	gone := g.wait("THREAD_UPDATE (gone)", func(e *v1.DispatchEvent) bool {
		return e.GetThreadUpdate().GetRootId() == root.GetId() && e.GetThreadUpdate().GetThread() == nil
	})
	_ = gone
	if m := messageByID(feed(t, bob, room, ""), root.GetId()); m.GetThread() != nil {
		t.Fatalf("root after its last reply: %v", m.GetThread())
	}
}

// TestThreadRules: one level, root kinds, task and notes rooms, the reply limit, quotes, the
// broadcast flag without a root, an unknown or foreign root.
func TestThreadRules(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()
	room := textRoom(t, o, wid, uniq("rules"), false)
	other := textRoom(t, o, wid, uniq("other"), false)
	root := sendRetry(t, o, room, "root")
	r1 := threadReply(t, o, room, root.GetId(), "reply", false)
	plain := sendRetry(t, o, room, "plain")

	for name, c := range map[string]struct {
		room   string
		req    *v1.CreateMessageRequest
		st     int
		reason string
	}{
		"reply to a reply":            {room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: r1.GetId()}, 422, messages.ReasonThreadNested},
		"broadcast without a root":    {room, &v1.CreateMessageRequest{Content: "x", ThreadBroadcast: true}, 422, ""},
		"unknown root":                {room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: "00000000-0000-7000-8000-000000000000"}, 422, ""},
		"root of another room":        {other, &v1.CreateMessageRequest{Content: "x", ThreadRootId: root.GetId()}, 422, ""},
		"feed message quotes a reply": {room, &v1.CreateMessageRequest{Content: "x", ReplyToId: r1.GetId()}, 422, messages.ReasonQuoteNotInFeed},
		"broadcast quotes a reply":    {room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: root.GetId(), ThreadBroadcast: true, ReplyToId: r1.GetId()}, 422, messages.ReasonQuoteNotInFeed},
		"reply quotes another message": {room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: root.GetId(), ReplyToId: plain.GetId()}, 422,
			messages.ReasonQuoteNotInThread},
		"reply quotes its root":     {room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: root.GetId(), ReplyToId: root.GetId()}, 201, ""},
		"reply quotes a reply":      {room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: root.GetId(), ReplyToId: r1.GetId()}, 201, ""},
		"reply to a plain message":  {room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: plain.GetId()}, 201, ""},
		"invalid root id":           {room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: "nope"}, 422, ""},
		"a sticker-less empty text": {room, &v1.CreateMessageRequest{Content: " ", ThreadRootId: root.GetId()}, 422, ""},
	} {
		if st, reason := threadReplyErr(t, o, c.room, c.req); st != c.st || (c.reason != "" && reason != c.reason) {
			t.Errorf("%s: %d %q, want %d %q", name, st, reason, c.st, c.reason)
		}
	}

	// System cards: a recording card may have a thread, other cards may not.
	var card, birthday string
	if err := testDB.Pool.QueryRow(context.Background(), `INSERT INTO messages (room_id, author_id, content, kind, payload)
		VALUES ($1, $2, '', 'system', '{"recording": {"recordingId": "00000000-0000-7000-8000-000000000001"}}') RETURNING id::text`, room, o.id).Scan(&card); err != nil {
		t.Fatal(err)
	}
	if err := testDB.Pool.QueryRow(context.Background(), `INSERT INTO messages (room_id, author_id, content, kind, payload)
		VALUES ($1, $2, '', 'system', '{"birthday": {"day": 1, "month": 2}}') RETURNING id::text`, room, o.id).Scan(&birthday); err != nil {
		t.Fatal(err)
	}
	threadReply(t, o, room, card, "about the recording", false)
	if st, reason := threadReplyErr(t, o, room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: birthday}); st != 422 || reason != messages.ReasonThreadRootKind {
		t.Fatalf("a birthday card as a root: %d %q", st, reason)
	}

	// Task comments and notes shelves have no threads.
	board := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: uniq("b")}, 201)
	task := createTask(t, o, board.GetId(), &v1.CreateTaskRequest{Title: "t"}, 201)
	comment := sendRetry(t, o, task.GetRoomId(), "comment")
	if st, reason := threadReplyErr(t, o, task.GetRoomId(), &v1.CreateMessageRequest{Content: "x", ThreadRootId: comment.GetId()}); st != 422 || reason != messages.ReasonThreadsNotHere {
		t.Fatalf("a thread in task comments: %d %q", st, reason)
	}
	shelf := createShelf(t, o, "threads", "", 201)
	note := sendRetry(t, o, shelf.GetRoom().GetId(), "note")
	if st, reason := threadReplyErr(t, o, shelf.GetRoom().GetId(), &v1.CreateMessageRequest{Content: "x", ThreadRootId: note.GetId()}); st != 422 || reason != messages.ReasonThreadsNotHere {
		t.Fatalf("a thread in notes: %d %q", st, reason)
	}
	getThread(t, o, task.GetRoomId(), comment.GetId(), "", 404)
	getThread(t, o, room, r1.GetId(), "", 404) // a reply is no root

	// The limit: 10 000 live replies.
	if _, err := testDB.Pool.Exec(context.Background(), `UPDATE message_threads SET reply_count = $2 WHERE root_id = $1`, root.GetId(), messages.MaxThreadReplies); err != nil {
		t.Fatal(err)
	}
	if st, reason := threadReplyErr(t, o, room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: root.GetId()}); st != 422 || reason != messages.ReasonThreadFull {
		t.Fatalf("a full thread: %d %q", st, reason)
	}
}

// TestThreadReplyNonce: a reply is idempotent by nonce like any message — concurrent and later
// retries give one row, one count in the aggregate and the same message back.
func TestThreadReplyNonce(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	room := textRoom(t, o, ws.GetId(), uniq("nonce"), false)
	root := sendRetry(t, o, room, "root")
	req := &v1.CreateMessageRequest{Content: "once", ThreadRootId: root.GetId(), Nonce: uniq("same")}
	got := make([]string, 5)
	var wg sync.WaitGroup
	for i := range got {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c := *o.client // a client of its own: do() keeps the last answer on it
			var r v1.CreateMessageResponse
			if st := c.do("POST", "/api/rooms/"+room+"/messages", req, &r); st == 200 || st == 201 {
				got[i] = r.GetMessage().GetId()
			}
		}()
	}
	wg.Wait()
	var r v1.CreateMessageResponse
	if st := o.do("POST", "/api/rooms/"+room+"/messages", req, &r); st != 200 {
		t.Fatalf("a retry with the same nonce: %d", st)
	}
	for _, id := range got {
		if id != "" && id != r.GetMessage().GetId() {
			t.Fatalf("retries gave different replies: %v, then %s", got, r.GetMessage().GetId())
		}
	}
	th := getThread(t, o, room, root.GetId(), "", 200)
	if len(th.GetReplies()) != 1 || th.GetRoot().GetThread().GetReplyCount() != 1 {
		t.Fatalf("after retries: %d replies, summary %v", len(th.GetReplies()), th.GetRoot().GetThread())
	}
}

// TestThreadDeletes: deleting the root keeps a placeholder (threads=1 only) while replies live —
// the root is gone for edits, reactions, forwards, pins and search, the thread reads and takes
// replies; deleting replies recounts last_reply_* and participants; the last one takes the thread,
// its placeholder and the possibility of new replies with it. An edit leaves the aggregate.
func TestThreadDeletes(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	room := textRoom(t, o, ws.GetId(), uniq("del"), false)
	other := textRoom(t, o, ws.GetId(), uniq("to"), false)
	root := sendRetry(t, o, room, "deletedrootneedle")
	g := dialGW(t)
	g.identifyTab(bob.token, "t5")
	openThread(g, room, "")
	r1 := threadReply(t, o, room, root.GetId(), "one", false)
	r2 := threadReply(t, bob, room, root.GetId(), "two", false)
	r3 := threadReply(t, o, room, root.GetId(), "three", false)
	summary := func() *v1.ThreadSummary {
		t.Helper()
		return getThread(t, bob, room, root.GetId(), "", 200).GetRoot().GetThread()
	}
	if s := summary(); s.GetReplyCount() != 3 || s.GetLastReplyId() != r3.GetId() || !slices.Equal(s.GetParticipantIds(), []string{o.id, bob.id}) {
		t.Fatalf("summary: %v", s)
	}
	o.must(200, "PATCH", "/api/messages/"+r3.GetId(), &v1.UpdateMessageRequest{Content: "three, edited"}, nil)
	if s := summary(); s.GetReplyCount() != 3 || s.GetLastReplyId() != r3.GetId() {
		t.Fatalf("an edit changed the summary: %v", s)
	}

	// Forwarding out of a thread works (ADR-0192 §9): the copy is an ordinary message of the
	// target's feed — never a reply — pointing at the reply it came from.
	var fw v1.ForwardMessageResponse
	o.must(201, "POST", "/api/rooms/"+room+"/messages/"+r1.GetId()+"/forward", &v1.ForwardMessageRequest{ToRoomId: other}, &fw)
	if c := fw.GetMessage(); c.GetThreadRootId() != "" || c.GetThreadBroadcast() || c.GetContent() != "one" || c.GetForward().GetMessageId() != r1.GetId() ||
		messageByID(feed(t, bob, other, ""), c.GetId()) == nil {
		t.Fatalf("forwarded copy of a reply: %v", fw.GetMessage())
	}
	// A reply outside the feed has no readers: the room's read markers pass over it (§9).
	bob.must(204, "PUT", "/api/rooms/"+room+"/read", &v1.UpdateReadStateRequest{MessageId: root.GetId(), Seen: true}, nil)
	var rd v1.ListMessageReadersResponse
	o.must(200, "GET", "/api/rooms/"+room+"/messages/"+root.GetId()+"/readers", nil, &rd)
	if len(rd.GetReaders()) != 1 {
		t.Fatalf("readers of the root: %v", rd.GetReaders())
	}
	late := sendRetry(t, o, room, "after the replies")
	bob.must(204, "PUT", "/api/rooms/"+room+"/read", &v1.UpdateReadStateRequest{MessageId: late.GetId(), Seen: true}, nil)
	o.must(200, "GET", "/api/rooms/"+room+"/messages/"+r1.GetId()+"/readers", nil, &rd)
	if len(rd.GetReaders()) != 0 {
		t.Fatalf("readers of a reply outside the feed: %v", rd.GetReaders())
	}

	// The root goes; its thread stays.
	o.must(204, "DELETE", "/api/messages/"+root.GetId(), nil, nil)
	del := g.wait("MESSAGE_DELETE of the root", func(e *v1.DispatchEvent) bool { return e.GetMessageDelete().GetMessageId() == root.GetId() })
	if !del.GetMessageDelete().GetThreadKept() {
		t.Fatal("MESSAGE_DELETE of a root with a thread: thread_kept false")
	}
	if slices.Contains(ids(feed(t, bob, room, "")), root.GetId()) {
		t.Fatal("deleted root in the feed without threads=1")
	}
	stub := messageByID(feed(t, bob, room, "?threads=1"), root.GetId())
	if stub == nil || !stub.GetDeleted() || stub.GetContent() != "" || stub.GetAuthorId() != "" || stub.GetThread().GetReplyCount() != 3 {
		t.Fatalf("placeholder: %v", stub)
	}
	for _, c := range []struct {
		method, path string
		body         proto.Message
	}{
		{"PATCH", "/api/messages/" + root.GetId(), &v1.UpdateMessageRequest{Content: "x"}},
		{"PUT", "/api/messages/" + root.GetId() + "/reactions/" + url.PathEscape("👍"), nil},
		{"PUT", "/api/messages/" + root.GetId() + "/pin", nil},
		{"POST", "/api/rooms/" + room + "/messages/" + root.GetId() + "/forward", &v1.ForwardMessageRequest{ToRoomId: other}},
	} {
		if st := o.do(c.method, c.path, c.body, nil); st != 404 {
			t.Errorf("%s %s on a deleted root: %d, want 404", c.method, c.path, st)
		}
	}
	var found v1.ListMessagesResponse
	bob.must(200, "GET", "/api/rooms/"+room+"/messages?q=deletedrootneedle", nil, &found)
	if len(found.GetMessages()) != 0 {
		t.Fatal("search found the deleted root")
	}
	th := getThread(t, bob, room, root.GetId(), "", 200)
	if !th.GetRoot().GetDeleted() || len(th.GetReplies()) != 3 {
		t.Fatalf("thread of a deleted root: %v", th)
	}
	r4 := threadReply(t, bob, room, root.GetId(), "four, under a deleted root", false)

	// Deleting replies: the newest by o → last is r4 (bob), participants recounted.
	o.must(204, "DELETE", "/api/messages/"+r3.GetId(), nil, nil)
	bob.must(204, "DELETE", "/api/messages/"+r4.GetId(), nil, nil)
	if s := summary(); s.GetReplyCount() != 2 || s.GetLastReplyId() != r2.GetId() || !slices.Equal(s.GetParticipantIds(), []string{bob.id, o.id}) {
		t.Fatalf("summary after deletions: %v", s)
	}
	g.wait("THREAD_UPDATE after a deletion", func(e *v1.DispatchEvent) bool {
		return e.GetThreadUpdate().GetRootId() == root.GetId() && e.GetThreadUpdate().GetThread().GetReplyCount() == 2
	})
	o.must(204, "DELETE", "/api/messages/"+r1.GetId(), nil, nil)
	bob.must(204, "DELETE", "/api/messages/"+r2.GetId(), nil, nil)
	g.wait("THREAD_UPDATE (gone)", func(e *v1.DispatchEvent) bool {
		return e.GetThreadUpdate().GetRootId() == root.GetId() && e.GetThreadUpdate().GetThread() == nil
	})
	var n int
	if err := testDB.Pool.QueryRow(context.Background(), `SELECT count(*) FROM message_threads WHERE root_id = $1`, root.GetId()).Scan(&n); err != nil || n != 0 {
		t.Fatalf("aggregate after the last reply: %d %v", n, err)
	}
	if messageByID(feed(t, bob, room, "?threads=1"), root.GetId()) != nil {
		t.Fatal("placeholder after the last reply")
	}
	getThread(t, bob, room, root.GetId(), "", 404)
	if st, _ := threadReplyErr(t, bob, room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: root.GetId()}); st != 422 {
		t.Fatalf("a new thread under a deleted root: %d", st)
	}
}

// TestThreadRace: replies, deletions of the last reply and of the root in parallel transactions
// never leave a thread without its aggregate, an aggregate without live replies, or a count that
// differs from the live replies.
func TestThreadRace(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	room := textRoom(t, o, ws.GetId(), uniq("race"), false)
	for round := 0; round < 8; round++ {
		root := sendRetry(t, o, room, fmt.Sprintf("race root %d", round))
		first := threadReply(t, o, room, root.GetId(), "first", false)
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			_, _ = postMessage(t, bob, room, &v1.CreateMessageRequest{Content: "racing", ThreadRootId: root.GetId()}, nil)
		}()
		// A client each: do() keeps the last answer on it (a data race under -race otherwise).
		c1, c2 := *o.client, *o.client
		go func() { defer wg.Done(); _ = c1.do("DELETE", "/api/messages/"+first.GetId(), nil, nil) }()
		go func() { defer wg.Done(); _ = c2.do("DELETE", "/api/messages/"+root.GetId(), nil, nil) }()
		wg.Wait()
		var live, count int
		var exists, rootDeleted, stubFlag bool
		if err := testDB.Pool.QueryRow(context.Background(), `SELECT
			(SELECT count(*) FROM messages WHERE thread_root_id = $1 AND deleted_at IS NULL),
			coalesce((SELECT reply_count FROM message_threads WHERE root_id = $1), 0),
			EXISTS (SELECT 1 FROM message_threads WHERE root_id = $1),
			(SELECT deleted_at IS NOT NULL FROM messages WHERE id = $1),
			coalesce((SELECT root_deleted FROM message_threads WHERE root_id = $1), false)`, root.GetId()).
			Scan(&live, &count, &exists, &rootDeleted, &stubFlag); err != nil {
			t.Fatal(err)
		}
		if exists != (live > 0) || count != live || (exists && stubFlag != rootDeleted) {
			t.Fatalf("round %d: live replies %d, aggregate exists %v count %d, root deleted %v flag %v", round, live, exists, count, rootDeleted, stubFlag)
		}
	}
}

// TestThreadPrivacy (ADR-0029, ADR-0078): in a private room the owner and an admin who are not
// invited get 404 on every thread route and no THREAD_* or thread typing event even with the
// thread «open»; an invited member gets them.
func TestThreadPrivacy(t *testing.T) {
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
	gws := map[*user]*gw{}
	for _, u := range []*user{o, admin, invited, plain} {
		g := dialGW(t)
		g.identifyTab(u.token, "t6")
		openThread(g, room, root.GetId()) // a client may claim any pair: the gateway checks VIEW_ROOM
		gws[u] = g
	}
	r := threadReply(t, creator, room, root.GetId(), "private reply", false)
	creatorGW := dialGW(t)
	creatorGW.identifyTab(creator.token, "t7")
	openThread(creatorGW, room, root.GetId())
	creatorGW.send(&v1.GatewayFrame{Op: v1.GatewayOpcode_GATEWAY_OPCODE_TYPING, Payload: &v1.GatewayFrame_Typing{Typing: &v1.Typing{RoomId: room, ThreadRootId: root.GetId()}}})

	gws[invited].wait("THREAD_MESSAGE_CREATE to the invited", func(e *v1.DispatchEvent) bool { return e.GetThreadMessageCreate().GetMessage().GetId() == r.GetId() })
	gws[invited].wait("thread typing to the invited", func(e *v1.DispatchEvent) bool { return e.GetTypingStart().GetThreadRootId() == root.GetId() })
	for _, u := range []*user{o, admin, plain} {
		gws[u].quiet("thread events in a hidden private room", 500*time.Millisecond, threadEvent)
		for _, path := range []string{"/api/rooms/" + room + "/threads/" + root.GetId(), "/api/rooms/" + room + "/threads/" + r.GetId()} {
			if st := u.do("GET", path, nil, nil); st != 404 {
				t.Errorf("GET %s as %s: %d, want 404", path, u.id, st)
			}
		}
		if st := func() int {
			st, _ := postMessage(t, u, room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: root.GetId()}, nil)
			return st
		}(); st != 404 {
			t.Errorf("reply as %s: %d, want 404", u.id, st)
		}
		if st := u.do("GET", "/api/rooms/"+room+"/messages/"+r.GetId(), nil, nil); st != 404 {
			t.Errorf("the reply by id as %s: %d, want 404", u.id, st)
		}
	}
	getThread(t, invited, room, root.GetId(), "", 200)
}

// TestThreadArchiveBlockClear: an archived temporary room's thread reads (200) and takes no reply
// (410); a reply in a DM with a block is 403; «Удалить чат» hides a thread rooted before the mark.
func TestThreadArchiveBlockClear(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	tr := tempRoom(t, o, ws.GetId(), &v1.CreateTempRoomRequest{Name: "tmp", TtlSeconds: 900, Guests: noGuests()}).GetRoom().GetId()
	root := sendRetry(t, o, tr, "temp root")
	threadReply(t, o, tr, root.GetId(), "temp reply", false)
	sqlExec(t, "UPDATE rooms SET archived_at = now(), expires_at = now() WHERE id = $1", tr)
	if th := getThread(t, o, tr, root.GetId(), "", 200); len(th.GetReplies()) != 1 {
		t.Fatalf("archived thread: %v", th)
	}
	if st := func() int {
		st, _ := postMessage(t, o, tr, &v1.CreateMessageRequest{Content: "x", ThreadRootId: root.GetId()}, nil)
		return st
	}(); st != 410 {
		t.Fatalf("reply in an archived room: %d, want 410", st)
	}

	dm := openDM(t, o, bob.id, 201).GetRoom().GetId()
	droot := sendRetry(t, o, dm, "dm root")
	threadReply(t, bob, dm, droot.GetId(), "dm reply", false)
	bob.must(200, "PATCH", "/api/dms/"+dm+"/state", &v1.UpdateDmStateRequest{Cleared: true}, nil)
	getThread(t, bob, dm, droot.GetId(), "", 404)
	getThread(t, o, dm, droot.GetId(), "", 200) // only the one who cleared
	if st := func() int {
		st, _ := postMessage(t, bob, dm, &v1.CreateMessageRequest{Content: "x", ThreadRootId: droot.GetId()}, nil)
		return st
	}(); st != 422 {
		t.Fatalf("reply to a thread before the cleared mark: %d, want 422", st)
	}
	o.must(204, "POST", "/api/me/blocked-users/"+bob.id, nil, nil)
	if st := func() int {
		st, _ := postMessage(t, o, dm, &v1.CreateMessageRequest{Content: "x", ThreadRootId: droot.GetId()}, nil)
		return st
	}(); st != 403 {
		t.Fatalf("reply in a blocked DM: %d, want 403", st)
	}
}

// TestThreadGateway: THREAD_MESSAGE_* and reactions on a reply outside the feed reach only the
// sessions with the thread open; typing with a root only them, typing without a root not them
// unless subscribed to the room; a DM's thread events go the same way on the user channels.
func TestThreadGateway(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	room := textRoom(t, o, ws.GetId(), uniq("gw"), false)
	root := sendRetry(t, o, room, "root")
	open, closed := dialGW(t), dialGW(t)
	open.identifyTab(bob.token, "t8")
	closed.identifyTab(bob.token, "t9")
	openThread(open, room, root.GetId())
	openThread(closed, room, "")

	r := threadReply(t, o, room, root.GetId(), "reply", false)
	open.wait("THREAD_MESSAGE_CREATE", func(e *v1.DispatchEvent) bool { return e.GetThreadMessageCreate().GetMessage().GetId() == r.GetId() })
	o.must(204, "PUT", "/api/messages/"+r.GetId()+"/reactions/"+url.PathEscape("🎉"), nil, nil)
	re := open.wait("reaction on the reply", func(e *v1.DispatchEvent) bool { return e.GetMessageReactionAdd().GetMessageId() == r.GetId() })
	if re.GetMessageReactionAdd().GetThreadRootId() != root.GetId() {
		t.Fatalf("reaction without its thread: %v", re)
	}
	og := dialGW(t)
	og.identifyTab(o.token, "t10")
	og.send(&v1.GatewayFrame{Op: v1.GatewayOpcode_GATEWAY_OPCODE_TYPING, Payload: &v1.GatewayFrame_Typing{Typing: &v1.Typing{RoomId: room, ThreadRootId: root.GetId()}}})
	open.wait("typing in the thread", func(e *v1.DispatchEvent) bool { return e.GetTypingStart().GetThreadRootId() == root.GetId() })
	closed.quiet("thread events on a session without the thread", 400*time.Millisecond, func(e *v1.DispatchEvent) bool {
		return aboutMessage(e, r.GetId()) || e.GetTypingStart().GetThreadRootId() != ""
	})

	// A DM: the same rules on the user channels. Both people follow a new DM thread (CBF-258 S2):
	// bob's every session gets the first reply as an addressee; switched off, only the open one.
	dm := openDM(t, o, bob.id, 201).GetRoom().GetId()
	droot := sendRetry(t, o, dm, "dm root")
	openThread(open, dm, droot.GetId())
	openThread(closed, dm, "")
	first := threadReply(t, o, dm, droot.GetId(), "dm first", false)
	if e := closed.wait("DM THREAD_MESSAGE_CREATE to a follower", func(e *v1.DispatchEvent) bool {
		return e.GetThreadMessageCreate().GetMessage().GetId() == first.GetId()
	}); !e.GetThreadMessageCreate().GetSubscribed() || len(e.GetThreadMessageCreate().GetNotifyUserIds()) != 0 {
		t.Fatalf("DM follower's THREAD_MESSAGE_CREATE: %v", e)
	}
	bob.must(200, "PUT", "/api/rooms/"+dm+"/threads/"+droot.GetId()+"/subscription", &v1.UpdateThreadSubscriptionRequest{Subscribed: false}, nil)
	dr := threadReply(t, o, dm, droot.GetId(), "dm reply", false)
	open.wait("DM THREAD_MESSAGE_CREATE", func(e *v1.DispatchEvent) bool {
		if m := e.GetThreadMessageCreate(); m.GetMessage().GetId() == dr.GetId() {
			if m.GetSubscribed() {
				t.Fatalf("subscribed after switching off: %v", e)
			}
			return true
		}
		return false
	})
	closed.wait("DM THREAD_UPDATE", func(e *v1.DispatchEvent) bool {
		if aboutMessage(e, dr.GetId()) {
			t.Fatalf("a DM reply on a session without the thread: %v", e)
		}
		return e.GetThreadUpdate().GetRootId() == droot.GetId()
	})
	og.send(&v1.GatewayFrame{Op: v1.GatewayOpcode_GATEWAY_OPCODE_TYPING, Payload: &v1.GatewayFrame_Typing{Typing: &v1.Typing{RoomId: dm, ThreadRootId: droot.GetId()}}})
	open.wait("typing in the DM thread", func(e *v1.DispatchEvent) bool { return e.GetTypingStart().GetThreadRootId() == droot.GetId() })
	closed.quiet("DM thread events", 400*time.Millisecond, func(e *v1.DispatchEvent) bool {
		return aboutMessage(e, dr.GetId()) || e.GetTypingStart().GetThreadRootId() != ""
	})
}

// TestThreadsDisabled: with THREADS_ENABLED off a reply is 422 THREADS_DISABLED, the thread page
// 404, READY says threads_enabled false, and a page has no thread summaries.
func TestThreadsDisabled(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	room := textRoom(t, o, ws.GetId(), uniq("off"), false)
	root := sendRetry(t, o, room, "root")
	r := threadReply(t, bob, room, root.GetId(), "while on", false) // o follows it, unread
	testApp.Threads.Store(false)
	defer testApp.Threads.Store(true)
	if ready := dialGW(t).identifyTab(o.token, "t12"); len(ready.GetThreadStates()) != 0 || ready.GetThreadStatesTruncated() {
		t.Fatalf("READY thread states with threads off: %v", ready.GetThreadStates())
	}
	for _, c := range []struct {
		method, path string
		body         proto.Message
	}{
		{"GET", "/api/me/threads?workspace_id=" + ws.GetId(), nil},
		{"PUT", "/api/rooms/" + room + "/threads/" + root.GetId() + "/read", &v1.UpdateThreadReadRequest{ReplyId: r.GetId()}},
		{"PUT", "/api/rooms/" + room + "/threads/" + root.GetId() + "/subscription", &v1.UpdateThreadSubscriptionRequest{Subscribed: false}},
	} {
		if st := o.do(c.method, c.path, c.body, nil); st != 404 {
			t.Fatalf("%s %s with threads off: %d", c.method, c.path, st)
		}
	}
	if st, reason := threadReplyErr(t, o, room, &v1.CreateMessageRequest{Content: "x", ThreadRootId: root.GetId()}); st != 422 || reason != messages.ReasonThreadsDisabled {
		t.Fatalf("reply with threads off: %d %q", st, reason)
	}
	getThread(t, o, room, root.GetId(), "", 404)
	if dialGW(t).identifyTab(o.token, "t11").GetThreadsEnabled() {
		t.Fatal("Ready.threads_enabled with threads off")
	}
	if m := messageByID(feed(t, o, room, "?threads=1"), root.GetId()); m.GetThread() != nil {
		t.Fatalf("a thread summary with threads off: %v", m.GetThread())
	}
}

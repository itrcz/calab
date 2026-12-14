//go:build integration

package app_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protojson"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// Message threads and bots (ADR-0192 §7, CBF-258 S6): a bot gets a reply in a thread — by gateway
// and by webhook — only as an addressee (it follows the thread, is mentioned, or a command in the
// thread addresses it), never its own reply, never notify_user_ids; it reads a thread and answers
// in it over REST; on behalf of its owner (ADR-0106) the answer is the owner's, via the bot.

// postAs posts as any client, waiting out the per-room message rate limit.
func postAs(t *testing.T, c *client, roomID string, req *v1.CreateMessageRequest) (int, *v1.Message) {
	t.Helper()
	for range 20 {
		var r v1.CreateMessageResponse
		req.Nonce = uniq("n")
		st := c.do("POST", "/api/rooms/"+roomID+"/messages", req, &r)
		if st != 429 {
			return st, r.GetMessage()
		}
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatal("post: still rate limited")
	return 0, nil
}

// threadHook is a bot's webhook endpoint that keeps the updates it got.
type threadHook struct {
	mu  sync.Mutex
	got []*v1.BotWebhookUpdate
	raw []string
}

func newThreadHook(t *testing.T, b *bot) *threadHook {
	t.Helper()
	s := &threadHook{}
	ts := httptest.NewTLSServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var u v1.BotWebhookUpdate
		if err := protojson.Unmarshal(body, &u); err != nil {
			t.Errorf("webhook body: %v", err)
		}
		s.mu.Lock()
		s.got, s.raw = append(s.got, &u), append(s.raw, string(body))
		s.mu.Unlock()
	}))
	t.Cleanup(ts.Close)
	botHookCAs.AddCert(ts.Certificate())
	b.must(200, "PUT", "/api/bots/me/webhook", &v1.SetBotWebhookRequest{Url: ts.URL, Secret: "0123456789abcdef-threads"}, nil)
	return s
}

// wait returns the first update matching pred (5 s).
func (s *threadHook) wait(t *testing.T, what string, pred func(*v1.DispatchEvent) bool) (*v1.DispatchEvent, string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		s.mu.Lock()
		for i, u := range s.got {
			if pred(u.GetEvent()) {
				ev, raw := u.GetEvent(), s.raw[i]
				s.mu.Unlock()
				return ev, raw
			}
		}
		s.mu.Unlock()
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("webhook: timeout waiting for %s", what)
	return nil, ""
}

// none asserts that no update so far is about message id.
func (s *threadHook) none(t *testing.T, what, id string) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, u := range s.got {
		if aboutMessage(u.GetEvent(), id) {
			t.Fatalf("webhook got %s: %v", what, u.GetEvent())
		}
	}
}

func threadCreateOf(id string) func(*v1.DispatchEvent) bool {
	return func(e *v1.DispatchEvent) bool { return e.GetThreadMessageCreate().GetMessage().GetId() == id }
}

// TestThreadBotAddressee: a reply nobody addressed to the bot reaches it by neither channel; a
// mention makes it an addressee (and a follower: the next reply comes too); a command in a thread
// is the bot's only — the root's author gets the same reply without Message.command; the bot's own
// reply never comes back. A private room the bot has no access to gives it nothing: no event, a
// mention or a command there addresses nobody, the thread is 404.
func TestThreadBotAddressee(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBot(t, o, wid, "threads")
	b.must(200, "PUT", "/api/bots/me/commands", &v1.SetBotCommandsRequest{Commands: []*v1.BotCommand{{Name: "ping"}}}, nil)
	hook := newThreadHook(t, b)
	gb, og := dialGW(t), dialGW(t)
	gb.identify(b.token)
	og.identifyTab(o.token, "tb1")
	room := textRoom(t, o, wid, uniq("bots"), false)
	root := sendRetry(t, o, room, "root")

	// A bot session cannot open a thread (Subscribe.threads is a person's panel): a reply and a
	// reaction on it do not come by gateway either, as they do not by webhook.
	openThread(gb, room, root.GetId())
	quietR := threadReply(t, bob, room, root.GetId(), "not for the bot", false)
	o.must(204, "PUT", "/api/messages/"+quietR.GetId()+"/reactions/"+url.PathEscape("👍"), nil, nil)
	gb.quiet("a reply of a thread the bot «opened»", 400*time.Millisecond, func(e *v1.DispatchEvent) bool {
		return aboutMessage(e, quietR.GetId()) || e.GetMessageReactionAdd().GetMessageId() == quietR.GetId()
	})
	mention := threadReply(t, bob, room, root.GetId(), "look <@"+b.id+">", false)
	e := gb.wait("the mention", threadCreateOf(mention.GetId())).GetThreadMessageCreate()
	if !e.GetSubscribed() || len(e.GetNotifyUserIds()) != 0 || e.GetMessage().GetThreadRootId() != root.GetId() {
		t.Fatalf("the bot's THREAD_MESSAGE_CREATE: %v", e)
	}
	he, raw := hook.wait(t, "the mention", threadCreateOf(mention.GetId()))
	if !he.GetThreadMessageCreate().GetSubscribed() || strings.Contains(raw, `"notifyUserIds":["`) || !strings.Contains(raw, `"threadRootId"`) {
		t.Fatalf("webhook update: %s", raw)
	}
	hook.none(t, "a reply not addressed to it", quietR.GetId())

	// Mentioned once, the bot follows: the next reply comes without a mention.
	next := threadReply(t, o, room, root.GetId(), "and then", false)
	gb.wait("a reply in a followed thread", threadCreateOf(next.GetId()))
	hook.wait(t, "a reply in a followed thread", threadCreateOf(next.GetId()))
	o.must(200, "PATCH", "/api/messages/"+next.GetId(), &v1.UpdateMessageRequest{Content: "and then!"}, nil)
	hook.wait(t, "an edit in a followed thread", func(e *v1.DispatchEvent) bool {
		u := e.GetThreadMessageUpdate()
		return u.GetMessage().GetId() == next.GetId() && u.GetSubscribed() && len(u.GetNotifyUserIds()) == 0
	})

	// A command in a thread: the bot gets Message.command, the root's author (an addressee) not.
	root2 := sendRetry(t, o, room, "second root")
	threadReply(t, bob, room, root2.GetId(), "warm up", false) // o follows root2
	cmd := threadReply(t, bob, room, root2.GetId(), "/ping@"+b.username+" now", false)
	if c := gb.wait("the command", threadCreateOf(cmd.GetId())).GetThreadMessageCreate().GetMessage().GetCommand(); c.GetName() != "ping" || c.GetArgs() != "now" || c.GetBotUserId() != b.id {
		t.Fatalf("the bot's command: %v", c)
	}
	if he, _ := hook.wait(t, "the command", threadCreateOf(cmd.GetId())); he.GetThreadMessageCreate().GetMessage().GetCommand().GetName() != "ping" {
		t.Fatalf("webhook command: %v", he)
	}
	if e := og.wait("the command for the root's author", threadCreateOf(cmd.GetId())).GetThreadMessageCreate(); e.GetMessage().GetCommand() != nil || !e.GetSubscribed() {
		t.Fatalf("a person got the command: %v", e)
	}
	// The command did not subscribe the bot: a plain reply of root2 does not come.
	plain := threadReply(t, bob, room, root2.GetId(), "thanks", false)

	// The bot reads the thread and answers in it; its own reply never comes back to it.
	th := getThreadAs(t, b.client, room, root2.GetId(), 200)
	if len(th.GetReplies()) != 3 || th.GetRoot().GetThread().GetReplyCount() != 3 {
		t.Fatalf("the bot's thread page: %v", th)
	}
	st, ans := postAs(t, b.client, room, &v1.CreateMessageRequest{Content: "pong", ThreadRootId: root2.GetId()})
	if st != 201 || ans.GetThreadRootId() != root2.GetId() || ans.GetThreadBroadcast() {
		t.Fatalf("the bot's reply: %d %v", st, ans)
	}
	og.wait("the bot's reply", threadCreateOf(ans.GetId()))
	gb.quiet("the bot's own reply or a reply not addressed to it", 400*time.Millisecond, func(e *v1.DispatchEvent) bool {
		return aboutMessage(e, ans.GetId()) || aboutMessage(e, plain.GetId())
	})
	if s := subOf(t, b.id, root2.GetId()); !s.subscribed {
		t.Fatalf("the bot's reply did not subscribe it: %+v", s)
	}
	after := threadReply(t, bob, room, root2.GetId(), "after the bot", false)
	hook.wait(t, "a reply after the bot answered", threadCreateOf(after.GetId()))
	hook.none(t, "its own reply", ans.GetId())
	hook.none(t, "a reply before it followed", plain.GetId())

	// A private room the bot cannot see: nothing, whatever the reply says.
	priv := textRoom(t, o, wid, uniq("private"), true)
	proot := sendRetry(t, o, priv, "private root")
	pm := threadReply(t, o, priv, proot.GetId(), "<@"+b.id+"> /ping", false)
	pc := threadReply(t, o, priv, proot.GetId(), "/ping@"+b.username+" x", false)
	getThreadAs(t, b.client, priv, proot.GetId(), 404)
	last := threadReply(t, bob, room, root2.GetId(), "a marker", false)
	hook.wait(t, "the marker", threadCreateOf(last.GetId()))
	gb.quiet("a private room's replies", 300*time.Millisecond, func(e *v1.DispatchEvent) bool {
		return aboutMessage(e, pm.GetId()) || aboutMessage(e, pc.GetId())
	})
	hook.none(t, "a private room's mention", pm.GetId())
	hook.none(t, "a private room's command", pc.GetId())
	if s := subOf(t, b.id, proot.GetId()); s.ok {
		t.Fatalf("a mention in a hidden room subscribed the bot: %+v", s)
	}
}

func getThreadAs(t *testing.T, c *client, roomID, rootID string, want int) *v1.GetThreadResponse {
	t.Helper()
	var r v1.GetThreadResponse
	c.must(want, "GET", "/api/rooms/"+roomID+"/threads/"+rootID, nil, &r)
	return &r
}

// TestThreadBotDMAndOnBehalf: a DM thread with a bot follows both — the bot gets the person's reply
// by gateway and webhook (user channels); a bot answering on behalf of its owner (ADR-0106) writes
// the owner's reply with via_bot_id, and that subscribes the owner, not the bot.
func TestThreadBotDMAndOnBehalf(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBot(t, o, wid, "dmthreads")
	hook := newThreadHook(t, b)
	gb := dialGW(t)
	gb.identify(b.token)
	dm := openDM(t, bob, b.id, 201).GetRoom().GetId()
	droot := sendRetry(t, bob, dm, "hi bot")
	r := threadReply(t, bob, dm, droot.GetId(), "in a thread", false)
	if e := gb.wait("a DM thread reply", threadCreateOf(r.GetId())).GetThreadMessageCreate(); !e.GetSubscribed() || len(e.GetNotifyUserIds()) != 0 {
		t.Fatalf("DM reply for the bot: %v", e)
	}
	if he, raw := hook.wait(t, "a DM thread reply", threadCreateOf(r.GetId())); !he.GetThreadMessageCreate().GetSubscribed() || strings.Contains(raw, `"notifyUserIds":["`) {
		t.Fatalf("DM webhook: %s", raw)
	}
	st, ans := postAs(t, b.client, dm, &v1.CreateMessageRequest{Content: "answer", ThreadRootId: droot.GetId()})
	if st != 201 {
		t.Fatalf("the bot's DM reply: %d", st)
	}
	gb.quiet("its own DM reply", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return aboutMessage(e, ans.GetId()) })

	// On behalf of the owner.
	if st, _ := setActsAsOwner(o, wid, b.id, true); st != 200 {
		t.Fatalf("acts_as_owner: %d", st)
	}
	room := textRoom(t, o, wid, uniq("behalf"), false)
	root := sendRetry(t, bob, room, "a question")
	st, via := postAs(t, asOwner(b), room, &v1.CreateMessageRequest{Content: "the owner's answer", ThreadRootId: root.GetId()})
	if st != 201 || via.GetAuthorId() != o.id || via.GetViaBotId() != b.id || via.GetThreadRootId() != root.GetId() {
		t.Fatalf("the reply on behalf: %d %v", st, via)
	}
	if s := subOf(t, o.id, root.GetId()); !s.subscribed {
		t.Fatalf("the owner does not follow the thread: %+v", s)
	}
	if s := subOf(t, b.id, root.GetId()); s.ok {
		t.Fatalf("the bot follows a thread it answered on behalf: %+v", s)
	}
	if th := getThread(t, bob, room, root.GetId(), "", 200); len(th.GetReplies()) != 1 || th.GetReplies()[0].GetViaBotId() != b.id {
		t.Fatalf("the thread page: %v", th.GetReplies())
	}
}

// TestThreadDMClearedForcesBroadcast (lead's default, ADR-0192 S6 addendum): in a DM, a reply only
// in a thread whose root is not after the other person's «Удалить чат» mark goes to the feed too —
// they see and hear it as a DM message; a quote of a reply outside the feed stays in the thread.
// Without the mark, or with a root after it, a reply stays in the thread.
func TestThreadDMClearedForcesBroadcast(t *testing.T) {
	o, bob, _, _ := setupTeam(t)
	dm := openDM(t, o, bob.id, 201).GetRoom().GetId()
	droot := sendRetry(t, o, dm, "old root")
	first := threadReply(t, bob, dm, droot.GetId(), "before the clear", false) // no mark: stays in the thread
	o.must(200, "PATCH", "/api/dms/"+dm+"/state", &v1.UpdateDmStateRequest{Cleared: true}, nil)
	og := dialGW(t)
	og.identifyTab(o.token, "fb1")

	st, r := postAs(t, bob.client, dm, &v1.CreateMessageRequest{Content: "after the clear", ThreadRootId: droot.GetId(), ReplyToId: first.GetId()})
	if st != 201 || !r.GetThreadBroadcast() || r.GetThreadRootId() != droot.GetId() || r.GetReplyToId() != "" {
		t.Fatalf("a reply to a cleared peer's thread: %d %v", st, r)
	}
	if m := og.wait("the forced reply in the DM", func(e *v1.DispatchEvent) bool {
		return e.GetMessageCreate().GetMessage().GetId() == r.GetId()
	}).GetMessageCreate().GetMessage(); !m.GetThreadBroadcast() {
		t.Fatalf("MESSAGE_CREATE: %v", m)
	}
	if messageByID(feed(t, o, dm, ""), r.GetId()) == nil {
		t.Fatal("the forced reply is not in the clearer's feed")
	}
	var dms v1.ListDmsResponse
	o.must(200, "GET", "/api/dms", nil, &dms)
	if i := slices.IndexFunc(dms.GetDms(), func(d *v1.DmSummary) bool { return d.GetRoom().GetId() == dm }); i < 0 || dms.GetDms()[i].GetReadState().GetUnreadCount() != 1 {
		t.Fatalf("the clearer's DM is not unread: %v", dms.GetDms())
	}

	// The forced copy keeps the rule of the reply as written: a quote from another thread is refused.
	other := threadReply(t, bob, dm, sendRetry(t, bob, dm, "another root").GetId(), "elsewhere", false)
	if st, _ := postAs(t, bob.client, dm, &v1.CreateMessageRequest{Content: "x", ThreadRootId: droot.GetId(), ReplyToId: other.GetId()}); st != 422 {
		t.Fatalf("a forced reply quoting another thread's reply: %d, want 422", st)
	}
	// A thread started after the mark is the clearer's too: replies stay in it.
	nroot := sendRetry(t, o, dm, "new root")
	threadReply(t, bob, dm, nroot.GetId(), "new thread", false)
	// The clearer's own reply in an old thread is refused, as before (§4).
	if st, _ := postAs(t, o.client, dm, &v1.CreateMessageRequest{Content: "x", ThreadRootId: droot.GetId()}); st != 422 {
		t.Fatalf("the clearer replies in a thread before the mark: %d, want 422", st)
	}
}

// TestThreadMCPTools: an agent reads a thread, answers in it and also to the room, opens a thread
// link — as the bot, with the room's rights; with threads off tools/list has no thread arguments.
func TestThreadMCPTools(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBot(t, o, wid, "mcpthreads")
	room := textRoom(t, o, wid, uniq("mcp"), false)
	root := sendRetry(t, o, room, "the root")
	r1 := threadReply(t, o, room, root.GetId(), "first reply", false)

	text, isErr := mcpTool(t, b, "read", map[string]any{"room": room, "thread": root.GetId()})
	if isErr || !strings.Contains(text, r1.GetId()) || !strings.Contains(text, `"thread":"`+root.GetId()+`"`) {
		t.Fatalf("read thread: %v %s", isErr, text)
	}
	if text, _ = mcpTool(t, b, "read", map[string]any{"room": room}); !strings.Contains(text, `"replies":1`) || strings.Contains(text, r1.GetId()) {
		t.Fatalf("read room: the root's thread / a reply in the feed: %s", text)
	}
	text, isErr = mcpTool(t, b, "send_message", map[string]any{"room": room, "thread": root.GetId(), "text": "from the agent"})
	if isErr || !strings.Contains(text, `"thread":"`+root.GetId()+`"`) {
		t.Fatalf("send in a thread: %v %s", isErr, text)
	}
	text, isErr = mcpTool(t, b, "send_message", map[string]any{"room": room, "thread": root.GetId(), "also_to_room": true, "text": "for everyone"})
	if isErr || !strings.Contains(text, `"also_in_room":true`) {
		t.Fatalf("send also to the room: %v %s", isErr, text)
	}
	if th := getThread(t, o, room, root.GetId(), "", 200); len(th.GetReplies()) != 3 {
		t.Fatalf("the thread after the agent: %v", th.GetReplies())
	}
	link := "https://app.example.com/m/" + room + "/" + root.GetId() + "?thread=" + r1.GetId()
	text, isErr = mcpTool(t, b, "open_link", map[string]any{"url": link})
	if isErr || !strings.Contains(text, `"kind":"thread"`) || !strings.Contains(text, `"message":{`) || !strings.Contains(text, "first reply") {
		t.Fatalf("open_link ?thread=: %v %s", isErr, text)
	}
	// Rights are the bot's: a private room's thread is closed to it, by link too.
	priv := textRoom(t, o, wid, uniq("mcppriv"), true)
	proot := sendRetry(t, o, priv, "hidden")
	threadReply(t, o, priv, proot.GetId(), "hidden reply", false)
	if text, isErr = mcpTool(t, b, "read", map[string]any{"room": priv, "thread": proot.GetId()}); !isErr {
		t.Fatalf("read a hidden thread: %s", text)
	}
	if text, isErr = mcpTool(t, b, "open_link", map[string]any{"url": "https://app.example.com/m/" + priv + "/" + proot.GetId() + "?thread=" + proot.GetId()}); !isErr || !strings.Contains(text, "not found or no access") {
		t.Fatalf("open a hidden thread: %v %s", isErr, text)
	}

	// A hidden root named through a room the bot does see: no thread, and no reply into it.
	if text, isErr = mcpTool(t, b, "read", map[string]any{"room": room, "thread": proot.GetId()}); !isErr || strings.Contains(text, "hidden") {
		t.Fatalf("read a hidden root through another room: %v %s", isErr, text)
	}
	if text, isErr = mcpTool(t, b, "send_message", map[string]any{"room": room, "thread": proot.GetId(), "text": "x"}); !isErr {
		t.Fatalf("reply to a hidden root through another room: %s", text)
	}
	if text, isErr = mcpTool(t, b, "send_message", map[string]any{"room": room, "thread": r1.GetId(), "text": "nested"}); !isErr {
		t.Fatalf("a thread under a reply: %s", text)
	}

	testApp.Threads.Store(false)
	defer testApp.Threads.Store(true)
	// Threads off: the arguments do not exist — read answers with the room, a reply is refused
	// (never posted to the feed instead).
	if text, isErr = mcpTool(t, b, "read", map[string]any{"room": room, "thread": root.GetId()}); isErr || !strings.Contains(text, `"messages"`) {
		t.Fatalf("read with threads off: %v %s", isErr, text)
	}
	if text, isErr = mcpTool(t, b, "send_message", map[string]any{"room": room, "thread": root.GetId(), "text": "off"}); !isErr {
		t.Fatalf("send in a thread with threads off: %s", text)
	}
	_, out := mcpPost(t, b.token, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	for _, x := range out["result"].(map[string]any)["tools"].([]any) {
		d := x.(map[string]any)
		props := d["inputSchema"].(map[string]any)["properties"].(map[string]any)
		if props["thread"] != nil || props["also_to_room"] != nil {
			t.Fatalf("tools/list with threads off: %v", d)
		}
	}
}

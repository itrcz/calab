package mcp

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// ADR-0192 §7: the tools and message threads. With THREADS_ENABLED off nothing about threads
// shows: tools/list is the old one and no search asks for replies.

func threadsOn() *atomic.Bool {
	b := new(atomic.Bool)
	b.Store(true)
	return b
}

func toolProps(t *testing.T, h *Handler, name string) map[string]any {
	t.Helper()
	_, out := post(t, h, &botID, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	for _, x := range out["result"].(map[string]any)["tools"].([]any) {
		d := x.(map[string]any)
		if d["name"] == name {
			return d["inputSchema"].(map[string]any)["properties"].(map[string]any)
		}
	}
	t.Fatalf("no tool %s", name)
	return nil
}

func TestToolListThreads(t *testing.T) {
	h := New("test")
	for _, tool := range []string{"read", "send_message"} {
		if p := toolProps(t, h, tool); p["thread"] != nil || p["also_to_room"] != nil {
			t.Fatalf("%s lists thread arguments with threads off: %v", tool, p)
		}
	}
	h.Threads = threadsOn()
	if p := toolProps(t, h, "read"); p["thread"] == nil || p["room"] == nil {
		t.Fatalf("read with threads on: %v", p)
	}
	if p := toolProps(t, h, "send_message"); p["thread"] == nil || p["also_to_room"] == nil || p["reply_to"] == nil {
		t.Fatalf("send_message with threads on: %v", p)
	}
	h.Threads.Store(false)
	if p := toolProps(t, h, "send_message"); p["thread"] != nil {
		t.Fatal("the shared definitions were changed")
	}
	h.Threads.Store(true)
	_, out := post(t, h, &botID, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	if b, _ := json.Marshal(out["result"].(map[string]any)["tools"]); len(b) > 20100 { // + create_smart_task (CBF-340)
		t.Fatalf("tools/list with threads is %d bytes", len(b))
	}
}

// read thread=, send_message thread= / also_to_room, find and inbox with threads=1: one REST call
// each, the answers name the thread.
func TestThreadTools(t *testing.T) {
	room, root, reply, bcast := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	at := timestamppb.Now()
	f := &fakeAPI{}
	f.reply = func(r *http.Request) (int, proto.Message) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/rooms/" + room + "/threads/" + root:
			if r.URL.Query().Get("limit") != "5" || r.URL.Query().Get("before") != reply {
				t.Errorf("thread page query %v", r.URL.Query())
			}
			return 200, &v1.GetThreadResponse{
				Root: &v1.Message{Id: root, RoomId: room, Content: "root", Thread: &v1.ThreadSummary{ReplyCount: 2, LastReplyAt: at}},
				Replies: []*v1.Message{
					{Id: bcast, RoomId: room, Content: "second", ThreadRootId: root, ThreadBroadcast: true},
					{Id: reply, RoomId: room, Content: "first", ThreadRootId: root},
				},
				HasMore: true, State: &v1.ThreadState{Subscribed: true},
			}
		case "POST /api/rooms/" + room + "/messages":
			var req v1.CreateMessageRequest
			_ = protojson.Unmarshal([]byte(f.body[len(f.body)-1]), &req)
			return 201, &v1.CreateMessageResponse{Message: &v1.Message{Id: uuid.NewString(), RoomId: room,
				ThreadRootId: req.GetThreadRootId(), ThreadBroadcast: req.GetThreadBroadcast()}}
		case "GET /api/search":
			return 200, &v1.SearchResponse{Sections: []*v1.SearchSection{{Items: []*v1.SearchHit{{
				Ref: &v1.SearchHit_Message{Message: &v1.SearchMessageRef{MessageId: reply, RoomId: room, ThreadRootId: root}}}}}}}
		case "GET /api/me/mentions":
			return 200, &v1.ListMessagesResponse{Messages: []*v1.Message{{Id: reply, RoomId: room, Content: "hi", ThreadRootId: root}}}
		case "GET /api/dms", "GET /api/me/task-notices":
			return 200, &v1.ListDmsResponse{}
		}
		t.Fatalf("unexpected %s %s", r.Method, r.URL)
		return 0, nil
	}
	h := New("test")
	h.API = f

	// Threads off: no threads=1 on the searches.
	call(t, h, "find", `{"q":"hi","kind":"messages"}`)
	call(t, h, "inbox", `{}`)
	for _, r := range f.calls {
		if r.URL.Query().Has("threads") {
			t.Fatalf("threads=1 with threads off: %s", r.URL)
		}
	}
	h.Threads = threadsOn()

	text, isErr := call(t, h, "read", `{"room":"`+room+`","thread":"`+root+`","limit":5,"before":"`+reply+`"}`)
	var th struct {
		Root      map[string]any   `json:"root"`
		Replies   []map[string]any `json:"replies"`
		More      bool             `json:"more"`
		Following bool             `json:"following"`
	}
	if isErr || json.Unmarshal([]byte(text), &th) != nil {
		t.Fatalf("read thread: %v %s", isErr, text)
	}
	if th.Root["id"] != root || th.Root["replies"] != float64(2) || th.Root["last_reply_at"] == nil || !th.More || !th.Following ||
		len(th.Replies) != 2 || th.Replies[0]["id"] != reply || th.Replies[0]["thread"] != root || th.Replies[0]["also_in_room"] != nil ||
		th.Replies[1]["also_in_room"] != true {
		t.Fatalf("read thread: %s", text)
	}
	if text, isErr = call(t, h, "read", `{"thread":"`+root+`"}`); !isErr || !strings.Contains(text, "room") {
		t.Fatalf("read thread without room: %v %s", isErr, text)
	}

	text, isErr = call(t, h, "send_message", `{"room":"`+room+`","thread":"`+root+`","text":"ok"}`)
	if isErr || !strings.Contains(text, `"thread":"`+root+`"`) || strings.Contains(text, "also_in_room") {
		t.Fatalf("send in a thread: %v %s", isErr, text)
	}
	if b := f.body[len(f.body)-1]; !strings.Contains(b, `"threadRootId":"`+root+`"`) || strings.Contains(b, "threadBroadcast") {
		t.Fatalf("request %s", b)
	}
	text, isErr = call(t, h, "send_message", `{"room":"`+room+`","thread":"`+root+`","also_to_room":true,"text":"ok"}`)
	if isErr || !strings.Contains(text, `"also_in_room":true`) || !strings.Contains(f.body[len(f.body)-1], `"threadBroadcast":true`) {
		t.Fatalf("send also to the room: %v %s", isErr, text)
	}
	if _, isErr = call(t, h, "send_message", `{"room":"`+room+`","also_to_room":true,"text":"ok"}`); !isErr {
		t.Fatal("also_to_room without thread")
	}

	n := len(f.calls)
	text, _ = call(t, h, "find", `{"q":"hi","kind":"messages"}`)
	if !strings.Contains(text, `"thread":"`+root+`"`) || f.calls[n].URL.Query().Get("threads") != "1" {
		t.Fatalf("find: %s %s", text, f.calls[n].URL)
	}
	n = len(f.calls)
	text, _ = call(t, h, "inbox", `{}`)
	asked := false
	for _, r := range f.calls[n:] {
		if r.URL.Path == "/api/me/mentions" {
			asked = r.URL.Query().Get("threads") == "1"
		}
	}
	if !asked || !strings.Contains(text, `"thread":"`+root+`"`) {
		t.Fatalf("inbox: %v %s", asked, text)
	}
}

// open_link ?thread=: the thread, and the linked reply; threads off — the root, as an older app.
func TestOpenThreadLink(t *testing.T) {
	f := newOpenFixture()
	root, reply := f.msg, uuid.NewString()
	l, err := parseLink("https://app.calab.io/m/"+f.room+"/"+root+"?thread="+strings.ToUpper(reply), openHosts)
	if err != nil || l != (calabLink{kind: "message", id: f.room, msg: root, thread: reply}) {
		t.Fatalf("parse: %+v %v", l, err)
	}
	if l, _ := parseLink("calab://m/"+f.room+"/"+root+"?thread=x", openHosts); l.thread != "" {
		t.Fatalf("a malformed thread: %+v", l)
	}
	h := f.handler(t)
	inner := h.API.(*fakeAPI)
	base := inner.reply
	inner.reply = func(r *http.Request) (int, proto.Message) {
		switch r.URL.Path {
		case "/api/rooms/" + f.room + "/threads/" + root:
			return 200, &v1.GetThreadResponse{Root: &v1.Message{Id: root, RoomId: f.room, Content: "see the plan"},
				Replies: []*v1.Message{{Id: reply, RoomId: f.room, Content: "the answer", ThreadRootId: root}}}
		case "/api/rooms/" + f.room + "/messages/" + reply:
			return 200, &v1.Message{Id: reply, RoomId: f.room, Content: "the answer", ThreadRootId: root}
		}
		return base(r)
	}
	link := "https://app.calab.io/m/" + f.room + "/" + root + "?thread=" + reply
	if out := openJSON(t, h, link); out["kind"] != "message" || out["message"].(map[string]any)["id"] != root {
		t.Fatalf("threads off: %v", out)
	}
	h.Threads = threadsOn()
	out := openJSON(t, h, link)
	if out["kind"] != "thread" || out["url"] != link || out["root"].(map[string]any)["id"] != root ||
		out["message"].(map[string]any)["id"] != reply || out["room"].(map[string]any)["name"] != "general" {
		t.Fatalf("threads on: %v", out)
	}
	whole := openJSON(t, h, "https://app.calab.io/m/"+f.room+"/"+root+"?thread="+root)
	if whole["kind"] != "thread" || whole["message"] != nil || len(whole["replies"].([]any)) != 1 {
		t.Fatalf("the whole thread: %v", whole)
	}
}

package mcp

import (
	"net/http"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// find kind=rooms lists the caller's DMs by the other person's name, outside any workspace.
func TestFindRoomsDMs(t *testing.T) {
	f := newTaskFixture()
	dmCalls := 0
	fa := f.api(t, func(r *http.Request, _ string) (int, proto.Message, bool) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/workspaces/" + f.ws + "/rooms":
			return 200, &v1.ListRoomsResponse{Rooms: []*v1.Room{{Id: "r-gen", Name: "Общий", Type: v1.RoomType_ROOM_TYPE_TEXT}}}, true
		case "GET /api/dms":
			dmCalls++
			return 200, &v1.ListDmsResponse{Dms: []*v1.DmSummary{
				{Room: &v1.Room{Id: "dm-ann", Type: v1.RoomType_ROOM_TYPE_DM}, Peer: &v1.User{Id: f.ann, DisplayName: "Анна Петрова"}},
				{Room: &v1.Room{Id: "dm-bob", Type: v1.RoomType_ROOM_TYPE_DM}, Peer: &v1.User{Id: f.bob, DisplayName: "Bob"}},
			}}, true
		}
		return 0, nil, false
	})
	h := New("test")
	h.API = fa

	text, isErr := call(t, h, "find", `{"kind":"rooms","q":"анна"}`)
	if isErr || !strings.Contains(text, `"id":"dm-ann"`) || !strings.Contains(text, `"type":"dm"`) || !strings.Contains(text, `"with":"`+f.ann+`"`) ||
		strings.Contains(text, "dm-bob") || strings.Contains(text, "r-gen") {
		t.Fatalf("dm by name: %v %s", isErr, text)
	}
	// Empty q: workspace rooms first, then DMs, within the limit.
	if text, isErr = call(t, h, "find", `{"kind":"rooms","limit":2}`); isErr || !strings.Contains(text, "r-gen") || !strings.Contains(text, "dm-ann") || strings.Contains(text, "dm-bob") {
		t.Fatalf("limit: %v %s", isErr, text)
	}
	// A workspace filter: DMs belong to none.
	n := dmCalls
	if text, isErr = call(t, h, "find", `{"kind":"rooms","q":"анна","workspace":"`+f.ws+`"}`); isErr || strings.Contains(text, "dm-ann") || dmCalls != n {
		t.Fatalf("workspace: %v %s", isErr, text)
	}
}

// get_task_attachment with room: a file of a room's message (a DM), by message or by scan.
func TestGetRoomAttachment(t *testing.T) {
	f := newTaskFixture()
	msg := &v1.Message{Id: "m-dm", RoomId: "dm-1", Attachments: []*v1.FileMeta{
		{Id: "f-sql", Name: "beeline_msk_sql.zip", Mime: "application/zip", Size: 4858, Sha256: "fb93"}}}
	var paths []string
	fa := f.api(t, func(r *http.Request, _ string) (int, proto.Message, bool) {
		paths = append(paths, r.Method+" "+r.URL.Path)
		switch r.Method + " " + r.URL.Path {
		case "GET /api/rooms/dm-1/messages":
			return 200, &v1.ListMessagesResponse{Messages: []*v1.Message{{Id: "m-2", RoomId: "dm-1"}, msg}}, true
		case "GET /api/rooms/dm-1/messages/m-dm":
			return 200, msg, true
		case "GET /api/rooms/dm-1/messages/m-2":
			return 200, &v1.Message{Id: "m-2", RoomId: "dm-1"}, true
		}
		return 0, nil, false
	})
	h := linked(fa)

	bs, isErr := blocks(t, h, `{"room":"dm-1","file":"beeline_msk_sql.zip"}`)
	meta := metaOf(t, bs)
	if isErr || meta["file"] != "f-sql" || meta["room"] != "dm-1" || meta["message"] != "m-dm" || meta["task"] != nil ||
		!strings.HasPrefix(meta["download_url"].(string), "https://app.example.com/api/mcp/file/") {
		t.Fatalf("scan: %v %v", isErr, bs)
	}
	if bs, isErr = blocks(t, h, `{"room":"dm-1","message":"m-dm","file":"f-sql"}`); isErr || metaOf(t, bs)["message"] != "m-dm" {
		t.Fatalf("by message: %v %v", isErr, bs)
	}
	for _, c := range []struct{ args, want string }{
		{`{"room":"dm-1","message":"m-2","file":"f-sql"}`, "is not attached to message m-2 of room dm-1"},
		{`{"room":"dm-1","file":"other.zip"}`, "or its latest 100 messages; for an older one give message"},
		{`{"file":"f-sql"}`, "give task or room"},
		{`{"task":"DEV-7","room":"dm-1","file":"f-sql"}`, "give task or room"},
	} {
		if bs, isErr = blocks(t, h, c.args); !isErr || !strings.Contains(bs[0]["text"].(string), c.want) {
			t.Errorf("%s: %v %v", c.args, isErr, bs)
		}
	}
	for _, p := range paths {
		if strings.HasPrefix(p, "GET /api/files/") {
			t.Fatalf("a binary file was downloaded: %v", paths)
		}
	}
}

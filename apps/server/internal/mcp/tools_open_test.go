package mcp

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// open_link (CBF-196): the link parser, the answers per kind, one refusal for hidden objects.

var openHosts = []string{"app.calab.io", "app.calab.ru"}

func TestParseLink(t *testing.T) {
	page := "0193a6b2-7c4d-7e8f-9a0b-1c2d3e4f5a6b"
	room, msg := "0193a6b2-0000-7000-8000-000000000001", "0193a6b2-0000-7000-8000-000000000002"
	ok := []struct {
		in   string
		want calabLink
	}{
		{"https://app.calab.io/wiki/" + page, calabLink{kind: "wiki", id: page}},
		{"https://app.calab.ru/wiki/" + page, calabLink{kind: "wiki", id: page}},
		{"https://app.calab.io/wiki/" + page + "/", calabLink{kind: "wiki", id: page}},
		{"https://app.calab.io/wiki/" + page + "?from=chat#h-2", calabLink{kind: "wiki", id: page}},
		{"  HTTPS://APP.CALAB.IO/WIKI/" + strings.ToUpper(page) + "  ", calabLink{kind: "wiki", id: page}},
		{"http://app.calab.io/wiki/" + page, calabLink{kind: "wiki", id: page}},
		{"app.calab.io/wiki/" + page, calabLink{kind: "wiki", id: page}},
		{"<https://app.calab.io/wiki/" + page + ">", calabLink{kind: "wiki", id: page}},
		{"calab://wiki/" + page, calabLink{kind: "wiki", id: page}},
		{"https://app.calab.io/t/dev-12", calabLink{kind: "task", id: "DEV-12"}},
		{"https://app.calab.ru/t/DEV-12/?x=1", calabLink{kind: "task", id: "DEV-12"}},
		{"https://app.calab.io/m/" + room + "/" + msg, calabLink{kind: "message", id: room, msg: msg}},
		{"https://app.calab.io/disk/" + page + "#x", calabLink{kind: "disk", id: page}},
	}
	for _, c := range ok {
		got, err := parseLink(c.in, openHosts)
		if err != nil || got != c.want {
			t.Errorf("%q: %+v %v, want %+v", c.in, got, err, c.want)
		}
	}
	bad := []string{
		"", "https://evil.example.com/wiki/" + page, "https://app.calab.io.evil.com/wiki/" + page,
		"https://user@app.calab.io/wiki/" + page, "https://app.calab.io/b/" + page, "https://app.calab.io/wiki/abc",
		"https://app.calab.io/wiki/" + page + "/edit", "https://app.calab.io/", "https://app.calab.io/t/12",
		"https://app.calab.io/m/" + room, "javascript:alert(1)", "ftp://app.calab.io/wiki/" + page,
		"https://app.calab.io/wiki/" + strings.ReplaceAll(page, "-", ""),
		// Host tricks: the host must be one of the app's own, exactly.
		"https://app.calab.io@evil.example.com/wiki/" + page, "https://app.calab.io:pw@evil.example.com/wiki/" + page,
		`https://evil.example.com\@app.calab.io/wiki/` + page, `https://app.calab.io\.evil.example.com/wiki/` + page,
		"https://app.calab.io:8443/wiki/" + page, "https://app.calab.io./wiki/" + page, "//evil.example.com/wiki/" + page,
		"https://evil.example.com/https://app.calab.io/wiki/" + page, "https://evil.example.com/?u=https://app.calab.io/wiki/" + page,
		"https://xn--pp-7ka.calab.io/wiki/" + page, "https://аpp.calab.io/wiki/" + page, // a Cyrillic «а»
		// Path tricks: only the four fixed shapes, the id a plain UUID — nothing else reaches a route.
		"https://app.calab.io/wiki/..%2F..%2Fapi%2Fusers%2Fme", "https://app.calab.io/wiki/" + page + "%2Fpermissions",
		"https://app.calab.io/wiki/" + page + "/../../api/users/me", "https://app.calab.io/wiki/%2e%2e/" + page,
		"https://app.calab.io/api/wiki/pages/" + page + "/content", "https://app.calab.io/disk/" + page + "/permissions",
		"https://app.calab.io/m/" + room + "/" + msg + "/reactions", "https://app.calab.io/t/DEV-1%2F..%2F..%2Fapi",
		"https://app.calab.io/wiki/{" + page + "}", "https://app.calab.io/wiki/urn:uuid:" + page,
		// calab:// carries the kind as its host; no other shape.
		"calab://evil.example.com/wiki/" + page, "calab://wiki/" + page + "/../x", "calab:wiki/" + page, "calab://user@wiki/" + page,
		"calab://api/wiki/pages/" + page,
	}
	for _, in := range bad {
		_, err := parseLink(in, openHosts)
		if err == nil || !strings.Contains(err.Error(), "unsupported link") || !strings.Contains(err.Error(), "/wiki/<id>") ||
			!strings.Contains(err.Error(), "app.calab.io, app.calab.ru") {
			t.Errorf("%q: %v", in, err)
		}
	}
}

// openFixture serves the REST routes open_link calls; refuse makes a path answer status.
type openFixture struct {
	ws, page, child, grand, task, room, msg, folder, file string
	markdown                                              *string
	refuse                                                map[string]int
}

func newOpenFixture() *openFixture {
	md := "# Plan\n\nSee [the child](/wiki/CHILD) and [/wiki/CHILD](/wiki/CHILD), task https://app.calab.ru/t/dev-7.\n" +
		"Also [me](/wiki/PAGE), [Disk](https://app.calab.io/disk/FILE), https://github.com/x/y and https://evil.example.com/wiki/CHILD."
	f := &openFixture{ws: uuid.NewString(), page: uuid.NewString(), child: uuid.NewString(), grand: uuid.NewString(), task: "DEV-7",
		room: uuid.NewString(), msg: uuid.NewString(), folder: uuid.NewString(), file: uuid.NewString(), refuse: map[string]int{}}
	md = strings.NewReplacer("CHILD", f.child, "PAGE", f.page, "FILE", f.file).Replace(md)
	f.markdown = &md
	return f
}

func (f *openFixture) handler(t *testing.T) *Handler {
	h := New("test")
	h.Origins = []string{"https://app.calab.io", "https://app.calab.ru"}
	at := timestamppb.Now()
	h.API = &fakeAPI{reply: func(r *http.Request) (int, proto.Message) {
		if st := f.refuse[r.URL.Path]; st != 0 {
			return st, &v1.ApiError{Code: v1.ErrorCode_ERROR_CODE_NOT_FOUND, Message: "page not found"}
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /api/wiki/pages/" + f.page + "/content":
			return 200, &v1.WikiPageContentResponse{Page: &v1.WikiPage{Id: f.page, WorkspaceId: f.ws, Title: "Plan", HasChildren: true, UpdatedAt: at},
				Markdown: f.markdown, PlainText: "Plan\nSee the child"}
		case "GET /api/workspaces/" + f.ws + "/wiki/pages":
			if r.URL.Query().Get("parent") != f.page || r.URL.Query().Get("limit") != "50" {
				t.Errorf("children query %v", r.URL.Query())
			}
			return 200, &v1.ListWikiPagesResponse{Pages: []*v1.WikiPage{{Id: f.child, Title: "Child", HasChildren: true}, {Id: f.grand, Title: "Other"}}, NextCursor: "c"}
		case "GET /api/rooms/" + f.room:
			return 200, &v1.GetRoomResponse{Room: &v1.Room{Id: f.room, Name: "general", WorkspaceId: f.ws, Type: v1.RoomType_ROOM_TYPE_TEXT}}
		case "GET /api/rooms/" + f.room + "/messages/" + f.msg:
			return 200, &v1.Message{Id: f.msg, RoomId: f.room, Content: "see the plan", AuthorId: "u1", CreatedAt: at}
		case "GET /api/disk/items/" + f.folder:
			return 200, &v1.DiskItemResponse{Item: &v1.DiskItem{Id: f.folder, WorkspaceId: f.ws, Kind: v1.DiskItemKind_DISK_ITEM_KIND_FOLDER, Name: "Docs", FolderFiles: 1}}
		case "GET /api/workspaces/" + f.ws + "/disk/items":
			return 200, &v1.ListDiskItemsResponse{Items: []*v1.DiskItem{{Id: f.file, Kind: v1.DiskItemKind_DISK_ITEM_KIND_FILE, Name: "spec.pdf",
				File: &v1.FileMeta{Mime: "application/pdf", Size: 1234}}}}
		case "GET /api/disk/items/" + f.file:
			return 200, &v1.DiskItemResponse{Item: &v1.DiskItem{Id: f.file, WorkspaceId: f.ws, ParentId: f.folder, Kind: v1.DiskItemKind_DISK_ITEM_KIND_FILE,
				Name: "spec.pdf", File: &v1.FileMeta{Mime: "application/pdf", Size: 1234}}}
		}
		t.Fatalf("unexpected %s %s", r.Method, r.URL)
		return 0, nil
	}}
	return h
}

func openJSON(t *testing.T, h *Handler, link string) map[string]any {
	t.Helper()
	b, _ := json.Marshal(map[string]any{"url": link})
	text, isErr := call(t, h, "open_link", string(b))
	var out map[string]any
	if isErr || json.Unmarshal([]byte(text), &out) != nil {
		t.Fatalf("open_link %s: %v %s", link, isErr, text)
	}
	return out
}

func TestOpenLinkWiki(t *testing.T) {
	f := newOpenFixture()
	h := f.handler(t)
	out := openJSON(t, h, "https://APP.calab.ru/wiki/"+strings.ToUpper(f.page)+"/?utm=1#top")
	md, _ := out["markdown"].(string)
	child := "https://app.calab.io/wiki/" + f.child
	if out["kind"] != "wiki_page" || out["title"] != "Plan" || out["url"] != "https://app.calab.io/wiki/"+f.page ||
		!strings.Contains(md, "[the child]("+child+")") || !strings.Contains(md, "["+child+"]("+child+")") || strings.Contains(md, "](/wiki/") {
		t.Fatalf("page: %v", out)
	}
	// The Calab links of the page, canonical, once each, without the page itself or foreign hosts.
	links, _ := out["links"].([]any)
	want := []string{child, "https://app.calab.io/t/DEV-7", "https://app.calab.io/disk/" + f.file}
	if len(links) != len(want) {
		t.Fatalf("links %v", links)
	}
	for i, l := range want {
		if links[i] != l {
			t.Fatalf("links %v, want %v", links, want)
		}
	}
	kids, _ := out["children"].([]any)
	if len(kids) != 2 || kids[0].(map[string]any)["url"] != child || kids[0].(map[string]any)["has_children"] != true || out["more_children"] != true {
		t.Fatalf("children %v", out)
	}

	// A page whose last snapshot has no Markdown: its plain text, said so.
	f.markdown = nil
	out = openJSON(t, h, "https://app.calab.io/wiki/"+f.page)
	if out["text"] != "Plan\nSee the child" || out["markdown"] != nil || out["note"] == nil || out["links"] != nil {
		t.Fatalf("plain text page: %v", out)
	}
}

// A hidden or missing object is one answer, the same for 404 and 403, naming nothing but the link.
func TestOpenLinkHidden(t *testing.T) {
	f := newOpenFixture()
	h := f.handler(t)
	for path, st := range map[string]int{"/api/wiki/pages/" + f.page + "/content": 404, "/api/disk/items/" + f.file: 403, "/api/rooms/" + f.room: 404} {
		f.refuse = map[string]int{path: st}
		var link string
		switch {
		case strings.HasPrefix(path, "/api/wiki"):
			link = "https://app.calab.io/wiki/" + f.page
		case strings.HasPrefix(path, "/api/disk"):
			link = "https://app.calab.io/disk/" + f.file
		default:
			link = "https://app.calab.io/m/" + f.room + "/" + f.msg
		}
		text, isErr := call(t, h, "open_link", `{"url":"`+link+`"}`)
		if !isErr || text != "not found or no access: "+link {
			t.Fatalf("%s %d: %v %q", path, st, isErr, text)
		}
	}
	// A foreign host or an unknown path: never sent to the API.
	text, isErr := call(t, h, "open_link", `{"url":"https://evil.example.com/wiki/`+f.page+`"}`)
	if !isErr || !strings.Contains(text, "unsupported link") || !strings.Contains(text, "/disk/<id>") {
		t.Fatalf("foreign: %q", text)
	}
	if text, isErr = call(t, h, "open_link", `{"url":"https://app.calab.io/settings/mcp"}`); !isErr || !strings.Contains(text, "unsupported link") {
		t.Fatalf("unknown path: %q", text)
	}
	if text, isErr = call(t, h, "open_link", `{}`); !isErr || text != "url is required" {
		t.Fatalf("no url: %q", text)
	}
}

func TestOpenLinkDiskAndMessage(t *testing.T) {
	f := newOpenFixture()
	h := f.handler(t)
	out := openJSON(t, h, "https://app.calab.io/disk/"+f.folder)
	items, _ := out["items"].([]any)
	if out["kind"] != "disk_folder" || out["name"] != "Docs" || len(items) != 1 ||
		items[0].(map[string]any)["url"] != "https://app.calab.io/disk/"+f.file || items[0].(map[string]any)["mime"] != "application/pdf" {
		t.Fatalf("folder: %v", out)
	}
	out = openJSON(t, h, "https://app.calab.io/disk/"+f.file)
	if out["kind"] != "disk_file" || out["size"] != float64(1234) || out["parent"] != "https://app.calab.io/disk/"+f.folder || out["note"] == nil {
		t.Fatalf("file: %v", out)
	}
	out = openJSON(t, h, "https://app.calab.ru/m/"+f.room+"/"+f.msg)
	m, _ := out["message"].(map[string]any)
	if out["kind"] != "message" || m["text"] != "see the plan" || out["room"].(map[string]any)["name"] != "general" {
		t.Fatalf("message: %v", out)
	}
}

func TestOpenLinkTask(t *testing.T) {
	f := newTaskFixture()
	h := New("test")
	h.Origins = []string{"https://app.calab.io"}
	h.API = f.api(t, func(*http.Request, string) (int, proto.Message, bool) { return 0, nil, false })
	text, isErr := call(t, h, "open_link", `{"url":"https://app.calab.io/t/dev-7"}`)
	var out map[string]any
	if isErr || json.Unmarshal([]byte(text), &out) != nil || out["kind"] != "task" || out["key"] != "DEV-7" || out["url"] != "https://app.calab.io/t/DEV-7" {
		t.Fatalf("task: %v %s", isErr, text)
	}
	// A link with a key from before a move (CBF-349): the answer names the address it has now.
	f.task.Key = "GA-98"
	text, isErr = call(t, h, "open_link", `{"url":"https://app.calab.io/t/DEV-7"}`)
	if isErr || json.Unmarshal([]byte(text), &out) != nil || out["key"] != "GA-98" || out["url"] != "https://app.calab.io/t/GA-98" {
		t.Fatalf("former key: %v %s", isErr, text)
	}
}

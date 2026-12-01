//go:build integration

package app_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// open_link (CBF-196) through a person's MCP connection (OAuth: the inner routes are an
// allowlist): a wiki page as Markdown with its children and links, a task, a message, a Disk
// folder; a hidden page and a missing one give the same answer; a foreign link is refused.
func TestMCPOpenLink(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	cid := mcpRegister(t, mcpTestRedirect)
	f := mcpAuthorize(t, cid)
	access, _ := mcpExchange(t, f, codeOf(t, f.consent(t, bob.token, f.cookie, true, 200)))

	newPage := func(parent, title string) string {
		var pg v1.WikiPageResponse
		o.must(201, "POST", "/api/workspaces/"+wid+"/wiki/pages", &v1.CreateWikiPageRequest{ParentId: parent, Title: title}, &pg)
		return pg.GetPage().GetId()
	}
	plan := newPage("", "Plan")
	child := newPage(plan, "Child")
	secret := newPage(plan, "Secret")
	o.must(200, "PUT", "/api/wiki/pages/"+secret+"/permissions", &v1.UpdateWikiPermissionsRequest{Restricted: proto.Bool(true)}, nil)
	board := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Ops", Key: "MOL"}, 201)
	task := createTask(t, o, board.GetId(), &v1.CreateTaskRequest{Title: "Rollout"}, 201)

	// The page's last snapshot (the sync socket's SNAPSHOT_POST stores these; set directly here).
	md := "# Plan\n\nSee [Child](/wiki/" + child + "), task https://app.example.ru/t/" + strings.ToLower(task.GetKey()) +
		" and [secret](/wiki/" + secret + ")."
	if _, err := testDB.Pool.Exec(context.Background(), `UPDATE wiki_pages SET markdown = $2, plain_text = 'Plan' WHERE id = $1`, plan, md); err != nil {
		t.Fatal(err)
	}
	if _, err := testDB.Pool.Exec(context.Background(), `UPDATE wiki_pages SET plain_text = 'top secret words' WHERE id = $1`, secret); err != nil {
		t.Fatal(err)
	}

	text := mcpToolText(t, access, "open_link", map[string]any{"url": "https://ALIAS.example.org/wiki/" + strings.ToUpper(plan) + "/?x=1#h"})
	var page struct {
		Kind, Title, Markdown, URL string
		Links                      []string
		Children                   []struct{ Title, URL string }
	}
	if err := json.Unmarshal([]byte(text), &page); err != nil {
		t.Fatal(err)
	}
	base := "https://app.example.com"
	if page.Kind != "wiki_page" || page.Title != "Plan" || page.URL != base+"/wiki/"+plan ||
		!strings.Contains(page.Markdown, "[Child]("+base+"/wiki/"+child+")") {
		t.Fatalf("page: %s", text)
	}
	want := []string{base + "/wiki/" + child, base + "/t/" + task.GetKey(), base + "/wiki/" + secret}
	if strings.Join(page.Links, " ") != strings.Join(want, " ") {
		t.Fatalf("links %v, want %v", page.Links, want)
	}
	// Only the children bob sees: the restricted one is not listed.
	if len(page.Children) != 1 || page.Children[0].Title != "Child" || page.Children[0].URL != base+"/wiki/"+child || strings.Contains(text, "Secret") {
		t.Fatalf("children: %s", text)
	}

	// The hidden page and a page that does not exist: the same answer, nothing of the page in it.
	hidden := mcpToolErr(t, access, "open_link", map[string]any{"url": base + "/wiki/" + secret})
	if hidden != "not found or no access: "+base+"/wiki/"+secret || strings.Contains(hidden, "secret words") {
		t.Fatalf("hidden: %q", hidden)
	}
	missing := "0193a6b2-0000-7000-8000-00000000dead"
	if got := mcpToolErr(t, access, "open_link", map[string]any{"url": base + "/wiki/" + missing}); got != "not found or no access: "+base+"/wiki/"+missing {
		t.Fatalf("missing: %q", got)
	}
	// The owner opens the same hidden page (the route's own check, not the tool's).
	fo := mcpAuthorize(t, cid)
	accessO, _ := mcpExchange(t, fo, codeOf(t, fo.consent(t, o.token, fo.cookie, true, 200)))
	if got := mcpToolText(t, accessO, "open_link", map[string]any{"url": base + "/wiki/" + secret}); !strings.Contains(got, "top secret words") || !strings.Contains(got, `"note"`) {
		t.Fatalf("owner, plain-text page: %s", got)
	}

	// A task by key, a message, a Disk folder.
	if got := mcpToolText(t, access, "open_link", map[string]any{"url": "https://app.example.ru/t/" + task.GetKey()}); !strings.Contains(got, `"kind":"task"`) || !strings.Contains(got, "Rollout") {
		t.Fatalf("task: %s", got)
	}
	room := textRoom(t, o, wid, uniq("mcp-open-"), false)
	m := send(t, o, room, "the plan is in the wiki", "")
	if got := mcpToolText(t, access, "open_link", map[string]any{"url": base + "/m/" + room + "/" + m.GetId()}); !strings.Contains(got, "the plan is in the wiki") {
		t.Fatalf("message: %s", got)
	}
	priv := textRoom(t, o, wid, uniq("mcp-open-priv-"), true)
	pm := send(t, o, priv, "private words", "")
	if got := mcpToolErr(t, access, "open_link", map[string]any{"url": base + "/m/" + priv + "/" + pm.GetId()}); strings.Contains(got, "private") || !strings.HasPrefix(got, "not found or no access") {
		t.Fatalf("private message: %q", got)
	}
	var folder v1.DiskItemResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/disk/folders", &v1.CreateDiskFolderRequest{Name: "Reports"}, &folder)
	var sub v1.DiskItemResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/disk/folders", &v1.CreateDiskFolderRequest{ParentId: folder.GetItem().GetId(), Name: "2026"}, &sub)
	if got := mcpToolText(t, access, "open_link", map[string]any{"url": base + "/disk/" + folder.GetItem().GetId()}); !strings.Contains(got, `"kind":"disk_folder"`) ||
		!strings.Contains(got, base+"/disk/"+sub.GetItem().GetId()) {
		t.Fatalf("folder: %s", got)
	}

	// A foreign host and a path open_link does not open.
	if got := mcpToolErr(t, access, "open_link", map[string]any{"url": "https://evil.example.net/wiki/" + plan}); !strings.Contains(got, "unsupported link") ||
		!strings.Contains(got, "app.example.com") {
		t.Fatalf("foreign: %q", got)
	}
	if got := mcpToolErr(t, access, "open_link", map[string]any{"url": base + "/b/" + board.GetId()}); !strings.Contains(got, "unsupported link") {
		t.Fatalf("board link: %q", got)
	}
}

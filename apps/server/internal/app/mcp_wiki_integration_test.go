//go:build integration

package app_test

import (
	"encoding/json"
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// The wiki tools (CBF-276): a bot writes pages as Markdown through MCP — create with content,
// append, replace, the title and the move, the trash — and reads them back (list, page, search).
// The inner routes are an allowlist, so every REST call the tools make runs here.
func TestMCPWikiBot(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBot(t, o, wid, "wikiwriter")

	// Create with content: the page and its Markdown land, the caller owns the page.
	text, isErr := mcpTool(t, b, "wiki_page", map[string]any{"action": "create", "workspace": wid, "title": "Runbook", "icon": "🧭", "markdown": "# Runbook\n\nDeploy **at night**."})
	if isErr {
		t.Fatalf("create: %s", text)
	}
	var created struct{ ID, Title, Workspace string }
	if err := json.Unmarshal([]byte(text), &created); err != nil || created.ID == "" {
		t.Fatalf("create: %s", text)
	}
	var content v1.WikiPageContentResponse
	b.must(200, "GET", "/api/wiki/pages/"+created.ID+"/content", nil, &content)
	if content.GetMarkdown() != "# Runbook\n\nDeploy **at night**." || content.GetPage().GetContentRev() != 1 || content.GetPage().GetOwnerId() != b.id {
		t.Fatalf("after create: %q rev %d owner %s", content.GetMarkdown(), content.GetPage().GetContentRev(), content.GetPage().GetOwnerId())
	}

	// The tree lists it; the search finds it by its text; the read tool returns the Markdown.
	if text, isErr = mcpTool(t, b, "wiki", map[string]any{"workspace": wid}); isErr || !strings.Contains(text, created.ID) {
		t.Fatalf("list: %v %s", isErr, text)
	}
	if text, isErr = mcpTool(t, b, "wiki", map[string]any{"q": "night", "workspace": wid}); isErr || !strings.Contains(text, created.ID) {
		t.Fatalf("search: %v %s", isErr, text)
	}
	if text, isErr = mcpTool(t, b, "wiki", map[string]any{"page": created.ID}); isErr || !strings.Contains(text, "Deploy **at night**.") {
		t.Fatalf("read: %v %s", isErr, text)
	}

	// Append: a section goes after the current content.
	if _, isErr = mcpTool(t, b, "wiki_page", map[string]any{"page": created.ID, "markdown": "## Alerts\n\nNothing.", "mode": "append"}); isErr {
		t.Fatalf("append: %v", isErr)
	}
	b.must(200, "GET", "/api/wiki/pages/"+created.ID+"/content", nil, &content)
	if content.GetMarkdown() != "# Runbook\n\nDeploy **at night**.\n\n## Alerts\n\nNothing." || content.GetPage().GetContentRev() != 2 {
		t.Fatalf("after append: %q rev %d", content.GetMarkdown(), content.GetPage().GetContentRev())
	}

	// Replace, rename and a subpage in one update; the move is visible in REST.
	if _, isErr = mcpTool(t, b, "wiki_page", map[string]any{"page": created.ID, "title": "Deploy runbook", "markdown": "Short and calm."}); isErr {
		t.Fatalf("update: %v", isErr)
	}
	if text, isErr = mcpTool(t, b, "wiki_page", map[string]any{"action": "create", "workspace": wid, "title": "Notes", "parent": created.ID, "markdown": "Scratch."}); isErr {
		t.Fatalf("subpage: %s", text)
	}
	var sub struct{ ID string }
	_ = json.Unmarshal([]byte(text), &sub)
	b.must(200, "GET", "/api/wiki/pages/"+created.ID+"/content", nil, &content)
	if content.GetMarkdown() != "Short and calm." || content.GetPage().GetTitle() != "Deploy runbook" || content.GetPage().GetContentRev() != 3 {
		t.Fatalf("after replace: %q %s rev %d", content.GetMarkdown(), content.GetPage().GetTitle(), content.GetPage().GetContentRev())
	}
	var pg v1.WikiPageResponse
	b.must(200, "GET", "/api/wiki/pages/"+sub.ID, nil, &pg)
	if pg.GetPage().GetParentId() != created.ID {
		t.Fatalf("subpage parent: %s", pg.GetPage().GetParentId())
	}

	// The trash and back.
	if _, isErr = mcpTool(t, b, "wiki_page", map[string]any{"page": sub.ID, "action": "trash"}); isErr {
		t.Fatalf("trash: %v", isErr)
	}
	if _, isErr = mcpTool(t, b, "wiki_page", map[string]any{"page": sub.ID, "action": "restore"}); isErr {
		t.Fatalf("restore: %v", isErr)
	}
	b.must(200, "GET", "/api/wiki/pages/"+sub.ID, nil, &pg)
	if pg.GetPage().GetTrashedAt() != nil {
		t.Fatalf("not restored")
	}

	// A bot that is not a member sees nothing: one refusal, as in the app.
	other := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	stranger := createBot(t, o, other.GetId(), "wikistranger")
	if text, isErr = mcpTool(t, stranger, "wiki", map[string]any{"page": created.ID}); !isErr || !strings.Contains(text, "404") {
		t.Fatalf("stranger read: %v %s", isErr, text)
	}
	if text, isErr = mcpTool(t, stranger, "wiki_page", map[string]any{"page": created.ID, "markdown": "no"}); !isErr || !strings.Contains(text, "404") {
		t.Fatalf("stranger write: %v %s", isErr, text)
	}
}

// On behalf of the owner (ADR-0156): the bot's wiki write lands as the owner's — the page's
// owner and the journal's actor.
func TestMCPWikiOnBehalf(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBot(t, o, wid, "wikideputy")
	if st, _ := setActsAsOwner(o, wid, b.id, true); st != 200 {
		t.Fatalf("acts_as_owner: %d", st)
	}

	text := mustTool(t, b, "owner", "wiki_page", map[string]any{"action": "create", "workspace": wid, "title": "Via owner", "markdown": "Written for the owner."})
	var created struct{ ID string }
	_ = json.Unmarshal([]byte(text), &created)
	if created.ID == "" {
		t.Fatalf("create on behalf: %s", text)
	}
	var pg v1.WikiPageResponse
	o.must(200, "GET", "/api/wiki/pages/"+created.ID, nil, &pg)
	if pg.GetPage().GetOwnerId() != o.id {
		t.Fatalf("owner: %s, want the on-behalf person %s", pg.GetPage().GetOwnerId(), o.id)
	}
	var act v1.WikiActivityPage
	o.must(200, "GET", "/api/wiki/pages/"+created.ID+"/activity", nil, &act)
	for _, x := range act.GetActivities() {
		if x.GetKind() == v1.WikiActivityKind_WIKI_ACTIVITY_KIND_CONTENT && x.GetActorId() != o.id {
			t.Fatalf("content actor: %s", x.GetActorId())
		}
	}
}

// The wiki tools through a person's MCP connection (OAuth): the same routes, the person's rights.
func TestMCPWikiOAuth(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()

	cid := mcpRegister(t, mcpTestRedirect)
	f := mcpAuthorize(t, cid)
	access, _ := mcpExchange(t, f, codeOf(t, f.consent(t, o.token, f.cookie, true, 200)))

	text := mcpToolText(t, access, "wiki_page", map[string]any{"action": "create", "workspace": wid, "title": "OAuth doc", "markdown": "hello"})
	var created struct{ ID string }
	_ = json.Unmarshal([]byte(text), &created)
	if created.ID == "" {
		t.Fatalf("create: %s", text)
	}
	if text = mcpToolText(t, access, "wiki", map[string]any{"q": "hello", "workspace": wid}); !strings.Contains(text, created.ID) {
		t.Fatalf("search: %s", text)
	}
	if text = mcpToolText(t, access, "wiki", map[string]any{"page": created.ID, "full": true}); !strings.Contains(text, "hello") {
		t.Fatalf("read: %s", text)
	}
}

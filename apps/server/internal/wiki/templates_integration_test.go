//go:build integration

package wiki

import (
	"context"
	"encoding/json"
	"slices"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/perm"
)

// CBF-304: the template flag, the list, the cap of 50 and the tree filtering.

func TestWikiTemplateFlag(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	guide := e.create(e.alice, "", "Guide")
	other := e.create(e.alice, "", "Other")

	// A member with WIKI_WRITE makes the page a template; the answer carries the flag.
	var out v1.WikiPageResponse
	e.must(200, e.bob, "POST", page(guide.GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: true}, &out)
	if !out.GetPage().GetTemplate() {
		t.Fatal("the page did not become a template")
	}

	// The journal notes it.
	var act v1.WikiActivityPage
	e.must(200, e.alice, "GET", page(guide.GetId())+"/activity", nil, &act)
	if len(act.GetActivities()) == 0 || act.GetActivities()[0].GetKind() != v1.WikiActivityKind_WIKI_ACTIVITY_KIND_TEMPLATE_ON {
		t.Fatalf("activity: %v", act.GetActivities())
	}

	// The template left the tree; the other page stays. It still opens and is searched by link.
	if titles := e.titles(e.alice, ""); slices.Contains(titles, "Guide") || !slices.Contains(titles, "Other") {
		t.Fatalf("tree after the flag: %v", titles)
	}
	e.must(200, e.alice, "GET", page(guide.GetId()), nil, &v1.WikiPageResponse{})

	// The list shows it to a member, not to a guest (no WIKI_VIEW on the Wiki) nor an outsider.
	var list v1.ListWikiTemplatesResponse
	e.must(200, e.alice, "GET", "/api/workspaces/"+e.ws.String()+"/wiki/templates", nil, &list)
	if len(list.GetTemplates()) != 1 || list.GetTemplates()[0].GetTitle() != "Guide" || list.GetTemplates()[0].GetIcon() != "" {
		t.Fatalf("templates: %v", list.GetTemplates())
	}
	e.must(404, e.guest, "GET", "/api/workspaces/"+e.ws.String()+"/wiki/templates", nil, nil)
	e.must(404, e.outsider, "GET", "/api/workspaces/"+e.ws.String()+"/wiki/templates", nil, nil)

	// WIKI_WRITE is required: a viewer cannot flag, an outsider does not even see the page.
	var restricted v1.WikiPageResponse
	e.must(201, e.alice, "POST", "/api/workspaces/"+e.ws.String()+"/wiki/pages", &v1.CreateWikiPageRequest{Title: "Quiet"}, &restricted)
	e.must(200, e.alice, "PUT", page(restricted.GetPage().GetId())+"/permissions",
		&v1.UpdateWikiPermissionsRequest{Restricted: proto.Bool(true), Entries: []*v1.WikiPermissionEntry{
			{TargetType: user, TargetId: e.bob.String(), Allow: uint64(perm.WikiView)}}, }, nil)
	e.must(403, e.bob, "POST", page(restricted.GetPage().GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: true}, nil)
	e.must(404, e.outsider, "POST", page(restricted.GetPage().GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: true}, nil)

	// A restricted template shows only to who may see it: bob (a VIEW override) gets it in the
	// list, a member without one does not.
	e.must(200, e.alice, "POST", page(restricted.GetPage().GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: true}, nil)
	carol := uuid.New()
	if _, err := e.d.Pool.Exec(context.Background(), `INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'Carol')`,
		carol, "carol-"+carol.String()[:8]+"@wiki.test"); err != nil {
		t.Fatal(err)
	}
	if _, err := e.d.Q.AddMember(context.Background(), sqlc.AddMemberParams{WorkspaceID: e.ws, UserID: carol, Role: "member"}); err != nil {
		t.Fatal(err)
	}
	e.must(200, e.bob, "GET", "/api/workspaces/"+e.ws.String()+"/wiki/templates", nil, &list)
	if len(list.GetTemplates()) != 2 { // Guide + Quiet (bob holds a VIEW override on it)
		t.Fatalf("bob's templates: %v", list.GetTemplates())
	}
	e.must(200, carol, "GET", "/api/workspaces/"+e.ws.String()+"/wiki/templates", nil, &list)
	if len(list.GetTemplates()) != 1 { // Guide only: Quiet is restricted
		t.Fatalf("restricted template offered: %v", list.GetTemplates())
	}

	// Off: back in the tree, out of the list.
	e.must(200, e.bob, "POST", page(guide.GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: false}, &out)
	if out.GetPage().GetTemplate() {
		t.Fatal("the page is still a template")
	}
	if titles := e.titles(e.alice, ""); !slices.Contains(titles, "Guide") {
		t.Fatalf("tree after unflag: %v", titles)
	}
	e.must(200, e.alice, "GET", "/api/workspaces/"+e.ws.String()+"/wiki/templates", nil, &list)
	if len(list.GetTemplates()) != 1 { // Quiet
		t.Fatalf("templates after unflag: %v", list.GetTemplates())
	}

	// A trashed page cannot become a template.
	e.must(200, e.alice, "POST", page(other.GetId())+"/trash", nil, nil)
	e.must(409, e.alice, "POST", page(other.GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: true}, nil)
}

func TestWikiTemplateLimit(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	for i := 0; i < MaxTemplates; i++ {
		p := e.create(e.alice, "", "T")
		e.must(200, e.alice, "POST", page(p.GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: true}, nil)
	}
	extra := e.create(e.alice, "", "One too many")
	w := e.call(e.alice, "POST", page(extra.GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: true}, nil)
	if w.Code != 409 {
		t.Fatalf("the 51st template: %d %s", w.Code, w.Body.String())
	}
	var body struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.Reason != ReasonTemplateLimit {
		t.Fatalf("reason: %v %s", err, w.Body.String())
	}
	// Taking one off frees the slot; setting the same value again is a no-op, not a 409.
	e.must(200, e.alice, "POST", page(extra.GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: false}, nil)
	first, err := uuid.Parse(e.freshestTemplate(e.alice))
	if err != nil {
		t.Fatal(err)
	}
	e.must(200, e.alice, "POST", page(first.String())+"/template", &v1.SetWikiPageTemplateRequest{Template: false}, nil)
	e.must(200, e.alice, "POST", page(extra.GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: true}, nil)
	e.must(200, e.alice, "POST", page(extra.GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: true}, nil)
}

// freshestTemplate returns the id of the freshest template (helper of the limit test).
func (e *env) freshestTemplate(user uuid.UUID) string {
	e.t.Helper()
	var list v1.ListWikiTemplatesResponse
	e.must(200, user, "GET", "/api/workspaces/"+e.ws.String()+"/wiki/templates", nil, &list)
	return list.GetTemplates()[0].GetId()
}

// CBF-304: creation from a template copies the content (the snapshot, the updates after it, the
// text, the icon and cover, the page's files) and nothing is shared afterwards.
func TestWikiCreateFromTemplate(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	ctx := context.Background()
	tpl := e.create(e.alice, "", "Протокол")
	md := "## Повестка\n\n1. "
	if _, err := e.d.Q.UpsertWikiSnapshot(ctx, sqlc.UpsertWikiSnapshotParams{PageID: uuid.MustParse(tpl.GetId()), State: []byte{1, 2, 3}, ThroughSeq: 0, SavedBy: &e.alice}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.d.Q.AppendWikiUpdate(ctx, sqlc.AppendWikiUpdateParams{PageID: uuid.MustParse(tpl.GetId()), Data: []byte{4}, AuthorID: &e.alice}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.d.Q.SetWikiPageContent(ctx, sqlc.SetWikiPageContentParams{ID: uuid.MustParse(tpl.GetId()), PlainText: "Повестка", Markdown: &md, Preview: "Повестка", DocSize: 3}); err != nil {
		t.Fatal(err)
	}
	e.must(200, e.alice, "PATCH", page(tpl.GetId()), &v1.UpdateWikiPageRequest{Icon: proto.String("📄")}, nil)
	cover := e.upload(e.alice, tpl.GetId(), "cover.png", 16)
	e.must(200, e.alice, "PATCH", page(tpl.GetId()), &v1.UpdateWikiPageRequest{CoverFileId: proto.String(cover.GetId())}, nil)
	e.must(200, e.alice, "POST", page(tpl.GetId())+"/template", &v1.SetWikiPageTemplateRequest{Template: true}, nil)

	// A copy with a title of its own; the empty title falls back to the template's.
	var made v1.WikiPageResponse
	e.must(201, e.bob, "POST", "/api/workspaces/"+e.ws.String()+"/wiki/pages",
		&v1.CreateWikiPageRequest{TemplateOf: tpl.GetId(), Title: "Копия"}, &made)
	copyID := uuid.MustParse(made.GetPage().GetId())
	if made.GetPage().GetTemplate() || made.GetPage().GetIcon() != "📄" {
		t.Fatalf("the copy's meta: %v", made.GetPage())
	}
	// The cover travels too (the create answer never carries one: GET brings it).
	e.must(200, e.bob, "GET", page(copyID.String()), nil, &made)
	if got := made.GetPage().GetCover(); got == nil || got.GetId() != cover.GetId() {
		t.Fatalf("the copy's cover: %v", got)
	}
	e.must(201, e.alice, "POST", "/api/workspaces/"+e.ws.String()+"/wiki/pages",
		&v1.CreateWikiPageRequest{TemplateOf: tpl.GetId()}, &made)
	if made.GetPage().GetTitle() != "Протокол" {
		t.Fatalf("the empty title did not fall back: %q", made.GetPage().GetTitle())
	}

	// The text travels: search sees the copy, the content route answers its Markdown.
	var content v1.WikiPageContentResponse
	e.must(200, e.bob, "GET", page(copyID.String())+"/content", nil, &content)
	if content.GetMarkdown() != md || content.GetPlainText() != "Повестка" {
		t.Fatalf("content: %q %q", content.GetMarkdown(), content.GetPlainText())
	}

	// The document is a copy, not a link: same snapshot bytes, same update tail — and the next
	// update of either page does not reach the other.
	src, err := e.d.Q.GetWikiSnapshot(ctx, uuid.MustParse(tpl.GetId()))
	if err != nil {
		t.Fatal(err)
	}
	dst, err := e.d.Q.GetWikiSnapshot(ctx, copyID)
	if err != nil {
		t.Fatal(err)
	}
	if string(src.State) != string(dst.State) || src.ThroughSeq != dst.ThroughSeq {
		t.Fatalf("snapshots: %v %v", src, dst)
	}
	tail := func(id uuid.UUID) [][]byte {
		ups, err := e.d.Q.ListWikiUpdatesSince(ctx, sqlc.ListWikiUpdatesSinceParams{PageID: id, AfterSeq: dst.ThroughSeq, Lim: 100}) //nolint:gosec // a test tail
		if err != nil {
			t.Fatal(err)
		}
		var out [][]byte
		for _, u := range ups {
			out = append(out, u.Data)
		}
		return out
	}
	if got := tail(copyID); len(got) != 1 || string(got[0]) != "\x04" {
		t.Fatalf("the copy's updates: %v", got)
	}
	if _, err := e.d.Q.AppendWikiUpdate(ctx, sqlc.AppendWikiUpdateParams{PageID: copyID, Data: []byte{9}, AuthorID: &e.bob}); err != nil {
		t.Fatal(err)
	}
	if got := tail(uuid.MustParse(tpl.GetId())); len(got) != 1 {
		t.Fatalf("the template's updates changed: %v", got)
	}

	// The page's files came along (the cover is a page file).
	files, err := e.d.Q.ListWikiPageFiles(ctx, copyID)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0].ID != uuid.MustParse(cover.GetId()) {
		t.Fatalf("the copy's files: %v", files)
	}

	// The copy is an ordinary page: in the tree, not in the templates.
	if titles := e.titles(e.bob, ""); !slices.Contains(titles, "Копия") {
		t.Fatalf("the copy is not in the tree: %v", titles)
	}
	var list v1.ListWikiTemplatesResponse
	e.must(200, e.bob, "GET", "/api/workspaces/"+e.ws.String()+"/wiki/templates", nil, &list)
	if len(list.GetTemplates()) != 1 {
		t.Fatalf("the copy showed as a template: %v", list.GetTemplates())
	}

	// template_of names a template: an ordinary page or an unknown id is a 404, a trashed
	// template a 409, one nobody else can see a 404.
	plain := e.create(e.alice, "", "Plain")
	e.must(404, e.bob, "POST", "/api/workspaces/"+e.ws.String()+"/wiki/pages", &v1.CreateWikiPageRequest{TemplateOf: plain.GetId()}, nil)
	e.must(404, e.bob, "POST", "/api/workspaces/"+e.ws.String()+"/wiki/pages", &v1.CreateWikiPageRequest{TemplateOf: uuid.New().String()}, nil)
	e.must(200, e.alice, "POST", page(tpl.GetId())+"/trash", nil, nil)
	e.must(409, e.bob, "POST", "/api/workspaces/"+e.ws.String()+"/wiki/pages", &v1.CreateWikiPageRequest{TemplateOf: tpl.GetId()}, nil)
}

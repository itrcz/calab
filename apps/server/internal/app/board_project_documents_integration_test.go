//go:build integration

package app_test

import (
	"context"
	"slices"
	"testing"

	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/boards"
	"github.com/calaba/calaba/server/internal/perm"
)

// Documents of a board project (CBF-293): wiki pages attached to a project, in an order.

// docIDs: the wiki page ids of a document list, by position.
func docIDs(docs []*v1.BoardProjectDocument) []string {
	out := make([]string, len(docs))
	for i, d := range docs {
		out[i] = d.GetWikiPageId()
	}
	return out
}

func listDocs(t *testing.T, u musty, boardID, projectID string) []*v1.BoardProjectDocument {
	t.Helper()
	var r v1.ListBoardProjectDocumentsResponse
	u.must(200, "GET", "/api/boards/"+boardID+"/projects/"+projectID+"/documents", nil, &r)
	return r.GetDocuments()
}

func newWikiPage(t *testing.T, u musty, wsID, title string) *v1.WikiPage {
	t.Helper()
	var r v1.WikiPageResponse
	u.must(201, "POST", "/api/workspaces/"+wsID+"/wiki/pages", &v1.CreateWikiPageRequest{Title: title}, &r)
	return r.GetPage()
}

// TestBoardProjectDocuments (CBF-293): EDIT_TASKS attaches, detaches and reorders the wiki
// pages of a project; whoever sees the board reads the list, but only the rows of pages they
// have WIKI_VIEW on (a restricted page is not even named); the page's metadata comes with the
// row; a trashed page disappears until restored; deleting the page or the project removes the
// row; the limit is 200; the feature PROJECTS off refuses adding and reordering; the event
// carries the recipient's own rows with the routing data stripped.
func TestBoardProjectDocuments(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	editor := register(t, invite(t, o, wid))
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Документы", Key: "DOC"}, 201)
	bid := b.GetId()
	setBoardPerms(o, bid, 200, creatorOv(o), userOv(editor.id, perm.EditTasks, 0), userOv(bob.id, perm.ViewBoard|perm.CreateTasks, 0))
	var br v1.BoardResponse
	o.must(201, "POST", "/api/boards/"+bid+"/projects", &v1.CreateBoardProjectRequest{Name: "Сборка"}, &br)
	proj := projectByName(br.GetBoard(), "Сборка")
	base := "/api/boards/" + bid + "/projects/" + proj.GetId() + "/documents"

	open := newWikiPage(t, o, wid, "Открытая страница")
	var withIcon v1.WikiPageResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/wiki/pages", &v1.CreateWikiPageRequest{Title: "С иконкой", Icon: "📄"}, &withIcon)
	ic := withIcon.GetPage()
	secret := newWikiPage(t, o, wid, "Секретная")
	o.must(200, "PUT", "/api/wiki/pages/"+secret.GetId()+"/permissions",
		&v1.UpdateWikiPermissionsRequest{Restricted: proto.Bool(true)}, nil) // only its owner (o) sees it

	gb := dialGW(t)
	gb.identify(bob.token)
	gOwner := dialGW(t)
	gOwner.identify(o.token)

	// EDIT_TASKS attaches with the page's metadata; VIEW_BOARD | CREATE_TASKS may not.
	var r v1.BoardProjectDocumentsResponse
	editor.must(201, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: open.GetId()}, &r)
	if ids := docIDs(r.GetDocuments()); !slices.Equal(ids, []string{open.GetId()}) {
		t.Fatalf("attached: %v", ids)
	}
	editor.must(201, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: ic.GetId()}, &r)
	if d := r.GetDocuments()[1]; d.GetTitle() != "С иконкой" || d.GetIcon() != "📄" || d.GetPosition() != 1 || d.GetUpdatedAt() == nil {
		t.Fatalf("row metadata: %v", d)
	}
	// A page the caller has no WIKI_VIEW on may not be named by a change (403, not 422: the
	// answer must not tell them the page exists); the owner attaches it.
	editor.must(403, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: secret.GetId()}, nil)
	o.must(201, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: secret.GetId()}, &r)
	bob.must(403, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: open.GetId()}, nil)
	// A repeated attach is a no-op; a bad page is 422; a page of another workspace is 422.
	editor.must(200, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: ic.GetId()}, &r)
	if len(r.GetDocuments()) != 2 || len(listDocs(t, o, bid, proj.GetId())) != 3 {
		t.Fatalf("repeated attach: %v", r.GetDocuments())
	}
	editor.must(422, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: "nope"}, nil)
	other := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	foreign := newWikiPage(t, o, other.GetId(), "Из другого пространства")
	editor.must(422, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: foreign.GetId()}, nil)
	o.must(404, "GET", "/api/boards/"+bid+"/projects/00000000-0000-7000-8000-000000000000/documents", nil, nil)

	// Reading: whoever sees the board, but a page without WIKI_VIEW is not even named - not in
	// REST, not in the event; the routing chains never reach the client.
	if ids := docIDs(listDocs(t, o, bid, proj.GetId())); !slices.Equal(ids, []string{open.GetId(), ic.GetId(), secret.GetId()}) {
		t.Fatalf("owner's list: %v", ids)
	}
	if ids := docIDs(listDocs(t, bob, bid, proj.GetId())); !slices.Equal(ids, []string{open.GetId(), ic.GetId()}) {
		t.Fatalf("bob's list must not name the restricted page: %v", ids)
	}
	u := gb.wait("the owner's attach", func(e *v1.DispatchEvent) bool {
		x := e.GetBoardProjectDocumentsUpdate()
		return x != nil && x.GetProjectId() == proj.GetId() && slices.Equal(docIDs(x.GetDocuments()), []string{open.GetId(), ic.GetId()})
	}).GetBoardProjectDocumentsUpdate()
	if len(u.GetAccess()) != 0 || u.GetBoardId() != bid {
		t.Fatalf("routing data not stripped: %v", u)
	}
	full := gOwner.wait("the owner's own attach", func(e *v1.DispatchEvent) bool {
		x := e.GetBoardProjectDocumentsUpdate()
		return x != nil && x.GetProjectId() == proj.GetId() && len(x.GetDocuments()) == 3
	}).GetBoardProjectDocumentsUpdate()
	if len(full.GetAccess()) != 0 || !slices.Contains(docIDs(full.GetDocuments()), secret.GetId()) {
		t.Fatalf("owner's event rows: %v", full)
	}

	// Order: the listed ones in this order, the unmentioned follow; a foreign page or a
	// duplicate is 422; a page the editor cannot see is 403; a non-editor is 403.
	bob.must(403, "PUT", base+"/order", &v1.SetBoardProjectDocumentsOrderRequest{WikiPageIds: []string{open.GetId()}}, nil)
	editor.must(403, "PUT", base+"/order", &v1.SetBoardProjectDocumentsOrderRequest{WikiPageIds: []string{secret.GetId(), open.GetId()}}, nil)
	editor.must(200, "PUT", base+"/order", &v1.SetBoardProjectDocumentsOrderRequest{WikiPageIds: []string{ic.GetId(), open.GetId()}}, &r)
	if ids := docIDs(listDocs(t, o, bid, proj.GetId())); !slices.Equal(ids, []string{ic.GetId(), open.GetId(), secret.GetId()}) {
		t.Fatalf("reordered: %v", ids)
	}
	if ids := docIDs(r.GetDocuments()); !slices.Equal(ids, []string{ic.GetId(), open.GetId()}) {
		t.Fatalf("the editor's own rows: %v", ids)
	}
	if ids := docIDs(listDocs(t, bob, bid, proj.GetId())); !slices.Equal(ids, []string{ic.GetId(), open.GetId()}) {
		t.Fatalf("bob's order keeps his rows only: %v", ids)
	}
	editor.must(422, "PUT", base+"/order", &v1.SetBoardProjectDocumentsOrderRequest{WikiPageIds: []string{foreign.GetId()}}, nil)
	editor.must(422, "PUT", base+"/order", &v1.SetBoardProjectDocumentsOrderRequest{WikiPageIds: []string{open.GetId(), open.GetId()}}, nil)
	// A new page can be attached at a position.
	last := newWikiPage(t, o, wid, "В начало")
	editor.must(201, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: last.GetId(), Position: proto.Int32(0)}, &r)
	if ids := docIDs(listDocs(t, o, bid, proj.GetId())); !slices.Equal(ids, []string{last.GetId(), ic.GetId(), open.GetId(), secret.GetId()}) {
		t.Fatalf("inserted at position: %v", ids)
	}
	// Detaching a page the editor cannot see is 403 as well.
	editor.must(403, "DELETE", base+"/"+secret.GetId(), nil, nil)

	// A trashed page is not listed until restored.
	o.must(200, "POST", "/api/wiki/pages/"+ic.GetId()+"/trash", nil, nil)
	if ids := docIDs(listDocs(t, o, bid, proj.GetId())); slices.Contains(ids, ic.GetId()) {
		t.Fatalf("trashed page still listed: %v", ids)
	}
	o.must(200, "POST", "/api/wiki/pages/"+ic.GetId()+"/restore", nil, nil)
	if ids := docIDs(listDocs(t, o, bid, proj.GetId())); !slices.Contains(ids, ic.GetId()) {
		t.Fatalf("restored page missing: %v", ids)
	}

	// The feature PROJECTS off: adding and reordering are refused, removing passes.
	setFeatures(o, bid, 200, v1.BoardFeature_BOARD_FEATURE_PROJECTS)
	editor.must(409, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: last.GetId()}, nil)
	editor.must(409, "PUT", base+"/order", &v1.SetBoardProjectDocumentsOrderRequest{WikiPageIds: []string{open.GetId()}}, nil)
	editor.must(204, "DELETE", base+"/"+last.GetId(), nil, nil)
	setFeatures(o, bid, 200)

	// Detach: 204, the page itself is untouched; an unknown row is 404.
	editor.must(204, "DELETE", base+"/"+ic.GetId(), nil, nil)
	var detached v1.WikiPageResponse
	o.must(200, "GET", "/api/wiki/pages/"+ic.GetId(), nil, &detached)
	if detached.GetPage().GetId() != ic.GetId() {
		t.Fatalf("detached page: %v", detached.GetPage())
	}
	editor.must(404, "DELETE", base+"/"+ic.GetId(), nil, nil)

	// CASCADE: deleting a page removes its row; deleting the project removes the list.
	editor.must(201, "POST", base, &v1.AddBoardProjectDocumentRequest{WikiPageId: ic.GetId()}, &r)
	o.must(200, "POST", "/api/wiki/pages/"+secret.GetId()+"/trash", nil, nil)
	o.must(204, "DELETE", "/api/wiki/pages/"+secret.GetId(), nil, nil)
	if ids := docIDs(listDocs(t, o, bid, proj.GetId())); !slices.Equal(ids, []string{open.GetId(), ic.GetId()}) {
		t.Fatalf("rows after the page delete: %v", ids)
	}
	var count int
	if err := testDB.Pool.QueryRow(context.Background(),
		`SELECT count(*) FROM board_project_documents WHERE project_id = $1`, proj.GetId()).Scan(&count); err != nil || count != 2 {
		t.Fatalf("rows after the page delete: %d %v", count, err)
	}
	o.must(200, "DELETE", "/api/boards/"+bid+"/projects/"+proj.GetId(), nil, nil)
	if err := testDB.Pool.QueryRow(context.Background(),
		`SELECT count(*) FROM board_project_documents WHERE project_id = $1`, proj.GetId()).Scan(&count); err != nil || count != 0 {
		t.Fatalf("rows after the project delete: %d %v", count, err)
	}

	// The limit: the 201st document of a project is 409 BOARD_PROJECT_DOCUMENT_LIMIT.
	o.must(201, "POST", "/api/boards/"+bid+"/projects", &v1.CreateBoardProjectRequest{Name: "Полный"}, &br)
	full2 := projectByName(br.GetBoard(), "Полный")
	o.must(201, "POST", "/api/boards/"+bid+"/projects/"+full2.GetId()+"/documents", &v1.AddBoardProjectDocumentRequest{WikiPageId: open.GetId()}, &r)
	if _, err := testDB.Pool.Exec(context.Background(), `
		INSERT INTO wiki_pages (id, workspace_id, title, position)
		SELECT gen_random_uuid(), $1, 'Наполнитель ' || g, g FROM generate_series(1, $2) g`, wid, boards.MaxProjectDocuments-1); err != nil {
		t.Fatal(err)
	}
	if _, err := testDB.Pool.Exec(context.Background(), `
		INSERT INTO board_project_documents (board_id, project_id, wiki_page_id, position)
		SELECT $1, $2, p.id, p.position + 1 FROM wiki_pages p
		WHERE p.workspace_id = $3 AND p.title LIKE 'Наполнитель%'`, bid, full2.GetId(), wid); err != nil {
		t.Fatal(err)
	}
	o.must(409, "POST", "/api/boards/"+bid+"/projects/"+full2.GetId()+"/documents", &v1.AddBoardProjectDocumentRequest{WikiPageId: ic.GetId()}, nil)
	if reason, _ := errReason(o.client); reason != boards.ReasonProjectDocumentLimit {
		t.Fatalf("limit reason %q", reason)
	}
}

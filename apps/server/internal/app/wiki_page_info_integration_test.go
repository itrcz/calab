//go:build integration

package app_test

import (
	"net/url"
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// TestWikiPageInfo: the batch resolve a document chip in a task description uses (the wiki twin
// of the boards' mention-access). A member gets the titles and icons of the pages they see; a
// restricted page reports only its existence (no title); a trashed page says so; a deleted or
// unknown id is absent; a member of another workspace learns nothing.
func TestWikiPageInfo(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()

	var open v1.WikiPageResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/wiki/pages", &v1.CreateWikiPageRequest{Title: "Справочник команды", Icon: "📘"}, &open)
	var secret v1.WikiPageResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/wiki/pages", &v1.CreateWikiPageRequest{Title: "Личное", Icon: "🔒"}, &secret)
	on := true
	o.must(200, "PUT", "/api/wiki/pages/"+secret.GetPage().GetId()+"/permissions", &v1.UpdateWikiPermissionsRequest{Restricted: &on}, nil)
	var trashed v1.WikiPageResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/wiki/pages", &v1.CreateWikiPageRequest{Title: "Старый регламент"}, &trashed)
	o.must(200, "POST", "/api/wiki/pages/"+trashed.GetPage().GetId()+"/trash", nil, nil)
	gone := "0190dead-beef-7000-8000-000000000000"

	// A page of another workspace, linked by a pasted address: existence only.
	ws2 := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	var farPage v1.WikiPageResponse
	o.must(201, "POST", "/api/workspaces/"+ws2.GetId()+"/wiki/pages", &v1.CreateWikiPageRequest{Title: "Другое пространство"}, &farPage)
	outsider := register(t, invite(t, o, ws2.GetId()))

	ids := strings.Join([]string{open.GetPage().GetId(), secret.GetPage().GetId(), trashed.GetPage().GetId(), farPage.GetPage().GetId(), gone}, ",")
	path := "/api/workspaces/" + wid + "/wiki/page-info?ids=" + url.QueryEscape(ids)
	byID := func(r *v1.WikiPageInfoResponse) map[string]*v1.WikiPageInfo {
		t.Helper()
		m := map[string]*v1.WikiPageInfo{}
		for _, p := range r.GetPages() {
			m[p.GetId()] = p
		}
		return m
	}

	var mine v1.WikiPageInfoResponse
	bob.must(200, "GET", path, nil, &mine)
	pages := byID(&mine)
	if len(pages) != 4 {
		t.Fatalf("the deleted id must be absent: %v", pages)
	}
	if p := pages[open.GetPage().GetId()]; !p.GetCanSee() || p.GetTitle() != "Справочник команды" || p.GetIcon() != "📘" || p.GetTrashed() {
		t.Fatalf("open page: %v", p)
	}
	if p := pages[secret.GetPage().GetId()]; p.GetCanSee() || p.GetTitle() != "" || p.GetIcon() != "" || p.GetTrashed() {
		t.Fatalf("restricted page: existence only, no title: %v", p)
	}
	if p := pages[trashed.GetPage().GetId()]; !p.GetCanSee() || !p.GetTrashed() || p.GetTitle() != "Старый регламент" {
		t.Fatalf("trashed page: %v", p)
	}
	if p := pages[farPage.GetPage().GetId()]; p.GetCanSee() || p.GetTitle() != "" {
		t.Fatalf("a page of another workspace: existence only: %v", p)
	}

	// The owner still sees the restricted page they created.
	var own v1.WikiPageInfoResponse
	o.must(200, "GET", path, nil, &own)
	if p := byID(&own)[secret.GetPage().GetId()]; !p.GetCanSee() || p.GetTitle() != "Личное" {
		t.Fatalf("the owner's own restricted page: %v", p)
	}

	// A member of another workspace: the route itself is closed (as the rest of the Wiki).
	outsider.must(404, "GET", path, nil, nil)

	// Validation: a bad id and too many ids are 422.
	bob.must(422, "GET", "/api/workspaces/"+wid+"/wiki/page-info?ids=nope", nil, nil)
	many := make([]string, 201)
	for i := range many {
		many[i] = open.GetPage().GetId()
	}
	bob.must(422, "GET", "/api/workspaces/"+wid+"/wiki/page-info?ids="+url.QueryEscape(strings.Join(many, ",")), nil, nil)
}

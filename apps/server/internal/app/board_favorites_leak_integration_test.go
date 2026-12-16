//go:build integration

package app_test

import (
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// personalMarks reports the recipient-own sidebar fields a board carries (ADR-0180, CBF-242):
// a star, its place or folder, a placement, a hidden mark.
func personalMarks(b *v1.Board) bool {
	return b.GetFavorite() || b.GetFavoritePosition() != 0 || b.GetFavoriteFolderId() != "" || b.GetPlacement() != nil || b.GetHidden()
}

// eventBoards are the boards a dispatch event carries.
func eventBoards(e *v1.DispatchEvent) []*v1.Board {
	switch {
	case e.GetBoardUpdate() != nil:
		return []*v1.Board{e.GetBoardUpdate().GetBoard()}
	case e.GetBoardCreate() != nil:
		return []*v1.Board{e.GetBoardCreate().GetBoard()}
	}
	return nil
}

// TestBoardFavoritesStayPersonal: one member's «Избранное», folders, placements, hidden boards and
// project pins never reach another member — not in any event of the workspace (whatever change
// the first member makes to the starred board afterwards), not in the REST list or GET, not in
// READY.
func TestBoardFavoritesStayPersonal(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Звезда", Key: "LKA"}, 201)
	c := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Скрытая", Key: "LKB"}, 201)
	d := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Поставленная", Key: "LKC"}, 201)
	cat := createCategory(t, o, wid, &v1.CreateBoardCategoryRequest{Name: "Общая"}, 201)

	gb := dialGW(t)
	gb.identify(bob.token)

	// The owner makes the board theirs in every personal way.
	o.must(204, "PUT", "/api/boards/"+b.GetId()+"/favorite", nil, nil)
	var f v1.BoardFavoriteFolderResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/boards/favorite-folders", &v1.CreateBoardFavoriteFolderRequest{Name: "Моё", BoardId: d.GetId()}, &f)
	o.must(204, "PUT", "/api/workspaces/"+wid+"/boards/favorites", &v1.SetBoardFavoritesRequest{Items: []*v1.SetBoardFavoritesRequest_Item{
		{FolderId: f.GetFolder().GetId(), BoardIds: []string{d.GetId()}}, {BoardId: b.GetId()}}}, nil)
	o.must(204, "PUT", "/api/boards/"+c.GetId()+"/hidden", nil, nil)
	o.must(204, "PUT", "/api/workspaces/"+wid+"/boards/placements", &v1.SetBoardPlacementsRequest{Boards: []*v1.BoardPlacement{{BoardId: d.GetId(), CategoryId: cat.GetId(), Position: 2}}}, nil)
	var pr v1.BoardResponse
	o.must(201, "POST", "/api/boards/"+b.GetId()+"/projects", &v1.CreateBoardProjectRequest{Name: "Пин"}, &pr)
	o.must(204, "PUT", "/api/boards/"+b.GetId()+"/projects/"+projectByName(pr.GetBoard(), "Пин").GetId()+"/favorite", nil, nil)

	// Then changes the boards: every BOARD_* event the workspace hears is the shared form.
	name := "Звезда 2"
	for _, id := range []string{b.GetId(), c.GetId(), d.GetId()} {
		o.must(200, "PATCH", "/api/boards/"+id, &v1.UpdateBoardRequest{Name: &name}, nil)
	}
	o.must(200, "PUT", "/api/boards/"+b.GetId()+"/permissions", &v1.SetBoardPermissionsRequest{}, nil)
	pos := int32(0)
	o.must(200, "PATCH", "/api/board-categories/"+cat.GetId(), &v1.UpdateBoardCategoryRequest{Position: &pos}, nil)
	task := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "в проект"}, 201)
	o.must(201, "POST", "/api/tasks/"+task.GetId()+"/convert-to-project", &v1.ConvertTaskToProjectRequest{}, nil)
	seen := 0
	gb.quietFor(2*time.Second, func(e *v1.DispatchEvent) {
		for _, x := range eventBoards(e) {
			seen++
			if personalMarks(x) {
				t.Fatalf("bob hears the owner's marks: %v", x)
			}
		}
		if e.GetBoardFavoriteUpdate() != nil || e.GetBoardHiddenUpdate() != nil || e.GetBoardPlacementUpdate() != nil || e.GetBoardProjectFavoriteUpdate() != nil {
			t.Fatalf("bob hears the owner's personal event: %v", e)
		}
	})
	if seen == 0 {
		t.Fatal("no BOARD_* event reached bob: the test checks nothing")
	}

	// REST and READY of bob: nothing of the owner's.
	for id, x := range listBoards(t, bob, wid) {
		if personalMarks(x) {
			t.Fatalf("bob's list carries the owner's marks on %s: %v", id, x)
		}
	}
	var one v1.BoardResponse
	bob.must(200, "GET", "/api/boards/"+b.GetId(), nil, &one)
	if personalMarks(one.GetBoard()) {
		t.Fatalf("bob's GET carries the owner's marks: %v", one.GetBoard())
	}
	ready := dialGW(t).identify(bob.token)
	for _, s := range ready.GetWorkspaces() {
		for _, x := range s.GetBoards() {
			if personalMarks(x) {
				t.Fatalf("bob's READY carries the owner's marks: %v", x)
			}
		}
		if len(s.GetBoardFavoriteFolders()) != 0 || len(s.GetBoardProjectFavorites()) != 0 || len(s.GetBoardProjectFolders()) != 0 {
			t.Fatalf("bob's READY carries the owner's folders or pins: %v %v %v", s.GetBoardFavoriteFolders(), s.GetBoardProjectFavorites(), s.GetBoardProjectFolders())
		}
	}
	// The owner still has them all (the test set them up for real).
	l := listBoards(t, o, wid)
	if !l[b.GetId()].GetFavorite() || l[d.GetId()].GetFavoriteFolderId() != f.GetFolder().GetId() || !l[c.GetId()].GetHidden() || l[d.GetId()].GetPlacement() == nil {
		t.Fatalf("the owner's own marks: %v %v %v", l[b.GetId()], l[c.GetId()], l[d.GetId()])
	}
}

// quietFor reads every frame for d and hands each dispatch event to fn.
func (g *gw) quietFor(d time.Duration, fn func(*v1.DispatchEvent)) {
	g.t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		f, err := g.read(time.Until(deadline))
		if err != nil {
			return
		}
		if ev := f.GetDispatch(); ev != nil {
			fn(ev)
		}
	}
}

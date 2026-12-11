//go:build integration

package app_test

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// favOrder: the caller's favourite boards of the workspace by favoritePosition.
func favOrder(t *testing.T, u musty, wsID string) []string {
	t.Helper()
	var favs []*v1.Board
	for _, b := range listBoards(t, u, wsID) {
		if b.GetFavorite() {
			favs = append(favs, b)
		}
	}
	slices.SortFunc(favs, func(a, b *v1.Board) int { return int(a.GetFavoritePosition() - b.GetFavoritePosition()) })
	out := make([]string, len(favs))
	for i, b := range favs {
		out[i] = b.GetId()
	}
	return out
}

// favRoot: a PUT …/boards/favorites body with the given boards at the section root, in order.
func favRoot(ids ...string) *v1.SetBoardFavoritesRequest {
	req := &v1.SetBoardFavoritesRequest{}
	for _, id := range ids {
		req.Items = append(req.Items, &v1.SetBoardFavoritesRequest_Item{BoardId: id})
	}
	return req
}

// layoutRoot: the root boards of a layout event by position.
func layoutRoot(l *v1.BoardFavoriteLayout) []string {
	var root []*v1.BoardFavoriteLayout_Placement
	for _, p := range l.GetBoards() {
		if p.GetFolderId() == "" {
			root = append(root, p)
		}
	}
	slices.SortFunc(root, func(a, b *v1.BoardFavoriteLayout_Placement) int { return int(a.GetPosition() - b.GetPosition()) })
	out := make([]string, len(root))
	for i, p := range root {
		out[i] = p.GetBoardId()
	}
	return out
}

// TestBoardFavoritesOrder (ADR-0180): a new star goes last; PUT …/boards/favorites sets the
// caller's order, stars listed boards, keeps unlisted stars after them; one event with the whole
// order to the caller's sessions only; boards the caller does not see are refused.
func TestBoardFavoritesOrder(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	a := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Альфа", Key: "FOA"}, 201)
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Бета", Key: "FOB"}, 201)
	c := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Гамма", Key: "FOC"}, 201)
	secret := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Закрытая", Key: "FOS", IsPrivate: true}, 201)
	order := "/api/workspaces/" + wid + "/boards/favorites"

	gb := dialGW(t)
	gb.identify(bob.token)
	gOwner := dialGW(t)
	gOwner.identify(o.token)

	bob.must(204, "PUT", "/api/boards/"+a.GetId()+"/favorite", nil, nil)
	bob.must(204, "PUT", "/api/boards/"+b.GetId()+"/favorite", nil, nil)
	gb.wait("the second star, last", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardFavoriteUpdate()
		return u != nil && u.GetBoardId() == b.GetId() && u.GetFavorite() && u.GetPosition() == 1
	})
	if got := favOrder(t, bob, wid); !slices.Equal(got, []string{a.GetId(), b.GetId()}) {
		t.Fatalf("stars in order of starring: %v", got)
	}

	// C (not starred yet) first, then B; A keeps its star after them.
	bob.must(204, "PUT", order, favRoot(c.GetId(), b.GetId()), nil)
	want := []string{c.GetId(), b.GetId(), a.GetId()}
	gb.wait("the whole order", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardFavoriteUpdate()
		return u != nil && u.GetBoardId() == "" && u.GetWorkspaceId() == wid && slices.Equal(layoutRoot(u.GetLayout()), want)
	})
	gOwner.quiet("another user's order", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetBoardFavoriteUpdate() != nil })
	if got := favOrder(t, bob, wid); !slices.Equal(got, want) {
		t.Fatalf("order after PUT: %v, want %v", got, want)
	}
	if len(favOrder(t, o, wid)) != 0 {
		t.Fatal("the owner sees bob's favourites")
	}

	// A board bob does not see, a duplicate, garbage: 422, nothing changes.
	bob.must(422, "PUT", order, favRoot(secret.GetId()), nil)
	bob.must(422, "PUT", order, favRoot(a.GetId(), a.GetId()), nil)
	bob.must(422, "PUT", order, favRoot("nope"), nil)
	if got := favOrder(t, bob, wid); !slices.Equal(got, want) {
		t.Fatalf("order after refused PUTs: %v", got)
	}

	// Unstar and star again: last.
	bob.must(204, "DELETE", "/api/boards/"+c.GetId()+"/favorite", nil, nil)
	bob.must(204, "PUT", "/api/boards/"+c.GetId()+"/favorite", nil, nil)
	if got := favOrder(t, bob, wid); !slices.Equal(got, []string{b.GetId(), a.GetId(), c.GetId()}) {
		t.Fatalf("a re-star goes last: %v", got)
	}
	// An empty list changes nothing.
	bob.must(204, "PUT", order, &v1.SetBoardFavoritesRequest{}, nil)
	if got := favOrder(t, bob, wid); !slices.Equal(got, []string{b.GetId(), a.GetId(), c.GetId()}) {
		t.Fatalf("an empty list: %v", got)
	}
}

// TestBoardHidden (ADR-0180): hiding is the caller's own — idempotent, seen in the list and
// READY of the caller only, heard by the caller's sessions only; hiding unstars, starring or
// placing in the favourite order shows the board again; a board the caller does not see is 404.
func TestBoardHidden(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Скрытая", Key: "HID"}, 201)
	other := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Другая", Key: "HIO"}, 201)
	secret := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Закрытая", Key: "HIS", IsPrivate: true}, 201)
	hid := "/api/boards/" + b.GetId() + "/hidden"

	gb := dialGW(t)
	gb.identify(bob.token)
	gOwner := dialGW(t)
	gOwner.identify(o.token)

	bob.must(204, "PUT", "/api/boards/"+b.GetId()+"/favorite", nil, nil)
	bob.must(204, "PUT", hid, nil, nil)
	bob.must(204, "PUT", hid, nil, nil) // idempotent
	gb.wait("the star goes with hiding", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardFavoriteUpdate()
		return u != nil && u.GetBoardId() == b.GetId() && !u.GetFavorite()
	})
	gb.wait("BOARD_HIDDEN_UPDATE on", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardHiddenUpdate()
		return u != nil && u.GetBoardId() == b.GetId() && u.GetWorkspaceId() == wid && u.GetHidden()
	})
	gOwner.quiet("another user's hidden board", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetBoardHiddenUpdate() != nil })
	l := listBoards(t, bob, wid)
	if !l[b.GetId()].GetHidden() || l[b.GetId()].GetFavorite() || l[other.GetId()].GetHidden() {
		t.Fatalf("bob's list: hidden %v fav %v other %v", l[b.GetId()].GetHidden(), l[b.GetId()].GetFavorite(), l[other.GetId()].GetHidden())
	}
	if listBoards(t, o, wid)[b.GetId()].GetHidden() {
		t.Fatal("the owner sees bob's hidden board as hidden")
	}
	var one v1.BoardResponse
	bob.must(200, "GET", "/api/boards/"+b.GetId(), nil, &one)
	if !one.GetBoard().GetHidden() {
		t.Fatal("GET board: not hidden")
	}

	// A board bob does not see: 404, both ways.
	bob.must(404, "PUT", "/api/boards/"+secret.GetId()+"/hidden", nil, nil)
	bob.must(404, "DELETE", "/api/boards/"+secret.GetId()+"/hidden", nil, nil)

	// A star shows it again.
	bob.must(204, "PUT", "/api/boards/"+b.GetId()+"/favorite", nil, nil)
	if l := listBoards(t, bob, wid); l[b.GetId()].GetHidden() || !l[b.GetId()].GetFavorite() {
		t.Fatal("a star keeps the board hidden")
	}
	// So does placing it in the favourite order.
	bob.must(204, "PUT", "/api/boards/"+other.GetId()+"/hidden", nil, nil)
	bob.must(204, "PUT", "/api/workspaces/"+wid+"/boards/favorites", favRoot(other.GetId()), nil)
	if l := listBoards(t, bob, wid); l[other.GetId()].GetHidden() || !l[other.GetId()].GetFavorite() {
		t.Fatal("the favourite order keeps the board hidden")
	}
	// Shown again, idempotently.
	bob.must(204, "PUT", hid, nil, nil)
	bob.must(204, "DELETE", hid, nil, nil)
	bob.must(204, "DELETE", hid, nil, nil)
	gb.wait("BOARD_HIDDEN_UPDATE off", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardHiddenUpdate()
		return u != nil && u.GetBoardId() == b.GetId() && !u.GetHidden()
	})
	if listBoards(t, bob, wid)[b.GetId()].GetHidden() {
		t.Fatal("hidden after DELETE")
	}

	// READY of a new session (it replaces gb) carries it.
	bob.must(204, "PUT", hid, nil, nil)
	ready := dialGW(t).identify(bob.token)
	hidden := false
	for _, s := range ready.GetWorkspaces() {
		for _, x := range s.GetBoards() {
			if x.GetId() == b.GetId() {
				hidden = x.GetHidden()
			}
		}
	}
	if !hidden {
		t.Fatal("READY: not hidden")
	}
}

// TestBoardFavoritesConcurrent (ADR-0180): reorders in opposite orders, stars and hides racing
// each other neither fail (a deadlock would surface as 500) nor give two boards one place.
func TestBoardFavoritesConcurrent(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	var ids []string
	for i, k := range []string{"FCA", "FCB", "FCC", "FCD"} {
		ids = append(ids, createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Гонка " + strconv.Itoa(i), Key: k}, 201).GetId())
	}
	rev := slices.Clone(ids)
	slices.Reverse(rev)
	put := func(path string, in proto.Message) (int, error) {
		var body io.Reader = http.NoBody
		if in != nil {
			raw, err := protojson.Marshal(in)
			if err != nil {
				return 0, err
			}
			body = bytes.NewReader(raw)
		}
		req, _ := http.NewRequestWithContext(context.Background(), "PUT", srv.URL+path, body)
		req.Header.Set("Authorization", "Bearer "+bob.token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, err
		}
		_ = resp.Body.Close()
		return resp.StatusCode, nil
	}
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			path, in := "/api/workspaces/"+wid+"/boards/favorites", proto.Message(favRoot(ids...))
			switch i % 4 {
			case 1:
				in = favRoot(rev...)
			case 2:
				path, in = "/api/boards/"+ids[i%len(ids)]+"/favorite", nil
			case 3:
				path, in = "/api/boards/"+ids[i%len(ids)]+"/hidden", nil
			}
			if code, err := put(path, in); err != nil || code != 204 {
				t.Errorf("PUT %s: %d %v", path, code, err)
			}
		})
	}
	wg.Wait()
	seen := map[int32]bool{}
	for _, b := range listBoards(t, bob, wid) {
		if b.GetFavorite() {
			if seen[b.GetFavoritePosition()] {
				t.Fatalf("two favourites at place %d", b.GetFavoritePosition())
			}
			seen[b.GetFavoritePosition()] = true
		}
	}
}

// TestBoardFavoriteFolders (ADR-0180): a person's own folders in «Избранное» — created (with a
// board starred into it), filled and reordered by one PUT, renamed, deleted (boards stay starred
// at the end of the root); never seen or touched by anyone else; in READY of the owner only.
func TestBoardFavoriteFolders(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	a := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Альфа", Key: "FFA"}, 201)
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Бета", Key: "FFB"}, 201)
	c := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Гамма", Key: "FFC"}, 201)
	secret := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Закрытая", Key: "FFS", IsPrivate: true}, 201)
	folders := "/api/workspaces/" + wid + "/boards/favorite-folders"
	put := "/api/workspaces/" + wid + "/boards/favorites"

	gb := dialGW(t)
	gb.identify(bob.token)
	gOwner := dialGW(t)
	gOwner.identify(o.token)

	var f1, f2 v1.BoardFavoriteFolderResponse
	bob.must(201, "POST", folders, &v1.CreateBoardFavoriteFolderRequest{Name: "  Работа "}, &f1)
	if f1.GetFolder().GetName() != "Работа" || f1.GetFolder().GetWorkspaceId() != wid {
		t.Fatalf("created: %v", f1.GetFolder())
	}
	gb.wait("the layout with the folder", func(e *v1.DispatchEvent) bool {
		l := e.GetBoardFavoriteUpdate().GetLayout()
		return l != nil && len(l.GetFolders()) == 1 && l.GetFolders()[0].GetId() == f1.GetFolder().GetId()
	})
	gOwner.quiet("another user's folders", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetBoardFavoriteUpdate() != nil })

	// A folder made with a board: the board is starred into it.
	bob.must(201, "POST", folders, &v1.CreateBoardFavoriteFolderRequest{Name: "Чтение", BoardId: a.GetId()}, &f2)
	if l := listBoards(t, bob, wid); !l[a.GetId()].GetFavorite() || l[a.GetId()].GetFavoriteFolderId() != f2.GetFolder().GetId() {
		t.Fatalf("a board made into a folder: fav %v folder %q", l[a.GetId()].GetFavorite(), l[a.GetId()].GetFavoriteFolderId())
	}
	bob.must(422, "POST", folders, &v1.CreateBoardFavoriteFolderRequest{Name: "Закрытое", BoardId: secret.GetId()}, nil)
	bob.must(422, "POST", folders, &v1.CreateBoardFavoriteFolderRequest{Name: "   "}, nil)

	// One PUT: B and A (moved from «Чтение») into «Работа», C at the root; «Чтение» unlisted
	// keeps its place after the listed items.
	id1, id2 := f1.GetFolder().GetId(), f2.GetFolder().GetId()
	bob.must(204, "PUT", put, &v1.SetBoardFavoritesRequest{Items: []*v1.SetBoardFavoritesRequest_Item{
		{FolderId: id1, BoardIds: []string{b.GetId(), a.GetId()}},
		{BoardId: c.GetId()},
	}}, nil)
	gb.wait("the layout after PUT", func(e *v1.DispatchEvent) bool {
		l := e.GetBoardFavoriteUpdate().GetLayout()
		return l != nil && slices.Equal(layoutRoot(l), []string{c.GetId()}) && len(l.GetFolders()) == 2 &&
			l.GetFolders()[0].GetId() == id1 && l.GetFolders()[0].GetPosition() == 0 && l.GetFolders()[1].GetPosition() == 2
	})
	var lr v1.ListBoardsResponse
	bob.must(200, "GET", "/api/workspaces/"+wid+"/boards", nil, &lr)
	byID := map[string]*v1.Board{}
	for _, x := range lr.GetBoards() {
		byID[x.GetId()] = x
	}
	if byID[b.GetId()].GetFavoriteFolderId() != id1 || byID[b.GetId()].GetFavoritePosition() != 0 ||
		byID[a.GetId()].GetFavoriteFolderId() != id1 || byID[a.GetId()].GetFavoritePosition() != 1 ||
		byID[c.GetId()].GetFavoriteFolderId() != "" || byID[c.GetId()].GetFavoritePosition() != 1 {
		t.Fatalf("placements: b %q/%d a %q/%d c %q/%d", byID[b.GetId()].GetFavoriteFolderId(), byID[b.GetId()].GetFavoritePosition(),
			byID[a.GetId()].GetFavoriteFolderId(), byID[a.GetId()].GetFavoritePosition(), byID[c.GetId()].GetFavoriteFolderId(), byID[c.GetId()].GetFavoritePosition())
	}
	if len(lr.GetFavoriteFolders()) != 2 || lr.GetFavoriteFolders()[0].GetId() != id1 || lr.GetFavoriteFolders()[1].GetPosition() != 2 {
		t.Fatalf("folders in the list: %v", lr.GetFavoriteFolders())
	}

	// Malformed items and someone else's folder: 422.
	bob.must(422, "PUT", put, &v1.SetBoardFavoritesRequest{Items: []*v1.SetBoardFavoritesRequest_Item{{BoardId: a.GetId(), FolderId: id1}}}, nil)
	bob.must(422, "PUT", put, &v1.SetBoardFavoritesRequest{Items: []*v1.SetBoardFavoritesRequest_Item{{FolderId: id1}, {FolderId: id1}}}, nil)
	bob.must(422, "PUT", put, &v1.SetBoardFavoritesRequest{Items: []*v1.SetBoardFavoritesRequest_Item{{FolderId: id1, BoardIds: []string{a.GetId()}}, {BoardId: a.GetId()}}}, nil)
	o.must(422, "PUT", put, &v1.SetBoardFavoritesRequest{Items: []*v1.SetBoardFavoritesRequest_Item{{FolderId: id1}}}, nil)

	// Rename: mine only.
	var ren v1.BoardFavoriteFolderResponse
	bob.must(200, "PATCH", folders+"/"+id1, &v1.UpdateBoardFavoriteFolderRequest{Name: "Личное"}, &ren)
	if ren.GetFolder().GetName() != "Личное" {
		t.Fatalf("renamed: %v", ren.GetFolder())
	}
	bob.must(422, "PATCH", folders+"/"+id1, &v1.UpdateBoardFavoriteFolderRequest{Name: ""}, nil)
	o.must(404, "PATCH", folders+"/"+id1, &v1.UpdateBoardFavoriteFolderRequest{Name: "Чужое"}, nil)
	o.must(404, "DELETE", folders+"/"+id1, nil, nil)

	// READY: bob's folders to bob only.
	readyFolders := func(u *user) []*v1.BoardFavoriteFolder {
		for _, s := range dialGW(t).identify(u.token).GetWorkspaces() {
			if s.GetWorkspace().GetId() == wid {
				return s.GetBoardFavoriteFolders()
			}
		}
		return nil
	}
	if rf := readyFolders(bob); len(rf) != 2 || rf[0].GetName() != "Личное" {
		t.Fatalf("READY folders: %v", rf)
	}
	if rf := readyFolders(o); len(rf) != 0 {
		t.Fatalf("the owner's READY has bob's folders: %v", rf)
	}

	// Delete: B and A stay starred, at the end of the root in the folder's order.
	gb2 := dialGW(t)
	gb2.identify(bob.token)
	bob.must(204, "DELETE", folders+"/"+id1, nil, nil)
	gb2.wait("the layout after delete", func(e *v1.DispatchEvent) bool {
		l := e.GetBoardFavoriteUpdate().GetLayout()
		return l != nil && slices.Equal(layoutRoot(l), []string{c.GetId(), b.GetId(), a.GetId()}) &&
			len(l.GetFolders()) == 1 && l.GetFolders()[0].GetId() == id2 && l.GetFolders()[0].GetPosition() == 1
	})
	if l := listBoards(t, bob, wid); !l[a.GetId()].GetFavorite() || l[a.GetId()].GetFavoriteFolderId() != "" {
		t.Fatal("a board of a deleted folder lost its star or kept the folder")
	}
	bob.must(404, "DELETE", folders+"/"+id1, nil, nil)

	// The limit: 50 folders per workspace.
	for i := 1; i < 50; i++ {
		bob.must(201, "POST", folders, &v1.CreateBoardFavoriteFolderRequest{Name: "П" + strconv.Itoa(i)}, nil)
	}
	bob.must(409, "POST", folders, &v1.CreateBoardFavoriteFolderRequest{Name: "Лишняя"}, nil)
}

// TestBoardSidebarHidden (ADR-0180): the sidebar items moved into «Ещё» are a person's own
// setting (PATCH /api/me), the same on every device; validated.
func TestBoardSidebarHidden(t *testing.T) {
	_, bob, ws, _ := setupTeam(t)
	var me v1.UpdateMeResponse
	var ss v1.SavedTaskSearchResponse
	bob.must(201, "POST", "/api/workspaces/"+ws.GetId()+"/task-searches", &v1.CreateSavedTaskSearchRequest{Name: "Мои", Query: &v1.TaskSearchQuery{Q: "x", State: "open"}}, &ss)
	live := ss.GetSearch().GetId()
	bob.must(200, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarHidden: &v1.BoardSidebarKeys{Items: []string{"my_tasks", " search:" + live + " ", "my_tasks"}}}, &me)
	if got := me.GetMe().GetSettings().GetBoardSidebarHidden(); !slices.Equal(got, []string{"my_tasks", "search:" + live}) {
		t.Fatalf("stored: %v", got)
	}
	var again v1.GetMeResponse
	bob.must(200, "GET", "/api/me", nil, &again)
	if got := again.GetMe().GetSettings().GetBoardSidebarHidden(); !slices.Equal(got, []string{"my_tasks", "search:" + live}) {
		t.Fatalf("GET /api/me: %v", got)
	}
	// Another settings change keeps it.
	bob.must(200, "PATCH", "/api/me", &v1.UpdateMeRequest{Settings: &v1.UserSettings{MicMode: v1.MicMode_MIC_MODE_VAD}}, &me)
	if got := me.GetMe().GetSettings().GetBoardSidebarHidden(); len(got) != 2 {
		t.Fatalf("a settings replace dropped it: %v", got)
	}
	long := make([]string, 101)
	for i := range long {
		long[i] = "k" + strconv.Itoa(i)
	}
	bob.must(422, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarHidden: &v1.BoardSidebarKeys{Items: long}}, nil)
	bob.must(422, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarHidden: &v1.BoardSidebarKeys{Items: []string{""}}}, nil)
	bob.must(200, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarHidden: &v1.BoardSidebarKeys{}}, &me)
	if got := me.GetMe().GetSettings().GetBoardSidebarHidden(); len(got) != 0 {
		t.Fatalf("cleared: %v", got)
	}

	// «Когда есть счётчик» and my order: set together in one PATCH, each list on its own (an unset
	// list stays), validated like the hidden one; the order takes longer "<workspace>/<key>" keys.
	var fr v1.BoardFavoriteFolderResponse
	bob.must(201, "POST", "/api/workspaces/"+ws.GetId()+"/boards/favorite-folders", &v1.CreateBoardFavoriteFolderRequest{Name: "Папка"}, &fr)
	folder := fr.GetFolder().GetId()
	order := []string{"w1/folder:" + folder, "w1/favorites", "w1/my_tasks"}
	bob.must(200, "PATCH", "/api/me", &v1.UpdateMeRequest{
		BoardSidebarHidden:  &v1.BoardSidebarKeys{Items: []string{"archive"}},
		BoardSidebarCounted: &v1.BoardSidebarKeys{Items: []string{"my_tasks", "favorites", "my_tasks"}},
		BoardSidebarOrder:   &v1.BoardSidebarKeys{Items: order},
	}, &me)
	st := me.GetMe().GetSettings()
	if !slices.Equal(st.GetBoardSidebarHidden(), []string{"archive"}) || !slices.Equal(st.GetBoardSidebarCounted(), []string{"my_tasks", "favorites"}) || !slices.Equal(st.GetBoardSidebarOrder(), order) {
		t.Fatalf("stored together: %v / %v / %v", st.GetBoardSidebarHidden(), st.GetBoardSidebarCounted(), st.GetBoardSidebarOrder())
	}
	bob.must(200, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarCounted: &v1.BoardSidebarKeys{}}, &me)
	st = me.GetMe().GetSettings()
	if len(st.GetBoardSidebarCounted()) != 0 || !slices.Equal(st.GetBoardSidebarHidden(), []string{"archive"}) || len(st.GetBoardSidebarOrder()) != 3 {
		t.Fatalf("one list changed the others: %v / %v / %v", st.GetBoardSidebarHidden(), st.GetBoardSidebarCounted(), st.GetBoardSidebarOrder())
	}
	bob.must(422, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarCounted: &v1.BoardSidebarKeys{Items: long}}, nil)
	bob.must(422, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarOrder: &v1.BoardSidebarKeys{Items: []string{strings.Repeat("o", 129)}}}, nil)
	many := make([]string, 401)
	for i := range many {
		many[i] = "w/k" + strconv.Itoa(i)
	}
	bob.must(422, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarOrder: &v1.BoardSidebarKeys{Items: many}}, nil)
	bob.must(200, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarOrder: &v1.BoardSidebarKeys{Items: many[:400]}}, &me)
	if got := me.GetMe().GetSettings().GetBoardSidebarOrder(); len(got) != 400 {
		t.Fatalf("400 order keys: %d", len(got))
	}
}

// TestBoardSidebarStaleKeys (ADR-0180): the keys of a removed folder, saved search or category
// are dropped when the lists are written, so they never fill the 100-key limit.
func TestBoardSidebarStaleKeys(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	var fr v1.BoardFavoriteFolderResponse
	bob.must(201, "POST", "/api/workspaces/"+ws.GetId()+"/boards/favorite-folders", &v1.CreateBoardFavoriteFolderRequest{Name: "Папка"}, &fr)
	folder := fr.GetFolder().GetId()
	var me v1.UpdateMeResponse
	bob.must(200, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarHidden: &v1.BoardSidebarKeys{Items: []string{"folder:" + folder, "archive"}}}, &me)
	if got := me.GetMe().GetSettings().GetBoardSidebarHidden(); !slices.Equal(got, []string{"folder:" + folder, "archive"}) {
		t.Fatalf("live folder: %v", got)
	}
	bob.must(204, "DELETE", "/api/workspaces/"+ws.GetId()+"/boards/favorite-folders/"+folder, nil, nil)
	// 100 keys of removed entities plus one real: the list is not refused, only the real one stays.
	stale := make([]string, 0, 101)
	for i := 0; i < 50; i++ {
		stale = append(stale, "cat:"+uuid.NewString(), "folder:"+uuid.NewString())
	}
	stale = append(stale, "folder:"+folder, "my_tasks")
	bob.must(200, "PATCH", "/api/me", &v1.UpdateMeRequest{
		BoardSidebarHidden:  &v1.BoardSidebarKeys{Items: append(stale, "search:"+uuid.NewString())},
		BoardSidebarCounted: &v1.BoardSidebarKeys{Items: []string{"cat:" + uuid.NewString(), "favorites"}},
		BoardSidebarOrder:   &v1.BoardSidebarKeys{Items: []string{ws.GetId() + "/folder:" + folder, ws.GetId() + "/favorites"}},
	}, &me)
	st := me.GetMe().GetSettings()
	if !slices.Equal(st.GetBoardSidebarHidden(), []string{"my_tasks"}) || !slices.Equal(st.GetBoardSidebarCounted(), []string{"favorites"}) || !slices.Equal(st.GetBoardSidebarOrder(), []string{ws.GetId() + "/favorites"}) {
		t.Fatalf("stale keys kept: %v / %v / %v", st.GetBoardSidebarHidden(), st.GetBoardSidebarCounted(), st.GetBoardSidebarOrder())
	}

	// Somebody else's entities read as removed ones (no existence oracle): a category of a
	// workspace bob is not in, another member's folder. A category of his own workspace stays.
	ws2 := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	var foreign, own v1.BoardCategoryResponse
	o.must(201, "POST", "/api/workspaces/"+ws2.GetId()+"/board-categories", &v1.CreateBoardCategoryRequest{Name: "Чужая"}, &foreign)
	o.must(201, "POST", "/api/workspaces/"+ws.GetId()+"/board-categories", &v1.CreateBoardCategoryRequest{Name: "Своя"}, &own)
	o.must(201, "POST", "/api/workspaces/"+ws.GetId()+"/boards/favorite-folders", &v1.CreateBoardFavoriteFolderRequest{Name: "Не его"}, &fr)
	bob.must(200, "PATCH", "/api/me", &v1.UpdateMeRequest{BoardSidebarHidden: &v1.BoardSidebarKeys{Items: []string{
		"cat:" + foreign.GetCategory().GetId(), "cat:" + own.GetCategory().GetId(), "folder:" + fr.GetFolder().GetId(),
	}}}, &me)
	if got := me.GetMe().GetSettings().GetBoardSidebarHidden(); !slices.Equal(got, []string{"cat:" + own.GetCategory().GetId()}) {
		t.Fatalf("foreign keys: %v", got)
	}
}

// TestBoardPlacements (ADR-0180): a plain member puts boards where they like in their own column —
// a shared category, a top-level folder of theirs, the boards without a category — one request per
// drop; nobody else sees it; deleting the category or the folder, or «Сбросить к общему виду»,
// gives the board back to the shared layout.
func TestBoardPlacements(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	a := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Альфа", Key: "PLA"}, 201)
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Бета", Key: "PLB"}, 201)
	cat := createCategory(t, o, wid, &v1.CreateBoardCategoryRequest{Name: "Внутреннее"}, 201)
	put := "/api/workspaces/" + wid + "/boards/placements"

	gb := dialGW(t)
	gb.identify(bob.token)
	gOwner := dialGW(t)
	gOwner.identify(o.token)

	// Bob (no MANAGE_BOARD) drops Альфа into the shared category — his column only.
	bob.must(204, "PUT", put, &v1.SetBoardPlacementsRequest{Boards: []*v1.BoardPlacement{{BoardId: a.GetId(), CategoryId: cat.GetId(), Position: 0}}}, nil)
	gb.wait("the placement event", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardPlacementUpdate()
		return u != nil && u.GetWorkspaceId() == wid && len(u.GetPlacements()) == 1 && u.GetPlacements()[0].GetCategoryId() == cat.GetId()
	})
	gOwner.quiet("another user's placements", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetBoardPlacementUpdate() != nil })
	if p := listBoards(t, bob, wid)[a.GetId()].GetPlacement(); p.GetCategoryId() != cat.GetId() {
		t.Fatalf("bob's placement: %v", p)
	}
	if p := listBoards(t, o, wid)[a.GetId()]; p.GetPlacement() != nil || p.GetCategoryId() != "" {
		t.Fatalf("the shared layout changed or the owner sees bob's placement: %v %q", p.GetPlacement(), p.GetCategoryId())
	}

	// A top-level folder with Бета in it.
	var f v1.BoardFavoriteFolderResponse
	bob.must(201, "POST", "/api/workspaces/"+wid+"/boards/favorite-folders", &v1.CreateBoardFavoriteFolderRequest{Name: "Мои", BoardId: b.GetId(), TopLevel: true}, &f)
	if !f.GetFolder().GetTopLevel() {
		t.Fatal("not a top-level folder")
	}
	if p := listBoards(t, bob, wid)[b.GetId()]; p.GetPlacement().GetFolderId() != f.GetFolder().GetId() || p.GetFavorite() {
		t.Fatalf("a board into a top-level folder: %v fav %v", p.GetPlacement(), p.GetFavorite())
	}
	// A top-level folder is not a folder of «Избранное»; a folder of «Избранное» takes no placement.
	bob.must(422, "PUT", "/api/workspaces/"+wid+"/boards/favorites", &v1.SetBoardFavoritesRequest{Items: []*v1.SetBoardFavoritesRequest_Item{{FolderId: f.GetFolder().GetId()}}}, nil)
	var fav v1.BoardFavoriteFolderResponse
	bob.must(201, "POST", "/api/workspaces/"+wid+"/boards/favorite-folders", &v1.CreateBoardFavoriteFolderRequest{Name: "Избранная"}, &fav)
	bob.must(422, "PUT", put, &v1.SetBoardPlacementsRequest{Boards: []*v1.BoardPlacement{{BoardId: a.GetId(), FolderId: fav.GetFolder().GetId()}}}, nil)
	bob.must(422, "PUT", put, &v1.SetBoardPlacementsRequest{Boards: []*v1.BoardPlacement{{BoardId: a.GetId(), CategoryId: cat.GetId(), FolderId: f.GetFolder().GetId()}}}, nil)
	bob.must(422, "PUT", put, &v1.SetBoardPlacementsRequest{Boards: []*v1.BoardPlacement{{BoardId: a.GetId(), CategoryId: "0190a3b4-0000-7000-8000-000000000000"}}}, nil)
	o.must(422, "PUT", put, &v1.SetBoardPlacementsRequest{Folders: []*v1.SetBoardPlacementsRequest_FolderPosition{{FolderId: f.GetFolder().GetId()}}}, nil)

	// The folder goes: Бета follows the shared layout again.
	bob.must(204, "DELETE", "/api/workspaces/"+wid+"/boards/favorite-folders/"+f.GetFolder().GetId(), nil, nil)
	if p := listBoards(t, bob, wid)[b.GetId()].GetPlacement(); p != nil {
		t.Fatalf("a placement into a deleted folder: %v", p)
	}
	// «Сбросить к общему виду».
	bob.must(204, "PUT", put, &v1.SetBoardPlacementsRequest{Boards: []*v1.BoardPlacement{{BoardId: b.GetId(), Position: 3}}}, nil)
	bob.must(204, "PUT", put, &v1.SetBoardPlacementsRequest{ResetToShared: true}, nil)
	for _, x := range listBoards(t, bob, wid) {
		if x.GetPlacement() != nil {
			t.Fatalf("a placement after reset: %v", x.GetPlacement())
		}
	}
	// The category goes: so does the placement into it.
	bob.must(204, "PUT", put, &v1.SetBoardPlacementsRequest{Boards: []*v1.BoardPlacement{{BoardId: a.GetId(), CategoryId: cat.GetId()}}}, nil)
	o.must(204, "DELETE", "/api/board-categories/"+cat.GetId(), nil, nil)
	if p := listBoards(t, bob, wid)[a.GetId()].GetPlacement(); p != nil {
		t.Fatalf("a placement into a deleted category: %v", p)
	}
	// READY carries placements.
	bob.must(204, "PUT", put, &v1.SetBoardPlacementsRequest{Boards: []*v1.BoardPlacement{{BoardId: a.GetId(), Position: 7}}}, nil)
	placed := false
	for _, s := range dialGW(t).identify(bob.token).GetWorkspaces() {
		for _, x := range s.GetBoards() {
			if x.GetId() == a.GetId() && x.GetPlacement().GetPosition() == 7 {
				placed = true
			}
		}
	}
	if !placed {
		t.Fatal("READY: no placement")
	}
}

// projLayout: the caller's «Проекты» group of the workspace as "<project>" root items and
// "<folder>:[<project> …]" folders, in order (the REST list; the server's merge of root pins and
// folders by position, a folder first on a tie).
func projLayout(t *testing.T, u musty, wsID string) []string {
	t.Helper()
	var r v1.ListBoardsResponse
	u.must(200, "GET", "/api/workspaces/"+wsID+"/boards", nil, &r)
	return projLayoutOf(r.GetBoardProjectFavorites(), r.GetBoardProjectFolders())
}

func projLayoutOf(favs []*v1.BoardProjectFavorite, folders []*v1.BoardProjectFolder) []string {
	type item struct {
		pos    int32
		folder bool
		text   string
	}
	var items []item
	for _, f := range folders {
		var in []*v1.BoardProjectFavorite
		for _, p := range favs {
			if p.GetFolderId() == f.GetId() {
				in = append(in, p)
			}
		}
		items = append(items, item{f.GetPosition(), true, f.GetName() + ":" + strings.Join(favIDs(in), ",")})
	}
	for _, p := range favs {
		if p.GetFolderId() == "" {
			items = append(items, item{p.GetPosition(), false, p.GetProjectId()})
		}
	}
	slices.SortStableFunc(items, func(a, b item) int {
		if a.pos != b.pos {
			return int(a.pos - b.pos)
		}
		if a.folder != b.folder {
			if a.folder {
				return -1
			}
			return 1
		}
		return 0
	})
	out := make([]string, len(items))
	for i, it := range items {
		out[i] = it.text
	}
	return out
}

// TestBoardProjectFolders (ADR-0184 addendum): my folders of the «Проекты» group repeat the
// folders of «Избранное» — created at the end of the root (with a project pinned into it in the
// same request), renamed, moved with the whole-group PUT (projects into and out of a folder,
// folders among root pins), deleted (its projects stay pinned at the end of the root). Personal:
// another member neither sees them nor can touch them (404), the events go to my sessions only,
// READY carries them; the legacy flat order reorders the root and keeps folders; bots and guests get 403.
func TestBoardProjectFolders(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Проекты", Key: "PJF"}, 201)
	var r v1.BoardResponse
	pid := map[string]string{}
	for _, n := range []string{"A", "B", "C"} {
		o.must(201, "POST", "/api/boards/"+b.GetId()+"/projects", &v1.CreateBoardProjectRequest{Name: n}, &r)
		pid[n] = projectByName(r.GetBoard(), n).GetId()
	}
	pa, pb, pc := pid["A"], pid["B"], pid["C"]
	base := "/api/boards/" + b.GetId() + "/projects/"
	folders := "/api/workspaces/" + wid + "/boards/project-folders"
	put := "/api/workspaces/" + wid + "/boards/project-favorites"

	gb := dialGW(t)
	gb.identify(bob.token)
	gOwner := dialGW(t)
	gOwner.identify(o.token)

	bob.must(204, "PUT", base+pa+"/favorite", nil, nil)
	bob.must(204, "PUT", base+pb+"/favorite", nil, nil)

	// A new folder: trimmed name, at the end of the root; the event carries pins and folders.
	var f1 v1.BoardProjectFolderResponse
	bob.must(201, "POST", folders, &v1.CreateBoardProjectFolderRequest{Name: "  Работа "}, &f1)
	k1 := f1.GetFolder().GetId()
	if f1.GetFolder().GetName() != "Работа" || f1.GetFolder().GetWorkspaceId() != wid {
		t.Fatalf("created: %v", f1.GetFolder())
	}
	gb.wait("the group with the folder", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardProjectFavoriteUpdate()
		return u != nil && len(u.GetFolders()) == 1 && u.GetFolders()[0].GetId() == k1
	})
	gOwner.quiet("another user's project folders", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetBoardProjectFavoriteUpdate() != nil })
	if got := projLayout(t, bob, wid); !slices.Equal(got, []string{pa, pb, "Работа:"}) {
		t.Fatalf("after the folder: %v", got)
	}

	// A folder made with a project: pinned into it (C was not pinned yet).
	var f2 v1.BoardProjectFolderResponse
	bob.must(201, "POST", folders, &v1.CreateBoardProjectFolderRequest{Name: "Личное", ProjectId: pc}, &f2)
	k2 := f2.GetFolder().GetId()
	if got := projLayout(t, bob, wid); !slices.Equal(got, []string{pa, pb, "Работа:", "Личное:" + pc}) {
		t.Fatalf("after the folder with a project: %v", got)
	}

	// A new pin goes to the end of the root — after the folders too.
	bob.must(204, "DELETE", base+pb+"/favorite", nil, nil)
	bob.must(204, "PUT", base+pb+"/favorite", nil, nil)
	if got := projLayout(t, bob, wid); !slices.Equal(got, []string{pa, "Работа:", "Личное:" + pc, pb}) {
		t.Fatalf("a new pin after the folders: %v", got)
	}

	// The whole group in one request: a folder first with two projects, the unmentioned follow.
	bob.must(204, "PUT", put, &v1.SetBoardProjectFavoritesRequest{Items: []*v1.SetBoardProjectFavoritesRequest_Item{
		{FolderId: k1, ProjectIds: []string{pb, pa}},
	}}, nil)
	if got := projLayout(t, bob, wid); !slices.Equal(got, []string{"Работа:" + pb + "," + pa, "Личное:" + pc}) {
		t.Fatalf("after PUT items: %v", got)
	}
	// Out of a folder and a folder among root pins.
	bob.must(204, "PUT", put, &v1.SetBoardProjectFavoritesRequest{Items: []*v1.SetBoardProjectFavoritesRequest_Item{
		{ProjectId: pa}, {FolderId: k2}, {FolderId: k1},
	}}, nil)
	if got := projLayout(t, bob, wid); !slices.Equal(got, []string{pa, "Личное:" + pc, "Работа:" + pb}) {
		t.Fatalf("after moving out: %v", got)
	}

	// Rename; another member's folder is not theirs (404), nor can they use it in a PUT (422).
	var rn v1.BoardProjectFolderResponse
	bob.must(200, "PATCH", folders+"/"+k1, &v1.UpdateBoardProjectFolderRequest{Name: "Дела"}, &rn)
	if rn.GetFolder().GetName() != "Дела" {
		t.Fatalf("renamed: %v", rn.GetFolder())
	}
	bob.must(422, "PATCH", folders+"/"+k1, &v1.UpdateBoardProjectFolderRequest{Name: "  "}, nil)
	o.must(404, "PATCH", folders+"/"+k1, &v1.UpdateBoardProjectFolderRequest{Name: "Моё"}, nil)
	o.must(404, "DELETE", folders+"/"+k1, nil, nil)
	o.must(422, "PUT", put, &v1.SetBoardProjectFavoritesRequest{Items: []*v1.SetBoardProjectFavoritesRequest_Item{{FolderId: k1}}}, nil)
	bob.must(422, "PUT", put, &v1.SetBoardProjectFavoritesRequest{Items: []*v1.SetBoardProjectFavoritesRequest_Item{{ProjectId: pa, FolderId: k1}}}, nil)
	bob.must(422, "PUT", put, &v1.SetBoardProjectFavoritesRequest{Items: []*v1.SetBoardProjectFavoritesRequest_Item{{ProjectId: pa}, {FolderId: k1, ProjectIds: []string{pa}}}}, nil)
	if got := projLayout(t, o, wid); len(got) != 0 {
		t.Fatalf("the owner sees bob's group: %v", got)
	}

	// READY carries the folders and the pins with their folders.
	ready := dialGW(t).identify(bob.token)
	for _, s := range ready.GetWorkspaces() {
		if s.GetWorkspace().GetId() != wid {
			continue
		}
		if got := projLayoutOf(s.GetBoardProjectFavorites(), s.GetBoardProjectFolders()); !slices.Equal(got, []string{pa, "Личное:" + pc, "Дела:" + pb}) {
			t.Fatalf("READY group: %v", got)
		}
	}

	// Delete: its projects stay pinned at the end of the root.
	bob.must(204, "DELETE", folders+"/"+k2, nil, nil)
	if got := projLayout(t, bob, wid); !slices.Equal(got, []string{pa, "Дела:" + pb, pc}) {
		t.Fatalf("after delete: %v", got)
	}
	bob.must(404, "DELETE", folders+"/"+k2, nil, nil)

	// The flat order of clients before folders orders the root pins; a pin in a folder stays there.
	bob.must(204, "PUT", put, pinReq(pc, pb), nil)
	if got := projLayout(t, bob, wid); !slices.Equal(got, []string{pc, pa, "Дела:" + pb}) {
		t.Fatalf("after the legacy order: %v", got)
	}

	// Bots and guests: 403.
	bt := createBot(t, o, wid, "pfbot")
	bt.must(403, "POST", folders, &v1.CreateBoardProjectFolderRequest{Name: "X"}, nil)
	bt.must(403, "PATCH", folders+"/"+k1, &v1.UpdateBoardProjectFolderRequest{Name: "X"}, nil)
	bt.must(403, "DELETE", folders+"/"+k1, nil, nil)
	gus := register(t, invite(t, o, wid))
	guestRole := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+gus.id, &v1.UpdateMemberRequest{Role: &guestRole}, nil)
	gus.must(403, "POST", folders, &v1.CreateBoardProjectFolderRequest{Name: "X"}, nil)
}

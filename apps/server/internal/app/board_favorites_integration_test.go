//go:build integration

package app_test

import (
	"context"
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// TestBoardFavorites (CBF-242): a star is the caller's own — set / unset idempotently, seen in
// the REST list, GET and READY of the caller only, heard by the caller's sessions only; a board
// the caller does not see is 404 and is never listed; deleting the board drops the row.
func TestBoardFavorites(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Избранная", Key: "FAV"}, 201)
	other := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Другая", Key: "FAO"}, 201)
	secret := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Закрытая", Key: "FAS", IsPrivate: true}, 201)
	fav := "/api/boards/" + b.GetId() + "/favorite"

	gb := dialGW(t)
	gb.identify(bob.token)
	gOwner := dialGW(t)
	gOwner.identify(o.token)

	bob.must(204, "PUT", fav, nil, nil)
	bob.must(204, "PUT", fav, nil, nil) // idempotent
	gb.wait("BOARD_FAVORITE_UPDATE on", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardFavoriteUpdate()
		return u != nil && u.GetBoardId() == b.GetId() && u.GetWorkspaceId() == wid && u.GetFavorite()
	})
	gOwner.quiet("another user's star", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetBoardFavoriteUpdate() != nil })

	// Bob sees his star in the list, GET and READY; the owner does not.
	if l := listBoards(t, bob, wid); !l[b.GetId()].GetFavorite() || l[other.GetId()].GetFavorite() {
		t.Fatalf("bob's list: fav %v other %v", l[b.GetId()].GetFavorite(), l[other.GetId()].GetFavorite())
	}
	var one v1.BoardResponse
	bob.must(200, "GET", "/api/boards/"+b.GetId(), nil, &one)
	if !one.GetBoard().GetFavorite() {
		t.Fatal("GET board: no star")
	}
	if listBoards(t, o, wid)[b.GetId()].GetFavorite() {
		t.Fatal("the owner sees bob's star")
	}
	o.must(200, "GET", "/api/boards/"+b.GetId(), nil, &one)
	if one.GetBoard().GetFavorite() {
		t.Fatal("the owner's GET carries bob's star")
	}
	// A board bob does not see: 404, both ways; unknown board too.
	bob.must(404, "PUT", "/api/boards/"+secret.GetId()+"/favorite", nil, nil)
	bob.must(404, "DELETE", "/api/boards/"+secret.GetId()+"/favorite", nil, nil)
	bob.must(404, "PUT", "/api/boards/00000000-0000-0000-0000-000000000001/favorite", nil, nil)

	// Unset, idempotently.
	bob.must(204, "DELETE", fav, nil, nil)
	bob.must(204, "DELETE", fav, nil, nil)
	gb.wait("BOARD_FAVORITE_UPDATE off", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardFavoriteUpdate()
		return u != nil && u.GetBoardId() == b.GetId() && !u.GetFavorite()
	})
	if listBoards(t, bob, wid)[b.GetId()].GetFavorite() {
		t.Fatal("star kept after DELETE")
	}

	// READY of a new session (it replaces gb) carries the star.
	bob.must(204, "PUT", fav, nil, nil)
	ready := dialGW(t).identify(bob.token)
	starred := false
	for _, s := range ready.GetWorkspaces() {
		for _, x := range s.GetBoards() {
			if x.GetId() == b.GetId() {
				starred = x.GetFavorite()
			}
		}
	}
	if !starred {
		t.Fatal("READY: no star")
	}

	// Deleting the board for good drops the row (FK cascade).
	o.must(204, "PUT", "/api/boards/"+other.GetId()+"/favorite", nil, nil)
	o.must(204, "DELETE", "/api/boards/"+other.GetId(), nil, nil)
	o.must(204, "DELETE", "/api/boards/"+other.GetId()+"?purge=1", nil, nil)
	var n int
	if err := testDB.Pool.QueryRow(context.Background(), `SELECT count(*) FROM board_favorites WHERE board_id = $1`, other.GetId()).Scan(&n); err != nil || n != 0 {
		t.Fatalf("favourites of a purged board: %d %v", n, err)
	}
}

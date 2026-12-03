//go:build integration

package app_test

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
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
	bob.must(204, "PUT", order, &v1.SetBoardFavoritesRequest{BoardIds: []string{c.GetId(), b.GetId()}}, nil)
	want := []string{c.GetId(), b.GetId(), a.GetId()}
	gb.wait("the whole order", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardFavoriteUpdate()
		return u != nil && u.GetBoardId() == "" && u.GetWorkspaceId() == wid && slices.Equal(u.GetOrder(), want)
	})
	gOwner.quiet("another user's order", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetBoardFavoriteUpdate() != nil })
	if got := favOrder(t, bob, wid); !slices.Equal(got, want) {
		t.Fatalf("order after PUT: %v, want %v", got, want)
	}
	if len(favOrder(t, o, wid)) != 0 {
		t.Fatal("the owner sees bob's favourites")
	}

	// A board bob does not see, a duplicate, garbage: 422, nothing changes.
	bob.must(422, "PUT", order, &v1.SetBoardFavoritesRequest{BoardIds: []string{secret.GetId()}}, nil)
	bob.must(422, "PUT", order, &v1.SetBoardFavoritesRequest{BoardIds: []string{a.GetId(), a.GetId()}}, nil)
	bob.must(422, "PUT", order, &v1.SetBoardFavoritesRequest{BoardIds: []string{"nope"}}, nil)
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
	bob.must(204, "PUT", "/api/workspaces/"+wid+"/boards/favorites", &v1.SetBoardFavoritesRequest{BoardIds: []string{other.GetId()}}, nil)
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
			path, in := "/api/workspaces/"+wid+"/boards/favorites", proto.Message(&v1.SetBoardFavoritesRequest{BoardIds: ids})
			switch i % 4 {
			case 1:
				in = &v1.SetBoardFavoritesRequest{BoardIds: rev}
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

//go:build integration

package app_test

import (
	"context"
	"slices"
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// Pinned board projects (ADR-0184).

// favIDs: the project ids of a pin list, by position.
func favIDs(favs []*v1.BoardProjectFavorite) []string {
	sorted := slices.Clone(favs)
	slices.SortFunc(sorted, func(a, b *v1.BoardProjectFavorite) int { return int(a.GetPosition() - b.GetPosition()) })
	out := make([]string, len(sorted))
	for i, f := range sorted {
		out[i] = f.GetProjectId()
	}
	return out
}

// pinOrder: the caller's pinned projects of the workspace by position (the REST list).
func pinOrder(t *testing.T, u musty, wsID string) []string {
	t.Helper()
	var r v1.ListBoardsResponse
	u.must(200, "GET", "/api/workspaces/"+wsID+"/boards", nil, &r)
	return favIDs(r.GetBoardProjectFavorites())
}

func pinReq(ids ...string) *v1.SetBoardProjectFavoritesRequest {
	return &v1.SetBoardProjectFavoritesRequest{ProjectIds: ids}
}

// TestBoardProjectFavorites (ADR-0184): a pin is the caller's own — set / unset idempotently, in
// the REST list and READY of the caller only, one event with the whole list to the caller's
// sessions only; PUT …/project-favorites sets the order, pins listed projects (of any board of
// the workspace the caller sees) and keeps unlisted pins after them; a project the caller cannot
// see is 404 (a single pin, under a wrong board too) and 422 (the order); bots and guests get
// 403 everywhere.
func TestBoardProjectFavorites(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Проекты", Key: "PFA"}, 201)
	other := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Другая", Key: "PFO"}, 201)
	secret := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Закрытая", Key: "PFS", IsPrivate: true}, 201)
	var r v1.BoardResponse
	o.must(201, "POST", "/api/boards/"+b.GetId()+"/projects", &v1.CreateBoardProjectRequest{Name: "Альфа"}, &r)
	alpha := projectByName(r.GetBoard(), "Альфа")
	o.must(201, "POST", "/api/boards/"+b.GetId()+"/projects", &v1.CreateBoardProjectRequest{Name: "Бета"}, &r)
	beta := projectByName(r.GetBoard(), "Бета")
	o.must(201, "POST", "/api/boards/"+b.GetId()+"/projects", &v1.CreateBoardProjectRequest{Name: "Гамма"}, &r)
	gamma := projectByName(r.GetBoard(), "Гамма")
	o.must(201, "POST", "/api/boards/"+other.GetId()+"/projects", &v1.CreateBoardProjectRequest{Name: "Чужой"}, &r)
	foreign := projectByName(r.GetBoard(), "Чужой")
	o.must(201, "POST", "/api/boards/"+secret.GetId()+"/projects", &v1.CreateBoardProjectRequest{Name: "Тайный"}, &r)
	hidden := projectByName(r.GetBoard(), "Тайный")
	base := "/api/boards/" + b.GetId() + "/projects/"
	order := "/api/workspaces/" + wid + "/boards/project-favorites"

	gb := dialGW(t)
	gb.identify(bob.token)
	gOwner := dialGW(t)
	gOwner.identify(o.token)

	// Pin, idempotently; the event carries the whole list of the workspace to bob only.
	bob.must(204, "PUT", base+alpha.GetId()+"/favorite", nil, nil)
	bob.must(204, "PUT", base+alpha.GetId()+"/favorite", nil, nil)
	gb.wait("the first pin", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardProjectFavoriteUpdate()
		return u != nil && u.GetWorkspaceId() == wid && slices.Equal(favIDs(u.GetFavorites()), []string{alpha.GetId()})
	})
	gOwner.quiet("another user's pin", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetBoardProjectFavoriteUpdate() != nil })

	// A second pin goes last; the REST list of the caller only.
	bob.must(204, "PUT", base+beta.GetId()+"/favorite", nil, nil)
	if got := pinOrder(t, bob, wid); !slices.Equal(got, []string{alpha.GetId(), beta.GetId()}) {
		t.Fatalf("pins in order of pinning: %v", got)
	}
	if got := pinOrder(t, o, wid); len(got) != 0 {
		t.Fatalf("the owner sees bob's pins: %v", got)
	}

	// The order request: the listed ones first in this order (a new pin joins, of another board
	// of the workspace too), the unmentioned ones keep theirs after; one event to bob's sessions.
	bob.must(204, "PUT", order, pinReq(beta.GetId(), gamma.GetId(), foreign.GetId()), nil)
	want := []string{beta.GetId(), gamma.GetId(), foreign.GetId(), alpha.GetId()}
	if got := pinOrder(t, bob, wid); !slices.Equal(got, want) {
		t.Fatalf("order after PUT: %v", got)
	}
	gb.wait("the order event", func(e *v1.DispatchEvent) bool {
		u := e.GetBoardProjectFavoriteUpdate()
		return u != nil && slices.Equal(favIDs(u.GetFavorites()), want)
	})
	bob.must(422, "PUT", order, pinReq(hidden.GetId()), nil)
	bob.must(422, "PUT", order, pinReq(alpha.GetId(), alpha.GetId()), nil)
	bob.must(422, "PUT", order, pinReq("not-a-uuid"), nil)

	// A project the caller does not see: 404 both ways; a project named under another board too.
	bob.must(404, "PUT", "/api/boards/"+secret.GetId()+"/projects/"+hidden.GetId()+"/favorite", nil, nil)
	bob.must(404, "DELETE", "/api/boards/"+secret.GetId()+"/projects/"+hidden.GetId()+"/favorite", nil, nil)
	bob.must(404, "PUT", "/api/boards/"+other.GetId()+"/projects/"+alpha.GetId()+"/favorite", nil, nil)
	bob.must(404, "PUT", base+"00000000-0000-0000-0000-000000000002/favorite", nil, nil)

	// Unpin, idempotently; the others keep their places.
	bob.must(204, "DELETE", "/api/boards/"+other.GetId()+"/projects/"+foreign.GetId()+"/favorite", nil, nil)
	bob.must(204, "DELETE", "/api/boards/"+other.GetId()+"/projects/"+foreign.GetId()+"/favorite", nil, nil)
	if got := pinOrder(t, bob, wid); !slices.Equal(got, []string{beta.GetId(), gamma.GetId(), alpha.GetId()}) {
		t.Fatalf("after unpin: %v", got)
	}
	bob.must(204, "DELETE", base+gamma.GetId()+"/favorite", nil, nil)
	if got := pinOrder(t, bob, wid); !slices.Equal(got, []string{beta.GetId(), alpha.GetId()}) {
		t.Fatalf("after the second unpin: %v", got)
	}

	// READY of a new session (it replaces gb) carries the pins; the batch fill keeps each
	// workspace to its own list — a pin of another workspace never leaks into this snapshot,
	// and a workspace without pins stays empty (the one-query fill, not a per-workspace join).
	bob.must(204, "PUT", base+gamma.GetId()+"/favorite", nil, nil)
	// A second workspace for bob (SQL: membership only — the workspace itself goes through the
	// API, its caches know nothing of raw rows).
	ws2 := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()
	if _, err := testDB.Pool.Exec(context.Background(), "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'member')", ws2, bob.id); err != nil {
		t.Fatal(err)
	}
	b2 := createBoard(t, o, ws2, &v1.CreateBoardRequest{Name: "Вторая", Key: "PFB"}, 201)
	o.must(201, "POST", "/api/boards/"+b2.GetId()+"/projects", &v1.CreateBoardProjectRequest{Name: "Дельта"}, &r)
	delta := projectByName(r.GetBoard(), "Дельта")
	bob.must(204, "PUT", "/api/boards/"+b2.GetId()+"/projects/"+delta.GetId()+"/favorite", nil, nil)
	ready := dialGW(t).identify(bob.token)
	readyPins := map[string][]string{}
	for _, s := range ready.GetWorkspaces() {
		readyPins[s.GetWorkspace().GetId()] = favIDs(s.GetBoardProjectFavorites())
	}
	if !slices.Equal(readyPins[wid], []string{beta.GetId(), alpha.GetId(), gamma.GetId()}) {
		t.Fatalf("READY pins: %v", readyPins[wid])
	}
	if !slices.Equal(readyPins[ws2], []string{delta.GetId()}) {
		t.Fatalf("READY pins of the second workspace: %v", readyPins[ws2])
	}

	// Bots: 403 on all three routes; guests too (a guest sees no board at all, so a board route
	// answers 404 like for anyone else who cannot see it).
	bt := createBot(t, o, wid, "pinbot")
	bt.must(403, "PUT", base+alpha.GetId()+"/favorite", nil, nil)
	bt.must(403, "DELETE", base+alpha.GetId()+"/favorite", nil, nil)
	bt.must(403, "PUT", order, pinReq(alpha.GetId()), nil)
	gus := register(t, invite(t, o, wid))
	guestRole := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+gus.id, &v1.UpdateMemberRequest{Role: &guestRole}, nil)
	gus.must(403, "PUT", order, pinReq(alpha.GetId()), nil)
	gus.must(404, "PUT", base+alpha.GetId()+"/favorite", nil, nil)
}

//go:build integration

package app_test

import (
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// TestBoardAccessReadByViewer (CBF-266): what the read-only «Доступ» of a board is built from,
// per viewer class. A manager gets the overrides and MANAGE_BOARD (editable); a plain viewer
// with VIEW_BOARD gets the same overrides and created_by without MANAGE_BOARD (read-only), and
// still cannot read or write /permissions; a task-scoped participant gets created_by but no
// overrides (the reduced view); a guest and a member who does not see the board get 404 — no
// existence leak. A create-only member (ADR-0115) is task-scoped too. REST (GET, list), READY and
// the live BOARD_UPDATE agree.
func TestBoardAccessReadByViewer(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carol := register(t, invite(t, o, wid)) // task-scoped
	dave := register(t, invite(t, o, wid))  // does not see the board
	gus := register(t, invite(t, o, wid))   // a guest
	erin := register(t, invite(t, o, wid))  // create-only (ADR-0115)
	guest := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+gus.id, &v1.UpdateMemberRequest{Role: &guest}, nil)

	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Доступ виден", Key: "ACR", IsPrivate: true}, 201)
	bid := b.GetId()
	setBoardPerms(o, bid, 200, creatorOv(o), userOv(bob.id, perm.ViewBoard|perm.CreateTasks, 0), userOv(gus.id, perm.ViewBoard, 0), userOv(erin.id, perm.CreateTasks, 0))
	task := createTask(t, o, bid, &v1.CreateTaskRequest{Title: "карточка Кэрол"}, 201)
	o.must(200, "PUT", "/api/tasks/"+task.GetId()+"/assignees", &v1.SetAssigneesRequest{Assignees: []*v1.TaskAssigneeInput{{UserId: carol.id}}}, nil)

	get := func(u *user) *v1.Board {
		t.Helper()
		var r v1.BoardResponse
		u.must(200, "GET", "/api/boards/"+bid, nil, &r)
		return r.GetBoard()
	}
	ready := func(u *user) *v1.Board {
		t.Helper()
		for _, s := range dialGW(t).identify(u.token).GetWorkspaces() {
			for _, x := range s.GetBoards() {
				if x.GetId() == bid {
					return x
				}
			}
		}
		return nil
	}
	targets := func(x *v1.Board) map[string]bool {
		m := map[string]bool{}
		for _, ov := range x.GetPermissionOverrides() {
			m[ov.GetTargetId()] = true
		}
		return m
	}

	// The manager: the full list, editable.
	mb := get(o)
	if mb.GetPermissions()&uint64(perm.ManageBoard) == 0 || mb.GetCreatedBy() != o.id || len(mb.GetPermissionOverrides()) != 4 {
		t.Fatalf("manager board %v", mb)
	}
	o.must(200, "GET", "/api/boards/"+bid+"/permissions", nil, nil)

	// A plain viewer: the same list and the creator, no MANAGE_BOARD; writes stay closed.
	for name, x := range map[string]*v1.Board{"GET": get(bob), "list": listBoards(t, bob, wid)[bid], "READY": ready(bob)} {
		if x == nil || x.GetTaskScoped() || x.GetPermissions()&uint64(perm.ManageBoard) != 0 || x.GetPermissions()&uint64(perm.ViewBoard) == 0 {
			t.Fatalf("member %s: board %v", name, x)
		}
		if got := targets(x); x.GetCreatedBy() != o.id || len(got) != 4 || !got[o.id] || !got[bob.id] || !got[gus.id] || !got[erin.id] {
			t.Fatalf("member %s: created_by %q, overrides %v", name, x.GetCreatedBy(), got)
		}
	}
	bob.must(403, "GET", "/api/boards/"+bid+"/permissions", nil, nil)
	setBoardPerms(bob, bid, 403, creatorOv(o), userOv(bob.id, perm.BoardOnly, 0))
	f := false
	bob.must(403, "PATCH", "/api/boards/"+bid, &v1.UpdateBoardRequest{RelationTitles: &f}, nil)
	bob.must(403, "POST", "/api/boards/"+bid+"/take-over", nil, nil)

	// A task-scoped participant: the creator, nothing of the rules.
	for name, x := range map[string]*v1.Board{"GET": get(carol), "list": listBoards(t, carol, wid)[bid], "READY": ready(carol)} {
		if x == nil || !x.GetTaskScoped() || x.GetPermissions() != 0 || len(x.GetPermissionOverrides()) != 0 || x.GetCreatedBy() != o.id {
			t.Fatalf("task-scoped %s: board %v", name, x)
		}
	}
	carol.must(403, "GET", "/api/boards/"+bid+"/permissions", nil, nil)
	setBoardPerms(carol, bid, 403, creatorOv(o), userOv(carol.id, perm.BoardOnly, 0))

	// A create-only member: task-scoped as well — CREATE_TASKS and the creator, nothing of the rules.
	for name, x := range map[string]*v1.Board{"GET": get(erin), "list": listBoards(t, erin, wid)[bid], "READY": ready(erin)} {
		if x == nil || !x.GetTaskScoped() || x.GetPermissions() != uint64(perm.CreateTasks) || len(x.GetPermissionOverrides()) != 0 || x.GetCreatedBy() != o.id {
			t.Fatalf("create-only %s: board %v", name, x)
		}
	}
	erin.must(403, "GET", "/api/boards/"+bid+"/permissions", nil, nil)
	setBoardPerms(erin, bid, 403, creatorOv(o), userOv(erin.id, perm.BoardOnly, 0))

	// The live BOARD_UPDATE of a board change carries the same per-recipient form.
	conns := map[*user]*gw{}
	for _, u := range []*user{bob, carol, erin, dave, gus} {
		g := dialGW(t)
		g.identify(u.token)
		conns[u] = g
	}
	o.must(200, "PATCH", "/api/boards/"+bid, &v1.UpdateBoardRequest{RelationTitles: &f}, nil)
	update := func(u *user) *v1.Board {
		t.Helper()
		return conns[u].wait("BOARD_UPDATE", func(e *v1.DispatchEvent) bool { return e.GetBoardUpdate().GetBoard().GetId() == bid }).GetBoardUpdate().GetBoard()
	}
	if x := update(bob); x.GetTaskScoped() || x.GetPermissions()&uint64(perm.ManageBoard) != 0 || len(x.GetPermissionOverrides()) != 4 {
		t.Fatalf("member BOARD_UPDATE %v", x)
	}
	for name, u := range map[string]*user{"task-scoped": carol, "create-only": erin} {
		if x := update(u); !x.GetTaskScoped() || len(x.GetPermissionOverrides()) != 0 || x.GetCreatedBy() != o.id {
			t.Fatalf("%s BOARD_UPDATE %v", name, x)
		}
	}
	for _, u := range []*user{dave, gus} {
		conns[u].quiet("board event to an outsider", 300*time.Millisecond, func(e *v1.DispatchEvent) bool {
			return e.GetBoardUpdate().GetBoard().GetId() == bid || e.GetBoardCreate().GetBoard().GetId() == bid
		})
	}

	// A guest (even with an allow override) and a member outside: 404, as for a board that does not exist.
	for _, u := range []*user{gus, dave} {
		u.must(404, "GET", "/api/boards/"+bid, nil, nil)
		u.must(404, "GET", "/api/boards/"+bid+"/permissions", nil, nil)
		if x := ready(u); x != nil {
			t.Fatalf("READY of an outsider has the board %v", x)
		}
	}
	if x := listBoards(t, dave, wid)[bid]; x != nil {
		t.Fatalf("listed to an outsider %v", x)
	}
	gus.must(403, "GET", "/api/workspaces/"+wid+"/boards", nil, nil)
}

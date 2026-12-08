//go:build integration

package app_test

import (
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// TestBoardTaskLimitByPlan (CBF-270): the live tasks of one board are capped by the workspace
// plan's board_tasks (10 000 by default) instead of a fixed 5000. The task past the cap is
// 409 BOARD_TASK_LIMIT with used / limit from the plan — on create, on a restore from the archive
// and on a move from another board; a superadmin raising the limit (Team override, custom plan)
// lets the next task in without a release.
func TestBoardTaskLimitByPlan(t *testing.T) {
	o := owner(t)
	ws := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	wid := ws.GetId()
	if n := ws.GetPlan().GetLimits().GetBoardTasks(); n != 10_000 {
		t.Fatalf("default board_tasks %d, want 10000", n)
	}
	wantLimit := func(what string, st int, e *v1.ApiError, used, limit uint64) {
		t.Helper()
		if st != 409 || e.GetCode() != v1.ErrorCode_ERROR_CODE_CONFLICT || e.GetReason() != "BOARD_TASK_LIMIT" || e.GetUsed() != used || e.GetLimit() != limit {
			t.Fatalf("%s: %d %v, want 409 BOARD_TASK_LIMIT %d/%d", what, st, e, used, limit)
		}
		if strings.Contains(e.GetMessage(), "5000") {
			t.Fatalf("%s: the message names the old fixed cap: %q", what, e.GetMessage())
		}
	}

	// A superadmin override of Team: 3 live tasks per board.
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_TEAM, Limits: &v1.PlanLimits{BoardTasks: 3}})
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Полная", Key: "FUL"}, 201)
	other := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Соседняя", Key: "NBR"}, 201)
	path := "/api/boards/" + b.GetId() + "/tasks"
	var tasks []*v1.Task
	for i := range 3 {
		tasks = append(tasks, createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "t" + string(rune('1'+i))}, 201))
	}
	st, e := o.apiErrBody("POST", path, &v1.CreateTaskRequest{Title: "over"})
	wantLimit("create", st, e, 3, 3)

	// Archived tasks do not count; restoring one into a full board is refused.
	o.must(200, "POST", "/api/tasks/"+tasks[0].GetId()+"/archive", nil, nil)
	createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "in the freed seat"}, 201)
	st, e = o.apiErrBody("POST", "/api/tasks/"+tasks[0].GetId()+"/restore", nil)
	wantLimit("restore", st, e, 3, 3)

	// A move from another board into the full one is refused.
	stray := createTask(t, o, other.GetId(), &v1.CreateTaskRequest{Title: "stray"}, 201)
	to := b.GetId()
	st, e = o.apiErrBody("PATCH", "/api/tasks/"+stray.GetId(), &v1.UpdateTaskRequest{BoardId: &to})
	wantLimit("move to board", st, e, 3, 3)

	// Raised to 4 by a custom plan: the next task goes in, the one after is refused at 4.
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_CUSTOM, Limits: &v1.PlanLimits{BoardTasks: 4}})
	createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "fourth"}, 201)
	st, e = o.apiErrBody("POST", path, &v1.CreateTaskRequest{Title: "fifth"})
	wantLimit("create after the raise", st, e, 4, 4)

	// The workspace sees its effective limit (the client's toast names it).
	var got v1.GetWorkspaceResponse
	o.must(200, "GET", "/api/workspaces/"+wid, nil, &got)
	if n := got.GetWorkspace().GetPlan().GetLimits().GetBoardTasks(); n != 4 {
		t.Fatalf("workspace plan board_tasks %d, want 4", n)
	}
}

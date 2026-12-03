//go:build integration

package app_test

import (
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// Subtasks of any depth (ADR-0042): a chain nests freely; a cycle (re-parenting a task under
// its own descendant) and the depth cap are refused.
func TestSubtaskDepth(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Глубина", Key: "DEP", Template: v1.BoardTemplate_BOARD_TEMPLATE_DEVELOPMENT}, 201)
	parent := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "корень"}, 201)
	chain := []*v1.Task{parent}
	for i := 0; i < 10; i++ {
		chain = append(chain, createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "уровень", ParentId: chain[len(chain)-1].GetId()}, 201))
	}
	// The chain is 10 parent links deep; an 11th is refused, and so is re-parenting the root
	// under its own descendant (a cycle).
	tooDeep := chain[len(chain)-1].GetId()
	createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "слишком глубоко", ParentId: tooDeep}, 422)
	c3, c7 := chain[3].GetId(), chain[7].GetId()
	patchTask(t, o, c3, &v1.UpdateTaskRequest{ParentId: &c7}, 422) // a cycle under its own descendant
	// A move within the cap keeps working.
	c1 := chain[1].GetId()
	patchTask(t, o, chain[9].GetId(), &v1.UpdateTaskRequest{ParentId: &c1}, 200)
	if got := getTask(t, o, chain[9].GetId()).GetTask().GetParentId(); got != c1 {
		t.Fatalf("re-parent within the cap: parent = %v", got)
	}

	// A task with a subtree of its own counts that height: a 2-deep subtree under a parent
	// already 8 links down would make the chain 11 — refused; under one 7 links down it fits.
	deep := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "узел", ParentId: chain[7].GetId()}, 201)
	mid := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "середина", ParentId: deep.GetId()}, 201)
	createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "лист", ParentId: mid.GetId()}, 201)
	c8 := chain[8].GetId()
	patchTask(t, o, deep.GetId(), &v1.UpdateTaskRequest{ParentId: &c8}, 422) // 8 + 1 + 2 > 10
	patchTask(t, o, deep.GetId(), &v1.UpdateTaskRequest{ParentId: &c1}, 200) // 1 + 1 + 2 = 4
	if got := getTask(t, o, mid.GetId()).GetTask().GetParentId(); got != deep.GetId() {
		t.Fatalf("the subtree kept its shape: mid parent = %v", got)
	}
}

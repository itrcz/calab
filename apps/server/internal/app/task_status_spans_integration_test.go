//go:build integration

package app_test

import (
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

func spansOf(t *testing.T, u musty, taskID string) []*v1.TaskStatusSpan {
	t.Helper()
	var p v1.TaskStatusSpansResponse
	u.must(200, "GET", "/api/tasks/"+taskID+"/status-spans", nil, &p)
	return p.GetSpans()
}

// TestTaskStatusSpans: GET /api/tasks/{id}/status-spans folds the journal into status periods —
// the created entry opens the first one, every status / moved_board entry the next; the entries
// are aged out of the merge window (ADR-0081) so each move keeps its own entry. A no-op change
// (the client sends the status the task already has) writes nothing and breaks no period; the
// last span is the current status with to unset, a move to another board carries the new board.
func TestTaskStatusSpans(t *testing.T) {
	o, _, ws, _ := setupTeam(t)
	b := createBoard(t, o, ws.GetId(), &v1.CreateBoardRequest{Name: "Spans", Key: "SPN", Template: v1.BoardTemplate_BOARD_TEMPLATE_DEVELOPMENT}, 201)
	backlog, todo, started := statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_BACKLOG), statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_UNSTARTED), statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_STARTED)
	task := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "x", StatusId: backlog}, 201)
	id := task.GetId()
	move := func(u musty, to string) { patchTask(t, u, id, &v1.UpdateTaskRequest{StatusId: &to}, 200) }

	// Created in the backlog: one open period, from the created entry.
	created := activityOf(t, o, id, "created")[0]
	rows := spansOf(t, o, id)
	if len(rows) != 1 || rows[0].GetStatusId() != backlog || rows[0].GetBoardId() != b.GetId() ||
		!rows[0].GetFrom().AsTime().Equal(created.GetCreatedAt().AsTime()) || rows[0].GetTo() != nil {
		t.Fatalf("created: %v", rows)
	}

	// Backlog → Todo → В работе → Backlog (aged: every move keeps its entry): four periods,
	// each closed exactly when the next opens.
	move(o, todo)
	ageActivity(t, id)
	move(o, started)
	ageActivity(t, id)
	move(o, backlog)
	rows = spansOf(t, o, id)
	if len(rows) != 4 {
		t.Fatalf("three moves: %v", rows)
	}
	for i, want := range []string{backlog, todo, started, backlog} {
		if rows[i].GetStatusId() != want {
			t.Fatalf("span %d: %v", i, rows)
		}
		if i > 0 && !rows[i].GetFrom().AsTime().Equal(rows[i-1].GetTo().AsTime()) {
			t.Fatalf("span %d not contiguous: %v", i, rows)
		}
	}
	if rows[3].GetTo() != nil {
		t.Fatalf("the last period is open: %v", rows)
	}

	// A no-op change (the status the task already has) writes nothing and breaks nothing.
	move(o, backlog)
	if again := spansOf(t, o, id); len(again) != 4 || again[3].GetStatusId() != backlog || again[3].GetTo() != nil ||
		!again[3].GetFrom().AsTime().Equal(rows[3].GetFrom().AsTime()) {
		t.Fatalf("no-op move: %v", again)
	}

	// A move to another board continues the story: the new period carries the new board.
	other := createBoard(t, o, ws.GetId(), &v1.CreateBoardRequest{Name: "Spans 2", Key: "SPO", Template: v1.BoardTemplate_BOARD_TEMPLATE_DEVELOPMENT}, 201)
	oid := other.GetId()
	moved := patchTask(t, o, id, &v1.UpdateTaskRequest{BoardId: &oid}, 200)
	rows = spansOf(t, o, id)
	if len(rows) != 5 || rows[4].GetBoardId() != other.GetId() || rows[4].GetStatusId() != moved.GetStatusId() || rows[4].GetTo() != nil {
		t.Fatalf("moved board: %v", rows)
	}
}

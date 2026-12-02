//go:build integration

package app_test

import (
	"encoding/json"
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// Boards of people (ADR-0171): «Только люди» and «Оценка и срок до начала работы».

func patchBoard(t *testing.T, u musty, boardID string, req *v1.UpdateBoardRequest, want int) *v1.Board {
	t.Helper()
	var r v1.BoardResponse
	u.must(want, "PATCH", "/api/boards/"+boardID, req, &r)
	return r.GetBoard()
}

// refused fails unless the client's last answer carries reason (and field, when not empty).
func refused(t *testing.T, c *client, reason, field string) {
	t.Helper()
	if e := lastError(c); e.GetReason() != reason || (field != "" && e.GetField() != field) {
		t.Fatalf("answer %v, want %s %s", e, reason, field)
	}
}

func comment(c musty, roomID, text string, want int) {
	c.must(want, "POST", "/api/rooms/"+roomID+"/messages", &v1.CreateMessageRequest{Content: text}, nil)
}

// TestHumansOnlyBoard: off by default; MANAGE_BOARD switches it, never an agent. On: people
// create, edit and comment top-level tasks as before; agents — a bot, a bot on behalf of its
// owner, a person's MCP session — get 403 HUMANS_ONLY on creating a top-level task, editing,
// archiving it, voting on it, commenting on it, moving a task into the board and turning a
// subtask into a top-level task, while they still read everything and create, edit and comment
// subtasks. Off again: agents write as before.
func TestHumansOnlyBoard(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Вехи", Key: "HUM", Template: v1.BoardTemplate_BOARD_TEMPLATE_DEVELOPMENT}, 201)
	bid := b.GetId()
	if b.GetHumansOnly() || b.GetPlanRequired() {
		t.Fatalf("defaults humans_only %v plan_required %v", b.GetHumansOnly(), b.GetPlanRequired())
	}
	other := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Агенты", Key: "AGT"}, 201)

	bt := createBot(t, o, wid, "agent171")
	giveBot(t, o, wid, bt, "Boards", perm.ViewBoard|perm.CreateTasks|perm.EditTasks|perm.ManageBoard)
	if st, _ := setActsAsOwner(o, wid, bt.id, true); st != 200 {
		t.Fatalf("acts_as_owner: %d", st)
	}
	ob := asOwner(bt)

	// The switch: MANAGE_BOARD and a person; the owner's own bot is refused even on behalf.
	on, off := true, false
	patchBoard(t, bob, bid, &v1.UpdateBoardRequest{HumansOnly: &on}, 403)
	patchBoard(t, ob, bid, &v1.UpdateBoardRequest{HumansOnly: &on}, 403)
	refused(t, ob, "HUMANS_ONLY", "")
	patchBoard(t, bt, bid, &v1.UpdateBoardRequest{HumansOnly: &on}, 403)
	if !patchBoard(t, o, bid, &v1.UpdateBoardRequest{HumansOnly: &on}, 200).GetHumansOnly() {
		t.Fatal("PATCH answer humans_only false")
	}
	var gb v1.BoardResponse
	bob.must(200, "GET", "/api/boards/"+bid, nil, &gb)
	if !gb.GetBoard().GetHumansOnly() {
		t.Fatal("GET humans_only false")
	}
	// Another setting of the board stays open to the bot with MANAGE_BOARD.
	name := "Вехи команды"
	patchBoard(t, ob, bid, &v1.UpdateBoardRequest{Name: &name}, 200)

	// People: as before.
	top := createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "Релиз биллинга"}, 201)
	comment(bob, top.GetRoomId(), "беру", 201)
	title := "Релиз биллинга v2"
	patchTask(t, bob, top.GetId(), &v1.UpdateTaskRequest{Title: &title}, 200)

	// Agents: read, but no top-level writes.
	bt.must(200, "GET", "/api/tasks/"+top.GetId(), nil, nil)
	bt.must(200, "GET", "/api/rooms/"+top.GetRoomId()+"/messages", nil, nil)
	for _, a := range []*client{bt.client, ob} {
		createTask(t, a, bid, &v1.CreateTaskRequest{Title: "агентская веха"}, 403)
		refused(t, a, "HUMANS_ONLY", "")
		patchTask(t, a, top.GetId(), &v1.UpdateTaskRequest{Title: &title}, 403)
		comment(a, top.GetRoomId(), "сделал", 403)
		refused(t, a, "HUMANS_ONLY", "")
		a.must(403, "POST", "/api/tasks/"+top.GetId()+"/archive", nil, nil)
		a.must(403, "POST", "/api/tasks/"+top.GetId()+"/convert-to-project", &v1.ConvertTaskToProjectRequest{}, nil) // ADR-0175
		refused(t, a, "HUMANS_ONLY", "")
		a.must(403, "PUT", "/api/tasks/"+top.GetId()+"/assignees", &v1.SetAssigneesRequest{Assignees: []*v1.TaskAssigneeInput{{UserId: bob.id, IsLead: true}}}, nil)
	}
	// Moving a task in lands it top-level: refused; a move out of the board is an edit: refused.
	elsewhere := createTask(t, bt, other.GetId(), &v1.CreateTaskRequest{Title: "из другой доски"}, 201)
	patchTask(t, bt, elsewhere.GetId(), &v1.UpdateTaskRequest{BoardId: &bid}, 403)
	oid := other.GetId()
	patchTask(t, bt, top.GetId(), &v1.UpdateTaskRequest{BoardId: &oid}, 403)

	// Subtasks: anyone with the board rights.
	sub := createTask(t, bt, bid, &v1.CreateTaskRequest{Title: "миграция БД", ParentId: top.GetId()}, 201)
	subOb := createTask(t, ob, bid, &v1.CreateTaskRequest{Title: "тесты", ParentId: top.GetId()}, 201)
	st := "подзадача агента"
	patchTask(t, bt, sub.GetId(), &v1.UpdateTaskRequest{Title: &st}, 200)
	comment(bt, sub.GetRoomId(), "готово", 201)
	comment(ob, subOb.GetRoomId(), "готово", 201)
	// ...but an agent does not lift one to the top level.
	none := ""
	patchTask(t, bt, sub.GetId(), &v1.UpdateTaskRequest{ParentId: &none}, 403)
	patchTask(t, o, subOb.GetId(), &v1.UpdateTaskRequest{ParentId: &none}, 200) // a person may

	// A person's MCP session (OAuth): the same, with the reason in the tool error.
	cid := mcpRegister(t, mcpTestRedirect)
	f := mcpAuthorize(t, cid)
	access, _ := mcpExchange(t, f, codeOf(t, f.consent(t, bob.token, f.cookie, true, 200)))
	if text := mcpToolErr(t, access, "create_task", map[string]any{"board": bid, "title": "из MCP"}); !strings.Contains(text, "board is for people") {
		t.Fatalf("create_task top-level: %s", text)
	}
	if text := mcpToolErr(t, access, "comment_task", map[string]any{"task": top.GetKey(), "text": "из MCP"}); !strings.Contains(text, "board is for people") {
		t.Fatalf("comment_task top-level: %s", text)
	}
	text := mcpToolText(t, access, "create_task", map[string]any{"parent": top.GetKey(), "title": "подзадача из MCP"})
	var made struct{ ID, Key string }
	_ = json.Unmarshal([]byte(text), &made)
	var tr v1.TaskResponse
	bob.must(200, "GET", "/api/tasks/"+made.ID, nil, &tr)
	if tr.GetTask().GetParentId() != top.GetId() || tr.GetTask().GetBoardId() != bid || tr.GetTask().GetCreatedBy() != bob.id {
		t.Fatalf("MCP subtask %v", tr.GetTask())
	}
	mcpToolText(t, access, "comment_task", map[string]any{"task": made.Key, "text": "сделал"})

	// Off: agents write top-level tasks again.
	patchBoard(t, o, bid, &v1.UpdateBoardRequest{HumansOnly: &off}, 200)
	createTask(t, bt, bid, &v1.CreateTaskRequest{Title: "снова можно"}, 201)
	comment(bt, top.GetRoomId(), "сделал", 201)
}

// TestPlanRequired: with «Оценка и срок до начала работы» a top-level task enters a STARTED
// status only with an estimate and a due date — PATCH and create; 409 PLAN_REQUIRED names the
// missing field. Moves within STARTED, to other types and of subtasks are not held; off, nothing is.
func TestPlanRequired(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "План", Key: "PLN", Template: v1.BoardTemplate_BOARD_TEMPLATE_DEVELOPMENT}, 201)
	bid := b.GetId()
	todo := statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_UNSTARTED)
	doing, review := statusNamed(b, "В работе"), statusNamed(b, "Ревью")
	done := statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED)
	on, off := true, false
	patchBoard(t, bob, bid, &v1.UpdateBoardRequest{PlanRequired: &on}, 403)
	if !patchBoard(t, o, bid, &v1.UpdateBoardRequest{PlanRequired: &on}, 200).GetPlanRequired() {
		t.Fatal("PATCH answer plan_required false")
	}

	task := createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "Новый тариф", StatusId: todo}, 201)
	id := task.GetId()
	patchTask(t, bob, id, &v1.UpdateTaskRequest{StatusId: &doing}, 409)
	refused(t, bob.client, "PLAN_REQUIRED", "estimate")
	est := uint32(5)
	patchTask(t, bob, id, &v1.UpdateTaskRequest{Estimate: &est}, 200)
	patchTask(t, bob, id, &v1.UpdateTaskRequest{StatusId: &doing}, 409)
	refused(t, bob.client, "PLAN_REQUIRED", "dueOn")
	due := "2030-01-15"
	// The plan and the move in one request pass.
	if got := patchTask(t, bob, id, &v1.UpdateTaskRequest{DueOn: &due, StatusId: &doing}, 200); got.GetStatusId() != doing {
		t.Fatalf("status %s", got.GetStatusId())
	}
	patchTask(t, bob, id, &v1.UpdateTaskRequest{StatusId: &review}, 200) // within STARTED

	// Straight to COMPLETED and subtasks: not held.
	plain := createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "мелочь"}, 201)
	patchTask(t, bob, plain.GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
	sub := createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "шаг", ParentId: id}, 201)
	patchTask(t, bob, sub.GetId(), &v1.UpdateTaskRequest{StatusId: &doing}, 200)

	// Create: straight into STARTED needs the plan too.
	createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "сразу в работу", StatusId: doing, Estimate: 3}, 409)
	refused(t, bob.client, "PLAN_REQUIRED", "dueOn")
	createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "сразу в работу", StatusId: doing, Estimate: 3, DueOn: due}, 201)

	patchBoard(t, o, bid, &v1.UpdateBoardRequest{PlanRequired: &off}, 200)
	createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "без оценки", StatusId: doing}, 201)
}

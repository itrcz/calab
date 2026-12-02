//go:build integration

package app_test

import (
	"context"
	"strconv"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/boards"
	"github.com/calaba/calaba/server/internal/perm"
)

// Board projects (ADR-0175).

func projectByName(b *v1.Board, name string) *v1.BoardProject {
	for _, p := range b.GetProjects() {
		if p.GetName() == name {
			return p
		}
	}
	return nil
}

func listProjects(t *testing.T, u musty, boardID string) map[string]*v1.BoardProject {
	t.Helper()
	var r v1.ListBoardProjectsResponse
	u.must(200, "GET", "/api/boards/"+boardID+"/projects", nil, &r)
	out := map[string]*v1.BoardProject{}
	for _, p := range r.GetProjects() {
		out[p.GetName()] = p
	}
	return out
}

func projectFilter(op v1.TaskOp, ids ...string) *v1.TaskFilter {
	return &v1.TaskFilter{Conditions: []*v1.TaskCondition{{Field: v1.TaskField_TASK_FIELD_PROJECT, Op: op, Values: ids}}}
}

// TestBoardProjects: EDIT_TASKS manages the projects of a board; a task gets one of its board's
// projects (create, PATCH, a subtask inherits its parent's), the filter finds them, the progress
// counts them by status type, the journal keeps the name, a move to another board drops the
// project and deleting a project leaves its tasks without one.
func TestBoardProjects(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	editor := register(t, invite(t, o, wid))
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Проекты", Key: "PRJ", Template: v1.BoardTemplate_BOARD_TEMPLATE_DEVELOPMENT}, 201)
	other := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Другая", Key: "OTH"}, 201)
	bid := b.GetId()
	base := "/api/boards/" + bid
	setBoardPerms(o, bid, 200, creatorOv(o), userOv(editor.id, perm.EditTasks, 0), userOv(bob.id, perm.ViewBoard|perm.CreateTasks, 0))

	// EDIT_TASKS creates and edits; VIEW_BOARD | CREATE_TASKS does not.
	var r v1.BoardResponse
	editor.must(201, "POST", base+"/projects", &v1.CreateBoardProjectRequest{Name: "Инфраструктура", Description: "Всё про серверы",
		Status: v1.BoardProjectStatus_BOARD_PROJECT_STATUS_STARTED, LeadId: editor.id, StartOn: "2026-12-01", TargetOn: "2027-03-31"}, &r)
	infra := projectByName(r.GetBoard(), "Инфраструктура")
	if infra == nil || infra.GetStatus() != v1.BoardProjectStatus_BOARD_PROJECT_STATUS_STARTED || infra.GetLeadId() != editor.id ||
		infra.GetTargetOn() != "2027-03-31" || infra.GetDescription() != "" {
		t.Fatalf("created project in Board.projects: %v", infra)
	}
	editor.must(201, "POST", base+"/projects", &v1.CreateBoardProjectRequest{Name: "Релиз"}, &r)
	rel := projectByName(r.GetBoard(), "Релиз")
	if rel.GetStatus() != v1.BoardProjectStatus_BOARD_PROJECT_STATUS_BACKLOG {
		t.Fatalf("default status %v", rel.GetStatus())
	}
	editor.must(409, "POST", base+"/projects", &v1.CreateBoardProjectRequest{Name: "релиз"}, nil)
	if reason, _ := errReason(editor.client); reason != "BOARD_PROJECT_EXISTS" {
		t.Fatalf("duplicate name reason %q", reason)
	}
	editor.must(422, "POST", base+"/projects", &v1.CreateBoardProjectRequest{Name: "Даты", StartOn: "2027-01-02", TargetOn: "2027-01-01"}, nil)
	editor.must(422, "POST", base+"/projects", &v1.CreateBoardProjectRequest{Name: ""}, nil)
	bob.must(403, "POST", base+"/projects", &v1.CreateBoardProjectRequest{Name: "Нет"}, nil)
	planned := v1.BoardProjectStatus_BOARD_PROJECT_STATUS_PLANNED
	empty, first := "", int32(0)
	editor.must(200, "PATCH", base+"/projects/"+rel.GetId(), &v1.UpdateBoardProjectRequest{Status: &planned, Position: &first}, &r)
	if p := projectByName(r.GetBoard(), "Релиз"); p.GetStatus() != planned || p.GetPosition() != 0 {
		t.Fatalf("patched project %v", p)
	}
	editor.must(200, "PATCH", base+"/projects/"+infra.GetId(), &v1.UpdateBoardProjectRequest{LeadId: &empty}, &r)
	if projectByName(r.GetBoard(), "Инфраструктура").GetLeadId() != "" {
		t.Fatal("lead not cleared")
	}
	bob.must(403, "PATCH", base+"/projects/"+rel.GetId(), &v1.UpdateBoardProjectRequest{Status: &planned}, nil)
	o.must(404, "PATCH", "/api/boards/"+other.GetId()+"/projects/"+rel.GetId(), &v1.UpdateBoardProjectRequest{Status: &planned}, nil)

	// Tasks: create in a project, a subtask inherits it, PATCH moves and clears; a project of
	// another board is 422.
	parent := createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "Сервер", ProjectId: infra.GetId()}, 201)
	if parent.GetProjectId() != infra.GetId() {
		t.Fatalf("task project %q", parent.GetProjectId())
	}
	sub := createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "Диск", ParentId: parent.GetId()}, 201)
	if sub.GetProjectId() != infra.GetId() {
		t.Fatalf("subtask inherits the parent's project: %q", sub.GetProjectId())
	}
	// A checklist item turned into a subtask goes into the parent's project too.
	cl := newChecklist(t, o, parent.GetId(), "Шаги", 201).GetChecklist()
	item := newItem(t, o, cl.GetId(), "Память", 201).GetChecklist().GetItems()[0]
	var cr v1.ConvertChecklistItemResponse
	o.must(201, "POST", "/api/checklist-items/"+item.GetId()+"/convert", nil, &cr)
	if cr.GetTask().GetProjectId() != infra.GetId() {
		t.Fatalf("converted checklist item project %q", cr.GetTask().GetProjectId())
	}
	o.must(200, "POST", "/api/tasks/"+cr.GetTask().GetId()+"/archive", nil, nil)
	loose := createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "Без проекта"}, 201)
	var otherR v1.BoardResponse
	o.must(201, "POST", "/api/boards/"+other.GetId()+"/projects", &v1.CreateBoardProjectRequest{Name: "Чужой"}, &otherR)
	foreign := projectByName(otherR.GetBoard(), "Чужой").GetId()
	createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "x", ProjectId: foreign}, 422)
	relID := rel.GetId()
	moved := patchTask(t, bob, loose.GetId(), &v1.UpdateTaskRequest{ProjectId: &relID}, 200)
	if moved.GetProjectId() != relID {
		t.Fatalf("patched project %q", moved.GetProjectId())
	}
	patchTask(t, bob, loose.GetId(), &v1.UpdateTaskRequest{ProjectId: &foreign}, 422)

	// The journal keeps the name (ADR-0091).
	js := journalOf(t, o, loose.GetId(), "project")
	if len(js) != 1 || js[0].GetAfter().GetFields()["name"].GetStringValue() != "Релиз" {
		t.Fatalf("project journal %v", js)
	}

	// Filter: by id, EMPTY / NOT_EMPTY.
	if k := taskKeys(listTasks(t, o, bid, projectFilter(v1.TaskOp_TASK_OP_ANY_OF, infra.GetId()))); len(k) != 2 || !k[parent.GetKey()] || !k[sub.GetKey()] {
		t.Fatalf("filter by project: %v", k)
	}
	if k := taskKeys(listTasks(t, o, bid, projectFilter(v1.TaskOp_TASK_OP_NOT_EMPTY))); len(k) != 3 {
		t.Fatalf("filter NOT_EMPTY: %v", k)
	}
	if k := taskKeys(listTasks(t, o, bid, projectFilter(v1.TaskOp_TASK_OP_EMPTY))); len(k) != 0 {
		t.Fatalf("filter EMPTY: %v", k)
	}

	// Progress by status type: sub completed; archived completed counts, archived open does not.
	var done string
	for _, s := range b.GetStatuses() {
		if s.GetType() == v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED {
			done = s.GetId()
		}
	}
	patchTask(t, bob, sub.GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
	extra := createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "Архивная открытая", ProjectId: infra.GetId()}, 201)
	o.must(200, "POST", "/api/tasks/"+extra.GetId()+"/archive", nil, nil)
	ps := listProjects(t, bob, bid)
	pr := ps["Инфраструктура"].GetProgress()
	if pr.GetCompleted() != 1 || pr.GetCompleted()+pr.GetBacklog()+pr.GetUnstarted()+pr.GetStarted() != 2 || ps["Инфраструктура"].GetDescription() != "Всё про серверы" {
		t.Fatalf("progress %v / %v", pr, ps["Инфраструктура"])
	}
	o.must(200, "POST", "/api/tasks/"+sub.GetId()+"/archive", nil, nil)
	if p := listProjects(t, bob, bid)["Инфраструктура"].GetProgress(); p.GetCompleted() != 1 {
		t.Fatalf("archived completed task left the progress: %v", p)
	}

	// The feature off: a new project value and a new project are refused, clearing passes.
	setFeatures(o, bid, 200, v1.BoardFeature_BOARD_FEATURE_PROJECTS)
	patchTask(t, bob, parent.GetId(), &v1.UpdateTaskRequest{ProjectId: &relID}, 409)
	featureRefused(t, bob.client, "projectId")
	editor.must(409, "POST", base+"/projects", &v1.CreateBoardProjectRequest{Name: "Выключено"}, nil)
	patchTask(t, bob, loose.GetId(), &v1.UpdateTaskRequest{ProjectId: &empty}, 200)
	setFeatures(o, bid, 200)

	// A move to another board drops the project.
	otherID := other.GetId()
	if m := patchTask(t, o, parent.GetId(), &v1.UpdateTaskRequest{BoardId: &otherID}, 200); m.GetProjectId() != "" {
		t.Fatalf("moved task keeps the project %q", m.GetProjectId())
	}

	// Deleting a project leaves its tasks without one.
	again := createTask(t, bob, bid, &v1.CreateTaskRequest{Title: "Снова", ProjectId: relID}, 201)
	bob.must(403, "DELETE", base+"/projects/"+relID, nil, nil)
	editor.must(200, "DELETE", base+"/projects/"+relID, nil, &r)
	if projectByName(r.GetBoard(), "Релиз") != nil {
		t.Fatal("deleted project still listed")
	}
	if getTask(t, o, again.GetId()).GetTask().GetProjectId() != "" {
		t.Fatal("task of a deleted project keeps it")
	}
	editor.must(404, "DELETE", base+"/projects/"+relID, nil, nil)
}

// TestConvertTaskToProject (ADR-0175 §7): a task that stood for a project — more than 200
// subtasks, more than a parent may have — becomes a project of its board; every subtask goes
// into it and loses the parent, the task is archived. MANAGE_BOARD only.
func TestConvertTaskToProject(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Импорт", Key: "IMP", Template: v1.BoardTemplate_BOARD_TEMPLATE_DEVELOPMENT}, 201)
	bid := b.GetId()
	setBoardPerms(o, bid, 200, creatorOv(o), userOv(bob.id, perm.EditTasks, 0))
	var started string
	for _, s := range b.GetStatuses() {
		if s.GetType() == v1.BoardStatusType_BOARD_STATUS_TYPE_STARTED {
			started = s.GetId()
		}
	}
	proj := createTask(t, o, bid, &v1.CreateTaskRequest{Title: "Большой проект", Description: "Описание проекта", StatusId: started,
		DueOn: "2027-06-30", Assignees: []*v1.TaskAssigneeInput{{UserId: bob.id, IsLead: true}}}, 201)
	// The import's dead end: the parent is full at 200 live subtasks.
	const n = 230
	for i := range 3 {
		createTask(t, o, bid, &v1.CreateTaskRequest{Title: "Задача " + strconv.Itoa(i), ParentId: proj.GetId()}, 201)
	}
	// The rest straight into the database (the API would rate-limit 230 creates): live
	// subtasks up to the limit and archived ones beyond it.
	if _, err := testDB.Pool.Exec(context.Background(), `
		WITH b AS (UPDATE boards SET next_number = next_number + $3 WHERE id = $1 RETURNING next_number - $3 AS base, workspace_id),
		r AS (INSERT INTO rooms (workspace_id, type, name, position) SELECT b.workspace_id, 'task', 'IMP', 0 FROM b, generate_series(1, $3) RETURNING id),
		rn AS (SELECT id, row_number() OVER () AS i FROM r)
		INSERT INTO tasks (board_id, number, title, status_id, room_id, parent_id, position, archived_at)
		SELECT $1, b.base + rn.i - 1, 'Задача ' || rn.i, $4, rn.id, $2, rn.i * 1024,
			CASE WHEN rn.i > $5 THEN now() END
		FROM rn, b`, bid, proj.GetId(), n-3, b.GetStatuses()[0].GetId(), boards.MaxSubtasks-3); err != nil {
		t.Fatal(err)
	}
	createTask(t, o, bid, &v1.CreateTaskRequest{Title: "201-я", ParentId: proj.GetId()}, 409)
	subs := getTask(t, o, proj.GetId()).GetSubtasks()

	bob.must(403, "POST", "/api/tasks/"+proj.GetId()+"/convert-to-project", &v1.ConvertTaskToProjectRequest{}, nil)
	o.must(422, "POST", "/api/tasks/"+subs[0].GetId()+"/convert-to-project", &v1.ConvertTaskToProjectRequest{}, nil)
	var res v1.ConvertTaskToProjectResponse
	o.must(201, "POST", "/api/tasks/"+proj.GetId()+"/convert-to-project", &v1.ConvertTaskToProjectRequest{}, &res)
	p := res.GetProject()
	if res.GetMoved() != n || p.GetName() != "Большой проект" || p.GetDescription() != "Описание проекта" ||
		p.GetStatus() != v1.BoardProjectStatus_BOARD_PROJECT_STATUS_STARTED || p.GetLeadId() != bob.id || p.GetTargetOn() != "2027-06-30" {
		t.Fatalf("converted: moved %d project %v", res.GetMoved(), p)
	}
	if projectByName(res.GetBoard(), "Большой проект") == nil {
		t.Fatal("the board of the answer has no project")
	}
	if got := getTask(t, o, proj.GetId()).GetTask(); got.GetArchivedAt() == nil {
		t.Fatal("the source task is not archived")
	}
	in := listTasks(t, o, bid, projectFilter(v1.TaskOp_TASK_OP_IS, p.GetId()))
	if len(in) != boards.MaxSubtasks {
		t.Fatalf("live tasks in the project: %d", len(in))
	}
	for _, x := range in {
		if x.GetParentId() != "" {
			t.Fatalf("%s keeps its parent", x.GetKey())
		}
	}
	if js := journalOf(t, o, in[0].GetId(), "project"); len(js) != 1 {
		t.Fatalf("journal of a moved subtask: %v", js)
	}
	// A second conversion of an archived task is refused; a new task goes into the project
	// with no limit of 200.
	o.must(409, "POST", "/api/tasks/"+proj.GetId()+"/convert-to-project", &v1.ConvertTaskToProjectRequest{}, nil)
	createTask(t, o, bid, &v1.CreateTaskRequest{Title: "Новая", ProjectId: p.GetId()}, 201)
}

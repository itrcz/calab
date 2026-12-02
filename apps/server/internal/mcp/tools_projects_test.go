package mcp

import (
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// ADR-0175: board projects through MCP.

func projectFixture() (*taskFixture, string, string) {
	f := newTaskFixture()
	infra, release := uuid.NewString(), uuid.NewString()
	f.board.Projects = []*v1.BoardProject{{Id: infra, Name: "Инфраструктура"}, {Id: release, Name: "Релиз"}}
	f.task.ProjectId = infra
	return f, infra, release
}

// create_task, update_task, list_tasks and read take a project by name; a misspelt one is an
// error listing the board's projects, never a new project.
func TestTaskProjectField(t *testing.T) {
	f, infra, release := projectFixture()
	var created v1.CreateTaskRequest
	var patch v1.UpdateTaskRequest
	var query map[string][]string
	fa := f.api(t, func(r *http.Request, body string) (int, proto.Message, bool) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/boards/"+f.boardID+"/tasks":
			created.Reset()
			if err := unmarshal.Unmarshal([]byte(body), &created); err != nil {
				t.Fatal(err)
			}
			return 201, &v1.TaskResponse{Task: &v1.Task{Id: "n1", Key: "DEV-8", BoardId: f.boardID, WorkspaceId: f.ws, ProjectId: created.GetProjectId()}}, true
		case r.Method == http.MethodPatch && r.URL.Path == "/api/tasks/"+f.taskID:
			patch.Reset()
			if err := unmarshal.Unmarshal([]byte(body), &patch); err != nil {
				t.Fatal(err)
			}
			n := proto.Clone(f.task).(*v1.Task)
			n.ProjectId = patch.GetProjectId()
			return 200, &v1.TaskResponse{Task: n}, true
		case r.URL.Path == "/api/workspaces/"+f.ws+"/tasks/search":
			query = r.URL.Query()
			return 200, &v1.SearchTasksResponse{Tasks: []*v1.Task{f.task}}, true
		}
		return 0, nil, false
	})
	h := New("test")
	h.API = fa

	text, isErr := call(t, h, "create_task", `{"board":"DEV","title":"Диск","project":"релиз"}`)
	if isErr || created.GetProjectId() != release || !strings.Contains(text, `"project":"Релиз"`) {
		t.Fatalf("create_task with project: %v %s (%v)", isErr, text, created.GetProjectId())
	}
	if text, isErr = call(t, h, "create_task", `{"board":"DEV","title":"x","project":"Рлиз"}`); !isErr ||
		!strings.Contains(text, "projects: Инфраструктура, Релиз") {
		t.Fatalf("misspelt project: %v %s", isErr, text)
	}

	if text, isErr = call(t, h, "update_task", `{"task":"DEV-7","project":"Релиз"}`); isErr || patch.GetProjectId() != release ||
		!strings.Contains(text, `"project":"Релиз"`) {
		t.Fatalf("update_task project: %v %s", isErr, text)
	}
	if _, isErr = call(t, h, "update_task", `{"task":"DEV-7","project":""}`); isErr || patch.ProjectId == nil || patch.GetProjectId() != "" {
		t.Fatalf("update_task clears the project: %v %v", isErr, patch.ProjectId)
	}

	if text, isErr = call(t, h, "list_tasks", `{"board":"DEV","project":"инфраструктура"}`); isErr || !strings.Contains(text, `"project":"Инфраструктура"`) {
		t.Fatalf("list_tasks by project: %v %s", isErr, text)
	}
	var filter v1.TaskFilter
	if err := unmarshal.Unmarshal([]byte(query["filter"][0]), &filter); err != nil {
		t.Fatal(err)
	}
	if c := filter.GetConditions()[0]; c.GetField() != v1.TaskField_TASK_FIELD_PROJECT || c.GetValues()[0] != infra {
		t.Fatalf("project condition %v", c)
	}
	if _, isErr = call(t, h, "list_tasks", `{"board":"DEV","project":"none"}`); isErr {
		t.Fatal("list_tasks project none")
	}
	if err := unmarshal.Unmarshal([]byte(query["filter"][0]), &filter); err != nil || filter.GetConditions()[0].GetOp() != v1.TaskOp_TASK_OP_EMPTY {
		t.Fatalf("project none: %v", query["filter"])
	}
	if text, isErr = call(t, h, "list_tasks", `{"workspace":"`+f.ws+`","project":"Релиз"}`); !isErr || !strings.Contains(text, "project needs board") {
		t.Fatalf("project without board: %v %s", isErr, text)
	}

	if text, isErr = call(t, h, "read", `{"task":"DEV-7"}`); isErr || !strings.Contains(text, `"project":"Инфраструктура"`) {
		t.Fatalf("read shows the project: %v %s", isErr, text)
	}
}

// The project tool: list with progress, create, update, convert.
func TestProjectTool(t *testing.T) {
	f, infra, _ := projectFixture()
	var create v1.CreateBoardProjectRequest
	var update v1.UpdateBoardProjectRequest
	var convert v1.ConvertTaskToProjectRequest
	fa := f.api(t, func(r *http.Request, body string) (int, proto.Message, bool) {
		base := "/api/boards/" + f.boardID + "/projects"
		switch r.Method + " " + r.URL.Path {
		case "GET " + base:
			return 200, &v1.ListBoardProjectsResponse{Projects: []*v1.BoardProject{{Id: infra, Name: "Инфраструктура",
				Status: v1.BoardProjectStatus_BOARD_PROJECT_STATUS_STARTED, Description: strings.Repeat("я", 400),
				Progress: &v1.BoardProjectProgress{Unstarted: 3, Started: 1, Completed: 6, Cancelled: 2}}}}, true
		case "POST " + base:
			create.Reset()
			if err := unmarshal.Unmarshal([]byte(body), &create); err != nil {
				t.Fatal(err)
			}
			b := proto.Clone(f.board).(*v1.Board)
			b.Projects = append(b.Projects, &v1.BoardProject{Id: "p3", Name: create.GetName(), Status: create.GetStatus(), LeadId: create.GetLeadId()})
			return 201, &v1.BoardResponse{Board: b}, true
		case "PATCH " + base + "/" + infra:
			update.Reset()
			if err := unmarshal.Unmarshal([]byte(body), &update); err != nil {
				t.Fatal(err)
			}
			return 200, &v1.BoardResponse{Board: f.board}, true
		case "POST /api/tasks/" + f.taskID + "/convert-to-project":
			convert.Reset()
			if err := unmarshal.Unmarshal([]byte(body), &convert); err != nil {
				t.Fatal(err)
			}
			return 201, &v1.ConvertTaskToProjectResponse{Moved: 342, Project: &v1.BoardProject{Id: "p9", Name: "Сервер",
				Status: v1.BoardProjectStatus_BOARD_PROJECT_STATUS_BACKLOG, Description: "long"}}, true
		}
		return 0, nil, false
	})
	h := New("test")
	h.API = fa

	text, isErr := call(t, h, "project", `{"board":"DEV"}`)
	if isErr || !strings.Contains(text, `"status":"in_progress"`) || !strings.Contains(text, `"done":6`) || !strings.Contains(text, `"total":10`) ||
		!strings.Contains(text, "…") {
		t.Fatalf("list: %v %s", isErr, text)
	}
	text, isErr = call(t, h, "project", `{"action":"create","board":"DEV","name":"Новый","status":"planned","lead":"Анна","target":"2027-03-31"}`)
	if isErr || create.GetStatus() != v1.BoardProjectStatus_BOARD_PROJECT_STATUS_PLANNED || create.GetLeadId() != f.ann ||
		create.GetTargetOn() != "2027-03-31" || !strings.Contains(text, `"id":"p3"`) {
		t.Fatalf("create: %v %s %v", isErr, text, &create)
	}
	if _, isErr = call(t, h, "project", `{"action":"update","board":"DEV","project":"Инфраструктура","status":"completed","lead":"none","target":""}`); isErr ||
		update.GetStatus() != v1.BoardProjectStatus_BOARD_PROJECT_STATUS_COMPLETED || update.LeadId == nil || update.GetLeadId() != "" ||
		update.TargetOn == nil || update.Name != nil {
		t.Fatalf("update: %v %v", isErr, &update)
	}
	text, isErr = call(t, h, "project", `{"action":"convert","task":"DEV-7"}`)
	if isErr || !strings.Contains(text, `"moved":342`) || !strings.Contains(text, `"archived_task":"DEV-7"`) || strings.Contains(text, "long") ||
		convert.GetStatus() != v1.BoardProjectStatus_BOARD_PROJECT_STATUS_UNSPECIFIED {
		t.Fatalf("convert: %v %s", isErr, text)
	}
	for _, c := range []struct{ args, want string }{
		{`{"action":"create","board":"DEV"}`, "name is required"},
		{`{"action":"create","board":"DEV","name":"x","status":"done"}`, "status must be"},
		{`{"action":"update","board":"DEV","project":"Нет","status":"planned"}`, "no project"},
		{`{"action":"update","board":"DEV","project":"Инфраструктура"}`, "nothing to change"},
		{`{"action":"convert"}`, "task is required"},
		{`{"action":"drop","board":"DEV"}`, "action must be"},
		{`{}`, "board is required"},
	} {
		if text, isErr := call(t, h, "project", c.args); !isErr || !strings.Contains(text, c.want) {
			t.Errorf("%s: %v %s", c.args, isErr, text)
		}
	}
}

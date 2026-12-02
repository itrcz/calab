package mcp

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// Board projects (ADR-0175): the project tool lists, creates and edits a board's projects and
// turns a task that stood for a project (an imported project task) into one; create_task, update_task,
// list_tasks and read take a project by name or id. A project is only created explicitly: a
// misspelt name is an error listing the board's projects, never a new project.

var projectStatuses = map[string]v1.BoardProjectStatus{
	"backlog": v1.BoardProjectStatus_BOARD_PROJECT_STATUS_BACKLOG, "planned": v1.BoardProjectStatus_BOARD_PROJECT_STATUS_PLANNED,
	"in_progress": v1.BoardProjectStatus_BOARD_PROJECT_STATUS_STARTED, "started": v1.BoardProjectStatus_BOARD_PROJECT_STATUS_STARTED,
	"completed": v1.BoardProjectStatus_BOARD_PROJECT_STATUS_COMPLETED, "cancelled": v1.BoardProjectStatus_BOARD_PROJECT_STATUS_CANCELLED,
	"canceled": v1.BoardProjectStatus_BOARD_PROJECT_STATUS_CANCELLED,
}

func projectStatus(s string) (v1.BoardProjectStatus, error) {
	st, ok := projectStatuses[strings.ToLower(strings.TrimSpace(s))]
	if !ok {
		return 0, errors.New("status must be backlog, planned, in_progress, completed or cancelled")
	}
	return st, nil
}

func projectStatusName(s v1.BoardProjectStatus) string {
	if s == v1.BoardProjectStatus_BOARD_PROJECT_STATUS_STARTED {
		return "in_progress"
	}
	return enum(s.String(), "BOARD_PROJECT_STATUS_")
}

// projectID resolves a project of the board by id or name (case-insensitive).
func projectID(b *v1.Board, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	for _, p := range b.GetProjects() {
		if p.GetId() == ref || strings.EqualFold(p.GetName(), ref) {
			return p.GetId(), nil
		}
	}
	names := make([]string, 0, len(b.GetProjects()))
	for _, p := range b.GetProjects() {
		names = append(names, p.GetName())
	}
	if len(names) == 0 {
		return "", errors.New("no project " + strconv.Quote(ref) + "; the board has no projects (create one with the project tool)")
	}
	return "", errors.New("no project " + strconv.Quote(ref) + "; projects: " + strings.Join(names, ", ") + " (create one with the project tool)")
}

func projectName(b *v1.Board, id string) string {
	if id == "" {
		return ""
	}
	for _, p := range b.GetProjects() {
		if p.GetId() == id {
			return p.GetName()
		}
	}
	return id
}

// projectRow is the compact form of a project in answers.
func projectRow(p *v1.BoardProject) map[string]any {
	out := map[string]any{"id": p.GetId(), "name": p.GetName(), "status": projectStatusName(p.GetStatus()),
		"lead": p.GetLeadId(), "start": p.GetStartOn(), "target": p.GetTargetOn(), "description": cut(p.GetDescription(), 300)}
	if pr := p.GetProgress(); pr != nil {
		total := pr.GetBacklog() + pr.GetUnstarted() + pr.GetStarted() + pr.GetCompleted()
		out["progress"] = compact(map[string]any{"done": pr.GetCompleted(), "total": total, "in_progress": pr.GetStarted(),
			"cancelled": pr.GetCancelled()})
	}
	return compact(out)
}

func projectTool(ctx context.Context, c *api, a args) (any, error) {
	action := a.Action
	if action == "" {
		action = "list"
	}
	if action == "convert" {
		return convertProject(ctx, c, a)
	}
	if err := need("board", a.Board); err != nil {
		return nil, err
	}
	b, err := resolveBoard(ctx, c, a.Board, a.Workspace)
	if err != nil {
		return nil, err
	}
	base := "/api/boards/" + seg(b.GetId()) + "/projects"
	switch action {
	case "list":
		var r v1.ListBoardProjectsResponse
		if err := c.call(ctx, http.MethodGet, base, nil, nil, &r); err != nil {
			return nil, err
		}
		list := make([]map[string]any, 0, len(r.GetProjects()))
		for _, p := range r.GetProjects() {
			list = append(list, projectRow(p))
		}
		if len(list) == 0 {
			return map[string]any{"found": 0}, nil
		}
		return map[string]any{"projects": list}, nil
	case "create":
		if err := need("name", a.Name); err != nil {
			return nil, err
		}
		req := &v1.CreateBoardProjectRequest{Name: a.Name, Description: deref(a.Description), StartOn: deref(a.Start), TargetOn: deref(a.Target)}
		if a.Status != "" {
			if req.Status, err = projectStatus(a.Status); err != nil {
				return nil, err
			}
		}
		if a.Lead != "" {
			if req.LeadId, err = resolveUser(ctx, c, b.GetWorkspaceId(), a.Lead); err != nil {
				return nil, err
			}
		}
		var r v1.BoardResponse
		if err := c.call(ctx, http.MethodPost, base, nil, req, &r); err != nil {
			return nil, err
		}
		for _, p := range r.GetBoard().GetProjects() {
			if strings.EqualFold(p.GetName(), strings.TrimSpace(a.Name)) {
				return projectRow(p), nil
			}
		}
		return map[string]any{"created": a.Name}, nil
	case "update":
		if err := need("project", deref(a.Project)); err != nil {
			return nil, err
		}
		id, err := projectID(b, deref(a.Project))
		if err != nil {
			return nil, err
		}
		req := &v1.UpdateBoardProjectRequest{Description: a.Description, StartOn: trimmed(a.Start), TargetOn: trimmed(a.Target)}
		changed := a.Description != nil || a.Start != nil || a.Target != nil
		if n := strings.TrimSpace(a.Name); n != "" {
			req.Name, changed = &n, true
		}
		if a.Status != "" {
			st, err := projectStatus(a.Status)
			if err != nil {
				return nil, err
			}
			req.Status, changed = &st, true
		}
		if a.Lead != "" {
			lead := ""
			if !strings.EqualFold(a.Lead, "none") {
				if lead, err = resolveUser(ctx, c, b.GetWorkspaceId(), a.Lead); err != nil {
					return nil, err
				}
			}
			req.LeadId, changed = &lead, true
		}
		if !changed {
			return nil, errors.New("nothing to change: give name, description, status, lead, start or target")
		}
		var r v1.BoardResponse
		if err := c.call(ctx, http.MethodPatch, base+"/"+seg(id), nil, req, &r); err != nil {
			return nil, err
		}
		for _, p := range r.GetBoard().GetProjects() {
			if p.GetId() == id {
				return projectRow(p), nil
			}
		}
		return map[string]any{"updated": id}, nil
	}
	return nil, errors.New("action must be list, create, update or convert")
}

// convertProject: action convert — the task (a project imported as a task with subtasks)
// becomes a project of its board; its subtasks go into the project, the task is archived.
func convertProject(ctx context.Context, c *api, a args) (any, error) {
	if err := need("task", a.Task); err != nil {
		return nil, err
	}
	tr, err := taskByRef(ctx, c, a.Task, a.Workspace)
	if err != nil {
		return nil, err
	}
	req := &v1.ConvertTaskToProjectRequest{Name: strings.TrimSpace(a.Name)}
	if a.Status != "" {
		if req.Status, err = projectStatus(a.Status); err != nil {
			return nil, err
		}
	}
	var r v1.ConvertTaskToProjectResponse
	if err := c.call(ctx, http.MethodPost, "/api/tasks/"+seg(tr.GetTask().GetId())+"/convert-to-project", nil, req, &r); err != nil {
		return nil, err
	}
	out := projectRow(r.GetProject())
	delete(out, "description")
	out["moved"] = r.GetMoved()
	out["archived_task"] = tr.GetTask().GetKey()
	return out, nil
}

// cut shortens s to n characters with «…».
func cut(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

func trimmed(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	return &t
}

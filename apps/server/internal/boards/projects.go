package boards

import (
	"context"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
)

// Board projects (ADR-0175): groups of a board's tasks with a description, a status, a lead and
// dates. A project belongs to a board, like its milestones: whoever sees
// the board sees its projects, EDIT_TASKS creates, edits and deletes them (CBF-73), a task gets
// one through the right to edit its fields. There is no limit of tasks in a project. Board
// writes take the board row lock (the count limit and positions of one board).

// Limits and reasons of board projects.
const (
	MaxProjects           = 500 // per board
	MaxProjectName        = 80
	MaxProjectDescription = 10000

	// ReasonBoardProjectLimit: the 501st project of a board (409).
	ReasonBoardProjectLimit = "BOARD_PROJECT_LIMIT"
	// ReasonBoardProjectExists: a project of the board already has this name, ignoring case (409).
	ReasonBoardProjectExists = "BOARD_PROJECT_EXISTS"

	kindProject = "project"
)

var projectStatusDB = map[v1.BoardProjectStatus]string{
	v1.BoardProjectStatus_BOARD_PROJECT_STATUS_BACKLOG:   "backlog",
	v1.BoardProjectStatus_BOARD_PROJECT_STATUS_PLANNED:   "planned",
	v1.BoardProjectStatus_BOARD_PROJECT_STATUS_STARTED:   "started",
	v1.BoardProjectStatus_BOARD_PROJECT_STATUS_COMPLETED: "completed",
	v1.BoardProjectStatus_BOARD_PROJECT_STATUS_CANCELLED: "cancelled",
}

// ProjectStatusToDB maps a project status; "" for UNSPECIFIED / unknown.
func ProjectStatusToDB(s v1.BoardProjectStatus) string { return projectStatusDB[s] }

// ProjectStatusProto maps a stored project status (BACKLOG for an unknown one).
func ProjectStatusProto(s string) v1.BoardProjectStatus {
	for k, v := range projectStatusDB {
		if v == s {
			return k
		}
	}
	return v1.BoardProjectStatus_BOARD_PROJECT_STATUS_BACKLOG
}

// projectStatusOfTask: the status of a project made from a task (ADR-0175 §7), by the type of
// the task's status.
func projectStatusOfTask(statusType string) string {
	switch statusType {
	case "unstarted":
		return "planned"
	case "started", "completed", "cancelled":
		return statusType
	}
	return "backlog"
}

// validProjectName trims a project name: 1..80 characters without control characters.
func validProjectName(s string) (string, error) {
	s, err := validText("name", s, 1, MaxProjectName)
	if err != nil {
		return "", err
	}
	if strings.IndexFunc(s, unicode.IsControl) >= 0 {
		return "", httpx.Validation("name", "name must not contain control characters")
	}
	return s, nil
}

func validProjectDescription(s string) (string, error) {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) > MaxProjectDescription {
		return "", httpx.Validation("description", "description must be at most 10000 characters")
	}
	return s, nil
}

// projectTaken maps the case-insensitive unique index to 409 BOARD_PROJECT_EXISTS.
func projectTaken(err error) error {
	if db.UniqueViolation(err) == "board_projects_board_name_idx" {
		return httpx.Conflict("a project with this name already exists on the board").WithDetails(ReasonBoardProjectExists, 0, 0)
	}
	return err
}

// projectLead validates a lead: a member who may be an assignee of the board's tasks
// (mayInvite: not a guest; people who see the board or will through its tasks; bots with
// VIEW_BOARD). "" = none.
func projectLead(ctx context.Context, q *sqlc.Queries, boardID uuid.UUID, raw string) (*uuid.UUID, error) {
	if raw == "" {
		return nil, nil
	}
	u, err := uuid.Parse(raw)
	if err != nil {
		return nil, httpx.Validation("leadId", "invalid user id")
	}
	ok, err := mayInvite(ctx, q, perm.NewResolver(q), boardID, u)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, httpx.Validation("leadId", "the user does not see this board")
	}
	return &u, nil
}

// projectDates validates start / target ("" = none): target not before start.
func projectDates(start, target pgtype.Date) error {
	if start.Valid && target.Valid && target.Time.Before(start.Time) {
		return httpx.Validation("targetOn", "the target date must not be before the start")
	}
	return nil
}

func parseProjectDate(field, s string) (pgtype.Date, error) {
	d, ok := ParseDate(s)
	if !ok {
		return d, httpx.Validation(field, "date must be YYYY-MM-DD")
	}
	return d, nil
}

func projectPos(q *sqlc.Queries) func(context.Context, uuid.UUID, int32) error {
	return func(ctx context.Context, id uuid.UUID, p int32) error {
		return q.SetBoardProjectPosition(ctx, sqlc.SetBoardProjectPositionParams{ID: id, Position: p})
	}
}

// projectsFull renders the board's projects with description and progress (ADR-0175 §5).
func projectsFull(ctx context.Context, q *sqlc.Queries, boardID uuid.UUID) ([]*v1.BoardProject, error) {
	ps, err := q.ListBoardProjectsFull(ctx, boardID)
	if err != nil {
		return nil, err
	}
	counts, err := q.BoardProjectProgress(ctx, boardID)
	if err != nil {
		return nil, err
	}
	prog := make(map[uuid.UUID]*v1.BoardProjectProgress, len(ps))
	for _, c := range counts {
		p := prog[c.ProjectID]
		if p == nil {
			p = &v1.BoardProjectProgress{}
			prog[c.ProjectID] = p
		}
		n := uint32(max(c.N, 0)) //nolint:gosec // a count
		switch c.Type {
		case "backlog":
			p.Backlog += n
		case "unstarted":
			p.Unstarted += n
		case "started":
			p.Started += n
		case "completed":
			p.Completed += n
		case "cancelled":
			p.Cancelled += n
		}
	}
	out := make([]*v1.BoardProject, len(ps))
	for i, p := range ps {
		out[i] = ProjectProto(p, true)
		out[i].Progress = prog[p.ID]
		if out[i].Progress == nil {
			out[i].Progress = &v1.BoardProjectProgress{}
		}
	}
	return out, nil
}

// listProjects: GET /api/boards/{id}/projects (VIEW_BOARD) → ListBoardProjectsResponse.
func (s *Service) listProjects(w http.ResponseWriter, r *http.Request) error {
	id, _, err := fullBoard(r, true)
	if err != nil {
		return err
	}
	ps, err := projectsFull(r.Context(), s.db.Q, id)
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.ListBoardProjectsResponse{Projects: ps})
	return nil
}

// createProject: POST /api/boards/{id}/projects (EDIT_TASKS) → 201 BoardResponse.
func (s *Service) createProject(w http.ResponseWriter, r *http.Request) error {
	id, acc, err := editBoard(r)
	if err != nil {
		return err
	}
	var req v1.CreateBoardProjectRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	name, err := validProjectName(req.GetName())
	if err != nil {
		return err
	}
	desc, err := validProjectDescription(req.GetDescription())
	if err != nil {
		return err
	}
	status := "backlog"
	if req.GetStatus() != v1.BoardProjectStatus_BOARD_PROJECT_STATUS_UNSPECIFIED {
		if status = ProjectStatusToDB(req.GetStatus()); status == "" {
			return httpx.Validation("status", "unknown project status")
		}
	}
	start, err := parseProjectDate("startOn", req.GetStartOn())
	if err != nil {
		return err
	}
	target, err := parseProjectDate("targetOn", req.GetTargetOn())
	if err != nil {
		return err
	}
	if err := projectDates(start, target); err != nil {
		return err
	}
	me := uid(r)
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		b, err := q.GetBoardForUpdate(r.Context(), id)
		if err != nil {
			return err
		}
		if err := requireFeature(b.DisabledFeatures, v1.BoardFeature_BOARD_FEATURE_PROJECTS, "projects", true); err != nil {
			return err
		}
		lead, err := projectLead(r.Context(), q, id, req.GetLeadId())
		if err != nil {
			return err
		}
		_, err = s.insertProject(r.Context(), q, id, sqlc.CreateBoardProjectParams{Name: name, Description: desc, Status: status,
			LeadID: lead, StartOn: start, TargetOn: target, CreatedBy: &me}, req.Position)
		return err
	})
	if err != nil {
		return projectTaken(err)
	}
	return s.respondBoard(w, r, id, acc, http.StatusCreated)
}

// insertProject creates a project of the board (q in a transaction holding the board row
// lock): the count limit, then the project at the end or at pos.
func (s *Service) insertProject(ctx context.Context, q *sqlc.Queries, boardID uuid.UUID, p sqlc.CreateBoardProjectParams, pos *int32) (sqlc.BoardProject, error) {
	ps, err := q.ListBoardProjects(ctx, []uuid.UUID{boardID})
	if err != nil {
		return sqlc.BoardProject{}, err
	}
	if len(ps) >= MaxProjects {
		return sqlc.BoardProject{}, httpx.Conflict("at most 500 projects per board").WithDetails(ReasonBoardProjectLimit, uint64(len(ps)), MaxProjects)
	}
	p.BoardID, p.Position = boardID, int32(len(ps)) //nolint:gosec // ≤ 500
	created, err := q.CreateBoardProject(ctx, p)
	if err != nil || pos == nil {
		return created, err
	}
	ids := make([]uuid.UUID, len(ps))
	for i, x := range ps {
		ids[i] = x.ID
	}
	return created, setPositions(ctx, reorder(append(ids, created.ID), created.ID, int(*pos)), projectPos(q))
}

// updateProject: PATCH /api/boards/{id}/projects/{sid} (EDIT_TASKS) → BoardResponse.
func (s *Service) updateProject(w http.ResponseWriter, r *http.Request) error {
	id, acc, err := editBoard(r)
	if err != nil {
		return err
	}
	pid, err := pathSub(r)
	if err != nil {
		return err
	}
	var req v1.UpdateBoardProjectRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if _, err := q.GetBoardForUpdate(r.Context(), id); err != nil {
			return err
		}
		cur, err := q.GetBoardProject(r.Context(), pid)
		if db.IsNotFound(err) || (err == nil && cur.BoardID != id) {
			return httpx.NotFound("project")
		}
		if err != nil {
			return err
		}
		p := sqlc.UpdateBoardProjectParams{ID: pid, BoardID: id, Name: cur.Name, Description: cur.Description, Status: cur.Status,
			LeadID: cur.LeadID, StartOn: cur.StartOn, TargetOn: cur.TargetOn}
		if req.Name != nil {
			if p.Name, err = validProjectName(req.GetName()); err != nil {
				return err
			}
		}
		if req.Description != nil {
			if p.Description, err = validProjectDescription(req.GetDescription()); err != nil {
				return err
			}
		}
		if req.Status != nil {
			if p.Status = ProjectStatusToDB(req.GetStatus()); p.Status == "" {
				return httpx.Validation("status", "unknown project status")
			}
		}
		if req.LeadId != nil && req.GetLeadId() != idp(cur.LeadID) {
			if p.LeadID, err = projectLead(r.Context(), q, id, req.GetLeadId()); err != nil {
				return err
			}
		}
		if req.StartOn != nil {
			if p.StartOn, err = parseProjectDate("startOn", req.GetStartOn()); err != nil {
				return err
			}
		}
		if req.TargetOn != nil {
			if p.TargetOn, err = parseProjectDate("targetOn", req.GetTargetOn()); err != nil {
				return err
			}
		}
		if err := projectDates(p.StartOn, p.TargetOn); err != nil {
			return err
		}
		if _, err := q.UpdateBoardProject(r.Context(), p); err != nil {
			return err
		}
		if req.Position == nil {
			return nil
		}
		ps, err := q.ListBoardProjects(r.Context(), []uuid.UUID{id})
		if err != nil {
			return err
		}
		ids := make([]uuid.UUID, len(ps))
		for i, x := range ps {
			ids[i] = x.ID
		}
		return setPositions(r.Context(), reorder(ids, pid, int(req.GetPosition())), projectPos(q))
	})
	if err != nil {
		return projectTaken(err)
	}
	return s.respondBoard(w, r, id, acc, http.StatusOK)
}

// deleteProject: DELETE /api/boards/{id}/projects/{sid} (EDIT_TASKS) → BoardResponse. Its
// tasks stay, without a project (the foreign key clears it); each gets TASK_UPDATE.
func (s *Service) deleteProject(w http.ResponseWriter, r *http.Request) error {
	id, acc, err := editBoard(r)
	if err != nil {
		return err
	}
	pid, err := pathSub(r)
	if err != nil {
		return err
	}
	var tasks []uuid.UUID
	found := false
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if _, err := q.GetBoardForUpdate(r.Context(), id); err != nil {
			return err
		}
		cur, err := q.GetBoardProject(r.Context(), pid)
		if db.IsNotFound(err) || (err == nil && cur.BoardID != id) {
			return nil
		}
		if err != nil {
			return err
		}
		found = true
		// The task ids first: ON DELETE SET NULL has cleared them by the time a CTE could look.
		if tasks, err = q.ListProjectTaskIDs(r.Context(), &pid); err != nil {
			return err
		}
		return q.DeleteBoardProject(r.Context(), sqlc.DeleteBoardProjectParams{ID: pid, BoardID: id})
	})
	if err != nil {
		return err
	}
	if !found {
		return httpx.NotFound("project")
	}
	for _, t := range tasks {
		s.publishTaskEvent(r.Context(), t, false)
	}
	return s.respondBoard(w, r, id, acc, http.StatusOK)
}

// inheritedProject: the project a new subtask of parent gets (ADR-0175 §6) — the parent's,
// unless the board has the feature switched off.
func inheritedProject(b sqlc.Board, parent taskRow) *uuid.UUID {
	if Disabled(b.DisabledFeatures, v1.BoardFeature_BOARD_FEATURE_PROJECTS) {
		return nil
	}
	return parent.ProjectID
}

// projectEntry is the journal value of a task's project (ADR-0091 §3: the name snapshot).
func projectEntry(id *uuid.UUID, names map[uuid.UUID]string) map[string]any {
	m := map[string]any{"project_id": idAny(id)}
	if id != nil {
		if n, ok := names[*id]; ok {
			m["name"] = n
		}
	}
	return m
}

func projectNames(ctx context.Context, q *sqlc.Queries, boardID uuid.UUID) (map[uuid.UUID]string, error) {
	ps, err := q.ListBoardProjects(ctx, []uuid.UUID{boardID})
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID]string, len(ps))
	for _, p := range ps {
		out[p.ID] = p.Name
	}
	return out, nil
}

// convertToProject: POST /api/tasks/{id}/convert-to-project (MANAGE_BOARD) → 201
// ConvertTaskToProjectResponse (ADR-0175 §7). The task becomes a project of its board, its
// subtasks (archived ones too) go into the project and lose the parent, the task is archived.
// A restructuring of the board, not work on the tasks: journal entries and TASK_UPDATE events,
// no notifications and no automation rules (as the auto-archive sweep).
func (s *Service) convertToProject(w http.ResponseWriter, r *http.Request) error {
	var req v1.ConvertTaskToProjectRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	status := ""
	if req.GetStatus() != v1.BoardProjectStatus_BOARD_PROJECT_STATUS_UNSPECIFIED {
		if status = ProjectStatusToDB(req.GetStatus()); status == "" {
			return httpx.Validation("status", "unknown project status")
		}
	}
	me := uid(r)
	var t taskRow
	var proj sqlc.BoardProject
	var moved []sqlc.MoveSubtasksToProjectRow
	var c change
	err := s.tx(r.Context(), func(q *sqlc.Queries, tx pgx.Tx) error {
		c = change{}
		var acc perm.BoardAccess
		var err error
		if t, acc, err = s.loadTask(r, tx, true); err != nil {
			return err
		}
		if !acc.Bits.Has(perm.ManageBoard) {
			return httpx.Forbidden("MANAGE_BOARD required")
		}
		if err := writable(acc); err != nil {
			return err
		}
		if t.ParentID != nil {
			return httpx.Validation("id", "a subtask cannot become a project")
		}
		// ADR-0171: archiving a top-level task and lifting its subtasks to the top level are
		// top-level writes, refused to agents on a board of people.
		if err := humansOnly(r.Context(), acc.HumansOnly, nil); err != nil {
			return err
		}
		if t.ArchivedAt != nil {
			return httpx.Conflict("the task is archived")
		}
		b, err := q.GetBoardForUpdate(r.Context(), t.BoardID)
		if err != nil {
			return err
		}
		if err := requireFeature(b.DisabledFeatures, v1.BoardFeature_BOARD_FEATURE_PROJECTS, "projects", true); err != nil {
			return err
		}
		name := req.GetName()
		if name == "" {
			name = truncateRunes(t.Title, MaxProjectName)
		}
		if name, err = validProjectName(name); err != nil {
			return err
		}
		desc := truncateRunes(t.Description, MaxProjectDescription)
		it, err := items(r.Context(), q, t.BoardID)
		if err != nil {
			return err
		}
		if status == "" {
			status = projectStatusOfTask(it.statuses[t.StatusID].Type)
		}
		as, err := q.ListTaskAssignees(r.Context(), []uuid.UUID{t.ID})
		if err != nil {
			return err
		}
		var lead *uuid.UUID
		for _, a := range as {
			if a.IsLead {
				u := a.UserID
				lead = &u
			}
		}
		if lead != nil { // the lead must still qualify (a former member keeps the row)
			if lead, err = projectLead(r.Context(), q, t.BoardID, lead.String()); err != nil {
				lead = nil
			}
		}
		if proj, err = s.insertProject(r.Context(), q, t.BoardID, sqlc.CreateBoardProjectParams{Name: name, Description: desc, Status: status,
			LeadID: lead, StartOn: t.StartOn, TargetOn: t.DueOn, CreatedBy: &me}, nil); err != nil {
			return err
		}
		if moved, err = q.MoveSubtasksToProject(r.Context(), sqlc.MoveSubtasksToProjectParams{ProjectID: &proj.ID, ParentID: &t.ID}); err != nil {
			return err
		}
		parent := map[string]any{"parent_id": t.ID.String(), "key": TaskKey(t.BoardKey, t.Number), "title": t.Title}
		for _, m := range moved {
			sub := taskRow{ID: m.ID, BoardID: m.BoardID}
			if err := c.record(r.Context(), q, sub, me, "parent", parent, map[string]any{"parent_id": nil}); err != nil {
				return err
			}
			if err := c.record(r.Context(), q, sub, me, kindProject, map[string]any{"project_id": nil},
				map[string]any{"project_id": proj.ID.String(), "name": proj.Name}); err != nil {
				return err
			}
		}
		if err := q.SetTaskArchived(r.Context(), sqlc.SetTaskArchivedParams{ID: t.ID, Archived: true}); err != nil {
			return err
		}
		if err := q.DeleteTaskDueNotices(r.Context(), t.ID); err != nil {
			return err
		}
		if err := c.record(r.Context(), q, t, me, "archived", nil, map[string]any{"project_id": proj.ID.String()}); err != nil {
			return err
		}
		_, err = s.webhookOutbox(r.Context(), q, tx, c.acts, nil)
		return err
	})
	if err != nil {
		return projectTaken(err)
	}
	if s.hooks != nil {
		s.hooks.wake()
	}
	s.ev.Workspace(r.Context(), t.WorkspaceID, &v1.DispatchEvent{Event: &v1.DispatchEvent_TaskDelete{TaskDelete: &v1.TaskDelete{
		WorkspaceId: t.WorkspaceID.String(), BoardId: t.BoardID.String(), TaskId: t.ID.String()}}})
	for _, m := range moved {
		s.publishTaskEvent(r.Context(), m.ID, false)
	}
	s.publishJournal(r.Context(), c.journal)
	s.publishBoard(r.Context(), t.WorkspaceID, t.BoardID, false)
	acc, err := board(r, t.BoardID, false)
	if err != nil {
		return err
	}
	bp, err := s.boardFor(r.Context(), s.db.Q, t.BoardID, me, acc)
	if err != nil {
		return err
	}
	full, err := projectsFull(r.Context(), s.db.Q, t.BoardID)
	if err != nil {
		return err
	}
	out := &v1.ConvertTaskToProjectResponse{Moved: uint32(len(moved)), Board: bp} //nolint:gosec // ≤ 5000
	for _, p := range full {
		if p.GetId() == proj.ID.String() {
			out.Project = p
		}
	}
	httpx.Write(w, http.StatusCreated, out)
	return nil
}

// truncateRunes cuts s to at most n characters (trimmed).
func truncateRunes(s string, n int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return strings.TrimSpace(string([]rune(s)[:n]))
}

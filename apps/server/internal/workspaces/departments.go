package workspaces

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/perm"
)

// Departments (ADR-0174): named groups of a workspace's members; a member is in at most one.
const (
	MaxDepartments       = 100
	maxDepartmentNameLen = 64

	// ReasonDepartmentExists: 409 — the name is taken in the workspace (ignoring case).
	ReasonDepartmentExists = "DEPARTMENT_EXISTS"
	// ReasonDepartmentLimit: 409 — MaxDepartments already.
	ReasonDepartmentLimit = "DEPARTMENT_LIMIT"
)

func (h *Handlers) departmentRoutes(handle func(string, httpx.HandlerFunc)) {
	handle("GET /api/workspaces/{id}/departments", h.listDepartments)
	handle("POST /api/workspaces/{id}/departments", h.createDepartment)
	handle("PATCH /api/workspaces/{id}/departments/{departmentId}", h.updateDepartment)
	handle("DELETE /api/workspaces/{id}/departments/{departmentId}", h.deleteDepartment)
	handle("PUT /api/workspaces/{id}/members/{userId}/department", h.setMemberDepartment)
}

// DepartmentName trims s and checks it: 1..64 characters, no control characters.
func DepartmentName(s string) (string, error) {
	s = strings.TrimSpace(s)
	if n := utf8.RuneCountInString(s); n < 1 || n > maxDepartmentNameLen {
		return "", httpx.Validation("name", "name must be 1.."+strconv.Itoa(maxDepartmentNameLen)+" characters")
	}
	if strings.IndexFunc(s, unicode.IsControl) >= 0 {
		return "", httpx.Validation("name", "name must not contain control characters")
	}
	return s, nil
}

// departmentTaken maps the case-insensitive unique index to 409 DEPARTMENT_EXISTS.
func departmentTaken(err error) error {
	if db.UniqueViolation(err) == "departments_workspace_name_idx" {
		return httpx.Conflict("a department with this name already exists").WithDetails(ReasonDepartmentExists, 0, 0)
	}
	return err
}

// departmentsEvent: WORKSPACE_DEPARTMENTS_UPDATE with the whole list after a change.
func departmentsEvent(ctx context.Context, q *sqlc.Queries, wsID uuid.UUID) (*v1.DispatchEvent, error) {
	rows, err := q.ListDepartments(ctx, wsID)
	if err != nil {
		return nil, err
	}
	return &v1.DispatchEvent{Event: &v1.DispatchEvent_WorkspaceDepartmentsUpdate{WorkspaceDepartmentsUpdate: &v1.WorkspaceDepartmentsUpdate{
		WorkspaceId: wsID.String(), Departments: pbconv.Departments(rows),
	}}}, nil
}

func (h *Handlers) publishDepartments(ctx context.Context, wsID uuid.UUID, before []*v1.DispatchEvent) error {
	ev, err := departmentsEvent(ctx, h.db.Q, wsID)
	if err != nil {
		return err
	}
	h.events.WorkspaceEvents(ctx, wsID, append(before, ev))
	return nil
}

func loadDepartment(r *http.Request, q *sqlc.Queries, wsID uuid.UUID) (sqlc.Department, error) {
	id, err := httpx.PathUUID(r, "departmentId", "department")
	if err != nil {
		return sqlc.Department{}, err
	}
	d, err := q.GetDepartment(r.Context(), sqlc.GetDepartmentParams{ID: id, WorkspaceID: wsID})
	if db.IsNotFound(err) {
		return d, httpx.NotFound("department")
	}
	return d, err
}

// listDepartments: GET /api/workspaces/{id}/departments (any member).
func (h *Handlers) listDepartments(w http.ResponseWriter, r *http.Request) error {
	wsID, _, _, err := access(r)
	if err != nil {
		return err
	}
	rows, err := h.db.Q.ListDepartments(r.Context(), wsID)
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.ListDepartmentsResponse{Departments: pbconv.Departments(rows)})
	return nil
}

// createDepartment: POST /api/workspaces/{id}/departments (MANAGE_MEMBERS).
func (h *Handlers) createDepartment(w http.ResponseWriter, r *http.Request) error {
	wsID, _, err := requireMembers(r)
	if err != nil {
		return err
	}
	var req v1.CreateDepartmentRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	name, err := DepartmentName(req.GetName())
	if err != nil {
		return err
	}
	var created sqlc.Department
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockWorkspaceDepartments(r.Context(), wsID); err != nil {
			return err
		}
		n, err := q.CountDepartments(r.Context(), wsID)
		if err != nil {
			return err
		}
		if n >= MaxDepartments {
			return httpx.Conflict("a workspace has at most "+strconv.Itoa(MaxDepartments)+" departments").
				WithDetails(ReasonDepartmentLimit, uint64(n), MaxDepartments) //nolint:gosec // a count
		}
		created, err = q.InsertDepartment(r.Context(), sqlc.InsertDepartmentParams{WorkspaceID: wsID, Name: name})
		return departmentTaken(err)
	})
	if err != nil {
		return err
	}
	if err := h.publishDepartments(r.Context(), wsID, nil); err != nil {
		return err
	}
	httpx.Write(w, http.StatusCreated, &v1.CreateDepartmentResponse{Department: pbconv.Department(created)})
	return nil
}

// updateDepartment: PATCH /api/workspaces/{id}/departments/{departmentId} (MANAGE_MEMBERS): rename.
func (h *Handlers) updateDepartment(w http.ResponseWriter, r *http.Request) error {
	wsID, _, err := requireMembers(r)
	if err != nil {
		return err
	}
	var req v1.UpdateDepartmentRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	cur, err := loadDepartment(r, h.db.Q, wsID)
	if err != nil {
		return err
	}
	name, err := DepartmentName(req.GetName())
	if err != nil {
		return err
	}
	updated, err := db.GuardValue(r.Context(), h.db, func(guarded *sqlc.Queries) (sqlc.Department, error) {
		return guarded.RenameDepartment(r.Context(), sqlc.RenameDepartmentParams{ID: cur.ID, WorkspaceID: wsID, Name: name})
	})
	if db.IsNotFound(err) {
		return httpx.NotFound("department")
	}
	if err != nil {
		return departmentTaken(err)
	}
	if err := h.publishDepartments(r.Context(), wsID, nil); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.UpdateDepartmentResponse{Department: pbconv.Department(updated)})
	return nil
}

// deleteDepartment: DELETE /api/workspaces/{id}/departments/{departmentId} (MANAGE_MEMBERS): its
// members are left without one (WORKSPACE_MEMBER_UPDATE each), then WORKSPACE_DEPARTMENTS_UPDATE.
func (h *Handlers) deleteDepartment(w http.ResponseWriter, r *http.Request) error {
	wsID, _, err := requireMembers(r)
	if err != nil {
		return err
	}
	cur, err := loadDepartment(r, h.db.Q, wsID)
	if err != nil {
		return err
	}
	var cleared []sqlc.WorkspaceMember
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		var err error
		cleared, err = q.ClearDepartmentFromMembers(r.Context(), sqlc.ClearDepartmentFromMembersParams{WorkspaceID: wsID, DepartmentID: &cur.ID})
		if err != nil {
			return err
		}
		n, err := q.DeleteDepartment(r.Context(), sqlc.DeleteDepartmentParams{ID: cur.ID, WorkspaceID: wsID})
		if err != nil {
			return err
		}
		if n == 0 {
			return httpx.NotFound("department")
		}
		return nil
	})
	if err != nil {
		return err
	}
	evs := make([]*v1.DispatchEvent, 0, len(cleared)+1)
	for _, m := range cleared {
		pb, err := h.memberPB(r.Context(), m)
		if err != nil {
			return err
		}
		evs = append(evs, memberUpdateEvent(pb))
	}
	if err := h.publishDepartments(r.Context(), wsID, evs); err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}

// setMemberDepartment: PUT /api/workspaces/{id}/members/{userId}/department (MANAGE_MEMBERS, no
// role hierarchy: a department is the org chart, not a sanction — ADR-0174 §2). Guests and bots
// have none.
func (h *Handlers) setMemberDepartment(w http.ResponseWriter, r *http.Request) error {
	wsID, _, err := requireMembers(r)
	if err != nil {
		return err
	}
	target, err := targetUser(r)
	if err != nil {
		return err
	}
	var req v1.SetMemberDepartmentRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	cur, err := h.db.Q.GetMember(r.Context(), sqlc.GetMemberParams{WorkspaceID: wsID, UserID: target})
	if db.IsNotFound(err) {
		return httpx.NotFound("member")
	} else if err != nil {
		return err
	}
	tu, err := h.db.Q.GetUser(r.Context(), target)
	if err != nil {
		return err
	}
	if tu.IsBot {
		return httpx.Forbidden("bots have no department")
	}
	var deptID *uuid.UUID
	if req.GetDepartmentId() != "" {
		if perm.Role(cur.Role) == perm.RoleGuest {
			return httpx.Validation("departmentId", "guests have no department")
		}
		id, err := uuid.Parse(req.GetDepartmentId())
		if err != nil {
			return httpx.Validation("departmentId", "unknown department")
		}
		if _, err := h.db.Q.GetDepartment(r.Context(), sqlc.GetDepartmentParams{ID: id, WorkspaceID: wsID}); db.IsNotFound(err) {
			return httpx.Validation("departmentId", "unknown department")
		} else if err != nil {
			return err
		}
		deptID = &id
	}
	m, err := db.GuardValue(r.Context(), h.db, func(guarded *sqlc.Queries) (sqlc.WorkspaceMember, error) {
		return guarded.SetMemberDepartment(r.Context(), sqlc.SetMemberDepartmentParams{WorkspaceID: wsID, UserID: target, DepartmentID: deptID})
	})
	if db.IsNotFound(err) {
		return httpx.NotFound("member")
	}
	if db.IsForeignKeyViolation(err) { // deleted meanwhile
		return httpx.Validation("departmentId", "unknown department")
	}
	if err != nil {
		return err
	}
	pb, err := MemberPB(r.Context(), h.db.Q, m, tu)
	if err != nil {
		return err
	}
	h.events.Workspace(r.Context(), wsID, memberUpdateEvent(pb))
	httpx.Write(w, http.StatusOK, &v1.SetMemberDepartmentResponse{Member: pb})
	return nil
}

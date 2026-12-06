package boards

import (
	"context"
	"net/http"
	"strconv"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
)

// A person's own pinned board projects (ADR-0184): the «Проекты» group of the boards column —
// board_project_favorites, one order per person per workspace (the workspace of the project's
// board). Personal like «Избранное» (ADR-0180): nobody else ever sees it; bots are refused by the
// bot route table, the workspace route answers 403 to a guest (a board route answers to one like
// to any non-viewer: 404). Every change runs under the person's advisory lock and sends the whole
// list of the workspace to their own sessions (BOARD_PROJECT_FAVORITE_UPDATE, user channel). A
// pin of a project the person no longer sees stays in the table; the lists keep only the visible
// ones, so the row simply is not drawn until access returns.

// ProjectFavorites returns m's pinned projects of the workspace (READY, ListBoardsResponse),
// only those of boards they see, in their own order. Exported for the workspace snapshot.
func ProjectFavorites(ctx context.Context, q *sqlc.Queries, wsID uuid.UUID, m perm.Member) ([]*v1.BoardProjectFavorite, error) {
	me, err := uuid.Parse(m.UserID)
	if err != nil {
		return nil, err
	}
	rows, err := q.ListWorkspaceProjectFavorites(ctx, sqlc.ListWorkspaceProjectFavoritesParams{UserID: me, WorkspaceID: wsID})
	if err != nil {
		return nil, err
	}
	vis, err := VisibleBoards(ctx, q, wsID, m)
	if err != nil {
		return nil, err
	}
	out := make([]*v1.BoardProjectFavorite, 0, len(rows))
	for _, f := range rows {
		if _, ok := vis.Full[f.BoardID]; !ok && !vis.Scoped[f.BoardID] {
			continue
		}
		out = append(out, &v1.BoardProjectFavorite{ProjectId: f.ProjectID.String(), Position: f.Position})
	}
	return out, nil
}

// FillProjectFavorites sets BoardProjectFavorites of the user's snapshots (the READY batch, in
// the shape of calendar.FillActive): one query for every workspace — the per-snapshot join of
// the first version cost a READY of many workspaces its deadline (256+ memberships). Visibility
// needs no query of its own: a pin is kept only when its board is among the snapshot's Boards
// (that list is already the visible, not archived ones). Guests and bots get nothing, as before.
func FillProjectFavorites(ctx context.Context, q *sqlc.Queries, user uuid.UUID, bot bool, snaps []*v1.WorkspaceSnapshot) error {
	if bot || len(snaps) == 0 {
		return nil
	}
	rows, err := q.ListUserProjectFavorites(ctx, user)
	if err != nil {
		return err
	}
	byWS := make(map[uuid.UUID][]sqlc.ListUserProjectFavoritesRow, len(snaps))
	for _, f := range rows {
		byWS[f.WorkspaceID] = append(byWS[f.WorkspaceID], f)
	}
	for _, snap := range snaps {
		if snap.GetRole() == v1.WorkspaceRole_WORKSPACE_ROLE_GUEST {
			continue
		}
		ws, err := uuid.Parse(snap.GetWorkspace().GetId())
		if err != nil {
			continue
		}
		boardsOf := make(map[string]struct{}, len(snap.GetBoards()))
		for _, b := range snap.GetBoards() {
			boardsOf[b.GetId()] = struct{}{}
		}
		favs := make([]*v1.BoardProjectFavorite, 0, len(byWS[ws]))
		for _, f := range byWS[ws] {
			if _, ok := boardsOf[f.BoardID.String()]; ok {
				favs = append(favs, &v1.BoardProjectFavorite{ProjectId: f.ProjectID.String(), Position: f.Position})
			}
		}
		snap.BoardProjectFavorites = favs
	}
	return nil
}

// sendProjectFavorites sends the caller's whole pin list of the workspace to their own sessions
// (after the change committed).
func (s *Service) sendProjectFavorites(ctx context.Context, me, wsID uuid.UUID, m perm.Member) error {
	list, err := ProjectFavorites(ctx, s.db.Q, wsID, m)
	if err != nil {
		return err
	}
	s.ev.User(ctx, me, &v1.DispatchEvent{Event: &v1.DispatchEvent_BoardProjectFavoriteUpdate{BoardProjectFavoriteUpdate: &v1.BoardProjectFavoriteUpdate{
		WorkspaceId: wsID.String(), Favorites: list,
	}}})
	return nil
}

// setProjectFavorite: PUT / DELETE /api/boards/{id}/projects/{sid}/favorite (ADR-0184) — the
// caller's own pin of a project of a board they see (VIEW_BOARD or task-scoped; otherwise 404, a
// project of another board too). Idempotent; a new pin goes to the end of the caller's order of
// the workspace, unpinning does not shift the others. Only the caller's own sessions hear of it.
func (s *Service) setProjectFavorite(on bool) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		id, acc, err := pathBoard(r, false)
		if err != nil {
			return err
		}
		if acc.Member.Role == perm.RoleGuest {
			return httpx.Forbidden("boards are not available for guests")
		}
		pid, err := pathSub(r)
		if err != nil {
			return err
		}
		me := uid(r)
		err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
			p, err := q.GetBoardProject(r.Context(), pid)
			if db.IsNotFound(err) || (err == nil && p.BoardID != id) {
				return httpx.NotFound("project")
			}
			if err != nil {
				return err
			}
			if !on {
				_, err := q.RemoveBoardProjectFavorite(r.Context(), sqlc.RemoveBoardProjectFavoriteParams{UserID: me, ProjectID: pid})
				return err
			}
			if err := q.LockBoardProjectFavorites(r.Context(), me); err != nil {
				return err
			}
			_, err = q.AddBoardProjectFavorite(r.Context(), sqlc.AddBoardProjectFavoriteParams{UserID: me, ProjectID: pid, WorkspaceID: acc.WorkspaceID})
			return err
		})
		if err != nil {
			return err
		}
		if err := s.sendProjectFavorites(r.Context(), me, acc.WorkspaceID, acc.Member); err != nil {
			return err
		}
		httpx.NoContent(w)
		return nil
	}
}

// pinnedProject resolves one project of the request: of a live board of this workspace the caller
// sees (VIEW_BOARD or task-scoped); 422 on `field` otherwise.
func pinnedProject(r *http.Request, q *sqlc.Queries, raw, field string, wsID, me uuid.UUID) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, httpx.Validation(field, "invalid project id")
	}
	p, err := q.GetBoardProject(r.Context(), id)
	if db.IsNotFound(err) {
		return uuid.Nil, httpx.Validation(field, "project not found in this workspace")
	}
	if err != nil {
		return uuid.Nil, err
	}
	acc, err := perm.FromContext(r.Context()).Board(r.Context(), p.BoardID, me)
	if err != nil && !isNoBoard(err) {
		return uuid.Nil, err
	}
	if err != nil || acc.WorkspaceID != wsID || acc.Archived || (!acc.Bits.Has(perm.ViewBoard) && !acc.TaskScoped) {
		return uuid.Nil, httpx.Validation(field, "project not found in this workspace")
	}
	return id, nil
}

// setProjectFavorites: PUT /api/workspaces/{id}/boards/project-favorites (ADR-0184) — the
// caller's whole order of their pinned projects of the workspace in one request
// (SetBoardProjectFavoritesRequest). A listed project not pinned yet is pinned at its place; the
// ones the request does not name keep their pin and follow the listed ones in their previous
// order. People only (guests and bots 403).
func (s *Service) setProjectFavorites(w http.ResponseWriter, r *http.Request) error {
	wsID, err := httpx.PathUUID(r, "id", "workspace")
	if err != nil {
		return err
	}
	m, err := member(r, wsID)
	if err != nil {
		return err
	}
	var req v1.SetBoardProjectFavoritesRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	me := uid(r)
	if len(req.GetProjectIds()) > MaxProjects {
		return httpx.Validation("project_ids", "too many project ids")
	}
	seen := make(map[uuid.UUID]bool, len(req.GetProjectIds()))
	want := make([]uuid.UUID, 0, len(req.GetProjectIds()))
	for i, raw := range req.GetProjectIds() {
		id, err := pinnedProject(r, s.db.Q, raw, "project_ids["+strconv.Itoa(i)+"]", wsID, me)
		if err != nil {
			return err
		}
		if seen[id] {
			return httpx.Validation("project_ids["+strconv.Itoa(i)+"]", "duplicate project id")
		}
		seen[id] = true
		want = append(want, id)
	}
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockBoardProjectFavorites(r.Context(), me); err != nil {
			return err
		}
		cur, err := q.ListWorkspaceProjectFavorites(r.Context(), sqlc.ListWorkspaceProjectFavoritesParams{UserID: me, WorkspaceID: wsID})
		if err != nil {
			return err
		}
		// The listed ones in this order, then the unmentioned pins in their previous order.
		next := make([]uuid.UUID, 0, len(cur))
		next = append(next, want...)
		for _, f := range cur {
			if !seen[f.ProjectID] {
				next = append(next, f.ProjectID)
			}
		}
		for i, id := range next {
			if err := q.PutBoardProjectFavorite(r.Context(), sqlc.PutBoardProjectFavoriteParams{UserID: me, ProjectID: id, Position: int32(i)}); err != nil { //nolint:gosec // ≤ MaxProjects per board
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if err := s.sendProjectFavorites(r.Context(), me, wsID, m); err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}

package boards

import (
	"context"
	"net/http"
	"slices"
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
		out = append(out, projectFav(f.ProjectID, f.FolderID, f.Position))
	}
	return out, nil
}

// projectFav converts a stored pin.
func projectFav(project uuid.UUID, folder *uuid.UUID, pos int32) *v1.BoardProjectFavorite {
	f := &v1.BoardProjectFavorite{ProjectId: project.String(), Position: pos}
	if folder != nil {
		f.FolderId = folder.String()
	}
	return f
}

// ProjectFolder converts a folder row of the «Проекты» group.
func ProjectFolder(f sqlc.BoardProjectFolder) *v1.BoardProjectFolder {
	return &v1.BoardProjectFolder{Id: f.ID.String(), WorkspaceId: f.WorkspaceID.String(), Name: f.Name, Position: f.Position}
}

// ProjectFolders converts folder rows.
func ProjectFolders(rows []sqlc.BoardProjectFolder) []*v1.BoardProjectFolder {
	out := make([]*v1.BoardProjectFolder, len(rows))
	for i, f := range rows {
		out[i] = ProjectFolder(f)
	}
	return out
}

// FillProjectFavorites sets BoardProjectFavorites and BoardProjectFolders of the user's snapshots (the READY batch, in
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
	folders, err := q.ListUserProjectFolders(ctx, user)
	if err != nil {
		return err
	}
	foldersOf := make(map[uuid.UUID][]sqlc.BoardProjectFolder, len(snaps))
	for _, f := range folders {
		foldersOf[f.WorkspaceID] = append(foldersOf[f.WorkspaceID], f)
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
				favs = append(favs, projectFav(f.ProjectID, f.FolderID, f.Position))
			}
		}
		snap.BoardProjectFavorites = favs
		snap.BoardProjectFolders = ProjectFolders(foldersOf[ws])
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
	folders, err := s.db.Q.ListProjectFolders(ctx, sqlc.ListProjectFoldersParams{UserID: me, WorkspaceID: wsID})
	if err != nil {
		return err
	}
	s.ev.User(ctx, me, &v1.DispatchEvent{Event: &v1.DispatchEvent_BoardProjectFavoriteUpdate{BoardProjectFavoriteUpdate: &v1.BoardProjectFavoriteUpdate{
		WorkspaceId: wsID.String(), Favorites: list, Folders: ProjectFolders(folders),
	}}})
	return nil
}

// loadProjLayout reads the current layout of the caller's «Проекты» group of a workspace (lock
// held): their folders and root pins merged by position, each folder's pins by their place —
// the same shape as «Избранное» (mergeLayout). Pins of archived boards are not in it (they keep
// their stored place). Also returns the folders.
func loadProjLayout(ctx context.Context, q *sqlc.Queries, me, wsID uuid.UUID) (favLayout, []sqlc.BoardProjectFolder, error) {
	all, err := q.ListProjectFolders(ctx, sqlc.ListProjectFoldersParams{UserID: me, WorkspaceID: wsID})
	if err != nil {
		return nil, nil, err
	}
	folders := make([]folderPos, len(all))
	for i, f := range all {
		folders[i] = folderPos{f.ID, f.Position}
	}
	pins, err := q.ListWorkspaceProjectFavorites(ctx, sqlc.ListWorkspaceProjectFavoritesParams{UserID: me, WorkspaceID: wsID})
	if err != nil {
		return nil, nil, err
	}
	rows := make([]layoutRow, len(pins))
	for i, f := range pins {
		rows[i] = layoutRow{f.ProjectID, f.FolderID, f.Position}
	}
	return mergeLayout(folders, rows), all, nil
}

// writeProj stores the layout of the «Проекты» group with positions 0..n (lock held).
func writeProj(ctx context.Context, q *sqlc.Queries, me uuid.UUID, l favLayout) error {
	return l.writeWith(
		func(id uuid.UUID, folder *uuid.UUID, pos int32) error {
			return q.PutBoardProjectFavorite(ctx, sqlc.PutBoardProjectFavoriteParams{UserID: me, ProjectID: id, Position: pos, FolderID: folder})
		},
		func(id uuid.UUID, pos int32) error {
			return q.SetProjectFolderPosition(ctx, sqlc.SetProjectFolderPositionParams{ID: id, UserID: me, Position: pos})
		},
	)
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
// caller's whole «Проекты» group of the workspace in one request (SetBoardProjectFavoritesRequest):
// the root's items, each a project or a folder of theirs with its projects. A listed project not
// pinned yet is pinned at its place; what the request does not name keeps its pin and folder and
// follows the listed ones in its previous order. `project_ids` of clients before folders orders the
// root pins only (a pin in a folder stays there). People only (guests and bots 403).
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
	legacy := len(req.GetItems()) == 0
	if len(req.GetItems())+len(req.GetProjectIds()) > MaxProjects+MaxFavoriteFolders {
		return httpx.Validation("items", "too many items")
	}
	me := uid(r)
	seen := map[uuid.UUID]bool{}
	add := func(raw, f string) (uuid.UUID, error) {
		if len(seen) >= MaxProjects {
			return uuid.Nil, httpx.Validation(f, "too many project ids")
		}
		id, err := pinnedProject(r, s.db.Q, raw, f, wsID, me)
		if err != nil {
			return uuid.Nil, err
		}
		if seen[id] {
			return uuid.Nil, httpx.Validation(f, "duplicate project id")
		}
		seen[id] = true
		return id, nil
	}
	var want favLayout
	folders := map[uuid.UUID]bool{}
	if legacy {
		// The flat shape names its errors as before: project_ids[i].
		for i, raw := range req.GetProjectIds() {
			id, err := add(raw, "project_ids["+strconv.Itoa(i)+"]")
			if err != nil {
				return err
			}
			want = append(want, favItem{board: id})
		}
	} else {
		items := make([]layoutReq, len(req.GetItems()))
		for i, it := range req.GetItems() {
			items[i] = layoutReq{id: it.GetProjectId(), folder: it.GetFolderId(), ids: it.GetProjectIds()}
		}
		if want, folders, err = parseLayoutReq(items, "projectId", "projectIds", add); err != nil {
			return err
		}
	}
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockBoardProjectFavorites(r.Context(), me); err != nil {
			return err
		}
		cur, rows, err := loadProjLayout(r.Context(), q, me, wsID)
		if err != nil {
			return err
		}
		mine := make(map[uuid.UUID]bool, len(rows))
		for _, f := range rows {
			mine[f.ID] = true
		}
		for fid := range folders {
			if !mine[fid] {
				return httpx.Validation("items", "folder not found")
			}
		}
		if legacy {
			// A client before folders sees every pin flat: a pin now in a folder stays there (in
			// its place), the flat order only reorders the root — a reorder must not empty folders.
			inFolder := map[uuid.UUID]bool{}
			for _, it := range cur {
				for _, id := range it.boards {
					inFolder[id] = true
				}
			}
			want = slices.DeleteFunc(want, func(it favItem) bool { return inFolder[it.board] })
			for id := range inFolder {
				delete(seen, id)
			}
		}
		return writeProj(r.Context(), q, me, cur.withRequest(want, seen, folders))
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

// createProjectFolder: POST /api/workspaces/{id}/boards/project-folders (ADR-0184 addendum) — a
// new folder of mine at the end of the group root; project_id: that project pinned into it.
func (s *Service) createProjectFolder(w http.ResponseWriter, r *http.Request) error {
	wsID, err := httpx.PathUUID(r, "id", "workspace")
	if err != nil {
		return err
	}
	m, err := member(r, wsID)
	if err != nil {
		return err
	}
	var req v1.CreateBoardProjectFolderRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	name, err := folderName(req.GetName())
	if err != nil {
		return err
	}
	me := uid(r)
	var project uuid.UUID
	if req.GetProjectId() != "" {
		if project, err = pinnedProject(r, s.db.Q, req.GetProjectId(), "projectId", wsID, me); err != nil {
			return err
		}
	}
	var f sqlc.BoardProjectFolder
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockBoardProjectFavorites(r.Context(), me); err != nil {
			return err
		}
		n, err := q.CountProjectFolders(r.Context(), sqlc.CountProjectFoldersParams{UserID: me, WorkspaceID: wsID})
		if err != nil {
			return err
		}
		if n >= MaxFavoriteFolders {
			return httpx.Conflict("at most 50 project folders per workspace").WithDetails(ReasonFavoriteFolderLimit, uint64(max(n, 0)), MaxFavoriteFolders)
		}
		cur, _, err := loadProjLayout(r.Context(), q, me, wsID)
		if err != nil {
			return err
		}
		if project != uuid.Nil {
			cur = cur.without(map[uuid.UUID]bool{project: true})
		}
		if f, err = q.CreateProjectFolder(r.Context(), sqlc.CreateProjectFolderParams{UserID: me, WorkspaceID: wsID, Name: name, Position: int32(len(cur))}); err != nil { //nolint:gosec // ≤ MaxFavoriteFolders + live projects
			return err
		}
		item := favItem{folder: f.ID}
		if project != uuid.Nil {
			item.boards = []uuid.UUID{project}
		}
		return writeProj(r.Context(), q, me, append(cur, item))
	})
	if err != nil {
		return err
	}
	if err := s.sendProjectFavorites(r.Context(), me, wsID, m); err != nil {
		return err
	}
	httpx.Write(w, http.StatusCreated, &v1.BoardProjectFolderResponse{Folder: ProjectFolder(f)})
	return nil
}

// updateProjectFolder: PATCH /api/workspaces/{id}/boards/project-folders/{fid} — rename.
func (s *Service) updateProjectFolder(w http.ResponseWriter, r *http.Request) error {
	wsID, fid, m, err := favoriteFolderPath(r)
	if err != nil {
		return err
	}
	var req v1.UpdateBoardProjectFolderRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	name, err := folderName(req.GetName())
	if err != nil {
		return err
	}
	me := uid(r)
	var f sqlc.BoardProjectFolder
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockBoardProjectFavorites(r.Context(), me); err != nil {
			return err
		}
		if _, err := q.GetProjectFolder(r.Context(), sqlc.GetProjectFolderParams{ID: fid, UserID: me, WorkspaceID: wsID}); err != nil {
			return notFoundOr(err, "folder")
		}
		f, err = q.RenameProjectFolder(r.Context(), sqlc.RenameProjectFolderParams{ID: fid, UserID: me, Name: name})
		return err
	})
	if err != nil {
		return err
	}
	if err := s.sendProjectFavorites(r.Context(), me, wsID, m); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.BoardProjectFolderResponse{Folder: ProjectFolder(f)})
	return nil
}

// deleteProjectFolder: DELETE /api/workspaces/{id}/boards/project-folders/{fid} — its projects
// stay pinned, at the end of the group root in the folder's order.
func (s *Service) deleteProjectFolder(w http.ResponseWriter, r *http.Request) error {
	wsID, fid, m, err := favoriteFolderPath(r)
	if err != nil {
		return err
	}
	me := uid(r)
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockBoardProjectFavorites(r.Context(), me); err != nil {
			return err
		}
		if _, err := q.GetProjectFolder(r.Context(), sqlc.GetProjectFolderParams{ID: fid, UserID: me, WorkspaceID: wsID}); err != nil {
			return notFoundOr(err, "folder")
		}
		cur, _, err := loadProjLayout(r.Context(), q, me, wsID)
		if err != nil {
			return err
		}
		if _, err := q.DeleteProjectFolder(r.Context(), sqlc.DeleteProjectFolderParams{ID: fid, UserID: me}); err != nil {
			return err
		}
		return writeProj(r.Context(), q, me, cur.withoutFolder(fid))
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

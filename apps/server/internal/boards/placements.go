package boards

import (
	"context"
	"net/http"
	"strconv"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
)

// A person's own placement of boards in the column over the shared layout (ADR-0180): a board the
// person moved sits in the chosen group (a shared category, a top-level folder of theirs or the
// boards without a category) at the chosen place; every other board follows the shared layout.

// placement converts a placement row.
func placement(boardID uuid.UUID, category, folder *uuid.UUID, pos int32) *v1.BoardPlacement {
	p := &v1.BoardPlacement{BoardId: boardID.String(), Position: pos}
	if category != nil {
		p.CategoryId = category.String()
	}
	if folder != nil {
		p.FolderId = folder.String()
	}
	return p
}

// sendPlacements sends all the caller's placements of the workspace (boards they see) to their
// own sessions.
func (s *Service) sendPlacements(ctx context.Context, me, wsID uuid.UUID, m perm.Member) error {
	rows, err := s.db.Q.ListWorkspacePlacements(ctx, sqlc.ListWorkspacePlacementsParams{UserID: me, WorkspaceID: wsID})
	if err != nil {
		return err
	}
	vis, err := VisibleBoards(ctx, s.db.Q, wsID, m)
	if err != nil {
		return err
	}
	out := &v1.BoardPlacementUpdate{WorkspaceId: wsID.String(), Placements: []*v1.BoardPlacement{}}
	for _, r := range rows {
		if _, ok := vis.Full[r.BoardID]; ok || vis.Scoped[r.BoardID] {
			out.Placements = append(out.Placements, placement(r.BoardID, r.CategoryID, r.FolderID, r.Position))
		}
	}
	s.ev.User(ctx, me, &v1.DispatchEvent{Event: &v1.DispatchEvent_BoardPlacementUpdate{BoardPlacementUpdate: out}})
	return nil
}

// setPlacements: PUT /api/workspaces/{id}/boards/placements (ADR-0180) — SetBoardPlacementsRequest.
func (s *Service) setPlacements(w http.ResponseWriter, r *http.Request) error {
	wsID, err := httpx.PathUUID(r, "id", "workspace")
	if err != nil {
		return err
	}
	m, err := member(r, wsID)
	if err != nil {
		return err
	}
	var req v1.SetBoardPlacementsRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	if len(req.GetBoards()) > MaxBoards || len(req.GetFolders()) > MaxFavoriteFolders {
		return httpx.Validation("boards", "too many items")
	}
	me := uid(r)
	type put struct {
		board            uuid.UUID
		category, folder *uuid.UUID
		pos              int32
	}
	puts := make([]put, 0, len(req.GetBoards()))
	seen := map[uuid.UUID]bool{}
	optID := func(raw, field string) (*uuid.UUID, error) {
		if raw == "" {
			return nil, nil
		}
		id, err := uuid.Parse(raw)
		if err != nil {
			return nil, httpx.Validation(field, "invalid id")
		}
		return &id, nil
	}
	for i, p := range req.GetBoards() {
		field := "boards[" + strconv.Itoa(i) + "]"
		id, err := favoriteBoard(r, p.GetBoardId(), field+".boardId", wsID, me)
		if err != nil {
			return err
		}
		if seen[id] {
			return httpx.Validation(field+".boardId", "duplicate board id")
		}
		seen[id] = true
		cat, err := optID(p.GetCategoryId(), field+".categoryId")
		if err != nil {
			return err
		}
		folder, err := optID(p.GetFolderId(), field+".folderId")
		if err != nil {
			return err
		}
		if cat != nil && folder != nil {
			return httpx.Validation(field, "a category or a folder, not both")
		}
		puts = append(puts, put{board: id, category: cat, folder: folder, pos: max(p.GetPosition(), 0)})
	}
	var foldersMoved bool
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockBoardFavorites(r.Context(), me); err != nil {
			return err
		}
		folders, err := q.ListFavoriteFolders(r.Context(), sqlc.ListFavoriteFoldersParams{UserID: me, WorkspaceID: wsID})
		if err != nil {
			return err
		}
		top := map[uuid.UUID]bool{}
		for _, f := range folders {
			if f.TopLevel {
				top[f.ID] = true
			}
		}
		cats, err := q.ListBoardCategories(r.Context(), wsID)
		if err != nil {
			return err
		}
		known := map[uuid.UUID]bool{}
		for _, c := range cats {
			known[c.ID] = true
		}
		if req.GetResetToShared() {
			if err := q.DeleteWorkspacePlacements(r.Context(), sqlc.DeleteWorkspacePlacementsParams{UserID: me, WorkspaceID: wsID}); err != nil {
				return err
			}
		}
		for i, p := range puts {
			if (p.category != nil && !known[*p.category]) || (p.folder != nil && !top[*p.folder]) {
				return httpx.Validation("boards["+strconv.Itoa(i)+"]", "category or folder not found")
			}
			if err := q.PutBoardPlacement(r.Context(), sqlc.PutBoardPlacementParams{UserID: me, BoardID: p.board, CategoryID: p.category, FolderID: p.folder, Position: p.pos}); err != nil {
				return err
			}
		}
		for i, f := range req.GetFolders() {
			id, err := uuid.Parse(f.GetFolderId())
			if err != nil || !top[id] {
				return httpx.Validation("folders["+strconv.Itoa(i)+"]", "folder not found")
			}
			if err := q.SetFavoriteFolderPosition(r.Context(), sqlc.SetFavoriteFolderPositionParams{ID: id, UserID: me, Position: max(f.GetPosition(), 0)}); err != nil {
				return err
			}
			foldersMoved = true
		}
		return nil
	})
	if err != nil {
		return err
	}
	if err := s.sendPlacements(r.Context(), me, wsID, m); err != nil {
		return err
	}
	if foldersMoved {
		if err := s.sendFavLayout(r.Context(), me, wsID, m, nil); err != nil {
			return err
		}
	}
	httpx.NoContent(w)
	return nil
}

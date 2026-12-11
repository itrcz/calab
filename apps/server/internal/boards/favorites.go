package boards

import (
	"context"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
)

// A person's own «Избранное» of the boards sidebar (ADR-0180): starred boards (board_favorites)
// at the section root or in the person's folders (board_favorite_folders). The root's items —
// folders and root boards — share one order (position); a folder's boards are ordered inside it.
// Every change of the layout is one request, serialized per person (LockBoardFavorites), and
// sends the whole layout to the person's own sessions.

const (
	// MaxFavoriteFolders is the most folders one person keeps in «Избранное» of one workspace.
	MaxFavoriteFolders = 50
	// ReasonFavoriteFolderLimit is the 409 CONFLICT reason of the 51st folder.
	ReasonFavoriteFolderLimit = "BOARD_FAVORITE_FOLDER_LIMIT"
)

// favItem is an item of the section root: a folder (with its boards in order) or a root board.
type favItem struct {
	folder uuid.UUID // uuid.Nil: a root board
	board  uuid.UUID
	boards []uuid.UUID
}

// favLayout is a person's «Избранное» of a workspace: the root's items in order.
type favLayout []favItem

// layoutRow is a stored place of a starred board or a pinned project: its folder (nil = the
// section root) and its position there.
type layoutRow struct {
	id     uuid.UUID
	folder *uuid.UUID
	pos    int32
}

// folderPos is a folder of a section and its place among the root's items.
type folderPos struct {
	id  uuid.UUID
	pos int32
}

// mergeLayout builds a section's layout: the folders (by position) and the root items merged by
// position (a folder first on a tie), each folder's items by their place (rows by position
// already). A row whose folder is not among `folders` counts as a root item. Shared by
// «Избранное» (ADR-0180) and the «Проекты» group (ADR-0184 addendum).
func mergeLayout(folders []folderPos, rows []layoutRow) favLayout {
	in := make(map[uuid.UUID][]uuid.UUID, len(folders))
	for _, f := range folders {
		in[f.id] = nil
	}
	var roots []layoutRow
	for _, r := range rows {
		if r.folder != nil {
			if _, ok := in[*r.folder]; ok {
				in[*r.folder] = append(in[*r.folder], r.id)
				continue
			}
		}
		roots = append(roots, r)
	}
	out := make(favLayout, 0, len(folders)+len(roots))
	i := 0
	for _, f := range folders {
		for i < len(roots) && roots[i].pos < f.pos {
			out = append(out, favItem{board: roots[i].id})
			i++
		}
		out = append(out, favItem{folder: f.id, boards: in[f.id]})
	}
	for ; i < len(roots); i++ {
		out = append(out, favItem{board: roots[i].id})
	}
	return out
}

// loadFavLayout reads the current layout of «Избранное» (lock held). A star whose folder is gone,
// top-level or of another workspace counts as a root board. Also returns every folder of the
// person in the workspace (the top-level ones too).
func loadFavLayout(ctx context.Context, q *sqlc.Queries, me, wsID uuid.UUID) (favLayout, []sqlc.BoardFavoriteFolder, error) {
	all, err := q.ListFavoriteFolders(ctx, sqlc.ListFavoriteFoldersParams{UserID: me, WorkspaceID: wsID})
	if err != nil {
		return nil, nil, err
	}
	folders := make([]folderPos, 0, len(all))
	for _, f := range all {
		if !f.TopLevel {
			folders = append(folders, folderPos{f.ID, f.Position})
		}
	}
	favs, err := q.ListWorkspaceFavorites(ctx, sqlc.ListWorkspaceFavoritesParams{UserID: me, WorkspaceID: wsID})
	if err != nil {
		return nil, nil, err
	}
	rows := make([]layoutRow, len(favs))
	for i, f := range favs {
		rows[i] = layoutRow{f.BoardID, f.FolderID, f.Position}
	}
	return mergeLayout(folders, rows), all, nil
}

// writeWith stores the layout with positions 0..n (lock held): put stores one item (a board or a
// project) in its folder (nil = the root), folder one folder's place.
func (l favLayout) writeWith(put func(id uuid.UUID, folder *uuid.UUID, pos int32) error, folder func(id uuid.UUID, pos int32) error) error {
	for i, it := range l {
		pos := int32(i) //nolint:gosec // ≤ MaxFavoriteFolders + live boards / projects
		if it.folder == uuid.Nil {
			if err := put(it.board, nil, pos); err != nil {
				return err
			}
			continue
		}
		if err := folder(it.folder, pos); err != nil {
			return err
		}
		fid := it.folder
		for j, id := range it.boards {
			if err := put(id, &fid, int32(j)); err != nil { //nolint:gosec // ≤ live boards / projects
				return err
			}
		}
	}
	return nil
}

// write stores the layout of «Избранное» with positions 0..n (lock held).
func (l favLayout) write(ctx context.Context, q *sqlc.Queries, me uuid.UUID) error {
	return l.writeWith(
		func(id uuid.UUID, folder *uuid.UUID, pos int32) error {
			return q.PutBoardFavorite(ctx, sqlc.PutBoardFavoriteParams{UserID: me, BoardID: id, Position: pos, FolderID: folder})
		},
		func(id uuid.UUID, pos int32) error {
			return q.SetFavoriteFolderPosition(ctx, sqlc.SetFavoriteFolderPositionParams{ID: id, UserID: me, Position: pos})
		},
	)
}

// without drops the given items from wherever they are (root or a folder).
func (l favLayout) without(drop map[uuid.UUID]bool) favLayout {
	out := make(favLayout, 0, len(l))
	for _, it := range l {
		if it.folder == uuid.Nil {
			if !drop[it.board] {
				out = append(out, it)
			}
			continue
		}
		it.boards = slices.DeleteFunc(slices.Clone(it.boards), func(id uuid.UUID) bool { return drop[id] })
		out = append(out, it)
	}
	return out
}

// withRequest is the layout after a whole-section request: the requested items (`want`, naming
// the `listed` items and the `folders`) in their order; what the request does not mention keeps
// its folder and follows — a listed folder's other items after its listed ones, the unlisted root
// items and folders after the listed ones in their previous order.
func (l favLayout) withRequest(want favLayout, listed, folders map[uuid.UUID]bool) favLayout {
	rest := l.without(listed)
	next := make(favLayout, 0, len(want)+len(rest))
	for _, it := range want {
		if it.folder != uuid.Nil {
			for _, x := range rest {
				if x.folder == it.folder {
					it.boards = append(it.boards, x.boards...)
				}
			}
		}
		next = append(next, it)
	}
	for _, x := range rest {
		if x.folder == uuid.Nil || !folders[x.folder] {
			next = append(next, x)
		}
	}
	return next
}

// withoutFolder is the layout without a folder: its items at the end of the root, in its order.
func (l favLayout) withoutFolder(fid uuid.UUID) favLayout {
	next := make(favLayout, 0, len(l))
	var freed []uuid.UUID
	for _, it := range l {
		if it.folder == fid {
			freed = it.boards
			continue
		}
		next = append(next, it)
	}
	for _, id := range freed {
		next = append(next, favItem{board: id})
	}
	return next
}

// layoutReq is an item of a whole-section request: an id (a board or a project) or a folder with
// its ids in order.
type layoutReq struct {
	id     string
	folder string
	ids    []string
}

// parseLayoutReq reads a whole-section request (validation errors name `items[i].<idField>`,
// `.folderId`, `.<idsField>[j]`); add checks one id (and rejects a duplicate). Returns the wanted
// layout and the listed folders (their ownership is checked under the lock).
func parseLayoutReq(items []layoutReq, idField, idsField string, add func(raw, field string) (uuid.UUID, error)) (favLayout, map[uuid.UUID]bool, error) {
	want := make(favLayout, 0, len(items))
	folders := map[uuid.UUID]bool{}
	for i, it := range items {
		field := "items[" + strconv.Itoa(i) + "]"
		switch {
		case it.id != "" && it.folder == "" && len(it.ids) == 0:
			id, err := add(it.id, field+"."+idField)
			if err != nil {
				return nil, nil, err
			}
			want = append(want, favItem{board: id})
		case it.folder != "" && it.id == "":
			fid, err := uuid.Parse(it.folder)
			if err != nil || folders[fid] {
				return nil, nil, httpx.Validation(field+".folderId", "invalid or duplicate folder id")
			}
			folders[fid] = true
			item := favItem{folder: fid, boards: make([]uuid.UUID, 0, len(it.ids))}
			for j, raw := range it.ids {
				id, err := add(raw, field+"."+idsField+"["+strconv.Itoa(j)+"]")
				if err != nil {
					return nil, nil, err
				}
				item.boards = append(item.boards, id)
			}
			want = append(want, item)
		default:
			return nil, nil, httpx.Validation(field, "an item is a "+strings.TrimSuffix(idField, "Id")+" or a folder")
		}
	}
	return want, folders, nil
}

// favoriteBoard checks that a board may be starred by the caller in this workspace: a live board
// of the workspace they see (VIEW_BOARD or task-scoped); 422 on `field` otherwise.
func favoriteBoard(r *http.Request, raw, field string, wsID, me uuid.UUID) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, httpx.Validation(field, "invalid board id")
	}
	acc, err := perm.FromContext(r.Context()).Board(r.Context(), id, me)
	if err != nil && !isNoBoard(err) {
		return uuid.Nil, err
	}
	if err != nil || acc.WorkspaceID != wsID || acc.Archived || (!acc.Bits.Has(perm.ViewBoard) && !acc.TaskScoped) {
		return uuid.Nil, httpx.Validation(field, "board not found in this workspace")
	}
	return id, nil
}

// unhide shows the given boards again (lock held): a placed star and a hidden mark never meet.
func unhide(ctx context.Context, q *sqlc.Queries, me uuid.UUID, ids []uuid.UUID) ([]uuid.UUID, error) {
	var out []uuid.UUID
	for _, id := range ids {
		n, err := q.RemoveBoardHidden(ctx, sqlc.RemoveBoardHiddenParams{UserID: me, BoardID: id})
		if err != nil {
			return nil, err
		}
		if n > 0 {
			out = append(out, id)
		}
	}
	return out, nil
}

// FavoriteFolder converts a folder row.
func FavoriteFolder(f sqlc.BoardFavoriteFolder) *v1.BoardFavoriteFolder {
	return &v1.BoardFavoriteFolder{Id: f.ID.String(), WorkspaceId: f.WorkspaceID.String(), Name: f.Name, Position: f.Position, TopLevel: f.TopLevel}
}

// FavoriteFolders converts folder rows.
func FavoriteFolders(rows []sqlc.BoardFavoriteFolder) []*v1.BoardFavoriteFolder {
	out := make([]*v1.BoardFavoriteFolder, len(rows))
	for i, f := range rows {
		out[i] = FavoriteFolder(f)
	}
	return out
}

// sendFavLayout sends the caller's whole «Избранное» of the workspace to their own sessions
// (after the change committed), and BOARD_HIDDEN_UPDATE for the boards it showed again. Only the
// boards the caller sees are named: a star stays on a board they lost access to.
func (s *Service) sendFavLayout(ctx context.Context, me, wsID uuid.UUID, m perm.Member, unhid []uuid.UUID) error {
	l, folders, err := loadFavLayout(ctx, s.db.Q, me, wsID)
	if err != nil {
		return err
	}
	vis, err := VisibleBoards(ctx, s.db.Q, wsID, m)
	if err != nil {
		return err
	}
	seen := func(id uuid.UUID) bool { _, ok := vis.Full[id]; return ok || vis.Scoped[id] }
	byID := make(map[uuid.UUID]sqlc.BoardFavoriteFolder, len(folders))
	for _, f := range folders {
		byID[f.ID] = f
	}
	// Places are the layout's indexes: the root's folders and boards in one order, whatever
	// the stored positions (a new star takes max + 1).
	out := &v1.BoardFavoriteLayout{}
	for i, it := range l {
		if it.folder == uuid.Nil {
			if seen(it.board) {
				out.Boards = append(out.Boards, &v1.BoardFavoriteLayout_Placement{BoardId: it.board.String(), Position: int32(i)}) //nolint:gosec // ≤ MaxFavoriteFolders + live boards
			}
			continue
		}
		f := FavoriteFolder(byID[it.folder])
		f.Position = int32(i) //nolint:gosec // ≤ MaxFavoriteFolders + live boards
		out.Folders = append(out.Folders, f)
		for j, b := range it.boards {
			if seen(b) {
				out.Boards = append(out.Boards, &v1.BoardFavoriteLayout_Placement{BoardId: b.String(), FolderId: it.folder.String(), Position: int32(j)}) //nolint:gosec // ≤ live boards
			}
		}
	}
	for _, f := range folders {
		if f.TopLevel {
			out.Folders = append(out.Folders, FavoriteFolder(f))
		}
	}
	ws := wsID.String()
	for _, id := range unhid {
		s.ev.User(ctx, me, hiddenEvent(ws, id, false))
	}
	s.ev.User(ctx, me, &v1.DispatchEvent{Event: &v1.DispatchEvent_BoardFavoriteUpdate{BoardFavoriteUpdate: &v1.BoardFavoriteUpdate{
		WorkspaceId: ws, Layout: out,
	}}})
	return nil
}

// setFavorites: PUT /api/workspaces/{id}/boards/favorites (ADR-0180) — the caller's whole
// «Избранное» of the workspace in one request (SetBoardFavoritesRequest).
func (s *Service) setFavorites(w http.ResponseWriter, r *http.Request) error {
	wsID, err := httpx.PathUUID(r, "id", "workspace")
	if err != nil {
		return err
	}
	m, err := member(r, wsID)
	if err != nil {
		return err
	}
	var req v1.SetBoardFavoritesRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	if len(req.GetItems()) > MaxBoards+MaxFavoriteFolders {
		return httpx.Validation("items", "too many items")
	}
	me := uid(r)
	boards := map[uuid.UUID]bool{}
	var listed []uuid.UUID
	addBoard := func(raw, field string) (uuid.UUID, error) {
		if len(boards) >= MaxBoards {
			return uuid.Nil, httpx.Validation(field, "too many boards")
		}
		id, err := favoriteBoard(r, raw, field, wsID, me)
		if err != nil {
			return uuid.Nil, err
		}
		if boards[id] {
			return uuid.Nil, httpx.Validation(field, "duplicate board id")
		}
		boards[id] = true
		listed = append(listed, id)
		return id, nil
	}
	items := make([]layoutReq, len(req.GetItems()))
	for i, it := range req.GetItems() {
		items[i] = layoutReq{id: it.GetBoardId(), folder: it.GetFolderId(), ids: it.GetBoardIds()}
	}
	want, folders, err := parseLayoutReq(items, "boardId", "boardIds", addBoard)
	if err != nil {
		return err
	}
	var unhid []uuid.UUID
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockBoardFavorites(r.Context(), me); err != nil {
			return err
		}
		cur, rows, err := loadFavLayout(r.Context(), q, me, wsID)
		if err != nil {
			return err
		}
		mine := make(map[uuid.UUID]bool, len(rows))
		for _, f := range rows {
			mine[f.ID] = !f.TopLevel // a top-level folder is not a folder of «Избранное»
		}
		for fid := range folders {
			if !mine[fid] {
				return httpx.Validation("items", "folder not found")
			}
		}
		// What the request does not mention keeps its star and folder, after the listed ones.
		if err := cur.withRequest(want, boards, folders).write(r.Context(), q, me); err != nil {
			return err
		}
		unhid, err = unhide(r.Context(), q, me, listed)
		return err
	})
	if err != nil {
		return err
	}
	if err := s.sendFavLayout(r.Context(), me, wsID, m, unhid); err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}

// folderName validates a folder name: trimmed, 1..MaxCategoryName characters.
func folderName(raw string) (string, error) { return validText("name", raw, 1, MaxCategoryName) }

// createFavoriteFolder: POST /api/workspaces/{id}/boards/favorite-folders (ADR-0180).
func (s *Service) createFavoriteFolder(w http.ResponseWriter, r *http.Request) error {
	wsID, err := httpx.PathUUID(r, "id", "workspace")
	if err != nil {
		return err
	}
	m, err := member(r, wsID)
	if err != nil {
		return err
	}
	var req v1.CreateBoardFavoriteFolderRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	name, err := folderName(req.GetName())
	if err != nil {
		return err
	}
	me := uid(r)
	var board uuid.UUID
	if req.GetBoardId() != "" {
		if board, err = favoriteBoard(r, req.GetBoardId(), "boardId", wsID, me); err != nil {
			return err
		}
	}
	var f sqlc.BoardFavoriteFolder
	var unhid []uuid.UUID
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockBoardFavorites(r.Context(), me); err != nil {
			return err
		}
		n, err := q.CountFavoriteFolders(r.Context(), sqlc.CountFavoriteFoldersParams{UserID: me, WorkspaceID: wsID})
		if err != nil {
			return err
		}
		if n >= MaxFavoriteFolders {
			return httpx.Conflict("at most 50 folders in favourites per workspace").WithDetails(ReasonFavoriteFolderLimit, uint64(max(n, 0)), MaxFavoriteFolders)
		}
		cur, all, err := loadFavLayout(r.Context(), q, me, wsID)
		if err != nil {
			return err
		}
		if req.GetTopLevel() {
			// A group of the column: last among my top-level folders; the board is placed into it.
			n := 0
			for _, x := range all {
				if x.TopLevel {
					n++
				}
			}
			if f, err = q.CreateFavoriteFolder(r.Context(), sqlc.CreateFavoriteFolderParams{UserID: me, WorkspaceID: wsID, Name: name, Position: int32(n), TopLevel: true}); err != nil || board == uuid.Nil { //nolint:gosec // ≤ MaxFavoriteFolders
				return err
			}
			folder := f.ID
			return q.PutBoardPlacement(r.Context(), sqlc.PutBoardPlacementParams{UserID: me, BoardID: board, FolderID: &folder})
		}
		if f, err = q.CreateFavoriteFolder(r.Context(), sqlc.CreateFavoriteFolderParams{UserID: me, WorkspaceID: wsID, Name: name, Position: int32(len(cur))}); err != nil { //nolint:gosec // ≤ MaxFavoriteFolders + live boards
			return err
		}
		item := favItem{folder: f.ID}
		if board != uuid.Nil {
			cur = cur.without(map[uuid.UUID]bool{board: true})
			item.boards = []uuid.UUID{board}
		}
		if err := append(cur, item).write(r.Context(), q, me); err != nil {
			return err
		}
		f.Position = int32(len(cur)) //nolint:gosec // as above
		if board != uuid.Nil {
			unhid, err = unhide(r.Context(), q, me, item.boards)
		}
		return err
	})
	if err != nil {
		return err
	}
	if err := s.sendFavLayout(r.Context(), me, wsID, m, unhid); err != nil {
		return err
	}
	if f.TopLevel && board != uuid.Nil {
		if err := s.sendPlacements(r.Context(), me, wsID, m); err != nil {
			return err
		}
	}
	httpx.Write(w, http.StatusCreated, &v1.BoardFavoriteFolderResponse{Folder: FavoriteFolder(f)})
	return nil
}

// favoriteFolderPath: the workspace and the caller's folder of it from the path; 404 when the
// folder is not the caller's or of another workspace.
func favoriteFolderPath(r *http.Request) (uuid.UUID, uuid.UUID, perm.Member, error) {
	wsID, err := httpx.PathUUID(r, "id", "workspace")
	if err != nil {
		return uuid.Nil, uuid.Nil, perm.Member{}, err
	}
	m, err := member(r, wsID)
	if err != nil {
		return uuid.Nil, uuid.Nil, m, err
	}
	fid, err := httpx.PathUUID(r, "fid", "folder")
	return wsID, fid, m, err
}

// updateFavoriteFolder: PATCH /api/workspaces/{id}/boards/favorite-folders/{fid} — rename.
func (s *Service) updateFavoriteFolder(w http.ResponseWriter, r *http.Request) error {
	wsID, fid, m, err := favoriteFolderPath(r)
	if err != nil {
		return err
	}
	var req v1.UpdateBoardFavoriteFolderRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	name, err := folderName(req.GetName())
	if err != nil {
		return err
	}
	me := uid(r)
	var f sqlc.BoardFavoriteFolder
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockBoardFavorites(r.Context(), me); err != nil {
			return err
		}
		if _, err := q.GetFavoriteFolder(r.Context(), sqlc.GetFavoriteFolderParams{ID: fid, UserID: me, WorkspaceID: wsID}); err != nil {
			return notFoundOr(err, "folder")
		}
		f, err = q.RenameFavoriteFolder(r.Context(), sqlc.RenameFavoriteFolderParams{ID: fid, UserID: me, Name: name})
		return err
	})
	if err != nil {
		return err
	}
	if err := s.sendFavLayout(r.Context(), me, wsID, m, nil); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.BoardFavoriteFolderResponse{Folder: FavoriteFolder(f)})
	return nil
}

// deleteFavoriteFolder: DELETE /api/workspaces/{id}/boards/favorite-folders/{fid} — its boards
// stay starred, at the end of the section root in the folder's order.
func (s *Service) deleteFavoriteFolder(w http.ResponseWriter, r *http.Request) error {
	wsID, fid, m, err := favoriteFolderPath(r)
	if err != nil {
		return err
	}
	me := uid(r)
	var top bool
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockBoardFavorites(r.Context(), me); err != nil {
			return err
		}
		f, err := q.GetFavoriteFolder(r.Context(), sqlc.GetFavoriteFolderParams{ID: fid, UserID: me, WorkspaceID: wsID})
		if err != nil {
			return notFoundOr(err, "folder")
		}
		if top = f.TopLevel; top {
			// Its placements go with it (ON DELETE CASCADE): the boards follow the shared layout.
			_, err := q.DeleteFavoriteFolder(r.Context(), sqlc.DeleteFavoriteFolderParams{ID: fid, UserID: me})
			return err
		}
		cur, _, err := loadFavLayout(r.Context(), q, me, wsID)
		if err != nil {
			return err
		}
		if _, err := q.DeleteFavoriteFolder(r.Context(), sqlc.DeleteFavoriteFolderParams{ID: fid, UserID: me}); err != nil {
			return err
		}
		return cur.withoutFolder(fid).write(r.Context(), q, me)
	})
	if err != nil {
		return err
	}
	if err := s.sendFavLayout(r.Context(), me, wsID, m, nil); err != nil {
		return err
	}
	if top {
		if err := s.sendPlacements(r.Context(), me, wsID, m); err != nil {
			return err
		}
	}
	httpx.NoContent(w)
	return nil
}

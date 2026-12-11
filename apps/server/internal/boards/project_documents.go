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
	"github.com/calaba/calaba/server/internal/wikiacl"
)

// Documents of a board project (CBF-293): wiki pages attached to a project (ADR-0096) as its
// documents, in an order. The link is board data (ADR-0175): whoever sees the board reads the
// list, EDIT_TASKS changes it (like the project's own fields) — but a change may name a page
// only the caller has WIKI_VIEW on (attach, reorder by id, detach): no right, no row, not even
// an answer that the page exists. Every reader's rows are filtered by the page's WIKI_VIEW the
// same way, in the REST answers and in the BOARD_PROJECT_DOCUMENTS_UPDATE event alike (the
// gateway filters it per recipient from the access chains the event carries). A page in the
// trash is not listed until restored; writes run under the board row lock (the count limit and
// the positions of one board, like project writes).

// Limits and reasons of project documents.
const (
	MaxProjectDocuments = 200 // per project

	// ReasonProjectDocumentLimit: the 201st document of a project (409).
	ReasonProjectDocumentLimit = "BOARD_PROJECT_DOCUMENT_LIMIT"
)

// documentProto converts one row of the listing.
func documentProto(r sqlc.ListBoardProjectDocumentsRow) *v1.BoardProjectDocument {
	icon := ""
	if r.Icon != nil {
		icon = *r.Icon
	}
	return &v1.BoardProjectDocument{WikiPageId: r.WikiPageID.String(), Title: r.Title, Icon: icon,
		Position: r.Position, UpdatedAt: tsp(&r.UpdatedAt)}
}

// documentsFor is the project's documents as member m sees them: only the rows of pages they
// have WIKI_VIEW on (the server never tells a member a page exists without the right).
func documentsFor(ctx context.Context, q *sqlc.Queries, m perm.Member, boardID, projectID uuid.UUID) ([]*v1.BoardProjectDocument, error) {
	rows, err := q.ListBoardProjectDocuments(ctx, sqlc.ListBoardProjectDocumentsParams{BoardID: boardID, ProjectID: projectID})
	if err != nil {
		return nil, err
	}
	ids := make([]uuid.UUID, len(rows))
	for i, r := range rows {
		ids[i] = r.WikiPageID
	}
	chains, err := wikiacl.Load(ctx, q, ids)
	if err != nil {
		return nil, err
	}
	out := make([]*v1.BoardProjectDocument, 0, len(rows))
	for _, r := range rows {
		if chains.Bits(m, &r.WikiPageID).Has(perm.WikiView) {
			out = append(out, documentProto(r))
		}
	}
	return out, nil
}

// sendProjectDocuments sends BOARD_PROJECT_DOCUMENTS_UPDATE with the project's whole list after
// a change (committed): every live row with the page's metadata and its access chain for the
// gateway's per-recipient filtering (stripped on delivery).
func (s *Service) sendProjectDocuments(ctx context.Context, wsID, boardID, projectID uuid.UUID) error {
	rows, err := s.db.Q.ListBoardProjectDocuments(ctx, sqlc.ListBoardProjectDocumentsParams{BoardID: boardID, ProjectID: projectID})
	if err != nil {
		return err
	}
	ids := make([]uuid.UUID, len(rows))
	for i, r := range rows {
		ids[i] = r.WikiPageID
	}
	chains, err := wikiacl.Load(ctx, s.db.Q, ids)
	if err != nil {
		return err
	}
	docs := make([]*v1.BoardProjectDocument, len(rows))
	access := make([]*v1.WikiAccessLevels, len(rows))
	for i, r := range rows {
		docs[i] = documentProto(r)
		access[i] = &v1.WikiAccessLevels{Levels: wikiacl.Levels(chains.Nodes(r.WikiPageID))}
	}
	s.ev.Workspace(ctx, wsID, &v1.DispatchEvent{Event: &v1.DispatchEvent_BoardProjectDocumentsUpdate{BoardProjectDocumentsUpdate: &v1.BoardProjectDocumentsUpdate{
		WorkspaceId: wsID.String(), BoardId: boardID.String(), ProjectId: projectID.String(),
		Documents: docs, Access: access}}})
	return nil
}

// respondProjectDocuments answers a document route with the list as the caller sees it (after
// the event: both carry the same rows, the client may apply them in any order).
func (s *Service) respondProjectDocuments(w http.ResponseWriter, r *http.Request, status int, acc perm.BoardAccess, boardID, projectID uuid.UUID) error {
	docs, err := documentsFor(r.Context(), s.db.Q, acc.Member, boardID, projectID)
	if err != nil {
		return err
	}
	httpx.Write(w, status, &v1.BoardProjectDocumentsResponse{Documents: docs})
	return nil
}

// projectFor resolves {sid} of /api/boards/{id}/projects/{sid}/… as a project of board id
// through q (404 otherwise).
func projectFor(ctx context.Context, q *sqlc.Queries, boardID, pid uuid.UUID) error {
	cur, err := q.GetBoardProject(ctx, pid)
	if db.IsNotFound(err) || (err == nil && cur.BoardID != boardID) {
		return httpx.NotFound("project")
	}
	return err
}

// attachablePage resolves the page to attach: a live page of the board's workspace.
func attachablePage(ctx context.Context, q *sqlc.Queries, raw string, wsID uuid.UUID) (uuid.UUID, error) {
	page, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, httpx.Validation("wikiPageId", "invalid wiki page id")
	}
	p, err := q.GetWikiPage(ctx, page)
	if db.IsNotFound(err) {
		return uuid.Nil, httpx.Validation("wikiPageId", "page not found in this workspace")
	}
	if err != nil {
		return uuid.Nil, err
	}
	if p.WorkspaceID != wsID {
		return uuid.Nil, httpx.Validation("wikiPageId", "page not found in this workspace")
	}
	if p.TrashedAt != nil {
		return uuid.Nil, httpx.Conflict("the page is in the trash")
	}
	return page, nil
}

// errPageHidden: a page the caller has no WIKI_VIEW on. Managing the list may reference a page
// only as far as reading its row goes (no right, no row): attaching, reordering by id or
// detaching a page the caller cannot see is 403, so the answer never tells them the page exists.
var errPageHidden = httpx.Forbidden("WIKI_VIEW on the page required")

// maySeePages: every one of ids (existing pages) is one the member has WIKI_VIEW on.
func maySeePages(ctx context.Context, q *sqlc.Queries, m perm.Member, ids []uuid.UUID) (bool, error) {
	chains, err := wikiacl.Load(ctx, q, ids)
	if err != nil {
		return false, err
	}
	for _, id := range ids {
		if !chains.Bits(m, &id).Has(perm.WikiView) {
			return false, nil
		}
	}
	return true, nil
}

// listProjectDocuments: GET /api/boards/{id}/projects/{sid}/documents (whoever sees the board)
// → ListBoardProjectDocumentsResponse: the rows of the pages the caller has WIKI_VIEW on.
func (s *Service) listProjectDocuments(w http.ResponseWriter, r *http.Request) error {
	id, acc, err := pathBoard(r, false)
	if err != nil {
		return err
	}
	pid, err := pathSub(r)
	if err != nil {
		return err
	}
	if err := projectFor(r.Context(), s.db.Q, id, pid); err != nil {
		return err
	}
	docs, err := documentsFor(r.Context(), s.db.Q, acc.Member, id, pid)
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.Write(w, http.StatusOK, &v1.ListBoardProjectDocumentsResponse{Documents: docs})
	return nil
}

// addProjectDocument: POST /api/boards/{id}/projects/{sid}/documents (EDIT_TASKS) → 201 (200
// when the page was attached already) BoardProjectDocumentsResponse. The page must be a live one
// of the board's workspace the caller has WIKI_VIEW on (403 otherwise); the board feature
// PROJECTS off is 409 FEATURE_DISABLED.
func (s *Service) addProjectDocument(w http.ResponseWriter, r *http.Request) error {
	id, acc, err := editBoard(r)
	if err != nil {
		return err
	}
	pid, err := pathSub(r)
	if err != nil {
		return err
	}
	var req v1.AddBoardProjectDocumentRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	created := false
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		b, err := q.GetBoardForUpdate(r.Context(), id)
		if err != nil {
			return err
		}
		if err := requireFeature(b.DisabledFeatures, v1.BoardFeature_BOARD_FEATURE_PROJECTS, "projects", true); err != nil {
			return err
		}
		if err := projectFor(r.Context(), q, id, pid); err != nil {
			return err
		}
		page, err := attachablePage(r.Context(), q, req.GetWikiPageId(), acc.WorkspaceID)
		if err != nil {
			return err
		}
		sees, err := maySeePages(r.Context(), q, acc.Member, []uuid.UUID{page})
		if err != nil {
			return err
		}
		if !sees {
			return errPageHidden
		}
		ids, err := q.ListBoardProjectDocumentIDs(r.Context(), sqlc.ListBoardProjectDocumentIDsParams{BoardID: id, ProjectID: pid})
		if err != nil {
			return err
		}
		if len(ids) >= MaxProjectDocuments {
			return httpx.Conflict("at most 200 documents per project").
				WithDetails(ReasonProjectDocumentLimit, uint64(len(ids)), MaxProjectDocuments)
		}
		n, err := q.AddBoardProjectDocument(r.Context(), sqlc.AddBoardProjectDocumentParams{
			BoardID: id, ProjectID: pid, WikiPageID: page, Position: int32(len(ids))}) //nolint:gosec // ≤ MaxProjectDocuments
		created = n > 0
		if err != nil || n == 0 || req.Position == nil {
			return err
		}
		setPos := func(ctx context.Context, x uuid.UUID, p int32) error {
			return q.SetBoardProjectDocumentPosition(ctx, sqlc.SetBoardProjectDocumentPositionParams{
				BoardID: id, ProjectID: pid, WikiPageID: x, Position: p})
		}
		return setPositions(r.Context(), reorder(append(ids, page), page, int(req.GetPosition())), setPos)
	})
	if err != nil {
		return err
	}
	if err := s.sendProjectDocuments(r.Context(), acc.WorkspaceID, id, pid); err != nil {
		return err
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	return s.respondProjectDocuments(w, r, status, acc, id, pid)
}

// removeProjectDocument: DELETE /api/boards/{id}/projects/{sid}/documents/{did} (EDIT_TASKS) →
// 204: detach the page from the project (the page itself is untouched), a page the caller has
// WIKI_VIEW on. The feature PROJECTS off passes (deleting always is, ADR-0058 §3).
func (s *Service) removeProjectDocument(w http.ResponseWriter, r *http.Request) error {
	id, acc, err := editBoard(r)
	if err != nil {
		return err
	}
	pid, err := pathSub(r)
	if err != nil {
		return err
	}
	page, err := httpx.PathUUID(r, "did", "document")
	if err != nil {
		return err
	}
	found := false
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := projectFor(r.Context(), q, id, pid); err != nil {
			return err
		}
		sees, err := maySeePages(r.Context(), q, acc.Member, []uuid.UUID{page})
		if err != nil {
			return err
		}
		if !sees {
			return errPageHidden
		}
		n, err := q.RemoveBoardProjectDocument(r.Context(), sqlc.RemoveBoardProjectDocumentParams{
			BoardID: id, ProjectID: pid, WikiPageID: page})
		found = n > 0
		return err
	})
	if err != nil {
		return err
	}
	if !found {
		return httpx.NotFound("document")
	}
	if err := s.sendProjectDocuments(r.Context(), acc.WorkspaceID, id, pid); err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}

// orderProjectDocuments: PUT /api/boards/{id}/projects/{sid}/documents/order (EDIT_TASKS) → 200
// BoardProjectDocumentsResponse: the listed documents stand in this order, the unmentioned ones
// (pages the editor does not see, trashed pages) follow in their previous order. A listed page
// must be one the caller has WIKI_VIEW on (403 otherwise): the editor reorders the rows they see.
func (s *Service) orderProjectDocuments(w http.ResponseWriter, r *http.Request) error {
	id, acc, err := editBoard(r)
	if err != nil {
		return err
	}
	pid, err := pathSub(r)
	if err != nil {
		return err
	}
	var req v1.SetBoardProjectDocumentsOrderRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	if len(req.GetWikiPageIds()) > MaxProjectDocuments {
		return httpx.Validation("wiki_page_ids", "too many wiki page ids")
	}
	want := make([]uuid.UUID, 0, len(req.GetWikiPageIds()))
	seen := make(map[uuid.UUID]bool, len(req.GetWikiPageIds()))
	for i, raw := range req.GetWikiPageIds() {
		x, err := uuid.Parse(raw)
		if err != nil {
			return httpx.Validation("wiki_page_ids["+strconv.Itoa(i)+"]", "invalid wiki page id")
		}
		if seen[x] {
			return httpx.Validation("wiki_page_ids["+strconv.Itoa(i)+"]", "duplicate wiki page id")
		}
		seen[x] = true
		want = append(want, x)
	}
	err = s.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		b, err := q.GetBoardForUpdate(r.Context(), id)
		if err != nil {
			return err
		}
		if err := requireFeature(b.DisabledFeatures, v1.BoardFeature_BOARD_FEATURE_PROJECTS, "projects", true); err != nil {
			return err
		}
		if err := projectFor(r.Context(), q, id, pid); err != nil {
			return err
		}
		cur, err := q.ListBoardProjectDocumentIDs(r.Context(), sqlc.ListBoardProjectDocumentIDsParams{BoardID: id, ProjectID: pid})
		if err != nil {
			return err
		}
		for _, x := range want {
			if !slices.Contains(cur, x) {
				return httpx.Validation("wiki_page_ids", "not a document of this project")
			}
		}
		// The listed rows are the ones the editor drags: they may name only pages they see
		// (WIKI_VIEW); the unmentioned ones — visible or not — keep their relative order.
		sees, err := maySeePages(r.Context(), q, acc.Member, want)
		if err != nil {
			return err
		}
		if !sees {
			return errPageHidden
		}
		// The listed ones in this order, then the unmentioned rows in their previous order.
		next := make([]uuid.UUID, 0, len(cur))
		next = append(next, want...)
		for _, x := range cur {
			if !seen[x] {
				next = append(next, x)
			}
		}
		for i, x := range next {
			if err := q.SetBoardProjectDocumentPosition(r.Context(), sqlc.SetBoardProjectDocumentPositionParams{
				BoardID: id, ProjectID: pid, WikiPageID: x, Position: int32(i)}); err != nil { //nolint:gosec // ≤ MaxProjectDocuments
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if err := s.sendProjectDocuments(r.Context(), acc.WorkspaceID, id, pid); err != nil {
		return err
	}
	return s.respondProjectDocuments(w, r, http.StatusOK, acc, id, pid)
}

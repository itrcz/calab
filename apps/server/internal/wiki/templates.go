package wiki

import (
	"net/http"

	"github.com/google/uuid"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/wikiacl"
)

// Document templates (CBF-304, ADR-0096 §1 addendum): a template is an ordinary page with a flag,
// not a separate entity. Its access, content, search and versions stay the page's own machinery;
// the flag only hides the page from the section's tree (ListWikiChildren filters it) and lists it
// at creation. Creating from a template copies the content (pages.go create, template_of).

// MaxTemplates caps the live templates of a workspace (409 WIKI_TEMPLATE_LIMIT): a fixed number,
// not a plan key — templates are pages, so the plan's wiki_pages cap already bounds the total.
const MaxTemplates = 50

// ReasonTemplateLimit is the 409 reason of the 51st template.
const ReasonTemplateLimit = "WIKI_TEMPLATE_LIMIT"

// templates: GET /api/workspaces/{id}/wiki/templates (WIKI_VIEW on the Wiki) — the live templates
// the caller sees, the freshest first. A restricted template needs the caller's own WIKI_VIEW on
// it, like any page in a listing; a guest without the workspace bit gets the section's 404.
func (s *Service) templates(w http.ResponseWriter, r *http.Request) error {
	ws, c, err := pathWorkspace(r)
	if err != nil {
		return err
	}
	if !c.wsBits().Has(perm.WikiView) {
		return errNoPage
	}
	rows, err := s.db.Q.ListWikiTemplates(r.Context(), ws)
	if err != nil {
		return err
	}
	out := &v1.ListWikiTemplatesResponse{Templates: []*v1.WikiTemplate{}}
	if len(rows) == 0 {
		w.Header().Set("Cache-Control", "no-store")
		httpx.Write(w, http.StatusOK, out)
		return nil
	}
	idList := make([]uuid.UUID, len(rows))
	for i, row := range rows {
		idList[i] = row.ID
	}
	ch, err := wikiacl.Load(r.Context(), s.db.Q, idList)
	if err != nil {
		return err
	}
	for _, row := range rows {
		if !ch.Bits(c.m, &row.ID).Has(perm.WikiView) {
			continue
		}
		t := &v1.WikiTemplate{Id: row.ID.String(), Title: row.Title, Icon: strp(row.Icon), UpdatedAt: timestamppb.New(row.UpdatedAt)}
		out.Templates = append(out.Templates, t)
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// setTemplate: POST /api/wiki/pages/{id}/template {template} (WIKI_WRITE on the page) — the page
// becomes a document template or stops being one. The journal gets template_on / template_off and
// WIKI_PAGE_UPSERT tells the clients (the flag rides the page; the tree needs no refetch — the
// event handler drops a live template from the lists it holds).
func (s *Service) setTemplate(w http.ResponseWriter, r *http.Request) error {
	a, err := s.pathPage(r)
	if err != nil {
		return err
	}
	if !a.bits.Has(perm.WikiWrite) {
		return httpx.Forbidden("WIKI_WRITE required")
	}
	if a.page.TrashedAt != nil {
		return errTrashed
	}
	var req v1.SetWikiPageTemplateRequest
	if err := httpx.DecodeStrict(w, r, &req); err != nil {
		return err
	}
	ctx := r.Context()
	var page sqlc.WikiPageHead
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		if err := writable(ctx, q, a.page.WorkspaceID); err != nil {
			return err
		}
		if req.GetTemplate() && !a.page.Template {
			n, err := q.CountWikiTemplates(ctx, a.page.WorkspaceID)
			if err != nil {
				return err
			}
			if n >= MaxTemplates {
				return httpx.Conflict("at most 50 templates per workspace").
					WithDetails(ReasonTemplateLimit, uint64(n), MaxTemplates)
			}
		}
		row, err := q.SetWikiPageTemplate(ctx, sqlc.SetWikiPageTemplateParams{
			ID: a.page.ID, Template: req.GetTemplate(), UpdatedBy: &a.c.uid})
		if err != nil {
			return err
		}
		page = head(row)
		kind := "template_off"
		if req.GetTemplate() {
			kind = "template_on"
		}
		return s.journal(ctx, q, page, &a.c.uid, kind, nil, snap{"template": req.GetTemplate()})
	})
	if err != nil {
		return err
	}
	s.upserted(ctx, page.ID, a.nodes())
	out, err := one(ctx, s.db.Q, access{page: page, c: a.c, bits: a.bits, chain: a.chain})
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.WikiPageResponse{Page: out})
	return nil
}

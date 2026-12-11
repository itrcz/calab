package wiki

import (
	"net/http"
	"strings"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/wikiacl"
)

// maxPageInfoIDs bounds one page-info query (like the boards' mention-access).
const maxPageInfoIDs = 200

// pageInfo: GET /api/workspaces/{id}/wiki/page-info?ids=a,b,c — a batch resolve for page links
// outside the Wiki (a document chip in a task description), one request however many pages the
// text links. Unlike the page routes this answers 200 for pages the caller does not see: the chip
// needs the fact the page exists («Закрытый документ»), which a 404-everywhere rule could not
// give. The title and the icon come only with WIKI_VIEW; a page of another workspace linked by a
// pasted address is existence-only too (its workspace is not resolved under this route's scope);
// ids of deleted (or never-existing) pages are simply absent, which the client reads as
// «Документ удалён».
func (s *Service) pageInfo(w http.ResponseWriter, r *http.Request) error {
	ws, c, err := pathWorkspace(r)
	if err != nil {
		return err
	}
	var ids []uuid.UUID
	for _, p := range strings.Split(r.URL.Query().Get("ids"), ",") {
		if p = strings.TrimSpace(p); p == "" {
			continue
		}
		u, err := uuid.Parse(p)
		if err != nil {
			return httpx.Validation("ids", "invalid page id")
		}
		ids = append(ids, u)
	}
	if len(ids) > maxPageInfoIDs {
		return httpx.Validation("ids", "too many ids")
	}
	ch, err := wikiacl.Load(r.Context(), s.db.Q, ids)
	if err != nil {
		return err
	}
	out := &v1.WikiPageInfoResponse{Pages: []*v1.WikiPageInfo{}}
	for _, id := range ids {
		if !ch.Has(id) {
			continue
		}
		p := ch.Page(id)
		info := &v1.WikiPageInfo{Id: id.String(), Trashed: p.TrashedAt != nil}
		if p.WorkspaceID == ws && ch.Bits(c.m, &id).Has(perm.WikiView) {
			info.CanSee = true
			info.Title = p.Title
			info.Icon = strp(p.Icon)
		}
		out.Pages = append(out.Pages, info)
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.Write(w, http.StatusOK, out)
	return nil
}

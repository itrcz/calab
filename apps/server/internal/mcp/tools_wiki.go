package mcp

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// The Wiki (CBF-276): pages as Markdown. wiki reads — search by words (the same FTS as the app),
// one level of the tree (or the trash), one page — and wiki_page writes: create with content,
// change the title / icon / parent / content (replace or append), trash and restore. A write goes
// through the routes' own checks (WIKI_VIEW to find a page, WIKI_WRITE to change it, the owner or
// WIKI_MANAGE for the structure); the content lands as the page's Markdown and its editors' apps
// import it into the document (content_rev) — last write wins, as with two people editing.

// pageByRef resolves a page argument: a bare id or a Calab wiki address (…/wiki/<id>,
// calab://wiki/<id>) — the form the wiki and open_link answers carry.
func pageByRef(c *api, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", errors.New("page is required")
	}
	if _, err := uuid.Parse(ref); err == nil {
		return ref, nil
	}
	if l, err := parseLink(ref, c.m.hosts()); err == nil && l.kind == "wiki" {
		return l.id, nil
	}
	return "", errors.New("page must be a page id or its …/wiki/<id> link")
}

// pageURL is the page's address on this deployment's app origin.
func pageURL(c *api, id string) string {
	if o := c.m.origin(c.outer); o != "" {
		return o + "/wiki/" + id
	}
	return "/wiki/" + id
}

func wikiTool(ctx context.Context, c *api, a args) (any, error) {
	switch {
	case strings.TrimSpace(a.Page) != "":
		return wikiReadPage(ctx, c, a)
	case strings.TrimSpace(a.Q) != "":
		return wikiSearch(ctx, c, a)
	default:
		return wikiList(ctx, c, a)
	}
}

// wikiReadPage: one page — its metadata and content as Markdown.
func wikiReadPage(ctx context.Context, c *api, a args) (any, error) {
	id, err := pageByRef(c, a.Page)
	if err != nil {
		return nil, err
	}
	var r v1.WikiPageContentResponse
	if err := c.call(ctx, http.MethodGet, "/api/wiki/pages/"+seg(id)+"/content", nil, nil, &r); err != nil {
		return nil, err
	}
	p := r.GetPage()
	out := map[string]any{"id": p.GetId(), "title": p.GetTitle(), "icon": p.GetIcon(), "workspace": p.GetWorkspaceId(),
		"updated": ts(p.GetUpdatedAt()), "url": pageURL(c, p.GetId())}
	if p.GetParentId() != "" {
		out["parent"] = pageURL(c, p.GetParentId())
	}
	if p.GetTrashedAt() != nil {
		out["trashed"] = true
	}
	if p.GetContentRev() > 0 {
		out["note"] = "an API write is not in the page's document yet; its editors' apps import it as they open it"
	}
	text, key := r.GetPlainText(), "text"
	if r.Markdown != nil {
		text, key = absolutize(r.GetMarkdown(), c.m.origin(c.outer)), "markdown"
	} else if text != "" {
		out["note"] = "plain text: the page was last saved before Markdown was kept (or by an older app)"
	}
	if !a.Full && utf8.RuneCountInString(text) > maxPageText {
		text, out["truncated"] = clipRunes(text, maxPageText), "the text is cut; full=true for all of it"
	}
	out[key] = text
	return compact(out), nil
}

// wikiSearch: pages by words (the app's search: titles and text).
func wikiSearch(ctx context.Context, c *api, a args) (any, error) {
	scope := strings.TrimSpace(a.Workspace)
	if scope == "" {
		scope = "all"
	}
	qs := url.Values{"q": {strings.TrimSpace(a.Q)}, "scope": {scope}, "types": {"wiki"}, "limit": {strconv.Itoa(clamp(a.Limit, 10, 20))}}
	var r v1.SearchResponse
	if err := c.call(ctx, http.MethodGet, "/api/search", qs, nil, &r); err != nil {
		return nil, err
	}
	var hits []map[string]any
	for _, s := range r.GetSections() {
		for _, h := range s.GetItems() {
			if w := h.GetWiki(); w != nil {
				hits = append(hits, compact(map[string]any{"id": w.GetPageId(), "title": h.GetTitle(), "icon": w.GetIcon(),
					"path": w.GetPath(), "snippet": snippet(h.GetSnippet()), "workspace": h.GetWorkspaceId(),
					"url": pageURL(c, w.GetPageId())}))
			}
		}
	}
	if len(hits) == 0 {
		return map[string]any{"found": 0}, nil
	}
	return map[string]any{"pages": hits}, nil
}

// wikiList: one level of a workspace's page tree (parent empty = the top), or its trash.
func wikiList(ctx context.Context, c *api, a args) (any, error) {
	if err := need("workspace", a.Workspace); err != nil {
		return nil, errors.New("wiki: give page, q (search) or workspace (a level of the tree)")
	}
	qs := url.Values{"limit": {strconv.Itoa(clamp(a.Limit, 50, 200))}}
	if p := strings.TrimSpace(deref(a.Parent)); p != "" {
		id, err := pageByRef(c, p)
		if err != nil {
			return nil, err
		}
		qs.Set("parent", id)
	}
	if a.Trashed {
		qs.Set("trashed", "1")
	}
	if a.Cursor != "" {
		qs.Set("cursor", a.Cursor)
	}
	var r v1.ListWikiPagesResponse
	if err := c.call(ctx, http.MethodGet, "/api/workspaces/"+seg(a.Workspace)+"/wiki/pages", qs, nil, &r); err != nil {
		return nil, err
	}
	pages := make([]map[string]any, 0, len(r.GetPages()))
	for _, p := range r.GetPages() {
		pages = append(pages, compact(map[string]any{"id": p.GetId(), "title": p.GetTitle(), "icon": p.GetIcon(),
			"has_children": p.GetHasChildren(), "updated": ts(p.GetUpdatedAt()), "url": pageURL(c, p.GetId())}))
	}
	out := map[string]any{"pages": pages}
	if r.GetNextCursor() != "" {
		out["next"] = r.GetNextCursor()
	}
	return compact(out), nil
}

func wikiPage(ctx context.Context, c *api, a args) (any, error) {
	action := a.Action
	if action == "" {
		action = "update"
	}
	switch action {
	case "create":
		return wikiCreatePage(ctx, c, a)
	case "update":
		return wikiUpdatePage(ctx, c, a)
	case "trash", "restore":
		id, err := pageByRef(c, a.Page)
		if err != nil {
			return nil, err
		}
		var r v1.WikiPageResponse
		if err := c.call(ctx, http.MethodPost, "/api/wiki/pages/"+seg(id)+"/"+action, nil, nil, &r); err != nil {
			return nil, err
		}
		p := r.GetPage()
		return compact(map[string]any{"id": p.GetId(), "title": p.GetTitle(), "trashed": p.GetTrashedAt() != nil,
			"url": pageURL(c, p.GetId())}), nil
	}
	return nil, errors.New("action must be create, update, trash or restore")
}

// wikiCreatePage: a new page, with its content as Markdown when given (empty else, like the app's
// «Новая страница»). The page goes last among its siblings; its owner is the caller.
func wikiCreatePage(ctx context.Context, c *api, a args) (any, error) {
	if err := need("workspace", a.Workspace); err != nil {
		return nil, err
	}
	req := &v1.CreateWikiPageRequest{Title: a.Title, Icon: a.Icon}
	if p := strings.TrimSpace(deref(a.Parent)); p != "" {
		id, err := pageByRef(c, p)
		if err != nil {
			return nil, err
		}
		req.ParentId = id
	}
	var r v1.WikiPageResponse
	if err := c.call(ctx, http.MethodPost, "/api/workspaces/"+seg(a.Workspace)+"/wiki/pages", nil, req, &r); err != nil {
		return nil, err
	}
	id := r.GetPage().GetId()
	out := compact(map[string]any{"id": id, "title": r.GetPage().GetTitle(), "workspace": r.GetPage().GetWorkspaceId(),
		"url": pageURL(c, id)})
	if strings.TrimSpace(a.Markdown) == "" {
		return out, nil
	}
	// The content is a second call: on its refusal the empty page is taken back, so a failed
	// create does not litter the tree (a rights refusal is the caller's own — the page stays).
	if _, err := wikiPutContent(ctx, c, id, a, v1.WikiContentMode_WIKI_CONTENT_MODE_REPLACE); err != nil {
		var ae *apiError
		if !errors.As(err, &ae) || (ae.status != http.StatusForbidden && ae.status != http.StatusNotFound) {
			_ = c.call(ctx, http.MethodPost, "/api/wiki/pages/"+seg(id)+"/trash", nil, nil, nil) // best effort
		}
		return nil, err
	}
	out["content"] = true
	return out, nil
}

// wikiUpdatePage: the title, icon and parent (one PATCH — the structure needs the owner or
// WIKI_MANAGE), then the content as Markdown (replace or append) — each part optional.
func wikiUpdatePage(ctx context.Context, c *api, a args) (any, error) {
	id, err := pageByRef(c, a.Page)
	if err != nil {
		return nil, err
	}
	req := &v1.UpdateWikiPageRequest{}
	structure := false
	if t := strings.TrimSpace(a.Title); t != "" {
		req.Title, structure = &t, true
	}
	if a.Icon != "" {
		icon := a.Icon
		req.Icon, structure = &icon, true
	}
	if a.Parent != nil {
		pid, err := pageByRef(c, deref(a.Parent))
		if err != nil {
			return nil, err
		}
		req.ParentId, structure = &pid, true
	}
	var page *v1.WikiPage
	if structure {
		var r v1.WikiPageResponse
		if err := c.call(ctx, http.MethodPatch, "/api/wiki/pages/"+seg(id), nil, req, &r); err != nil {
			return nil, err
		}
		page = r.GetPage()
	} else {
		var r v1.WikiPageResponse
		if err := c.call(ctx, http.MethodGet, "/api/wiki/pages/"+seg(id), nil, nil, &r); err != nil {
			return nil, err
		}
		page = r.GetPage()
	}
	out := map[string]any{"id": id, "title": page.GetTitle(), "icon": page.GetIcon(), "url": pageURL(c, id)}
	if page.GetParentId() != "" {
		out["parent"] = pageURL(c, page.GetParentId())
	}
	if strings.TrimSpace(a.Markdown) != "" {
		mode := v1.WikiContentMode_WIKI_CONTENT_MODE_REPLACE
		if strings.EqualFold(strings.TrimSpace(a.Mode), "append") {
			mode = v1.WikiContentMode_WIKI_CONTENT_MODE_APPEND
		}
		cr, err := wikiPutContent(ctx, c, id, a, mode)
		if err != nil {
			return nil, err
		}
		out["content"] = compact(map[string]any{"mode": enum(mode.String(), "WIKI_CONTENT_MODE_"), "bytes": len(cr.GetMarkdown())})
	}
	return compact(out), nil
}

// wikiPutContent writes the Markdown content (PUT /content) and answers what was stored.
func wikiPutContent(ctx context.Context, c *api, id string, a args, mode v1.WikiContentMode) (*v1.WikiPageContentResponse, error) {
	req := &v1.UpdateWikiPageContentRequest{Markdown: a.Markdown, Mode: mode}
	var r v1.WikiPageContentResponse
	if err := c.call(ctx, http.MethodPut, "/api/wiki/pages/"+seg(id)+"/content", nil, req, &r); err != nil {
		return nil, err
	}
	return &r, nil
}

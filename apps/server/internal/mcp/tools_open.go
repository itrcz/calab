package mcp

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/msglink"
)

// open_link (CBF-196): an agent reads a Calab link it met in a task, a comment or a page — a wiki
// page, a task, a message, a Disk file or folder — as the caller, through the same REST routes
// the app opens it with (the routes' own checks decide; nothing here widens them). The links of
// the deployment's own app origins only (Handler.Origins: PUBLIC_APP_URL and its aliases).

// openKinds is what open_link opens, for the error that lists them.
const openKinds = "a wiki page /wiki/<id>, a task /t/<KEY-N>, a message /m/<room id>/<message id>, a Disk file or folder /disk/<id>"

// calabLink is a parsed internal link.
type calabLink struct {
	kind string // "wiki", "task", "message", "disk"
	id   string // the page / item / room id (lower case) or the task key (upper case)
	msg  string // message: the message id
	// message: ?thread=<id> (ADR-0192 §3) — the path names the thread's root, thread its reply
	// (or the root itself: the whole thread)
	thread string
}

// path is the link's canonical path on any of the app origins.
func (l calabLink) path() string {
	switch l.kind {
	case "wiki":
		return "/wiki/" + l.id
	case "task":
		return "/t/" + l.id
	case "message":
		return msglink.Path(l.id, l.msg, "")
	case "disk":
		return "/disk/" + l.id
	}
	return ""
}

var taskKeyRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{1,5}-[0-9]{1,9}$`)

// hosts are the hosts (host[:port], lower case) of the app origins.
func (h *Handler) hosts() []string {
	var out []string
	for _, o := range h.Origins {
		if u, err := url.Parse(o); err == nil && u.Host != "" {
			out = append(out, strings.ToLower(u.Host))
		}
	}
	return out
}

// errUnsupported is the refusal of a link open_link does not open: a foreign host, an unknown
// path, a malformed id.
func errUnsupported(raw string, hosts []string) error {
	where := "this Calab"
	if len(hosts) > 0 {
		where += " (" + strings.Join(hosts, ", ") + ")"
	}
	return errors.New("unsupported link " + strconv.Quote(clipRunes(raw, 200)) + ": open_link opens links of " + where + " to " + openKinds)
}

// parseLink reads an internal link: http(s) on one of hosts (a missing scheme reads as https),
// or the app's calab:// deep link; any case, a trailing slash, a query and a fragment.
func parseLink(raw string, hosts []string) (calabLink, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimSuffix(strings.TrimPrefix(s, "<"), ">")
	if !strings.Contains(s, "://") {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.User != nil || u.Opaque != "" {
		return calabLink{}, errUnsupported(raw, hosts)
	}
	var segs []string
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		host := strings.ToLower(u.Host)
		ok := false
		for _, h := range hosts {
			if h == host {
				ok = true
			}
		}
		if !ok {
			return calabLink{}, errUnsupported(raw, hosts)
		}
		segs = strings.Split(strings.Trim(u.EscapedPath(), "/"), "/")
	case "calab", "calaba": // calab://wiki/<id>: the kind is the "host"
		segs = append([]string{strings.ToLower(u.Host)}, strings.Split(strings.Trim(u.EscapedPath(), "/"), "/")...)
	default:
		return calabLink{}, errUnsupported(raw, hosts)
	}
	id := func(s string) (string, bool) {
		v, err := uuid.Parse(s)
		return v.String(), err == nil && len(s) == 36
	}
	if len(segs) >= 2 {
		kind := strings.ToLower(segs[0])
		switch {
		case kind == "wiki" && len(segs) == 2:
			if v, ok := id(segs[1]); ok {
				return calabLink{kind: "wiki", id: v}, nil
			}
		case kind == "disk" && len(segs) == 2:
			if v, ok := id(segs[1]); ok {
				return calabLink{kind: "disk", id: v}, nil
			}
		case kind == "t" && len(segs) == 2:
			if taskKeyRe.MatchString(segs[1]) {
				return calabLink{kind: "task", id: strings.ToUpper(segs[1])}, nil
			}
		case kind == "m" && len(segs) == 3:
			room, ok1 := id(segs[1])
			msg, ok2 := id(segs[2])
			if ok1 && ok2 {
				l := calabLink{kind: "message", id: room, msg: msg}
				if t, ok := id(u.Query().Get("thread")); ok { // a malformed ?thread= reads as the root's link
					l.thread = t
				}
				return l, nil
			}
		}
	}
	return calabLink{}, errUnsupported(raw, hosts)
}

// errHidden is the one answer for a link the caller cannot open: missing, deleted, or not
// visible to them — the REST refusal (404, or 403 where a route tells them apart) is not passed
// on, so nothing about the object leaks.
func errHidden(u string) error {
	return errors.New("not found or no access: " + u)
}

// hidden maps a refusal of the object itself to errHidden; other errors (rate limits, a server
// error) pass through.
func hidden(err error, u string) error {
	if refused(err) {
		return errHidden(u)
	}
	return err
}

// refused: the API answered 404 or 403, or taskByRef found the key in no workspace.
func refused(err error) bool {
	var ae *apiError
	if errors.As(err, &ae) {
		return ae.status == http.StatusNotFound || ae.status == http.StatusForbidden
	}
	return err != nil && err.Error() == "task not found"
}

func openLink(ctx context.Context, c *api, a args) (any, error) {
	if err := need("url", a.URL); err != nil {
		return nil, err
	}
	hosts := c.m.hosts()
	l, err := parseLink(a.URL, hosts)
	if err != nil {
		return nil, err
	}
	origin := c.m.origin(c.outer)
	u := origin + l.path()
	var out any
	switch l.kind {
	case "wiki":
		out, err = openWiki(ctx, c, l, a, origin, hosts)
	case "task":
		out, err = openTask(ctx, c, l, a, u)
	case "message":
		out, err = openMessage(ctx, c, l, u)
	case "disk":
		out, err = openDisk(ctx, c, l, origin)
	}
	if err != nil {
		return nil, hidden(err, u)
	}
	return out, nil
}

// maxPageText caps the page text in an answer unless full=true (runes).
const maxPageText = 50_000

// maxListed caps the children and folder items listed (the rest: more=true).
const maxListed = 50

// maxLinks caps the links listed from a page.
const maxLinks = 100

func openWiki(ctx context.Context, c *api, l calabLink, a args, origin string, hosts []string) (any, error) {
	var r v1.WikiPageContentResponse
	if err := c.call(ctx, http.MethodGet, "/api/wiki/pages/"+seg(l.id)+"/content", nil, nil, &r); err != nil {
		return nil, err
	}
	p := r.GetPage()
	self := origin + l.path()
	out := map[string]any{"kind": "wiki_page", "url": self, "id": p.GetId(), "title": p.GetTitle(), "icon": p.GetIcon(),
		"workspace": p.GetWorkspaceId(), "updated": ts(p.GetUpdatedAt()), "trashed": p.GetTrashedAt() != nil}
	if p.GetParentId() != "" {
		out["parent"] = origin + "/wiki/" + p.GetParentId()
	}
	text, key := r.GetPlainText(), "text"
	if r.Markdown != nil {
		text, key = absolutize(r.GetMarkdown(), origin), "markdown"
	} else if text != "" {
		out["note"] = "plain text: the page was last saved before Markdown was kept (or by an older app); links and formatting come once it is edited"
	}
	out["links"] = pageLinks(text, hosts, origin, self)
	if !a.Full && utf8.RuneCountInString(text) > maxPageText {
		text, out["truncated"] = clipRunes(text, maxPageText), "the text is cut; full=true for all of it"
	}
	out[key] = text
	if p.GetHasChildren() && p.GetTrashedAt() == nil {
		qs := url.Values{"parent": {p.GetId()}, "limit": {strconv.Itoa(maxListed)}}
		var ch v1.ListWikiPagesResponse
		err := c.call(ctx, http.MethodGet, "/api/workspaces/"+seg(p.GetWorkspaceId())+"/wiki/pages", qs, nil, &ch)
		// The page was just read: a refusal of its children (a race with its access) lists none.
		if err != nil && !refused(err) {
			return nil, err
		}
		var kids []map[string]any
		for _, k := range ch.GetPages() {
			kids = append(kids, compact(map[string]any{"title": k.GetTitle(), "url": origin + "/wiki/" + k.GetId(), "has_children": k.GetHasChildren()}))
		}
		out["children"], out["more_children"] = kids, ch.GetNextCursor() != ""
	}
	return compact(out), nil
}

// barePageLink is the serializer's bare /wiki/<id> address (a link target or its text).
var barePageLink = regexp.MustCompile(`(^|[\s(\[<])(/wiki/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})`)

// absolutize makes the bare page addresses of stored Markdown full URLs on origin, so the model
// can pass them to open_link as they are.
func absolutize(md, origin string) string {
	if origin == "" {
		return md
	}
	return barePageLink.ReplaceAllString(md, "${1}"+origin+"${2}")
}

var urlRe = regexp.MustCompile("(?i)(?:https?|calaba?)://[^\\s<>()\\[\\]\"'`]+")

// pageLinks are the internal links of a page's text that open_link opens, as canonical URLs on
// origin, in order, without repeats and without the page itself.
func pageLinks(text string, hosts []string, origin, self string) []string {
	seen := map[string]bool{self: true}
	var out []string
	for _, m := range urlRe.FindAllString(text, -1) {
		l, err := parseLink(strings.TrimRight(m, ".,;:!?*_~"), hosts)
		if err != nil {
			continue
		}
		u := origin + l.path()
		if !seen[u] {
			seen[u] = true
			out = append(out, u)
			if len(out) == maxLinks {
				break
			}
		}
	}
	return out
}

func openTask(ctx context.Context, c *api, l calabLink, a args, u string) (any, error) {
	out, err := read(ctx, c, args{Task: l.id, Full: a.Full, Comments: a.Comments})
	if err != nil {
		return nil, err
	}
	if m, ok := out.(map[string]any); ok {
		if k, _ := m["key"].(string); k != "" { // a former key in the link (CBF-349): the address it has now
			u = strings.TrimSuffix(u, l.id) + k
		}
		m["kind"], m["url"] = "task", u
	}
	return out, nil
}

func openMessage(ctx context.Context, c *api, l calabLink, u string) (any, error) {
	var room v1.GetRoomResponse
	if err := c.call(ctx, http.MethodGet, "/api/rooms/"+seg(l.id), nil, nil, &room); err != nil {
		return nil, err
	}
	if l.thread != "" && c.m.threadsOn() {
		return openThreadLink(ctx, c, l, u+"?thread="+l.thread, room.GetRoom())
	}
	var m v1.Message
	if err := c.call(ctx, http.MethodGet, "/api/rooms/"+seg(l.id)+"/messages/"+seg(l.msg), nil, nil, &m); err != nil {
		return nil, err
	}
	r := room.GetRoom()
	return compact(map[string]any{"kind": "message", "url": u,
		"room":    compact(map[string]any{"id": r.GetId(), "name": r.GetName(), "type": enum(r.GetType().String(), "ROOM_TYPE_"), "workspace": r.GetWorkspaceId()}),
		"message": message(&m), "edited": ts(m.GetEditedAt())}), nil
}

// openThreadLink opens /m/<room>/<root>?thread=<reply> (ADR-0192 §3): the thread with its latest
// replies and, when the link names a reply, that reply — the room's read rights, as in the app.
// Threads off: the link opens its root, as an older app does.
func openThreadLink(ctx context.Context, c *api, l calabLink, u string, r *v1.Room) (any, error) {
	th, err := readThread(ctx, c, args{Room: l.id, Thread: l.msg})
	if err != nil {
		return nil, err
	}
	out, _ := th.(map[string]any)
	out["kind"], out["url"] = "thread", u
	out["room"] = compact(map[string]any{"id": r.GetId(), "name": r.GetName(), "type": enum(r.GetType().String(), "ROOM_TYPE_"), "workspace": r.GetWorkspaceId()})
	if l.thread == l.msg {
		return out, nil
	}
	var m v1.Message
	switch err := c.call(ctx, http.MethodGet, "/api/rooms/"+seg(l.id)+"/messages/"+seg(l.thread), nil, nil, &m); {
	case refused(err):
		out["note"] = "the linked reply is deleted or not here: the thread is shown"
	case err != nil:
		return nil, err
	case m.GetThreadRootId() == l.msg:
		out["message"] = message(&m)
	}
	return out, nil
}

func openDisk(ctx context.Context, c *api, l calabLink, origin string) (any, error) {
	var r v1.DiskItemResponse
	if err := c.call(ctx, http.MethodGet, "/api/disk/items/"+seg(l.id), nil, nil, &r); err != nil {
		return nil, err
	}
	it := r.GetItem()
	out := diskItem(it, origin)
	out["workspace"], out["owner"], out["created"] = it.GetWorkspaceId(), it.GetOwnerId(), ts(it.GetCreatedAt())
	out["trashed"] = it.GetTrashedAt() != nil
	if it.GetParentId() != "" {
		out["parent"] = origin + "/disk/" + it.GetParentId()
	}
	if it.GetKind() != v1.DiskItemKind_DISK_ITEM_KIND_FOLDER {
		out["note"] = "metadata only: open_link does not return file contents"
		return compact(out), nil
	}
	out["files"], out["folders"] = it.GetFolderFiles(), it.GetFolderFolders()
	if it.GetTrashedAt() != nil {
		return compact(out), nil
	}
	qs := url.Values{"parent": {it.GetId()}, "limit": {strconv.Itoa(maxListed)}}
	var ls v1.ListDiskItemsResponse
	if err := c.call(ctx, http.MethodGet, "/api/workspaces/"+seg(it.GetWorkspaceId())+"/disk/items", qs, nil, &ls); err != nil {
		return nil, err
	}
	var items []map[string]any
	for _, x := range ls.GetItems() {
		items = append(items, compact(diskItem(x, origin)))
	}
	out["items"], out["more_items"] = items, ls.GetNextCursor() != ""
	return compact(out), nil
}

// diskItem is the compact Disk item: kind, name, URL, and a file's type and size.
func diskItem(it *v1.DiskItem, origin string) map[string]any {
	m := map[string]any{"kind": "disk_folder", "name": it.GetName(), "url": origin + "/disk/" + it.GetId(), "updated": ts(it.GetUpdatedAt())}
	if it.GetKind() == v1.DiskItemKind_DISK_ITEM_KIND_FILE {
		f := it.GetFile()
		m["kind"], m["mime"], m["size"] = "disk_file", fileMime(f.GetMime(), it.GetName()), f.GetSize()
	}
	return m
}

// clipRunes shortens s to at most n characters.
func clipRunes(s string, n int) string {
	i := 0
	for k := range s {
		if i == n {
			return s[:k]
		}
		i++
	}
	return s
}

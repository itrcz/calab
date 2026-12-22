package disk

import (
	"archive/zip"
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/diskacl"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
)

// Disk archives — one zip, uncompressed (no CPU spent on media that is compressed already),
// streamed: «Скачать всё» of a folder link (ADR-0165, publicArchive) and «Скачать» of a folder or
// of several items by a member (CBF-343, createArchive → ticketArchive). Both walk with
// archiveEntries under a rights filter of their own — linkFilter (what a link shows) or
// memberFilter (what the caller may read: DISK_VIEW over the item's chain, the rule
// files.CanRead applies to one file) — and stream with streamArchive. The ceilings are checked
// before the first byte: an archive is never cut.

const (
	// ArchiveMaxBytes bounds an archive (the files' total size).
	ArchiveMaxBytes int64 = 2 << 30
	// ArchiveMaxItems bounds the items an archive walks (its roots and their subtrees, hidden
	// ones included).
	ArchiveMaxItems = 5000
	// ArchiveTicketTTL is how long a member's archive ticket waits for its download.
	ArchiveTicketTTL = time.Minute
)

// Reasons of a 413 FILE_TOO_LARGE archive (ApiError.reason).
const (
	ReasonArchiveBytes = "ARCHIVE_BYTES" // used / limit: the files' total size and ArchiveMaxBytes
	ReasonArchiveItems = "ARCHIVE_ITEMS" // limit: ArchiveMaxItems
)

var errArchiveTooLarge = httpx.Coded(http.StatusRequestEntityTooLarge, v1.ErrorCode_ERROR_CODE_FILE_TOO_LARGE, "the folder is too large to download at once")

func archiveTooMany(limit int) error {
	return errArchiveTooLarge.WithDetails(ReasonArchiveItems, 0, uint64(max(limit, 0))) //nolint:gosec // non-negative
}

func archiveTooBig(total, limit int64) error {
	return errArchiveTooLarge.WithDetails(ReasonArchiveBytes, uint64(max(total, 0)), uint64(max(limit, 0))) //nolint:gosec // non-negative
}

func (s *Service) archiveMax() (int64, int) {
	b, n := s.ArchiveMaxBytes, s.ArchiveMaxItems
	if b <= 0 {
		b = ArchiveMaxBytes
	}
	if n <= 0 {
		n = ArchiveMaxItems
	}
	return b, n
}

// archiveEntry is one item of an archive: its path in the archive and, for a file, the row.
type archiveEntry struct {
	path string
	file *sqlc.File
	at   time.Time
}

// archiveRoot is an item an archive starts from: path is its name at the archive's top level;
// "" = a folder whose contents are the top level (the folder itself is no entry).
type archiveRoot struct {
	item sqlc.DiskItem
	path string
}

// archiveFilter reports which of items (one walk below a root, parents before children) an
// archive leaves out together with everything under them.
type archiveFilter func(ctx context.Context, items []sqlc.DiskItem) (map[uuid.UUID]bool, error)

// linkFilter: the rule of a folder link (hiddenBelow — trash, «Только выбранные», deny VIEW).
func linkFilter(q *sqlc.Queries) archiveFilter {
	return func(ctx context.Context, items []sqlc.DiskItem) (map[uuid.UUID]bool, error) {
		return hiddenBelow(ctx, q, items)
	}
}

// memberFilter: the caller's own rights — an item in the trash or without DISK_VIEW for c
// (perm.ComputeDiskItem over its chain, as GET /api/files/{id} decides for one file) is left
// out. ch holds the chains of the roots; the walk's items are added to it (diskacl.AddTree).
func memberFilter(q *sqlc.Queries, c caller, ch *diskacl.Chains) archiveFilter {
	return func(ctx context.Context, items []sqlc.DiskItem) (map[uuid.UUID]bool, error) {
		if err := ch.AddTree(ctx, q, items); err != nil {
			return nil, err
		}
		return memberHidden(items, chainView(c, ch)), nil
	}
}

// chainView: c has DISK_VIEW on a loaded item of ch.
func chainView(c caller, ch *diskacl.Chains) func(uuid.UUID) bool {
	return func(id uuid.UUID) bool { return ch.Has(id) && ch.Bits(c.m, &id).Has(perm.DiskView) }
}

// memberHidden: the items in the trash or not readable (view).
func memberHidden(items []sqlc.DiskItem, view func(uuid.UUID) bool) map[uuid.UUID]bool {
	out := map[uuid.UUID]bool{}
	for _, it := range items {
		if it.TrashedAt != nil || !view(it.ID) {
			out[it.ID] = true
		}
	}
	return out
}

// archiveStore is what an archive walk reads (*sqlc.Queries).
type archiveStore interface {
	ListDiskSubtreeCapped(ctx context.Context, arg sqlc.ListDiskSubtreeCappedParams) ([]sqlc.ListDiskSubtreeCappedRow, error)
	ListDiskFiles(ctx context.Context, ids []uuid.UUID) ([]sqlc.File, error)
}

// archiveEntries is walkArchive over the database with the service's ceilings.
func (s *Service) archiveEntries(ctx context.Context, roots []archiveRoot, hide archiveFilter) ([]archiveEntry, int64, error) {
	maxBytes, maxItems := s.archiveMax()
	return walkArchive(ctx, s.db.Q, roots, hide, maxBytes, maxItems)
}

// walkArchive walks roots in order, each with its subtree (parents before children): folders
// as "path/", files with their rows; what hide reports is left out with its subtree. 413 above
// maxItems items (counted before filtering, so a refusal never depends on rights) or maxBytes,
// before anything is streamed.
func walkArchive(ctx context.Context, q archiveStore, roots []archiveRoot, hide archiveFilter, maxBytes int64, maxItems int) ([]archiveEntry, int64, error) {
	paths := map[uuid.UUID]string{}
	var out []archiveEntry
	var fileIDs []uuid.UUID
	add := func(it sqlc.DiskItem, p string) {
		if it.Kind == "folder" {
			paths[it.ID] = p + "/"
			out = append(out, archiveEntry{path: p + "/", at: it.UpdatedAt})
			return
		}
		if it.FileID != nil {
			fileIDs = append(fileIDs, *it.FileID)
			out = append(out, archiveEntry{path: p, file: &sqlc.File{ID: *it.FileID}, at: it.UpdatedAt})
		}
	}
	count := 0
	for _, root := range roots {
		if root.path == "" {
			paths[root.item.ID] = ""
		} else {
			if count++; count > maxItems {
				return nil, 0, archiveTooMany(maxItems)
			}
			add(root.item, root.path)
		}
		if root.item.Kind != "folder" {
			continue
		}
		// One row over the ceiling is enough to refuse; the walk stops there instead of reading
		// a huge subtree whole.
		lim := int32(min(maxItems-count, 1<<20)) + 1 //nolint:gosec // bounded by min
		rows, err := q.ListDiskSubtreeCapped(ctx, sqlc.ListDiskSubtreeCappedParams{ID: root.item.ID, Lim: lim})
		if err != nil {
			return nil, 0, err
		}
		if count += len(rows); count > maxItems {
			return nil, 0, archiveTooMany(maxItems)
		}
		// Parents before children (the capped query promises no order); then by id, stable names.
		slices.SortFunc(rows, func(a, b sqlc.ListDiskSubtreeCappedRow) int {
			if a.Depth != b.Depth {
				return cmp.Compare(a.Depth, b.Depth)
			}
			return bytes.Compare(a.DiskItem.ID[:], b.DiskItem.ID[:])
		})
		items := make([]sqlc.DiskItem, len(rows))
		for i, x := range rows {
			items[i] = x.DiskItem
		}
		hidden, err := hide(ctx, items)
		if err != nil {
			return nil, 0, err
		}
		for _, it := range items {
			parent, ok := paths[derefID(it.ParentID)]
			if !ok || hidden[it.ID] {
				continue
			}
			add(it, parent+it.Name) // names hold no slashes (cleanName) and are unique in a folder
		}
	}
	files := map[uuid.UUID]sqlc.File{}
	if len(fileIDs) > 0 {
		fs, err := q.ListDiskFiles(ctx, fileIDs)
		if err != nil {
			return nil, 0, err
		}
		for _, f := range fs {
			files[f.ID] = f
		}
	}
	var total int64
	kept := out[:0]
	for _, e := range out {
		if e.file != nil {
			f, ok := files[e.file.ID]
			if !ok {
				continue
			}
			e.file = &f
			total += f.Size
		}
		kept = append(kept, e)
	}
	if total > maxBytes {
		return nil, 0, archiveTooBig(total, maxBytes)
	}
	return kept, total, nil
}

// streamArchive writes entries as an attachment name, a zip without compression. The headers
// go out first: a file whose object is missing is left out, the rest still comes.
func (s *Service) streamArchive(ctx context.Context, w http.ResponseWriter, name string, entries []archiveEntry, total int64) {
	h := w.Header()
	h.Set("Content-Type", "application/zip")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	// At least 10 minutes, then 1 MiB/s for the rest (a slow link on a large folder).
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(10*time.Minute + time.Duration(total>>20)*time.Second))
	zw := zip.NewWriter(w)
	for _, e := range entries {
		hdr := &zip.FileHeader{Name: e.path, Method: zip.Store, Modified: e.at}
		if e.file == nil {
			if _, err := zw.CreateHeader(hdr); err != nil {
				return // the client went away; nothing to answer
			}
			continue
		}
		rc, _, err := s.files.Open(ctx, *e.file)
		if err != nil {
			slog.WarnContext(ctx, "disk: archive skips a file", "file", e.file.ID, "err", err)
			continue
		}
		fw, err := zw.CreateHeader(hdr)
		if err == nil {
			_, err = io.Copy(fw, rc)
		}
		_ = rc.Close()
		if err != nil {
			return
		}
	}
	_ = zw.Close()
}

// ---- a member's archive (CBF-343) ----

var (
	errNothingToArchive = httpx.NotFound("item")
	errNoTicket         = httpx.NotFound("archive")
	errNoTickets        = errors.New("disk: archive tickets are not configured")
)

// maxTicketLen bounds a ticket from the URL before it becomes a store key.
const maxTicketLen = 64

// ArchiveTickets keeps the tickets of member archives: Issue stores val under a fresh
// unguessable ticket for ttl, Redeem returns it and removes it (one use; nil, nil = unknown,
// expired or used).
type ArchiveTickets interface {
	Issue(ctx context.Context, val []byte, ttl time.Duration) (string, error)
	Redeem(ctx context.Context, ticket string) ([]byte, error)
}

// archiveTicket is what a ticket opens: the caller as authenticated when it was issued, the
// workspace and the requested items. Rights are not part of it: the download resolves them
// again.
type archiveTicket struct {
	User      uuid.UUID   `json:"u"`
	Session   uuid.UUID   `json:"s"`
	Bot       bool        `json:"b,omitempty"`
	ViaBot    uuid.UUID   `json:"v"`
	ForMember bool        `json:"f,omitempty"`
	Workspace uuid.UUID   `json:"w"`
	Items     []uuid.UUID `json:"i"`
}

func (t archiveTicket) identity() auth.Identity {
	return auth.Identity{UserID: t.User, SessionID: t.Session, IsBot: t.Bot, ViaBot: t.ViaBot, ForMember: t.ForMember}
}

// archiveIDs parses the requested ids: 1..limit (413 ARCHIVE_ITEMS above), repeats dropped.
func archiveIDs(raw []string, limit int) ([]uuid.UUID, error) {
	if len(raw) == 0 {
		return nil, httpx.Validation("itemIds", "at least one item")
	}
	if len(raw) > limit {
		return nil, archiveTooMany(limit)
	}
	out := make([]uuid.UUID, 0, len(raw))
	seen := make(map[uuid.UUID]bool, len(raw))
	for _, s := range raw {
		id, err := uuid.Parse(s)
		if err != nil {
			return nil, httpx.Validation("itemIds", "must be ids")
		}
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out, nil
}

// selection resolves the requested items of workspace ws for c now: the roots in request
// order — live items c sees (DISK_VIEW); an item inside another requested one comes with it —
// with their chains and the archive's file name. 404 when none is left. One folder alone: its
// contents are the archive's top level, as «Скачать всё» of a folder link.
func (s *Service) selection(ctx context.Context, c caller, ws uuid.UUID, ids []uuid.UUID) ([]archiveRoot, *diskacl.Chains, string, error) {
	ch, err := diskacl.Load(ctx, s.db.Q, ids)
	if err != nil {
		return nil, nil, "", err
	}
	picked := map[uuid.UUID]bool{}
	view := chainView(c, ch)
	hidden := func(it sqlc.DiskItem) bool { return it.TrashedAt != nil || !view(it.ID) }
	var items []sqlc.DiskItem
	for _, id := range ids {
		if !ch.Has(id) {
			continue
		}
		it := ch.Item(id)
		if it.WorkspaceID != ws || picked[id] || hidden(it) {
			continue
		}
		picked[id] = true
		items = append(items, it)
	}
	var roots []archiveRoot
	taken := map[string]bool{}
	for _, it := range items {
		if insidePicked(ch, it.ID, picked, hidden) {
			continue
		}
		roots = append(roots, archiveRoot{item: it, path: topName(taken, it)})
	}
	if len(roots) == 0 {
		return nil, nil, "", errNothingToArchive
	}
	name := archiveName(c, ch, roots)
	if len(roots) == 1 && roots[0].item.Kind == "folder" {
		roots[0].path = ""
	}
	return roots, ch, name, nil
}

// insidePicked: an ancestor of id is picked too and its walk reaches id — every folder between
// them is readable (hidden). An item shared below a closed folder stays a root of its own: the
// walk of the picked ancestor leaves the closed folder out with everything under it.
func insidePicked(ch *diskacl.Chains, id uuid.UUID, picked map[uuid.UUID]bool, hidden func(sqlc.DiskItem) bool) bool {
	path := ch.Path(id)
	for i := len(path) - 2; i >= 0; i-- {
		if picked[path[i].ID] {
			return true
		}
		if hidden(path[i]) {
			return false
		}
	}
	return false
}

// topName is the name of a root at the archive's top level: its own, or «name (2)» … when an
// earlier root has it already (case-insensitively: a file and a folder of one name would
// collide when unpacked as well). Names in one folder are unique already; roots from different
// folders may not be.
func topName(taken map[string]bool, it sqlc.DiskItem) string {
	name := it.Name
	for n := 2; taken[strings.ToLower(name)]; n++ {
		name = numberedName(it.Name, it.Kind, n)
	}
	taken[strings.ToLower(name)] = true
	return name
}

// archiveName is the archive's file name: a lone root's name, else the name of the folder all
// roots are in when c sees it, else "Disk".
func archiveName(c caller, ch *diskacl.Chains, roots []archiveRoot) string {
	if len(roots) == 1 {
		return roots[0].item.Name + ".zip"
	}
	parent := roots[0].item.ParentID
	for _, r := range roots[1:] {
		if !sameParent(r.item.ParentID, parent) {
			return "Disk.zip"
		}
	}
	if parent != nil && ch.Has(*parent) && ch.Bits(c.m, parent).Has(perm.DiskView) {
		return ch.Item(*parent).Name + ".zip"
	}
	return "Disk.zip"
}

// createArchive: POST /api/workspaces/{id}/disk/archive {itemIds} — DiskArchiveTicket. Every
// check (the items, the rights below them, the ceilings) runs here, before the client starts a
// download; the per-person limit is taken before the walk of the subtrees. The ticket is the
// GET's credential for ArchiveTicketTTL, one use.
func (s *Service) createArchive(w http.ResponseWriter, r *http.Request) error {
	ws, c, err := pathWorkspace(r)
	if err != nil {
		return err
	}
	if s.Tickets == nil || s.Policy == nil {
		return httpx.Unavailable(errNoTickets)
	}
	var req v1.CreateDiskArchiveRequest
	if err := httpx.DecodeStrict(w, r, &req); err != nil {
		return err
	}
	_, maxItems := s.archiveMax()
	ids, err := archiveIDs(req.GetItemIds(), maxItems)
	if err != nil {
		return err
	}
	ctx := r.Context()
	roots, ch, name, err := s.selection(ctx, c, ws, ids)
	if err != nil {
		return err
	}
	// Before the walk: it is the expensive part (a subtree query per requested folder), so a
	// refused archive spends the limit as well.
	if s.ArchiveLimit != nil {
		if err := s.ArchiveLimit.Take(ctx, c.uid.String()); err != nil {
			return err
		}
	}
	entries, total, err := s.archiveEntries(ctx, roots, memberFilter(s.db.Q, c, ch))
	if err != nil {
		return err
	}
	id := auth.MustFromContext(ctx)
	val, err := json.Marshal(archiveTicket{
		User: id.UserID, Session: id.SessionID, Bot: id.IsBot, ViaBot: id.ViaBot, ForMember: id.ForMember,
		Workspace: ws, Items: ids,
	})
	if err != nil {
		return err
	}
	tok, err := s.Tickets.Issue(ctx, val, ArchiveTicketTTL)
	if err != nil {
		return httpx.Unavailable(err)
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.Write(w, http.StatusOK, &v1.DiskArchiveTicket{
		Url: "/api/disk/archive/" + tok, Name: name,
		Size: uint64(max(total, 0)), Items: uint32(min(len(entries), 1<<31)), //nolint:gosec // non-negative, bounded
	})
	return nil
}

// ticketArchive: GET /api/disk/archive/{ticket} — streams the archive of a ticket, without the
// access token (a browser's or Electron's own download). The ticket dies on this request; the
// issuer's session goes through the identity policy again (Policy) and the items and their
// subtrees through the issuer's rights now: what they lost in the meantime is not in it.
func (s *Service) ticketArchive(w http.ResponseWriter, r *http.Request) error {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Robots-Tag", "noindex, nofollow")
	h.Set("Referrer-Policy", "no-referrer")
	if s.Tickets == nil || s.Policy == nil {
		return httpx.Unavailable(errNoTickets)
	}
	tok := r.PathValue("ticket")
	if tok == "" || len(tok) > maxTicketLen {
		return errNoTicket
	}
	// A "GET" pattern matches HEAD too: a probe must not spend the ticket of the download.
	if r.Method != http.MethodGet {
		return httpx.Coded(http.StatusMethodNotAllowed, v1.ErrorCode_ERROR_CODE_UNSPECIFIED, "GET only")
	}
	raw, err := s.Tickets.Redeem(r.Context(), tok)
	if err != nil {
		return httpx.Unavailable(err)
	}
	var t archiveTicket
	if raw == nil || json.Unmarshal(raw, &t) != nil || len(t.Items) == 0 {
		return errNoTicket
	}
	id := t.identity()
	ctx, err := s.Policy(perm.WithResolver(auth.WithIdentity(r.Context(), id), s.db.Q), id)
	if err != nil {
		return err
	}
	c, err := memberOf(ctx, t.Workspace, t.User)
	if errors.Is(err, errNotMember) {
		return errNoTicket
	}
	if err != nil {
		return err
	}
	roots, ch, name, err := s.selection(ctx, c, t.Workspace, t.Items)
	if err != nil {
		return err
	}
	entries, total, err := s.archiveEntries(ctx, roots, memberFilter(s.db.Q, c, ch))
	if err != nil {
		return err
	}
	s.streamArchive(ctx, w, name, entries, total)
	return nil
}

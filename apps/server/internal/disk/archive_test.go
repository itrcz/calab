package disk

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
)

// fakeTree is an archiveStore over items in memory.
type fakeTree struct {
	items []sqlc.DiskItem
	files map[uuid.UUID]sqlc.File
	calls int
}

func (f *fakeTree) folder(name string, parent *uuid.UUID) sqlc.DiskItem {
	it := sqlc.DiskItem{ID: uuid.New(), Name: name, Kind: "folder", ParentID: parent, UpdatedAt: time.Unix(1700000000, 0)}
	f.items = append(f.items, it)
	return it
}

func (f *fakeTree) file(name string, parent *uuid.UUID, size int64) sqlc.DiskItem {
	fid := uuid.New()
	it := sqlc.DiskItem{ID: uuid.New(), Name: name, Kind: "file", ParentID: parent, FileID: &fid, UpdatedAt: time.Unix(1700000000, 0)}
	f.items = append(f.items, it)
	if f.files == nil {
		f.files = map[uuid.UUID]sqlc.File{}
	}
	f.files[fid] = sqlc.File{ID: fid, Size: size}
	return it
}

func (f *fakeTree) ListDiskSubtreeCapped(_ context.Context, arg sqlc.ListDiskSubtreeCappedParams) ([]sqlc.ListDiskSubtreeCappedRow, error) {
	f.calls++
	var out []sqlc.ListDiskSubtreeCappedRow
	var walk func(parent uuid.UUID, depth int32)
	walk = func(parent uuid.UUID, depth int32) {
		for _, it := range f.items {
			if it.ParentID != nil && *it.ParentID == parent {
				out = append(out, sqlc.ListDiskSubtreeCappedRow{DiskItem: it, Depth: depth})
				walk(it.ID, depth+1)
			}
		}
	}
	walk(arg.ID, 1)
	// No promised order (the query's own contract): deepest first exercises the sort.
	slices.Reverse(out)
	if len(out) > int(arg.Lim) {
		out = out[:arg.Lim]
	}
	return out, nil
}

func (f *fakeTree) ListDiskFiles(_ context.Context, ids []uuid.UUID) ([]sqlc.File, error) {
	var out []sqlc.File
	for _, id := range ids {
		if x, ok := f.files[id]; ok {
			out = append(out, x)
		}
	}
	return out, nil
}

func hideIDs(ids ...uuid.UUID) archiveFilter {
	return func(_ context.Context, items []sqlc.DiskItem) (map[uuid.UUID]bool, error) {
		out := map[uuid.UUID]bool{}
		for _, it := range items {
			if slices.Contains(ids, it.ID) {
				out[it.ID] = true
			}
		}
		return out, nil
	}
}

func paths(es []archiveEntry) []string {
	out := make([]string, len(es))
	for i, e := range es {
		out[i] = e.path
	}
	slices.Sort(out)
	return out
}

func TestMemberHidden(t *testing.T) {
	now := time.Now()
	seen, closed, trashed := uuid.New(), uuid.New(), uuid.New()
	items := []sqlc.DiskItem{{ID: seen}, {ID: closed}, {ID: trashed, TrashedAt: &now}}
	view := func(id uuid.UUID) bool { return id != closed }
	got := memberHidden(items, view)
	if got[seen] || !got[closed] || !got[trashed] || len(got) != 2 {
		t.Fatalf("hidden %v", got)
	}
}

// A hidden folder takes its subtree with it; one folder alone is the top level.
func TestWalkArchiveFilter(t *testing.T) {
	f := &fakeTree{}
	root := f.folder("Root", nil)
	a := f.folder("A", &root.ID)
	f.file("x.txt", &root.ID, 3)
	f.file("y.txt", &a.ID, 4)
	secret := f.folder("Secret", &a.ID)
	f.file("s.txt", &secret.ID, 100)
	deep := f.folder("Deep", &secret.ID)
	f.file("d.txt", &deep.ID, 100)
	es, total, err := walkArchive(context.Background(), f, []archiveRoot{{item: root}}, hideIDs(secret.ID), 1<<20, 100)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"A/", "A/y.txt", "x.txt"}; !slices.Equal(paths(es), want) {
		t.Fatalf("paths %v, want %v", paths(es), want)
	}
	if total != 7 {
		t.Fatalf("total %d", total)
	}
	// Parents before children in the stream.
	at := func(p string) int { return slices.IndexFunc(es, func(e archiveEntry) bool { return e.path == p }) }
	if at("A/") > at("A/y.txt") {
		t.Fatalf("a child before its folder: %v", paths(es))
	}
}

// Several roots: each under its own name, a file root without a walk.
func TestWalkArchiveRoots(t *testing.T) {
	f := &fakeTree{}
	a := f.folder("A", nil)
	f.file("in.txt", &a.ID, 1)
	b := f.file("b.txt", nil, 2)
	es, total, err := walkArchive(context.Background(), f, []archiveRoot{{item: a, path: "A"}, {item: b, path: "b.txt"}}, hideIDs(), 1<<20, 100)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"A/", "A/in.txt", "b.txt"}; !slices.Equal(paths(es), want) || total != 3 {
		t.Fatalf("paths %v total %d", paths(es), total)
	}
	if f.calls != 1 {
		t.Fatalf("subtree reads %d, want 1 (a file has none)", f.calls)
	}
}

func apiErr(t *testing.T, err error) *httpx.Error {
	t.Helper()
	var e *httpx.Error
	if !errors.As(err, &e) {
		t.Fatalf("not an API error: %v", err)
	}
	return e
}

// The ceilings refuse before anything streams, with the reason the client shows; items are
// counted across roots and before filtering.
func TestWalkArchiveCaps(t *testing.T) {
	f := &fakeTree{}
	root := f.folder("Root", nil)
	hidden := f.folder("Hidden", &root.ID)
	f.file("a", &hidden.ID, 10)
	f.file("b", &root.ID, 10)
	ctx := context.Background()
	if _, _, err := walkArchive(ctx, f, []archiveRoot{{item: root}}, hideIDs(hidden.ID), 1<<20, 3); err != nil {
		t.Fatalf("3 items within 3: %v", err)
	}
	_, _, err := walkArchive(ctx, f, []archiveRoot{{item: root}}, hideIDs(hidden.ID), 1<<20, 2)
	if e := apiErr(t, err); e.Status != 413 || e.Reason != ReasonArchiveItems || e.Limit != 2 {
		t.Fatalf("items cap: %+v", e)
	}
	other := f.file("c", nil, 1)
	_, _, err = walkArchive(ctx, f, []archiveRoot{{item: root, path: "Root"}, {item: other, path: "c"}}, hideIDs(), 1<<20, 4)
	if e := apiErr(t, err); e.Reason != ReasonArchiveItems {
		t.Fatalf("items across roots (5 > 4): %+v", e)
	}
	_, _, err = walkArchive(ctx, f, []archiveRoot{{item: root}}, hideIDs(), 19, 100)
	if e := apiErr(t, err); e.Reason != ReasonArchiveBytes || e.Used != 20 || e.Limit != 19 {
		t.Fatalf("bytes cap: %+v", e)
	}
	// Hidden bytes do not count.
	if _, total, err := walkArchive(ctx, f, []archiveRoot{{item: root}}, hideIDs(hidden.ID), 10, 100); err != nil || total != 10 {
		t.Fatalf("hidden bytes counted: %d, %v", total, err)
	}
}

func TestArchiveIDs(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	if _, err := archiveIDs(nil, 10); apiErr(t, err).Status != 422 {
		t.Fatal("empty accepted")
	}
	if _, err := archiveIDs([]string{"x"}, 10); apiErr(t, err).Status != 422 {
		t.Fatal("bad id accepted")
	}
	if _, err := archiveIDs([]string{a.String(), b.String(), a.String()}, 2); apiErr(t, err).Reason != ReasonArchiveItems {
		t.Fatal("over the cap accepted")
	}
	got, err := archiveIDs([]string{a.String(), b.String(), a.String()}, 3)
	if err != nil || !slices.Equal(got, []uuid.UUID{a, b}) {
		t.Fatalf("ids %v, %v", got, err)
	}
}

func TestTopName(t *testing.T) {
	taken := map[string]bool{}
	var got []string
	for _, it := range []sqlc.DiskItem{{Name: "Report.pdf", Kind: "file"}, {Name: "report.PDF", Kind: "file"}, {Name: "Docs", Kind: "folder"}, {Name: "docs", Kind: "file"}} {
		got = append(got, topName(taken, it))
	}
	if want := []string{"Report.pdf", "report (2).PDF", "Docs", "docs (2)"}; !slices.Equal(got, want) {
		t.Fatalf("names %v, want %v", got, want)
	}
}

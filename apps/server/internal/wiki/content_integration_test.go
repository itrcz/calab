//go:build integration

package wiki

import (
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protojson"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// Content writes without Yjs (CBF-276): PUT /api/wiki/pages/{id}/content stores the Markdown and
// the text columns, bumps content_rev and journals the write; a snapshot post absorbs the flag;
// append needs the stored Markdown; the checks are the routes' own.
func TestWikiContentWrite(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	p := e.create(e.alice, "", "Doc")
	pid := p.GetId()

	// A first write: replace on an empty page.
	var out v1.WikiPageContentResponse
	e.must(200, e.alice, "PUT", page(pid)+"/content",
		&v1.UpdateWikiPageContentRequest{Markdown: "# Title\n\nFirst **body**.\n"}, &out)
	if out.GetMarkdown() != "# Title\n\nFirst **body**.\n" || out.GetPlainText() != "Title\n\nFirst body." {
		t.Fatalf("write: markdown %q text %q", out.GetMarkdown(), out.GetPlainText())
	}
	if out.GetPage().GetContentRev() != 1 {
		t.Fatalf("content_rev: %d", out.GetPage().GetContentRev())
	}
	// The stored columns (what a reader without Yjs gets).
	var got v1.WikiPageContentResponse
	e.must(200, e.bob, "GET", page(pid)+"/content", nil, &got)
	if got.GetMarkdown() != "# Title\n\nFirst **body**.\n" || got.GetPage().GetContentRev() != 1 {
		t.Fatalf("read back: %q rev %d", got.GetMarkdown(), got.GetPage().GetContentRev())
	}
	// The journal: a "content" entry by alice.
	var act v1.WikiActivityPage
	e.must(200, e.alice, "GET", page(pid)+"/activity", nil, &act)
	found := false
	for _, a := range act.GetActivities() {
		if a.GetKind() == v1.WikiActivityKind_WIKI_ACTIVITY_KIND_CONTENT {
			found = a.GetActorId() == e.alice.String() && a.GetAfter().GetFields()["mode"].GetStringValue() == "replace"
		}
	}
	if !found {
		t.Fatalf("no content entry: %v", act.GetActivities())
	}

	// Append: after the stored Markdown, one blank line between.
	e.must(200, e.alice, "PUT", page(pid)+"/content",
		&v1.UpdateWikiPageContentRequest{Markdown: "## Section\n", Mode: v1.WikiContentMode_WIKI_CONTENT_MODE_APPEND}, &out)
	if out.GetMarkdown() != "# Title\n\nFirst **body**.\n\n## Section\n" || out.GetPage().GetContentRev() != 2 {
		t.Fatalf("append: %q rev %d", out.GetMarkdown(), out.GetPage().GetContentRev())
	}

	// A viewer without WIKI_WRITE does not write; who cannot see the page gets the one 404.
	on := true
	e.must(200, e.alice, "PUT", page(pid)+"/permissions", &v1.UpdateWikiPermissionsRequest{Restricted: &on, Entries: []*v1.WikiPermissionEntry{
		{TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_USER, TargetId: e.bob.String(), Allow: uint64(perm.WikiView)},
	}}, nil)
	e.must(403, e.bob, "PUT", page(pid)+"/content", &v1.UpdateWikiPageContentRequest{Markdown: "no"}, nil)
	e.must(404, e.guest, "PUT", page(pid)+"/content", &v1.UpdateWikiPageContentRequest{Markdown: "no"}, nil)
	e.must(404, e.outsider, "PUT", page(pid)+"/content", &v1.UpdateWikiPageContentRequest{Markdown: "no"}, nil)
	// Markdown over the page's 256 KiB is refused whole, not clipped (400 here, 422 when the
	// JSON body itself is over the request limit).
	if w := e.call(e.alice, "PUT", page(pid)+"/content", &v1.UpdateWikiPageContentRequest{Markdown: strings.Repeat("a", MaxText+1)}, nil); w.Code != 400 && w.Code != 422 {
		t.Fatalf("oversized: %d", w.Code)
	}
	// The trash refuses writes.
	e.must(200, e.alice, "POST", page(pid)+"/trash", nil, nil)
	e.must(409, e.alice, "PUT", page(pid)+"/content", &v1.UpdateWikiPageContentRequest{Markdown: "no"}, nil)
	e.must(200, e.alice, "POST", page(pid)+"/restore", nil, nil)
}

// A snapshot post absorbs an API write: the Markdown and the flag become the document's own.
func TestWikiContentWriteAbsorbedBySnapshot(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	p := e.create(e.alice, "", "Doc")
	pid := p.GetId()

	// The page has document content first (a snapshot with its own Markdown).
	c := e.dial(e.alice, pid)
	if f := c.next(frameSnapshot); frameSeq(f) != 0 {
		t.Fatalf("snapshot %x", f)
	}
	c.send(post(0, snapshotMeta{PlainText: "old text", Markdown: mdOf("old *text*"), Title: "Doc", Preview: "old"}, []byte{1, 2, 3}))
	waitMarkdown(t, e, pid, "old *text*")
	// The API write lands on top of it: the overwritten text becomes a version with the writer.
	var out v1.WikiPageContentResponse
	e.must(200, e.bob, "PUT", page(pid)+"/content", &v1.UpdateWikiPageContentRequest{Markdown: "new text"}, &out)
	if out.GetPage().GetContentRev() != 1 {
		t.Fatalf("content_rev: %d", out.GetPage().GetContentRev())
	}
	var vs v1.WikiVersionsResponse
	e.must(200, e.bob, "GET", page(pid)+"/versions", nil, &vs)
	if len(vs.GetVersions()) != 2 || vs.GetVersions()[0].GetPlainText() != "old text" || len(vs.GetVersions()[0].GetAuthorIds()) != 1 || vs.GetVersions()[0].GetAuthorIds()[0] != e.bob.String() {
		t.Fatalf("versions: %v", vs.GetVersions())
	}
	// An editor's snapshot (the import, then the post) resets the flag and owns the Markdown.
	c2 := e.dial(e.alice, pid)
	for {
		f, code := c2.read()
		if f == nil {
			t.Fatalf("closed %d", code)
		}
		if f[0] == frameUpdate && frameSeq(f) > 0 {
			break // the API write's empty update (seq 1; the page's counter is 2 now)
		}
	}
	c2.send(post(1, snapshotMeta{PlainText: "new text", Markdown: mdOf("new text"), Title: "Doc", Preview: "new"}, []byte{4, 5}))
	waitRev(t, e, pid, 0) // the post is stored without an acknowledgement frame
	e.must(200, e.alice, "GET", page(pid)+"/content", nil, &out)
	if out.GetMarkdown() != "new text" || out.GetPage().GetContentRev() != 0 {
		t.Fatalf("after the snapshot: %q rev %d", out.GetMarkdown(), out.GetPage().GetContentRev())
	}
}

// Append without a stored Markdown (the last snapshot carried none) is a clear refusal, not a
// silent overwrite.
func TestWikiContentAppendNeedsMarkdown(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	p := e.create(e.alice, "", "Doc")
	pid := p.GetId()

	c := e.dial(e.alice, pid)
	if f := c.next(frameSnapshot); frameSeq(f) != 0 {
		t.Fatalf("snapshot %x", f)
	}
	c.send(post(0, snapshotMeta{PlainText: "old text", Title: "Doc", Preview: "old"}, []byte{1})) // no Markdown
	waitText(t, e, pid, "old text")
	if w := e.call(e.alice, "PUT", page(pid)+"/content", &v1.UpdateWikiPageContentRequest{Markdown: "more", Mode: v1.WikiContentMode_WIKI_CONTENT_MODE_APPEND}, nil); w.Code != 409 {
		t.Fatalf("append without markdown: %d %s", w.Code, w.Body.String())
	}
	// Replace still works and appends become possible after it.
	e.must(200, e.alice, "PUT", page(pid)+"/content", &v1.UpdateWikiPageContentRequest{Markdown: "new"}, nil)
	var out v1.WikiPageContentResponse
	e.must(200, e.alice, "PUT", page(pid)+"/content", &v1.UpdateWikiPageContentRequest{Markdown: "more", Mode: v1.WikiContentMode_WIKI_CONTENT_MODE_APPEND}, &out)
	if out.GetMarkdown() != "new\n\nmore" {
		t.Fatalf("append after replace: %q", out.GetMarkdown())
	}
}

// The Markdown a write stores is found by the page search (the text column feeds it) and the
// tree's preview carries the words, not the markers.
func TestWikiContentSearch(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	p := e.create(e.alice, "", "Doc")
	e.must(200, e.alice, "PUT", page(p.GetId())+"/content",
		&v1.UpdateWikiPageContentRequest{Markdown: "# Notes\n\nThe quokka `settlement` meets the quota"}, nil)

	var r v1.SearchResponse
	e.must(200, e.bob, "GET", "/api/search?scope=all&type=wiki&q=quokka", nil, &r)
	found := false
	for _, s := range r.GetSections() {
		if s.GetType() == v1.SearchType_SEARCH_TYPE_WIKI {
			for _, h := range s.GetItems() {
				found = found || h.GetWiki().GetPageId() == p.GetId()
			}
		}
	}
	if !found {
		t.Fatalf("search: %v", r.GetSections())
	}
	var out v1.ListWikiPagesResponse
	e.must(200, e.bob, "GET", "/api/workspaces/"+e.ws.String()+"/wiki/pages", nil, &out)
	if len(out.GetPages()) != 1 || out.GetPages()[0].GetPreview() != "Notes The quokka settlement meets the quota" {
		t.Fatalf("preview: %q", out.GetPages()[0].GetPreview())
	}
}

func mdOf(s string) *string { return &s }

// waitMarkdown polls the page's stored Markdown until it is want (a posted snapshot is stored
// without an acknowledgement frame).
func waitMarkdown(t *testing.T, e *env, pid, want string) {
	t.Helper()
	for i := 0; i < 100; i++ {
		var out v1.WikiPageContentResponse
		w := e.call(e.alice, "GET", page(pid)+"/content", nil, nil)
		if w.Code == 200 && protojson.Unmarshal(w.Body.Bytes(), &out) == nil && out.GetMarkdown() == want {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("markdown never became %q", want)
}

// waitText is waitMarkdown for the plain text (a post without Markdown clears it).
func waitText(t *testing.T, e *env, pid, want string) {
	t.Helper()
	for i := 0; i < 100; i++ {
		var out v1.WikiPageContentResponse
		w := e.call(e.alice, "GET", page(pid)+"/content", nil, nil)
		if w.Code == 200 && protojson.Unmarshal(w.Body.Bytes(), &out) == nil && out.GetPlainText() == want {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("text never became %q", want)
}

// waitRev waits for the page's content_rev (a posted snapshot resets it).
func waitRev(t *testing.T, e *env, pid string, want uint32) {
	t.Helper()
	for i := 0; i < 100; i++ {
		var out v1.WikiPageContentResponse
		w := e.call(e.alice, "GET", page(pid)+"/content", nil, nil)
		if w.Code == 200 && protojson.Unmarshal(w.Body.Bytes(), &out) == nil && out.GetPage().GetContentRev() == want {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("content_rev never became %d", want)
}

package office

import (
	"context"
	"encoding/json"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// wantViewer: a view shows tracked changes marked (customization.review.reviewDisplay = markup)
// and has no editor download of its own, which would export the document as displayed (CBF-341).
func wantViewer(t *testing.T, path string, cfg map[string]any, printCopy bool) {
	t.Helper()
	if dig(cfg, "editorConfig", "mode") != "view" {
		t.Fatalf("%s: mode %v", path, dig(cfg, "editorConfig", "mode"))
	}
	if dig(cfg, "editorConfig", "customization", "review", "reviewDisplay") != "markup" {
		t.Fatalf("%s: review %v", path, dig(cfg, "editorConfig", "customization"))
	}
	if _, ok := cfg["editorConfig"].(map[string]any)["customization"].(map[string]any)["reviewDisplay"]; ok {
		t.Fatalf("%s: the top-level reviewDisplay is ignored by Docs 10.0", path)
	}
	p := dig(cfg, "document", "permissions")
	if dig(cfg, "document", "permissions", "download") != false {
		t.Fatalf("%s: the editor's own download is on: %v", path, p)
	}
	if dig(cfg, "document", "permissions", "print") != printCopy || dig(cfg, "document", "permissions", "copy") != printCopy {
		t.Fatalf("%s: print/copy %v", path, p)
	}
}

// TestViewShowsRevisions covers every path a view configuration is signed on.
func TestViewShowsRevisions(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	// Disk, «Просмотр» only.
	it := h.store.add("Договор.docx", []byte("PK-docx"))
	_, resp, cfg := h.open(editor(h, view), it.ID, "")
	if resp.ViewReason != v1.OfficeViewReason_OFFICE_VIEW_REASON_NO_WRITE {
		t.Fatalf("reason %v", resp.ViewReason)
	}
	wantViewer(t, "disk no-write", cfg, true)

	// Disk, «Правка» on the phone.
	_, _, cfg = h.open(editor(h, edit), it.ID, "&phone=1")
	wantViewer(t, "disk phone", cfg, true)

	// Disk, a legacy format (viewed until converted) and a view-only one.
	for _, n := range []string{"old.doc", "scan.pdf"} {
		l := h.store.add(n, []byte("legacy"))
		_, _, cfg = h.open(editor(h, edit), l.ID, "")
		wantViewer(t, "disk "+n, cfg, true)
	}

	// Disk, trashed and in a workspace that takes no writes.
	for name, mut := range map[string]func(*Item){"trashed": func(i *Item) { i.Trashed = true }, "read-only": func(i *Item) { i.ReadOnly = true }} {
		x := h.store.add(name+".docx", []byte("PK-docx"))
		h.store.mu.Lock()
		y := h.store.items[x.ID]
		mut(&y)
		h.store.items[x.ID] = y
		h.store.mu.Unlock()
		_, resp, cfg = h.open(editor(h, edit), x.ID, "")
		if resp == nil || resp.Mode != v1.OfficeMode_OFFICE_MODE_VIEW {
			t.Fatalf("%s: not a view", name)
		}
		wantViewer(t, "disk "+name, cfg, true)
	}

	// A chat or task attachment.
	a := h.store.addAttachment("contract.docx", []byte("PK-docx"))
	u := editor(h, 0)
	h.store.readers[u] = true
	_, resp, cfg = h.openQ(u, "file="+a.ID.String())
	if resp == nil || resp.ViewReason != v1.OfficeViewReason_OFFICE_VIEW_REASON_ATTACHMENT {
		t.Fatal("attachment did not open")
	}
	wantViewer(t, "attachment", cfg, true)

	// A public link, plain and «Без скачивания» (ADR-0167: no print or copy either).
	for _, noDownload := range []bool{false, true} {
		pr, err := h.svc.PublicView(ctx, a.ID, "contract.docx", 7, false, false, noDownload, "ru")
		if err != nil {
			t.Fatal(err)
		}
		cfg = nil
		if err := json.Unmarshal([]byte(pr.GetConfigJson()), &cfg); err != nil {
			t.Fatal(err)
		}
		wantViewer(t, "public", cfg, !noDownload)
	}

	// Editing in place keeps the editor's download and its own display default.
	_, resp, cfg = h.open(editor(h, edit), it.ID, "")
	if resp.Mode != v1.OfficeMode_OFFICE_MODE_EDIT || dig(cfg, "document", "permissions", "download") != true ||
		dig(cfg, "document", "permissions", "print") != true {
		t.Fatalf("edit: %v", dig(cfg, "document", "permissions"))
	}
	if _, ok := dig(cfg, "editorConfig", "customization").(map[string]any)["review"]; ok {
		t.Fatal("edit: review display forced")
	}
}

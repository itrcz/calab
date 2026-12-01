package office

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/perm"
)

// The view reason is the server's (CBF-190): the first that applies, so the banner never guesses.
func TestModeReasons(t *testing.T) {
	const (
		none   = v1.OfficeViewReason_OFFICE_VIEW_REASON_UNSPECIFIED
		phone  = v1.OfficeViewReason_OFFICE_VIEW_REASON_PHONE
		pdf    = v1.OfficeViewReason_OFFICE_VIEW_REASON_VIEW_ONLY_FORMAT
		trash  = v1.OfficeViewReason_OFFICE_VIEW_REASON_TRASHED
		ro     = v1.OfficeViewReason_OFFICE_VIEW_REASON_READ_ONLY_WORKSPACE
		noW    = v1.OfficeViewReason_OFFICE_VIEW_REASON_NO_WRITE
		legacy = v1.OfficeViewReason_OFFICE_VIEW_REASON_LEGACY_FORMAT
		E, V   = v1.OfficeMode_OFFICE_MODE_EDIT, v1.OfficeMode_OFFICE_MODE_VIEW
	)
	for _, c := range []struct {
		name, file         string
		bits               perm.Bits
		trashed, ro, phone bool
		mode               v1.OfficeMode
		reason             v1.OfficeViewReason
	}{
		{"Правка", "a.docx", edit, false, false, false, E, none},
		{"Управление", "a.docx", edit | perm.DiskManage, false, false, false, E, none},
		{"Просмотр", "a.docx", view, false, false, false, V, noW},
		{"phone first", "a.docx", view, true, true, true, V, phone},
		{"trash before read-only", "a.xlsx", edit, true, true, false, V, trash},
		{"read-only before no write", "a.xlsx", view, false, true, false, V, ro},
		{"legacy, may write", "a.doc", edit, false, false, false, V, legacy},
		{"legacy, Просмотр", "a.xls", view, false, false, false, V, noW},
		{"legacy in the trash", "a.ppt", edit, true, false, false, V, trash},
		{"legacy on the phone", "a.ppt", edit, false, false, true, V, phone},
		{"pdf", "a.pdf", edit, false, false, false, V, pdf},
		{"no access", "a.docx", perm.DiskWrite, false, false, false, v1.OfficeMode_OFFICE_MODE_UNSPECIFIED, none},
	} {
		t.Run(c.name, func(t *testing.T) {
			f, _ := FormatOf(c.file)
			m, r := ModeOf(Item{Bits: c.bits, Trashed: c.trashed, ReadOnly: c.ro}, f, c.phone)
			if m != c.mode || r != c.reason {
				t.Fatalf("got %v %v, want %v %v", m, r, c.mode, c.reason)
			}
			if Mode(Item{Bits: c.bits, Trashed: c.trashed, ReadOnly: c.ro}, f, c.phone) != m {
				t.Fatal("Mode and ModeOf disagree")
			}
		})
	}

	// The configuration carries it.
	h := newHarness(t)
	doc := h.store.add("Договор.docx", []byte("v1"))
	old := h.store.add("Договор.doc", []byte("\xd0\xcf\x11\xe0"))
	for _, c := range []struct {
		uid    uuid.UUID
		item   Item
		q      string
		reason v1.OfficeViewReason
	}{
		{editor(h, edit), doc, "", none},
		{editor(h, view), doc, "", noW},
		{editor(h, edit), doc, "&phone=1", phone},
		{editor(h, edit), old, "", legacy},
		{editor(h, view), old, "", noW},
	} {
		if _, resp, _ := h.open(c.uid, c.item.ID, c.q); resp.GetViewReason() != c.reason {
			t.Fatalf("%s%s: %v, want %v", c.item.Name, c.q, resp.GetViewReason(), c.reason)
		}
	}
	a := h.store.addAttachment("chat.docx", []byte("x"))
	u := uuid.New()
	h.store.readers[u] = true
	if _, resp, _ := h.openQ(u, "file="+a.ID.String()); resp.GetViewReason() != v1.OfficeViewReason_OFFICE_VIEW_REASON_ATTACHMENT {
		t.Fatalf("attachment: %v", resp.GetViewReason())
	}
}

// «Редактировать» converts the legacy item in place (CBF-190): the same id, the new extension,
// the legacy file as a version, then the editor opens it in edit mode; only with DISK_WRITE on a
// live item in a writable workspace; a repeated click answers the converted item.
func TestUpgradeInPlace(t *testing.T) {
	h := newHarness(t)
	legacy := []byte("\xd0\xcf\x11\xe0legacy")
	it := h.store.add("Отпуска 2019.XLS", legacy)
	calls := 0
	h.saved["/conv/out.xlsx"] = xlsxOf(t, "converted")
	h.convert = func(req jwt.MapClaims) map[string]any {
		calls++
		if req["filetype"] != "xls" || req["outputtype"] != "xlsx" {
			t.Errorf("converter request %v", req)
		}
		return map[string]any{"endConvert": true, "percent": 100, "fileUrl": "https://docs.calab.test/conv/out.xlsx"}
	}
	post := func(id, uid uuid.UUID) (*httptest.ResponseRecorder, *v1.DiskItem) {
		r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/disk/items/"+id.String()+"/office/upgrade", nil)
		r = r.WithContext(auth.WithIdentity(r.Context(), auth.Identity{UserID: uid}))
		w := httptest.NewRecorder()
		h.mux.ServeHTTP(w, r)
		var resp v1.DiskItemResponse
		if w.Code == http.StatusOK {
			if err := protojson.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
		}
		return w, resp.GetItem()
	}
	viewer, outsider, u := editor(h, view), editor(h, 0), editor(h, edit)

	// A viewer never starts it, an outsider does not see the item: nothing converted.
	if w, _ := post(it.ID, viewer); w.Code != http.StatusForbidden {
		t.Fatalf("viewer: %d", w.Code)
	}
	if w, _ := post(it.ID, outsider); w.Code != http.StatusNotFound {
		t.Fatalf("outsider: %d", w.Code)
	}
	// Trashed, read-only workspace.
	h.store.mu.Lock()
	tr := h.store.items[it.ID]
	tr.Trashed = true
	h.store.items[it.ID] = tr
	h.store.mu.Unlock()
	if w, _ := post(it.ID, u); w.Code != http.StatusConflict {
		t.Fatalf("trashed: %d", w.Code)
	}
	h.store.mu.Lock()
	tr.Trashed, tr.ReadOnly = false, true
	h.store.items[it.ID] = tr
	h.store.mu.Unlock()
	if w, _ := post(it.ID, u); w.Code != http.StatusForbidden {
		t.Fatalf("read-only: %d", w.Code)
	}
	h.store.mu.Lock()
	tr.ReadOnly = false
	h.store.items[it.ID] = tr
	h.store.mu.Unlock()
	if calls != 0 {
		t.Fatalf("converted %d times before an allowed click", calls)
	}

	w, got := post(it.ID, u)
	if w.Code != http.StatusOK || got.GetId() != it.ID.String() || got.GetName() != "Отпуска 2019.xlsx" || calls != 1 {
		t.Fatalf("upgrade %d %s calls=%d", w.Code, w.Body, calls)
	}
	cur, _ := h.store.Item(context.Background(), it.ID)
	if cur.FileID == it.FileID || len(h.store.versions[it.ID]) != 1 || h.store.versions[it.ID][0] != it.FileID || string(h.store.files[it.FileID]) != string(legacy) {
		t.Fatal("the legacy file must stay as the previous version, untouched")
	}
	if _, resp, cfg := h.open(u, it.ID, ""); resp.Mode != v1.OfficeMode_OFFICE_MODE_EDIT || cfg["documentType"] != "cell" || dig(cfg, "document", "fileType") != "xlsx" {
		t.Fatalf("after the upgrade: %v", resp)
	}
	// A second click (or another member's) answers the converted item, converts nothing.
	if w, again := post(it.ID, editor(h, edit)); w.Code != http.StatusOK || again.GetName() != "Отпуска 2019.xlsx" || calls != 1 || len(h.store.versions[it.ID]) != 1 {
		t.Fatalf("again: %d calls=%d", w.Code, calls)
	}
	// Formats that are not converted.
	pdf := h.store.add("scan.pdf", []byte("%PDF"))
	if w, _ := post(pdf.ID, u); w.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("pdf: %d", w.Code)
	}
	// A conversion that fails leaves the item as it was.
	bad := h.store.add("Старый.doc", legacy)
	h.saved["/conv/out.xlsx"] = []byte("<html>")
	h.convert = func(jwt.MapClaims) map[string]any {
		return map[string]any{"endConvert": true, "fileUrl": "https://docs.calab.test/conv/out.xlsx"}
	}
	if w, _ := post(bad.ID, u); w.Code != http.StatusBadGateway {
		t.Fatalf("bad result: %d", w.Code)
	}
	if cur, _ := h.store.Item(context.Background(), bad.ID); cur.FileID != bad.FileID || cur.Name != bad.Name {
		t.Fatal("a failed conversion changed the item")
	}
}

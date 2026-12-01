//go:build integration

package office

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/blob"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/dbtest"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/disk"
	"github.com/calaba/calaba/server/internal/events"
	"github.com/calaba/calaba/server/internal/files"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/plans"
)

// upgradeEnv is a workspace on the real Disk with a fake Document Server whose converter answers
// with an OOXML of the requested type.
type upgradeEnv struct {
	t     *testing.T
	d     *db.DB
	fs    *files.Service
	dk    *disk.Service
	store *DiskStore
	mux   *http.ServeMux
	ws    uuid.UUID
	conv  int
	mu    sync.Mutex
}

func newUpgradeEnv(t *testing.T) *upgradeEnv {
	t.Helper()
	d := dbtest.Connect(t)
	bs, err := blob.NewFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	e := &upgradeEnv{t: t, d: d}
	e.fs = files.NewService(d, bs, events.Nop{}, 10<<20, 0)
	e.dk = disk.New(d, events.Nop{}, e.fs, nil)
	e.store = &DiskStore{DB: d, Files: e.fs, Disk: e.dk}
	out := map[string][]byte{"/conv/out.docx": zipOfParts(t, map[string]string{"[Content_Types].xml": "ct", "word/document.xml": "converted"})}
	ds := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/converter" {
			e.mu.Lock()
			e.conv++
			e.mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"endConvert": true, "percent": 100, "fileUrl": "https://docs.office.test/conv/out.docx"})
			return
		}
		_, _ = w.Write(out[r.URL.Path])
	}))
	t.Cleanup(ds.Close)
	svc := New(Config{Enabled: true, DocsURL: "https://docs.office.test", DocsInternalURL: ds.URL, APIURL: "http://api.office.test",
		Secret: dsSecret, URLKey: DeriveURLKey(apiSecret)}, e.store, &fakeSessions{m: map[uuid.UUID]Session{}})
	svc.ConvertPoll = time.Millisecond
	e.mux = http.NewServeMux()
	svc.Routes(e.mux, func(h http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			h.ServeHTTP(w, r.WithContext(perm.WithResolver(r.Context(), d.Q)))
		})
	})
	e.ws = uuid.New()
	e.user("Owner", "owner")
	return e
}

// user adds a member (the first call creates the workspace).
func (e *upgradeEnv) user(name, role string) uuid.UUID {
	e.t.Helper()
	ctx := context.Background()
	id := uuid.New()
	if _, err := e.d.Pool.Exec(ctx, `INSERT INTO users (id, email, display_name) VALUES ($1, $2, $3)`, id, name+"-"+id.String()[:8]+"@office.test", name); err != nil {
		e.t.Fatal(err)
	}
	if _, err := e.d.Pool.Exec(ctx, `INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, $2, 'Office', $3) ON CONFLICT (id) DO NOTHING`, e.ws, "up-"+e.ws.String()[:12], id); err != nil {
		e.t.Fatal(err)
	}
	if _, err := e.d.Q.AddMember(ctx, sqlc.AddMemberParams{WorkspaceID: e.ws, UserID: id, Role: role}); err != nil {
		e.t.Fatal(err)
	}
	return id
}

func (e *upgradeEnv) folder(name string, parent *uuid.UUID, owner uuid.UUID) uuid.UUID {
	e.t.Helper()
	it, err := e.d.Q.CreateDiskItem(context.Background(), sqlc.CreateDiskItemParams{WorkspaceID: e.ws, ParentID: parent, Kind: "folder", Name: name, OwnerID: &owner})
	if err != nil {
		e.t.Fatal(err)
	}
	return it.ID
}

func (e *upgradeEnv) file(name string, parent *uuid.UUID, owner uuid.UUID, body []byte) sqlc.DiskItem {
	e.t.Helper()
	ctx := context.Background()
	f, err := e.fs.StoreSystemFile(ctx, e.ws, owner, name, "application/msword", bytes.NewReader(body), int64(len(body)))
	if err != nil {
		e.t.Fatal(err)
	}
	it, err := e.d.Q.CreateDiskItem(ctx, sqlc.CreateDiskItemParams{WorkspaceID: e.ws, ParentID: parent, Kind: "file", Name: name, FileID: &f.ID, OwnerID: &owner})
	if err != nil {
		e.t.Fatal(err)
	}
	return it
}

func (e *upgradeEnv) grant(item uuid.UUID, user uuid.UUID, allow, deny perm.Bits) {
	e.t.Helper()
	if err := e.d.Q.InsertDiskPermission(context.Background(), sqlc.InsertDiskPermissionParams{ItemID: item, TargetType: "user", TargetID: user.String(), Allow: int64(allow), Deny: int64(deny)}); err != nil { //nolint:gosec // bit masks
		e.t.Fatal(err)
	}
}

func (e *upgradeEnv) req(method, path string, uid uuid.UUID) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), method, path, nil)
	return r.WithContext(perm.WithResolver(auth.WithIdentity(r.Context(), auth.Identity{UserID: uid}), e.d.Q))
}

func (e *upgradeEnv) upgrade(item, uid uuid.UUID) (int, *v1.DiskItem) {
	w := httptest.NewRecorder()
	e.mux.ServeHTTP(w, e.req(http.MethodPost, "/api/disk/items/"+item.String()+"/office/upgrade", uid))
	var resp v1.DiskItemResponse
	if w.Code == http.StatusOK {
		_ = protojson.Unmarshal(w.Body.Bytes(), &resp)
	}
	return w.Code, resp.GetItem()
}

func (e *upgradeEnv) open(item, uid uuid.UUID) (int, *v1.OfficeConfigResponse) {
	w := httptest.NewRecorder()
	e.mux.ServeHTTP(w, e.req(http.MethodGet, "/api/office/config?item="+item.String(), uid))
	var resp v1.OfficeConfigResponse
	if w.Code == http.StatusOK {
		_ = protojson.Unmarshal(w.Body.Bytes(), &resp)
	}
	return w.Code, &resp
}

func (e *upgradeEnv) versions(item uuid.UUID) []uuid.UUID {
	rows, err := e.d.Pool.Query(context.Background(), `SELECT file_id FROM disk_file_versions WHERE item_id = $1 ORDER BY id`, item)
	if err != nil {
		e.t.Fatal(err)
	}
	defer rows.Close()
	var out []uuid.UUID
	for rows.Next() {
		var id uuid.UUID
		_ = rows.Scan(&id)
		out = append(out, id)
	}
	return out
}

var legacyDoc = []byte("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1legacy word")

// «Редактировать» over the real Disk (CBF-190): the same item (id, folder, owner, link, access)
// gets the .docx name (« (2)» beside a live «Отчёт.docx») and the OOXML; the legacy file is its
// version in «История», byte for byte; then the editor opens it in edit mode. A viewer gets 403,
// a trashed item 409, nothing changes for them.
func TestUpgradeInPlaceOnDisk(t *testing.T) {
	ctx := context.Background()
	e := newUpgradeEnv(t)
	alice, bob := e.user("Alice", "member"), e.user("Bob", "member")
	dir := e.folder("Договоры", nil, alice)
	e.grant(dir, bob, perm.DiskView, perm.DiskWrite) // bob: «Просмотр» on the folder
	it := e.file("Отчёт.doc", &dir, alice, legacyDoc)
	sib := e.file("Отчёт.docx", &dir, alice, []byte("PK sibling"))
	if _, err := e.d.Q.UpsertDiskLink(ctx, sqlc.UpsertDiskLinkParams{ItemID: it.ID, Code: strings.Repeat("c", 11) + strings.ReplaceAll(it.ID.String(), "-", ""), CreatedBy: &alice}); err != nil {
		t.Fatal(err)
	}

	if _, resp := e.open(it.ID, bob); resp.Mode != v1.OfficeMode_OFFICE_MODE_VIEW || resp.ViewReason != v1.OfficeViewReason_OFFICE_VIEW_REASON_NO_WRITE {
		t.Fatalf("bob opens %v %v", resp.Mode, resp.ViewReason)
	}
	if _, resp := e.open(it.ID, alice); resp.ViewReason != v1.OfficeViewReason_OFFICE_VIEW_REASON_LEGACY_FORMAT {
		t.Fatalf("alice opens %v", resp.ViewReason)
	}
	if code, _ := e.upgrade(it.ID, bob); code != http.StatusForbidden || e.conv != 0 {
		t.Fatalf("bob: %d conv=%d", code, e.conv)
	}

	code, got := e.upgrade(it.ID, alice)
	if code != http.StatusOK || got.GetId() != it.ID.String() || got.GetName() != "Отчёт (2).docx" || got.GetParentId() != dir.String() {
		t.Fatalf("upgrade %d %v", code, got)
	}
	cur, err := e.d.Q.GetDiskItem(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	nf, _ := e.d.Q.GetFile(ctx, *cur.FileID)
	if *cur.FileID == *it.FileID || nf.Mime != mimeDocx || !strings.HasSuffix(nf.Name, ".docx") || cur.OwnerID == nil || *cur.OwnerID != alice {
		t.Fatalf("after: %+v %+v", cur, nf)
	}
	if v := e.versions(it.ID); len(v) != 1 || v[0] != *it.FileID {
		t.Fatalf("versions %v", v)
	}
	old, _ := e.d.Q.GetFile(ctx, *it.FileID)
	if old.Sha256 != sum(legacyDoc) || old.Name != "Отчёт.doc" {
		t.Fatalf("the legacy file changed: %+v", old)
	}
	var link uuid.UUID
	if err := e.d.Pool.QueryRow(ctx, `SELECT item_id FROM disk_links WHERE item_id = $1 AND revoked_at IS NULL`, it.ID).Scan(&link); err != nil {
		t.Fatalf("the link is gone: %v", err)
	}
	var journal string
	if err := e.d.Pool.QueryRow(ctx, `SELECT before->>'name' || '→' || (after->>'name') FROM disk_activity WHERE item_id = $1 AND kind = 'edit'`, it.ID).Scan(&journal); err != nil || journal != "Отчёт.doc→Отчёт (2).docx" {
		t.Fatalf("journal %q %v", journal, err)
	}
	if s, _ := e.d.Q.GetDiskItem(ctx, sib.ID); s.Name != "Отчёт.docx" || *s.FileID != *sib.FileID {
		t.Fatal("the sibling changed")
	}
	// Bob still views (the folder's «Просмотр» stands), Alice edits.
	if _, resp := e.open(it.ID, bob); resp.Mode != v1.OfficeMode_OFFICE_MODE_VIEW || resp.ViewReason != v1.OfficeViewReason_OFFICE_VIEW_REASON_NO_WRITE {
		t.Fatalf("bob after %v", resp.ViewReason)
	}
	if _, resp := e.open(it.ID, alice); resp.Mode != v1.OfficeMode_OFFICE_MODE_EDIT || resp.Format.GetExtension() != "docx" {
		t.Fatalf("alice after %v", resp)
	}
	// A second click answers the item as it is.
	if code, again := e.upgrade(it.ID, alice); code != http.StatusOK || again.GetName() != "Отчёт (2).docx" || e.conv != 1 || len(e.versions(it.ID)) != 1 {
		t.Fatalf("again %d conv=%d", code, e.conv)
	}

	// In the trash: 409, untouched.
	tr := e.file("Корзина.doc", &dir, alice, legacyDoc)
	if _, err := e.d.Pool.Exec(ctx, `UPDATE disk_items SET trashed_at = now(), trashed_root = true WHERE id = $1`, tr.ID); err != nil {
		t.Fatal(err)
	}
	if _, resp := e.open(tr.ID, alice); resp.ViewReason != v1.OfficeViewReason_OFFICE_VIEW_REASON_TRASHED {
		t.Fatalf("trashed opens %v", resp.ViewReason)
	}
	if code, _ := e.upgrade(tr.ID, alice); code != http.StatusConflict {
		t.Fatalf("trashed: %d", code)
	}
	// The Disk's own check under its locks: a viewer's request that got past the office check
	// (access lost meanwhile) is refused there and stores nothing.
	r := e.req(http.MethodPost, "/", bob)
	view := e.file("Чужой.doc", &dir, alice, legacyDoc)
	body := zipOfParts(t, map[string]string{"[Content_Types].xml": "ct", "word/document.xml": "x"})
	docx, _ := formatByExt("docx")
	if _, err := e.store.ConvertInPlace(r, view.ID, *view.FileID, "Чужой.docx", docx, body); err == nil {
		t.Fatal("a viewer converted in place")
	}
	if cur, _ := e.d.Q.GetDiskItem(ctx, view.ID); *cur.FileID != *view.FileID || cur.Name != "Чужой.doc" {
		t.Fatal("changed by a viewer")
	}
}

// Two members click «Редактировать» at once: one conversion lands, the other answers the
// converted item; one version, no orphan file rows.
func TestUpgradeInPlaceConcurrent(t *testing.T) {
	ctx := context.Background()
	e := newUpgradeEnv(t)
	alice, carol := e.user("Alice", "member"), e.user("Carol", "member")
	it := e.file("Смета.doc", nil, alice, legacyDoc)
	e.grant(it.ID, carol, perm.DiskView|perm.DiskWrite, 0)
	var filesBefore int
	_ = e.d.Pool.QueryRow(ctx, `SELECT count(*) FROM files WHERE workspace_id = $1`, e.ws).Scan(&filesBefore)

	docx, _ := formatByExt("docx")
	var wg sync.WaitGroup
	res := make([]*v1.DiskItem, 2)
	errs := make([]error, 2)
	for i, u := range []uuid.UUID{alice, carol} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			body := zipOfParts(t, map[string]string{"[Content_Types].xml": "ct", "word/document.xml": "by " + u.String()})
			res[i], errs[i] = e.store.ConvertInPlace(e.req(http.MethodPost, "/", u), it.ID, *it.FileID, "Смета.docx", docx, body)
		}()
	}
	wg.Wait()
	for i := range res {
		if errs[i] != nil || res[i].GetId() != it.ID.String() || res[i].GetName() != "Смета.docx" {
			t.Fatalf("click %d: %v %v", i, res[i], errs[i])
		}
	}
	if v := e.versions(it.ID); len(v) != 1 || v[0] != *it.FileID {
		t.Fatalf("versions %v", v)
	}
	var filesAfter int
	_ = e.d.Pool.QueryRow(ctx, `SELECT count(*) FROM files WHERE workspace_id = $1`, e.ws).Scan(&filesAfter)
	if filesAfter != filesBefore+1 {
		t.Fatalf("files %d → %d: the losing click must delete its file", filesBefore, filesAfter)
	}
	// Over HTTP too: both answer 200 with the same item.
	two := e.file("Акт.doc", nil, alice, legacyDoc)
	e.grant(two.ID, carol, perm.DiskView|perm.DiskWrite, 0)
	codes := make([]int, 2)
	names := make([]string, 2)
	for i, u := range []uuid.UUID{alice, carol} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c, item := e.upgrade(two.ID, u)
			codes[i], names[i] = c, item.GetName()
		}()
	}
	wg.Wait()
	if codes[0] != http.StatusOK || codes[1] != http.StatusOK || names[0] != "Акт.docx" || names[1] != "Акт.docx" || len(e.versions(two.ID)) != 1 {
		t.Fatalf("http: %v %v versions=%d", codes, names, len(e.versions(two.ID)))
	}
}

// CBF-190 part 3: a member with «Управление» on a folder and «Правка» on the file in it opens the
// .docx in edit mode, and the office bits are the Disk listing's (one rule, perm.ComputeDiskItemIn
// over the same chain). A failed plan lookup is an error, never a silent view (it was: ReadOnly on
// any error, so editors opened read-only and the sweep dropped them); the restricted mode itself is
// READ_ONLY_WORKSPACE.
func TestModeWithFolderManageAndFileEdit(t *testing.T) {
	ctx := context.Background()
	e := newUpgradeEnv(t)
	alice, dana := e.user("Alice", "member"), e.user("Dana", "member")
	// «Только выбранные»: whatever the roles give stops at the folder, the rows decide.
	dir := e.folder("Отдел", nil, alice)
	if _, err := e.d.Pool.Exec(ctx, `UPDATE disk_items SET restricted = true WHERE id = $1`, dir); err != nil {
		t.Fatal(err)
	}
	e.grant(dir, dana, perm.DiskView|perm.DiskWrite|perm.DiskManage, 0) // «Управление»
	body := zipOfParts(t, map[string]string{"[Content_Types].xml": "ct", "word/document.xml": "v1"})
	f, err := e.fs.StoreSystemFile(ctx, e.ws, alice, "Смета.docx", mimeDocx, bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	it, err := e.d.Q.CreateDiskItem(ctx, sqlc.CreateDiskItemParams{WorkspaceID: e.ws, ParentID: &dir, Kind: "file", Name: "Смета.docx", FileID: &f.ID, OwnerID: &alice})
	if err != nil {
		t.Fatal(err)
	}
	e.grant(it.ID, dana, perm.DiskView|perm.DiskWrite, perm.DiskManage) // «Правка»

	_, resp := e.open(it.ID, dana)
	if resp.Mode != v1.OfficeMode_OFFICE_MODE_EDIT || resp.ViewReason != v1.OfficeViewReason_OFFICE_VIEW_REASON_UNSPECIFIED {
		t.Fatalf("dana opens %v %v", resp.Mode, resp.ViewReason)
	}
	listed, err := e.dk.ItemFor(e.req(http.MethodGet, "/", dana), it.ID)
	if err != nil {
		t.Fatal(err)
	}
	office, err := e.store.ItemFor(perm.WithResolver(ctx, e.d.Q), dana, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	if listed.GetMyBits() != uint64(office.Bits&perm.Disk) || !office.Bits.Has(perm.DiskWrite) {
		t.Fatalf("listing bits %b, office bits %b", listed.GetMyBits(), uint64(office.Bits))
	}

	// The plan lookup.
	e.store.PlanActive = func(context.Context, uuid.UUID, string) error { return errors.New("billing lookup failed") }
	if code, _ := e.open(it.ID, dana); code != http.StatusInternalServerError {
		t.Fatalf("a failed plan lookup: %d, want 500 (never a silent view)", code)
	}
	e.store.PlanActive = func(_ context.Context, _ uuid.UUID, a string) error { return plans.PlanInactiveError(a) }
	if _, resp := e.open(it.ID, dana); resp.Mode != v1.OfficeMode_OFFICE_MODE_VIEW || resp.ViewReason != v1.OfficeViewReason_OFFICE_VIEW_REASON_READ_ONLY_WORKSPACE {
		t.Fatalf("restricted mode: %v %v", resp.Mode, resp.ViewReason)
	}
}

// cancelOnPublish cancels the request when the Disk publishes its event: the moment right after
// the commit of ConvertInPlace, before the item is read back for the answer.
type cancelOnPublish struct {
	events.Nop
	cancel context.CancelFunc
}

func (c cancelOnPublish) WorkspaceEvents(context.Context, uuid.UUID, []*v1.DispatchEvent) { c.cancel() }

// A request cancelled right after the commit (the tab closed while the conversion ran) answers an
// error, but the conversion landed: the new file is the item's current one and stays. Deleting it
// as «not stored» would delete the item itself (disk_items.file_id ON DELETE CASCADE).
func TestUpgradeInPlaceCancelledAfterCommit(t *testing.T) {
	e := newUpgradeEnv(t)
	alice := e.user("Alice", "member")
	it := e.file("Письмо.doc", nil, alice, legacyDoc)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	store := &DiskStore{DB: e.d, Files: e.fs, Disk: disk.New(e.d, cancelOnPublish{cancel: cancel}, e.fs, nil)}
	docx, _ := formatByExt("docx")
	body := zipOfParts(t, map[string]string{"[Content_Types].xml": "ct", "word/document.xml": "x"})
	if _, err := store.ConvertInPlace(e.req(http.MethodPost, "/", alice).WithContext(perm.WithResolver(auth.WithIdentity(ctx, auth.Identity{UserID: alice}), e.d.Q)), it.ID, *it.FileID, "Письмо.docx", docx, body); !errors.Is(err, context.Canceled) {
		t.Fatalf("want the cancellation, got %v", err)
	}
	cur, err := e.d.Q.GetDiskItem(context.Background(), it.ID)
	if err != nil {
		t.Fatalf("the item is gone: %v", err)
	}
	if cur.Name != "Письмо.docx" || *cur.FileID == *it.FileID {
		t.Fatalf("not converted: %+v", cur)
	}
	if _, err := e.d.Q.GetFile(context.Background(), *cur.FileID); err != nil {
		t.Fatalf("the current file is gone: %v", err)
	}
	if v := e.versions(it.ID); len(v) != 1 || v[0] != *it.FileID {
		t.Fatalf("versions %v", v)
	}
}

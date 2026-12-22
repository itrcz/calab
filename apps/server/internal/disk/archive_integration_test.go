//go:build integration

package disk

import (
	"archive/zip"
	"bytes"
	"context"
	"io"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
)

// memTickets is ArchiveTickets in memory (one use, like ValkeyTickets).
type memTickets struct {
	mu sync.Mutex
	m  map[string][]byte
	n  int
}

func (t *memTickets) Issue(_ context.Context, val []byte, _ time.Duration) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.n++
	tok := "t" + strconv.Itoa(t.n)
	t.m[tok] = val
	return tok, nil
}

func (t *memTickets) Redeem(_ context.Context, tok string) ([]byte, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	v := t.m[tok]
	delete(t.m, tok)
	return v, nil
}

func (t *memTickets) live() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.m)
}

// ticket issues an archive ticket for user; want is the POST's status, body its answer.
func (e *env) ticket(user uuid.UUID, want int, ids ...string) (*v1.DiskArchiveTicket, string) {
	e.t.Helper()
	w := e.call(user, "POST", "/api/workspaces/"+e.ws.String()+"/disk/archive", &v1.CreateDiskArchiveRequest{ItemIds: ids}, nil)
	if w.Code != want {
		e.t.Fatalf("archive %v: %d %s, want %d", ids, w.Code, w.Body.String(), want)
	}
	if want != http.StatusOK {
		return nil, w.Body.String()
	}
	var out v1.DiskArchiveTicket
	if err := protojson.Unmarshal(w.Body.Bytes(), &out); err != nil {
		e.t.Fatal(err)
	}
	return &out, ""
}

// unzip downloads a ticket anonymously (the browser / Electron download): the entries with
// their sizes.
func (e *env) unzip(t *v1.DiskArchiveTicket) map[string]int {
	e.t.Helper()
	w := e.call(uuid.Nil, "GET", t.GetUrl(), nil, nil)
	if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "application/zip" || !strings.Contains(w.Header().Get("Content-Disposition"), ".zip") {
		e.t.Fatalf("GET %s: %d %v %s", t.GetUrl(), w.Code, w.Header(), w.Body.String())
	}
	zr, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if err != nil {
		e.t.Fatal(err)
	}
	out := map[string]int{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			e.t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		_ = rc.Close()
		out[f.Name] = len(b)
	}
	return out
}

func sameEntries(t *testing.T, got, want map[string]int) {
	t.Helper()
	if !maps.Equal(got, want) {
		k := slices.Sorted(maps.Keys(got))
		t.Fatalf("archive %v (%v), want %v", got, k, want)
	}
}

// TestDiskMemberArchive (CBF-343): a member's archive holds exactly what they may read —
// nothing closed to them below the folder, nothing in the trash —, the ceilings refuse before
// any ticket or byte, and the ticket serves one download under the issuer's rights of the
// moment.
func TestDiskMemberArchive(t *testing.T) {
	e := newEnv(t)
	tickets := &memTickets{m: map[string][]byte{}}
	var policed []uuid.UUID
	var refuse bool
	e.svc.Tickets = tickets
	var dead bool // the issuer's credential died after the ticket (auth.Service.CheckMachine)
	e.svc.Policy = func(ctx context.Context, id auth.Identity) (context.Context, error) {
		policed = append(policed, id.SessionID)
		if dead {
			return nil, httpx.Unauthenticated("session revoked")
		}
		return perm.WithAccessGuard(ctx, func(context.Context, uuid.UUID, uuid.UUID) error {
			if refuse {
				return httpx.Forbidden("policy")
			}
			return nil
		}), nil
	}
	root := e.folder(e.alice, "", "Project")
	a := e.upload(e.alice, root.GetId(), "a.txt", 10)
	open := e.folder(e.alice, root.GetId(), "Open")
	e.upload(e.alice, open.GetId(), "b.txt", 20)
	closed := e.folder(e.alice, root.GetId(), "Closed")
	e.upload(e.alice, closed.GetId(), "secret.txt", 5)
	inner := e.folder(e.alice, closed.GetId(), "Inner")
	e.upload(e.alice, inner.GetId(), "deep.txt", 7)
	e.must(200, e.alice, "PUT", item(closed.GetId())+"/permissions", &v1.UpdateDiskPermissionsRequest{Restricted: proto.Bool(true)}, nil)
	denied := e.upload(e.alice, root.GetId(), "denied.txt", 3)
	e.must(200, e.alice, "PUT", item(denied.GetId())+"/permissions", &v1.UpdateDiskPermissionsRequest{Entries: []*v1.DiskPermissionEntry{{
		TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_USER, TargetId: e.bob.String(), Deny: uint64(perm.DiskView),
	}}}, nil)
	gone := e.upload(e.alice, root.GetId(), "gone.txt", 6)
	e.must(200, e.alice, "POST", item(gone.GetId())+"/trash", nil, nil)

	// Bob: no restricted folder (nor what is under it), no denied file, no trash.
	tk, _ := e.ticket(e.bob, http.StatusOK, root.GetId())
	if tk.GetName() != "Project.zip" || tk.GetSize() != 30 || tk.GetItems() != 3 || !strings.HasPrefix(tk.GetUrl(), "/api/disk/archive/") {
		t.Fatalf("ticket %v", tk)
	}
	sameEntries(t, e.unzip(tk), map[string]int{"a.txt": 10, "Open/": 0, "Open/b.txt": 20})
	if len(policed) != 1 {
		t.Fatalf("the download did not go through the issuer's policy: %v", policed)
	}
	// One use.
	if w := e.call(uuid.Nil, "GET", tk.GetUrl(), nil, nil); w.Code != http.StatusNotFound {
		t.Fatalf("second download %d", w.Code)
	}
	e.must(http.StatusNotFound, uuid.Nil, "GET", "/api/disk/archive/unknown", nil, nil)
	// Alice sees everything but the trash.
	tk, _ = e.ticket(e.alice, http.StatusOK, root.GetId())
	sameEntries(t, e.unzip(tk), map[string]int{
		"a.txt": 10, "Open/": 0, "Open/b.txt": 20, "Closed/": 0, "Closed/secret.txt": 5,
		"Closed/Inner/": 0, "Closed/Inner/deep.txt": 7, "denied.txt": 3,
	})
	// Several items: each at the top level by its name, the folder's name for the archive; an
	// item inside another requested one comes once.
	tk, _ = e.ticket(e.bob, http.StatusOK, a.GetId(), open.GetId(), open.GetId())
	if tk.GetName() != "Project.zip" {
		t.Fatalf("name %q", tk.GetName())
	}
	sameEntries(t, e.unzip(tk), map[string]int{"a.txt": 10, "Open/": 0, "Open/b.txt": 20})
	tk, _ = e.ticket(e.alice, http.StatusOK, root.GetId(), a.GetId())
	if tk.GetName() != "Project.zip" || tk.GetItems() != 8 {
		t.Fatalf("nested pick %v", tk)
	}
	// Nothing readable: closed, denied, in the trash, another workspace's id, an outsider.
	e.ticket(e.bob, http.StatusNotFound, closed.GetId(), denied.GetId())
	e.ticket(e.bob, http.StatusNotFound, gone.GetId())
	e.ticket(e.bob, http.StatusNotFound, uuid.NewString())
	e.ticket(e.outsider, http.StatusNotFound, root.GetId())
	e.ticket(e.bob, 422)
	// Rights lost after the ticket: the download leaves the folder out.
	tk, _ = e.ticket(e.bob, http.StatusOK, root.GetId())
	e.must(200, e.alice, "PUT", item(open.GetId())+"/permissions", &v1.UpdateDiskPermissionsRequest{Restricted: proto.Bool(true)}, nil)
	sameEntries(t, e.unzip(tk), map[string]int{"a.txt": 10})
	e.must(200, e.alice, "PUT", item(open.GetId())+"/permissions", &v1.UpdateDiskPermissionsRequest{Restricted: proto.Bool(false)}, nil)
	// The issuer's policy refuses on the download: no archive.
	tk, _ = e.ticket(e.bob, http.StatusOK, root.GetId())
	refuse = true
	if w := e.call(uuid.Nil, "GET", tk.GetUrl(), nil, nil); w.Code != http.StatusForbidden || w.Header().Get("Content-Type") == "application/zip" {
		t.Fatalf("policy refusal: %d %v", w.Code, w.Header())
	}
	refuse = false
	// The issuer's credential is gone (a bot's revoked token): no archive, and the ticket is spent.
	tk, _ = e.ticket(e.bob, http.StatusOK, root.GetId())
	dead = true
	if w := e.call(uuid.Nil, "GET", tk.GetUrl(), nil, nil); w.Code != http.StatusUnauthorized || w.Header().Get("Content-Type") == "application/zip" {
		t.Fatalf("dead credential: %d %v", w.Code, w.Header())
	}
	dead = false
	e.must(http.StatusNotFound, uuid.Nil, "GET", tk.GetUrl(), nil, nil)
	// A HEAD probe neither gets the archive nor spends the ticket.
	tk, _ = e.ticket(e.bob, http.StatusOK, root.GetId())
	if w := e.call(uuid.Nil, "HEAD", tk.GetUrl(), nil, nil); w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("HEAD %d", w.Code)
	}
	sameEntries(t, e.unzip(tk), map[string]int{"a.txt": 10, "Open/": 0, "Open/b.txt": 20})
	// Every entry of an archive is one the issuer could download alone: nothing in bob's archive
	// names what alice's has and bob's listing does not.
	for name := range e.unzip(func() *v1.DiskArchiveTicket {
		x, _ := e.ticket(e.bob, http.StatusOK, root.GetId(), closed.GetId(), inner.GetId(), denied.GetId(), gone.GetId())
		return x
	}()) {
		if strings.Contains(name, "Closed") || strings.Contains(name, "secret") || strings.Contains(name, "deep") || strings.Contains(name, "denied") || strings.Contains(name, "gone") {
			t.Fatalf("bob's archive holds %q", name)
		}
	}

	// Ceilings: a clear 413 with the reason, before a ticket is issued. Bob's 30 bytes over 29;
	// alice's walk counts 9 items over 8 (hidden ones count for everyone alike).
	before := tickets.live()
	e.svc.ArchiveMaxBytes = 29
	apiErr := func(body string) *v1.ApiError {
		var out v1.ApiError
		if err := protojson.Unmarshal([]byte(body), &out); err != nil {
			t.Fatalf("decode %v: %s", err, body)
		}
		return &out
	}
	_, body := e.ticket(e.bob, http.StatusRequestEntityTooLarge, root.GetId())
	if a := apiErr(body); a.GetCode() != v1.ErrorCode_ERROR_CODE_FILE_TOO_LARGE || a.GetReason() != ReasonArchiveBytes || a.GetUsed() != 30 || a.GetLimit() != 29 {
		t.Fatalf("bytes ceiling: %s", body)
	}
	e.ticket(e.bob, http.StatusOK, open.GetId()) // 20 bytes fit
	e.svc.ArchiveMaxBytes, e.svc.ArchiveMaxItems = 0, 8
	_, body = e.ticket(e.alice, http.StatusRequestEntityTooLarge, root.GetId())
	if a := apiErr(body); a.GetReason() != ReasonArchiveItems || a.GetLimit() != 8 {
		t.Fatalf("items ceiling: %s", body)
	}
	e.svc.ArchiveMaxItems = 0
	if tickets.live() != before+1 {
		t.Fatalf("a refused archive issued a ticket: %d → %d", before, tickets.live())
	}
	// Over the ceiling at download time too (the folder grew after the ticket): 413, no body.
	tk, _ = e.ticket(e.bob, http.StatusOK, root.GetId())
	e.svc.ArchiveMaxBytes = 29
	if w := e.call(uuid.Nil, "GET", tk.GetUrl(), nil, nil); w.Code != http.StatusRequestEntityTooLarge || w.Header().Get("Content-Type") == "application/zip" {
		t.Fatalf("download over the ceiling: %d %v", w.Code, w.Header())
	}
	e.svc.ArchiveMaxBytes = 0

	// An item of another workspace alice belongs to: never through this workspace's route,
	// alone or next to a readable one.
	ctx := context.Background()
	other := uuid.New()
	if _, err := e.d.Pool.Exec(ctx, `INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, $2, 'Other', $3)`, other, "dk-"+other.String()[:12], e.alice); err != nil {
		t.Fatal(err)
	}
	if _, err := e.d.Q.AddMember(ctx, sqlc.AddMemberParams{WorkspaceID: other, UserID: e.alice, Role: "owner"}); err != nil {
		t.Fatal(err)
	}
	foreign, err := e.d.Q.CreateDiskItem(ctx, sqlc.CreateDiskItemParams{WorkspaceID: other, Kind: "folder", Name: "Foreign", OwnerID: &e.alice})
	if err != nil {
		t.Fatal(err)
	}
	e.ticket(e.alice, http.StatusNotFound, foreign.ID.String())
	tk, _ = e.ticket(e.alice, http.StatusOK, open.GetId(), foreign.ID.String())
	sameEntries(t, e.unzip(tk), map[string]int{"b.txt": 20})
	// A guest has no Disk.
	e.ticket(e.guest, http.StatusNotFound, root.GetId())
	// The issuer left the workspace after the ticket: no archive.
	tk, _ = e.ticket(e.bob, http.StatusOK, root.GetId())
	if _, err := e.d.Pool.Exec(ctx, `DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.ws, e.bob); err != nil {
		t.Fatal(err)
	}
	if w := e.call(uuid.Nil, "GET", tk.GetUrl(), nil, nil); w.Code != http.StatusNotFound || w.Header().Get("Content-Type") == "application/zip" {
		t.Fatalf("former member: %d %v", w.Code, w.Header())
	}
}

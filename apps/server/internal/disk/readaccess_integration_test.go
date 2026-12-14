//go:build integration

package disk

import (
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// readAccess is GET …/permissions as user: 200 with can_manage as want.
func (e *env) readAccess(t *testing.T, user uuid.UUID, id string, manage bool) *v1.DiskPermissionsResponse {
	t.Helper()
	var out v1.DiskPermissionsResponse
	e.must(200, user, "GET", item(id)+"/permissions", nil, &out)
	if out.GetCanManage() != manage {
		t.Fatalf("can_manage of %s on %s: %v", user, id, out.GetCanManage())
	}
	return &out
}

// CBF-309: everyone who sees an item reads its «Доступ» (can_manage false without the right to
// change it); a guest gets no overrides unless it may change them; inherited / private_chain say
// how the item starts; every change stays the owner's or DISK_MANAGE's; an outsider gets 404.
func TestDiskAccessReadableByViewers(t *testing.T) {
	e := newEnv(t)
	usr := func(id uuid.UUID, allow uint64) *v1.DiskPermissionEntry {
		return &v1.DiskPermissionEntry{TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_USER, TargetId: id.String(), Allow: allow}
	}
	vw := uint64(perm.DiskView | perm.DiskWrite)
	team := e.folder(e.alice, "", "Team")
	e.must(200, e.alice, "PUT", item(team.GetId())+"/permissions", &v1.UpdateDiskPermissionsRequest{
		Entries: []*v1.DiskPermissionEntry{usr(e.guest, vw), usr(e.bob, uint64(perm.DiskView))}}, nil)
	sub := e.folder(e.alice, team.GetId(), "Sub")
	doc := e.upload(e.alice, team.GetId(), "doc.txt", 3)

	// A member: the overrides, read-only; top level → not inherited; below → inherited.
	got := e.readAccess(t, e.bob, team.GetId(), false)
	if len(got.GetEntries()) != 2 || got.GetInherited() || got.GetPrivateChain() || got.GetRestricted() {
		t.Fatalf("bob reads the folder: %v", got)
	}
	if got = e.readAccess(t, e.bob, sub.GetId(), false); len(got.GetEntries()) != 0 || !got.GetInherited() {
		t.Fatalf("bob reads the subfolder: %v", got)
	}
	// A guest (let in by name): owner only — no roles or people.
	if got = e.readAccess(t, e.guest, team.GetId(), false); len(got.GetEntries()) != 0 {
		t.Fatalf("the guest reads the folder: %v", got)
	}
	// The owner and an admin manage.
	if got = e.readAccess(t, e.alice, team.GetId(), true); len(got.GetEntries()) != 2 {
		t.Fatalf("alice reads the folder: %v", got)
	}
	e.readAccess(t, e.admin, doc.GetId(), true)
	e.must(404, e.outsider, "GET", item(team.GetId())+"/permissions", nil, nil)

	// Reading is not changing: every access and link mutation stays 403 for viewers.
	for _, u := range []uuid.UUID{e.bob, e.guest} {
		for _, id := range []string{team.GetId(), doc.GetId()} {
			e.must(403, u, "PUT", item(id)+"/permissions", &v1.UpdateDiskPermissionsRequest{}, nil)
			e.must(403, u, "PUT", item(id)+"/permissions", &v1.UpdateDiskPermissionsRequest{Restricted: proto.Bool(true)}, nil)
			e.must(403, u, "POST", item(id)+"/link", &v1.CreateDiskLinkRequest{}, nil)
			e.must(403, u, "PATCH", item(id)+"/link", &v1.UpdateDiskLinkRequest{ViewOnly: proto.Bool(true)}, nil)
			e.must(403, u, "DELETE", item(id)+"/link", nil, nil)
		}
	}

	// A guest who owns an item manages it: then the list comes.
	mine := e.folder(e.guest, team.GetId(), "Guest's")
	e.must(200, e.alice, "PUT", item(mine.GetId())+"/permissions", &v1.UpdateDiskPermissionsRequest{
		Entries: []*v1.DiskPermissionEntry{usr(e.bob, uint64(perm.DiskView))}}, nil)
	if got = e.readAccess(t, e.guest, mine.GetId(), true); len(got.GetEntries()) != 1 {
		t.Fatalf("the guest reads its own folder: %v", got)
	}

	// Restricted: the folder resets, its subtree is private (administrators do not manage it).
	e.must(200, e.alice, "PUT", item(team.GetId())+"/permissions", &v1.UpdateDiskPermissionsRequest{Restricted: proto.Bool(true),
		Entries: []*v1.DiskPermissionEntry{usr(e.guest, vw), usr(e.bob, uint64(perm.DiskView))}}, nil)
	if got = e.readAccess(t, e.bob, team.GetId(), false); !got.GetRestricted() || got.GetInherited() || !got.GetPrivateChain() {
		t.Fatalf("bob reads the restricted folder: %v", got)
	}
	if got = e.readAccess(t, e.bob, sub.GetId(), false); got.GetRestricted() || !got.GetInherited() || !got.GetPrivateChain() {
		t.Fatalf("bob reads below the restricted folder: %v", got)
	}
	e.must(404, e.admin, "GET", item(sub.GetId())+"/permissions", nil, nil)

	// No existence oracle: what the caller cannot see answers exactly like an id that does not
	// exist; take-over stays the workspace owner's.
	hidden := e.call(e.admin, "GET", item(sub.GetId())+"/permissions", nil, nil)
	missing := e.call(e.admin, "GET", item(uuid.NewString())+"/permissions", nil, nil)
	if hidden.Code != 404 || missing.Code != 404 || hidden.Body.String() != missing.Body.String() {
		t.Fatalf("hidden %d %s, missing %d %s", hidden.Code, hidden.Body, missing.Code, missing.Body)
	}
	for _, u := range []uuid.UUID{e.bob, e.guest} {
		e.must(403, u, "POST", item(team.GetId())+"/take-over", nil, nil)
	}
}

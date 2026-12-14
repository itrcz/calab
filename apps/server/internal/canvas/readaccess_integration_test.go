//go:build integration

package canvas

import (
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/ysync"
)

// readAccess is GET …/permissions as u: 200 with can_manage as want.
func (e *env) readAccess(t *testing.T, u uuid.UUID, id string, manage bool) *v1.CanvasPermissionsResponse {
	t.Helper()
	var out v1.CanvasPermissionsResponse
	e.must(200, u, "GET", item(id)+"/permissions", nil, &out)
	if out.GetCanManage() != manage {
		t.Fatalf("can_manage of %s on %s: %v", u, id, out.GetCanManage())
	}
	return &out
}

// CBF-309: everyone who sees an item reads its «Доступ» (can_manage false without the right to
// change it); a guest gets no overrides unless it may change them; inherited / private_chain say
// how the item starts; every change stays the owner's or CANVAS_MANAGE's; an outsider gets 404.
func TestCanvasAccessReadableByViewers(t *testing.T) {
	e := newEnv(t, ysync.Config{})
	usr := func(id uuid.UUID, allow uint64) *v1.CanvasPermissionEntry {
		return &v1.CanvasPermissionEntry{TargetType: user, TargetId: id.String(), Allow: allow}
	}
	vw := uint64(perm.CanvasView | perm.CanvasWrite)
	team := e.mkdir(e.alice, "", "Team")
	e.must(200, e.alice, "PUT", item(team.GetId())+"/permissions", &v1.UpdateCanvasPermissionsRequest{
		Entries: []*v1.CanvasPermissionEntry{usr(e.guest, vw), usr(e.bob, uint64(perm.CanvasView))}}, nil)
	cv := e.create(e.alice, team.GetId(), "Plan")

	got := e.readAccess(t, e.bob, team.GetId(), false)
	if len(got.GetEntries()) != 2 || got.GetInherited() || got.GetPrivateChain() || got.GetRestricted() {
		t.Fatalf("bob reads the folder: %v", got)
	}
	if got = e.readAccess(t, e.bob, cv.GetId(), false); len(got.GetEntries()) != 0 || !got.GetInherited() {
		t.Fatalf("bob reads the canvas: %v", got)
	}
	if got = e.readAccess(t, e.guest, team.GetId(), false); len(got.GetEntries()) != 0 {
		t.Fatalf("the guest reads the folder: %v", got)
	}
	if got = e.readAccess(t, e.alice, team.GetId(), true); len(got.GetEntries()) != 2 {
		t.Fatalf("alice reads the folder: %v", got)
	}
	e.readAccess(t, e.admin, cv.GetId(), true)
	e.must(404, e.outsider, "GET", item(team.GetId())+"/permissions", nil, nil)

	for _, u := range []uuid.UUID{e.bob, e.guest} {
		for _, id := range []string{team.GetId(), cv.GetId()} {
			e.must(403, u, "PUT", item(id)+"/permissions", &v1.UpdateCanvasPermissionsRequest{}, nil)
			e.must(403, u, "PUT", item(id)+"/permissions", &v1.UpdateCanvasPermissionsRequest{Restricted: proto.Bool(true)}, nil)
		}
		e.must(403, u, "GET", linkPath(cv.GetId()), nil, nil)
		e.must(403, u, "POST", linkPath(cv.GetId()), &v1.CreateCanvasLinkRequest{}, nil)
		e.must(403, u, "DELETE", linkPath(cv.GetId()), nil, nil)
	}

	// A guest who owns an item manages it: then the list comes.
	mine := e.create(e.guest, team.GetId(), "Guest's")
	e.must(200, e.admin, "PUT", item(mine.GetId())+"/permissions", &v1.UpdateCanvasPermissionsRequest{
		Entries: []*v1.CanvasPermissionEntry{usr(e.bob, uint64(perm.CanvasView))}}, nil)
	if got = e.readAccess(t, e.guest, mine.GetId(), true); len(got.GetEntries()) != 1 {
		t.Fatalf("the guest reads its own canvas: %v", got)
	}

	e.must(200, e.alice, "PUT", item(team.GetId())+"/permissions", &v1.UpdateCanvasPermissionsRequest{Restricted: proto.Bool(true),
		Entries: []*v1.CanvasPermissionEntry{usr(e.guest, vw), usr(e.bob, uint64(perm.CanvasView))}}, nil)
	if got = e.readAccess(t, e.bob, team.GetId(), false); !got.GetRestricted() || got.GetInherited() || !got.GetPrivateChain() {
		t.Fatalf("bob reads the restricted folder: %v", got)
	}
	if got = e.readAccess(t, e.bob, cv.GetId(), false); got.GetRestricted() || !got.GetInherited() || !got.GetPrivateChain() {
		t.Fatalf("bob reads below the restricted folder: %v", got)
	}
	e.must(404, e.admin, "GET", item(cv.GetId())+"/permissions", nil, nil)

	// No existence oracle: what the caller cannot see answers exactly like an id that does not
	// exist; take-over stays the workspace owner's.
	hidden := e.call(e.admin, "GET", item(cv.GetId())+"/permissions", nil)
	missing := e.call(e.admin, "GET", item(uuid.NewString())+"/permissions", nil)
	if hidden.Code != 404 || missing.Code != 404 || hidden.Body.String() != missing.Body.String() {
		t.Fatalf("hidden %d %s, missing %d %s", hidden.Code, hidden.Body, missing.Code, missing.Body)
	}
	for _, u := range []uuid.UUID{e.bob, e.guest} {
		e.must(403, u, "POST", item(team.GetId())+"/take-over", nil, nil)
	}
}

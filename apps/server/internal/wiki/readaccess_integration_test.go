//go:build integration

package wiki

import (
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// readAccess is GET …/permissions as user: 200 with can_manage as want.
func (e *env) readAccess(t *testing.T, user uuid.UUID, id string, manage bool) *v1.WikiPermissionsResponse {
	t.Helper()
	var out v1.WikiPermissionsResponse
	e.must(200, user, "GET", page(id)+"/permissions", nil, &out)
	if out.GetCanManage() != manage {
		t.Fatalf("can_manage of %s on %s: %v", user, id, out.GetCanManage())
	}
	return &out
}

// CBF-309: everyone who sees a page reads its «Доступ» (can_manage false without the right to
// change it); a guest gets no overrides unless it may change them; inherited / private_chain say
// how the page starts; every change stays the owner's or WIKI_MANAGE's; an outsider gets 404.
func TestWikiAccessReadableByViewers(t *testing.T) {
	e := newEnv(t, SyncConfig{})
	usr := func(id uuid.UUID, allow uint64) *v1.WikiPermissionEntry {
		return &v1.WikiPermissionEntry{TargetType: user, TargetId: id.String(), Allow: allow}
	}
	vw := uint64(perm.WikiView | perm.WikiWrite)
	guide := e.create(e.alice, "", "Guide")
	e.must(200, e.alice, "PUT", page(guide.GetId())+"/permissions", &v1.UpdateWikiPermissionsRequest{
		Entries: []*v1.WikiPermissionEntry{usr(e.guest, vw), usr(e.bob, uint64(perm.WikiView))}}, nil)
	sub := e.create(e.alice, guide.GetId(), "Sub")

	got := e.readAccess(t, e.bob, guide.GetId(), false)
	if len(got.GetEntries()) != 2 || got.GetInherited() || got.GetPrivateChain() || got.GetRestricted() {
		t.Fatalf("bob reads the page: %v", got)
	}
	if got = e.readAccess(t, e.bob, sub.GetId(), false); len(got.GetEntries()) != 0 || !got.GetInherited() {
		t.Fatalf("bob reads the subpage: %v", got)
	}
	if got = e.readAccess(t, e.guest, guide.GetId(), false); len(got.GetEntries()) != 0 {
		t.Fatalf("the guest reads the page: %v", got)
	}
	if got = e.readAccess(t, e.alice, guide.GetId(), true); len(got.GetEntries()) != 2 {
		t.Fatalf("alice reads the page: %v", got)
	}
	e.readAccess(t, e.admin, sub.GetId(), true)
	e.must(404, e.outsider, "GET", page(guide.GetId())+"/permissions", nil, nil)

	for _, u := range []uuid.UUID{e.bob, e.guest} {
		for _, id := range []string{guide.GetId(), sub.GetId()} {
			e.must(403, u, "PUT", page(id)+"/permissions", &v1.UpdateWikiPermissionsRequest{}, nil)
			e.must(403, u, "PUT", page(id)+"/permissions", &v1.UpdateWikiPermissionsRequest{Restricted: proto.Bool(true)}, nil)
			e.must(403, u, "POST", page(id)+"/link", &v1.CreateWikiLinkRequest{}, nil)
			e.must(403, u, "DELETE", page(id)+"/link", nil, nil)
		}
	}

	// A guest who owns a page manages it: then the list comes.
	mine := e.create(e.guest, guide.GetId(), "Guest's")
	e.must(200, e.admin, "PUT", page(mine.GetId())+"/permissions", &v1.UpdateWikiPermissionsRequest{
		Entries: []*v1.WikiPermissionEntry{usr(e.bob, uint64(perm.WikiView))}}, nil)
	if got = e.readAccess(t, e.guest, mine.GetId(), true); len(got.GetEntries()) != 1 {
		t.Fatalf("the guest reads its own page: %v", got)
	}

	e.must(200, e.alice, "PUT", page(guide.GetId())+"/permissions", &v1.UpdateWikiPermissionsRequest{Restricted: proto.Bool(true),
		Entries: []*v1.WikiPermissionEntry{usr(e.guest, vw), usr(e.bob, uint64(perm.WikiView))}}, nil)
	if got = e.readAccess(t, e.bob, guide.GetId(), false); !got.GetRestricted() || got.GetInherited() || !got.GetPrivateChain() {
		t.Fatalf("bob reads the restricted page: %v", got)
	}
	if got = e.readAccess(t, e.bob, sub.GetId(), false); got.GetRestricted() || !got.GetInherited() || !got.GetPrivateChain() {
		t.Fatalf("bob reads below the restricted page: %v", got)
	}
	e.must(404, e.admin, "GET", page(sub.GetId())+"/permissions", nil, nil)

	// No existence oracle: what the caller cannot see answers exactly like an id that does not
	// exist; take-over stays the workspace owner's.
	hidden := e.call(e.admin, "GET", page(sub.GetId())+"/permissions", nil, nil)
	missing := e.call(e.admin, "GET", page(uuid.NewString())+"/permissions", nil, nil)
	if hidden.Code != 404 || missing.Code != 404 || hidden.Body.String() != missing.Body.String() {
		t.Fatalf("hidden %d %s, missing %d %s", hidden.Code, hidden.Body, missing.Code, missing.Body)
	}
	for _, u := range []uuid.UUID{e.bob, e.guest} {
		e.must(403, u, "POST", page(guide.GetId())+"/take-over", nil, nil)
	}
}

//go:build integration

package app_test

import (
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// «Роль сотрудника» (CBF-345, ADR-0199): MANAGE_WORKSPACE sets a custom role of the workspace,
// members learn it by WORKSPACE_UPDATE, deleting the role resets the setting.
func TestWorkspaceEmployeeRole(t *testing.T) {
	o := owner(t)
	wid := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()
	other := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()
	bob := register(t, invite(t, o, wid))
	path := "/api/workspaces/" + wid
	set := func(id string) *v1.UpdateWorkspaceRequest { return &v1.UpdateWorkspaceRequest{EmployeeRoleId: &id} }
	current := func() string {
		var r v1.GetWorkspaceResponse
		bob.must(200, "GET", path, nil, &r)
		return r.GetWorkspace().GetEmployeeRoleId()
	}
	staff, spare := newRole(t, o, wid, "Staff", 0), newRole(t, o, wid, "Spare", 0)
	if got := current(); got != "" {
		t.Fatalf("a new workspace has an employee role %q", got)
	}

	bob.must(403, "PATCH", path, set(staff.GetId()), nil)
	// MANAGE_ROLES alone is not enough: it is a workspace setting.
	rolesOnly := newRole(t, o, wid, "Role keeper", perm.ManageRoles)
	if st, _ := setMemberRoles(o, wid, bob.id, rolesOnly.GetId()); st != 200 {
		t.Fatalf("give the role: %d", st)
	}
	bob.must(403, "PATCH", path, set(staff.GetId()), nil)
	for name, id := range map[string]string{
		"not an id":               "staff",
		"unknown":                 "01890000-0000-7000-8000-000000000000",
		"another workspace's":     newRole(t, o, other, "Staff", 0).GetId(),
		"built-in member":         builtinRole(t, o, wid, v1.WorkspaceRole_WORKSPACE_ROLE_MEMBER).GetId(),
		"built-in administrators": builtinRole(t, o, wid, v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN).GetId(),
	} {
		if st := o.do("PATCH", path, set(id), nil); st != 422 {
			t.Errorf("%s: %d, want 422", name, st)
		}
	}

	g := dialGW(t)
	g.identify(bob.token)
	employee := func(want string) func(*v1.DispatchEvent) bool {
		return func(e *v1.DispatchEvent) bool {
			w := e.GetWorkspaceUpdate().GetWorkspace()
			return w.GetId() == wid && w.GetEmployeeRoleId() == want && w.GetPlan() != nil
		}
	}
	var upd v1.UpdateWorkspaceResponse
	o.must(200, "PATCH", path, set(staff.GetId()), &upd)
	if upd.GetWorkspace().GetEmployeeRoleId() != staff.GetId() {
		t.Fatalf("answer: %q", upd.GetWorkspace().GetEmployeeRoleId())
	}
	g.wait("WORKSPACE_UPDATE with the role", employee(staff.GetId()))

	// Another setting and another role's deletion leave it alone.
	name := "Renamed"
	o.must(200, "PATCH", path, &v1.UpdateWorkspaceRequest{Name: &name}, nil)
	o.must(204, "DELETE", path+"/roles/"+spare.GetId(), nil, nil)
	if got := current(); got != staff.GetId() {
		t.Fatalf("the setting is lost: %q", got)
	}

	// Cleared by hand, then set again and reset by deleting the role.
	o.must(200, "PATCH", path, set(""), nil)
	g.wait("WORKSPACE_UPDATE cleared", employee(""))
	o.must(200, "PATCH", path, set(staff.GetId()), nil)
	g.wait("WORKSPACE_UPDATE set again", employee(staff.GetId()))
	o.must(204, "DELETE", path+"/roles/"+staff.GetId(), nil, nil)
	g.wait("WORKSPACE_UPDATE after ROLE_DELETE", employee(""))
	if got := current(); got != "" {
		t.Fatalf("the deleted role is still set: %q", got)
	}
	// The workspace with a set role can be deleted (the two foreign keys point at each other).
	again := newRole(t, o, wid, "Staff", 0)
	o.must(200, "PATCH", path, set(again.GetId()), nil)
	o.must(204, "DELETE", path, nil, nil)
}

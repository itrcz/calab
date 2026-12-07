//go:build integration

package app_test

import (
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// TestRoleDuplicate (CBF-260): «Дублировать роль» is POST …/roles with the source's colour, bits
// and mentionable, then PUT …/roles/order right below the source — the rules of creating a role
// hold for the copy: no bit the actor could not grant, nothing at or above the actor's top role.
func TestRoleDuplicate(t *testing.T) {
	o := owner(t)
	ws := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	wid := ws.GetId()
	code := invite(t, o, wid)
	bob, dave := register(t, code), register(t, code)
	base := "/api/workspaces/" + wid + "/roles"
	admin := builtinRole(t, o, wid, v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN)

	// Highest first: senior (mute) > mod (bob's top: manage roles + mute) > movers (move) > helper (mute).
	helper := newRole(t, o, wid, "helper", perm.MuteMembers)
	movers := newRole(t, o, wid, "movers", perm.MoveMembers)
	mod := newRole(t, o, wid, "mod", perm.ManageRoles|perm.MuteMembers)
	senior := newRole(t, o, wid, "senior", perm.MuteMembers)
	billing := newRole(t, o, wid, "billing", perm.BillingView)
	o.must(200, "PUT", base+"/order", &v1.SetRoleOrderRequest{RoleIds: []string{
		billing.GetId(), senior.GetId(), mod.GetId(), movers.GetId(), helper.GetId(),
	}}, nil)
	if st, _ := setMemberRoles(o, wid, bob.id, mod.GetId()); st != 200 {
		t.Fatalf("bob gets mod: %d", st)
	}
	if st, _ := setMemberRoles(o, wid, dave.id, admin.GetId()); st != 200 {
		t.Fatalf("dave gets admin: %d", st)
	}
	dup := func(u *user, src *v1.Role) (int, *v1.Role) {
		var resp v1.CreateRoleResponse
		st := u.do("POST", base, &v1.CreateRoleRequest{
			Name: src.GetName() + " (копия)", Color: src.GetColor(), Permissions: src.GetPermissions(), Mentionable: src.GetMentionable(),
		}, &resp)
		return st, resp.GetRole()
	}

	// bob copies helper (lowest, bits he holds): created with the same colour, bits and mentionable,
	// already right below its source.
	mention := true
	var upd v1.UpdateRoleResponse
	o.must(200, "PATCH", base+"/"+helper.GetId(), &v1.UpdateRoleRequest{Mentionable: &mention}, &upd)
	st, cp := dup(bob, upd.GetRole())
	if st != 201 || cp.GetColor() != helper.GetColor() || cp.GetPermissions() != helper.GetPermissions() || !cp.GetMentionable() || cp.GetPosition() != perm.PosCustom {
		t.Fatalf("bob duplicates helper: %d %v", st, cp)
	}
	bob.must(204, "DELETE", base+"/"+cp.GetId(), nil, nil)

	// Refusals: a bit bob lacks (movers), a manager bit (mod is his own top as well), a role above him.
	if st, _ := dup(bob, movers); st != 403 {
		t.Fatalf("bob duplicates movers (MOVE_MEMBERS he lacks): %d", st)
	}
	if st, _ := dup(bob, mod); st != 403 {
		t.Fatalf("bob duplicates mod (MANAGE_ROLES): %d", st)
	}
	// senior's bits are his, so the copy is created at the bottom — but it cannot go right below
	// senior (above bob's top role): the move is refused (the client then deletes the copy).
	st, cp = dup(bob, senior)
	if st != 201 {
		t.Fatalf("bob creates senior's copy at the bottom: %d", st)
	}
	bob.must(403, "PUT", base+"/order", &v1.SetRoleOrderRequest{RoleIds: []string{
		billing.GetId(), senior.GetId(), cp.GetId(), mod.GetId(), movers.GetId(), helper.GetId(),
	}}, nil)
	bob.must(204, "DELETE", base+"/"+cp.GetId(), nil, nil)

	// An admin cannot copy a billing role (the owner's bits), the owner can.
	if st, _ := dup(dave, billing); st != 403 {
		t.Fatalf("admin duplicates billing: %d", st)
	}
	// The owner copies mod and puts it right below it.
	st, cp = dup(o, mod)
	if st != 201 {
		t.Fatalf("owner duplicates mod: %d", st)
	}
	var ord v1.SetRoleOrderResponse
	o.must(200, "PUT", base+"/order", &v1.SetRoleOrderRequest{RoleIds: []string{
		billing.GetId(), senior.GetId(), mod.GetId(), cp.GetId(), movers.GetId(), helper.GetId(),
	}}, &ord)
	var customs []string
	for _, r := range ord.GetRoles() {
		if r.GetBuiltin() == v1.WorkspaceRole_WORKSPACE_ROLE_UNSPECIFIED {
			customs = append(customs, r.GetId())
		}
	}
	if len(customs) != 6 || customs[2] != mod.GetId() || customs[3] != cp.GetId() {
		t.Fatalf("copy right below mod: %v", customs)
	}
	// Members are not copied.
	var ml v1.ListMembersResponse
	o.must(200, "GET", "/api/workspaces/"+wid+"/members", nil, &ml)
	for _, m := range ml.GetMembers() {
		for _, id := range m.GetRoleIds() {
			if id == cp.GetId() {
				t.Fatalf("%s holds the copy", m.GetUser().GetId())
			}
		}
	}
}

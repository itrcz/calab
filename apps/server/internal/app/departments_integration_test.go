//go:build integration

package app_test

import (
	"strconv"
	"testing"

	"google.golang.org/protobuf/encoding/protojson"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

func newDepartment(t *testing.T, u *user, wsID, name string) *v1.Department {
	t.Helper()
	var r v1.CreateDepartmentResponse
	u.must(201, "POST", "/api/workspaces/"+wsID+"/departments", &v1.CreateDepartmentRequest{Name: name}, &r)
	return r.GetDepartment()
}

func lastReason(t *testing.T, u *user) string {
	t.Helper()
	var e v1.ApiError
	if err := protojson.Unmarshal(u.lastBody, &e); err != nil {
		t.Fatalf("error body: %s", u.lastBody)
	}
	return e.GetReason()
}

// TestDepartments (ADR-0174): create / rename / delete with MANAGE_MEMBERS (a custom role with
// the bit too, a bot by its roles), names unique ignoring case, at most 100, the list by name for
// every member (guests too), WORKSPACE_DEPARTMENTS_UPDATE with the whole list, READY.
func TestDepartments(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	base := "/api/workspaces/" + wid + "/departments"

	// Rights: a member and a guest cannot manage; a role with MANAGE_MEMBERS can; MANAGE_WORKSPACE
	// alone is not enough.
	bob.must(403, "POST", base, &v1.CreateDepartmentRequest{Name: "Sales"}, nil)
	g := register(t, invite(t, o, wid))
	guest := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+g.id, &v1.UpdateMemberRequest{Role: &guest}, nil)
	g.must(403, "POST", base, &v1.CreateDepartmentRequest{Name: "Sales"}, nil)
	carol := register(t, invite(t, o, wid))
	settings := newRole(t, o, wid, "Settings", perm.ManageWorkspace)
	if st, _ := setMemberRoles(o, wid, carol.id, settings.GetId()); st != 200 {
		t.Fatalf("give the role: %d", st)
	}
	carol.must(403, "POST", base, &v1.CreateDepartmentRequest{Name: "Sales"}, nil)
	hr := newRole(t, o, wid, "HR", perm.ManageMembers)
	if st, _ := setMemberRoles(o, wid, carol.id, hr.GetId()); st != 200 {
		t.Fatalf("give the role: %d", st)
	}

	// Validation.
	o.must(422, "POST", base, &v1.CreateDepartmentRequest{Name: "   "}, nil)
	long := ""
	for range 65 {
		long += "я"
	}
	o.must(422, "POST", base, &v1.CreateDepartmentRequest{Name: long}, nil)
	o.must(422, "POST", base, &v1.CreateDepartmentRequest{Name: "a\nb"}, nil)

	bg := dialGW(t)
	bg.identify(bob.token)
	sales := newDepartment(t, carol, wid, "  Продажи ")
	if sales.GetName() != "Продажи" || sales.GetWorkspaceId() != wid {
		t.Fatalf("created: %v", sales)
	}
	bg.wait("WORKSPACE_DEPARTMENTS_UPDATE after create", func(e *v1.DispatchEvent) bool {
		d := e.GetWorkspaceDepartmentsUpdate()
		return d.GetWorkspaceId() == wid && len(d.GetDepartments()) == 1 && d.GetDepartments()[0].GetId() == sales.GetId()
	})
	// Unique ignoring case (Cyrillic too).
	o.must(409, "POST", base, &v1.CreateDepartmentRequest{Name: "ПРОДАЖИ"}, nil)
	if r := lastReason(t, o); r != "DEPARTMENT_EXISTS" {
		t.Fatalf("duplicate reason: %q", r)
	}
	dev := newDepartment(t, o, wid, "Development")
	bg.wait("WORKSPACE_DEPARTMENTS_UPDATE with two", func(e *v1.DispatchEvent) bool {
		return len(e.GetWorkspaceDepartmentsUpdate().GetDepartments()) == 2
	})
	// Another workspace may reuse the name; its department is not reachable through this one.
	other := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	foreign := newDepartment(t, o, other.GetId(), "Продажи")

	// Rename: the same name in another case is fine for itself, a taken one is not.
	var up v1.UpdateDepartmentResponse
	o.must(200, "PATCH", base+"/"+sales.GetId(), &v1.UpdateDepartmentRequest{Name: "продажи"}, &up)
	if up.GetDepartment().GetName() != "продажи" {
		t.Fatalf("renamed: %v", up.GetDepartment())
	}
	o.must(409, "PATCH", base+"/"+dev.GetId(), &v1.UpdateDepartmentRequest{Name: "Продажи"}, nil)
	o.must(422, "PATCH", base+"/"+dev.GetId(), &v1.UpdateDepartmentRequest{Name: ""}, nil)
	bob.must(403, "PATCH", base+"/"+dev.GetId(), &v1.UpdateDepartmentRequest{Name: "X"}, nil)
	o.must(404, "PATCH", base+"/"+foreign.GetId(), &v1.UpdateDepartmentRequest{Name: "X"}, nil)
	o.must(404, "DELETE", base+"/"+foreign.GetId(), nil, nil)
	o.must(404, "PATCH", base+"/00000000-0000-0000-0000-000000000001", &v1.UpdateDepartmentRequest{Name: "X"}, nil)

	// The list for members and guests; READY carries it.
	var list v1.ListDepartmentsResponse
	g.must(200, "GET", base, nil, &list)
	// (The order follows the database collation; clients sort by the UI locale.)
	got := map[string]bool{}
	for _, d := range list.GetDepartments() {
		got[d.GetId()] = true
	}
	if len(got) != 2 || !got[dev.GetId()] || !got[sales.GetId()] {
		t.Fatalf("list: %v", list.GetDepartments())
	}
	found := false
	for _, s := range dialGW(t).identify(bob.token).GetWorkspaces() {
		if s.GetWorkspace().GetId() == wid {
			found = len(s.GetDepartments()) == 2
		}
	}
	if !found {
		t.Fatal("departments not in READY")
	}

	// A bot with MANAGE_MEMBERS manages them like a person (ADR-0051).
	b := createBot(t, o, wid, "Orgchart")
	if st, _ := setMemberRoles(o, wid, b.id, hr.GetId()); st != 200 {
		t.Fatalf("bot role: %d", st)
	}
	var made v1.CreateDepartmentResponse
	b.must(201, "POST", base, &v1.CreateDepartmentRequest{Name: "Bots made"}, &made)
	botDept := made.GetDepartment()

	// At most 100.
	for i := 3; i < 100; i++ {
		newDepartment(t, o, wid, "D"+strconv.Itoa(i))
	}
	o.must(409, "POST", base, &v1.CreateDepartmentRequest{Name: "One too many"}, nil)
	if r := lastReason(t, o); r != "DEPARTMENT_LIMIT" {
		t.Fatalf("limit reason: %q", r)
	}

	// Delete.
	bob.must(403, "DELETE", base+"/"+botDept.GetId(), nil, nil)
	o.must(204, "DELETE", base+"/"+botDept.GetId(), nil, nil)
	o.must(404, "DELETE", base+"/"+botDept.GetId(), nil, nil)
	newDepartment(t, o, wid, "Bots made")
}

// TestDepartmentAssign (ADR-0174): PUT …/members/{id}/department needs MANAGE_MEMBERS and no
// role hierarchy (an admin places the owner); guests and bots have none; "" clears; a department
// of another workspace is refused; deleting a department clears it from its members with
// WORKSPACE_MEMBER_UPDATE before WORKSPACE_DEPARTMENTS_UPDATE.
func TestDepartmentAssign(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	alice := register(t, invite(t, o, wid))
	carol := register(t, invite(t, o, wid))
	admin := v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+carol.id, &v1.UpdateMemberRequest{Role: &admin}, nil)
	sales := newDepartment(t, o, wid, "Sales")
	path := func(uid string) string { return "/api/workspaces/" + wid + "/members/" + uid + "/department" }
	set := func(id string) *v1.SetMemberDepartmentRequest {
		return &v1.SetMemberDepartmentRequest{DepartmentId: id}
	}

	bob.must(403, "PUT", path(alice.id), set(sales.GetId()), nil) // no MANAGE_MEMBERS
	bob.must(403, "PUT", path(bob.id), set(sales.GetId()), nil)   // not even oneself
	o.must(404, "PUT", path("00000000-0000-0000-0000-000000000001"), set(sales.GetId()), nil)
	o.must(422, "PUT", path(bob.id), set("00000000-0000-0000-0000-000000000001"), nil)
	o.must(422, "PUT", path(bob.id), set("nope"), nil)
	other := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	foreign := newDepartment(t, o, other.GetId(), "Other")
	o.must(422, "PUT", path(bob.id), set(foreign.GetId()), nil)
	b := createBot(t, o, wid, "Deptless")
	o.must(403, "PUT", path(b.id), set(sales.GetId()), nil)
	g := register(t, invite(t, o, wid))
	guest := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+g.id, &v1.UpdateMemberRequest{Role: &guest}, nil)
	o.must(422, "PUT", path(g.id), set(sales.GetId()), nil)
	o.must(200, "PUT", path(g.id), set(""), nil) // clearing is always fine

	ag := dialGW(t)
	ag.identify(alice.token)
	var resp v1.SetMemberDepartmentResponse
	carol.must(200, "PUT", path(o.id), set(sales.GetId()), &resp) // an admin places the owner
	if resp.GetMember().GetDepartmentId() != sales.GetId() || resp.GetMember().GetUser().GetId() != o.id {
		t.Fatalf("response: %v", resp.GetMember())
	}
	ag.wait("WORKSPACE_MEMBER_UPDATE with the department", func(e *v1.DispatchEvent) bool {
		m := e.GetWorkspaceMemberUpdate().GetMember()
		return m.GetUser().GetId() == o.id && m.GetDepartmentId() == sales.GetId()
	})
	o.must(200, "PUT", path(bob.id), set(sales.GetId()), nil)
	o.must(200, "PUT", path(alice.id), set(sales.GetId()), nil)
	var members v1.ListMembersResponse
	alice.must(200, "GET", "/api/workspaces/"+wid+"/members", nil, &members)
	n := 0
	for _, m := range members.GetMembers() {
		if m.GetDepartmentId() == sales.GetId() {
			n++
		}
	}
	if n != 3 {
		t.Fatalf("members in the department: %d", n)
	}

	o.must(200, "PUT", path(alice.id), set(""), &resp)
	if resp.GetMember().GetDepartmentId() != "" {
		t.Fatal("not cleared")
	}

	// Deleting the department clears it: member updates, then the list without it.
	ag = dialGW(t)
	ag.identify(alice.token)
	o.must(204, "DELETE", "/api/workspaces/"+wid+"/departments/"+sales.GetId(), nil, nil)
	ag.wait("WORKSPACE_MEMBER_UPDATE without the department", func(e *v1.DispatchEvent) bool {
		m := e.GetWorkspaceMemberUpdate().GetMember()
		return m.GetUser().GetId() == bob.id && m.GetDepartmentId() == ""
	})
	ag.wait("WORKSPACE_DEPARTMENTS_UPDATE without it", func(e *v1.DispatchEvent) bool {
		d := e.GetWorkspaceDepartmentsUpdate()
		return d.GetWorkspaceId() == wid && len(d.GetDepartments()) == 0
	})
	for _, s := range dialGW(t).identify(alice.token).GetWorkspaces() {
		for _, m := range s.GetMembers() {
			if m.GetDepartmentId() != "" && s.GetWorkspace().GetId() == wid {
				t.Fatalf("department left on %s", m.GetUser().GetId())
			}
		}
	}
}

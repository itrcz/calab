//go:build integration

package app_test

import (
	"encoding/json"
	"slices"
	"testing"

	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/perm"
)

func crrRoom(t *testing.T, u *user, roomID string) *v1.Room {
	t.Helper()
	var r v1.GetRoomResponse
	u.must(200, "GET", "/api/rooms/"+roomID, nil, &r)
	return r.GetRoom()
}

func crrLog(t *testing.T, u *user, wsID string) []*v1.RecordingPolicyLogEntry {
	t.Helper()
	var r v1.ListRecordingPolicyLogResponse
	u.must(200, "GET", "/api/workspaces/"+wsID+"/recording-log", nil, &r)
	return r.GetEntries()
}

func crrKinds(es []*v1.RecordingPolicyLogEntry) []string {
	out := make([]string, len(es))
	for i, e := range es {
		out[i] = e.GetKind()
	}
	return out
}

func crrWant(t *testing.T, what string, u *user, method, path string, in proto.Message, status int, reason string) {
	t.Helper()
	st, e := u.apiErrBody(method, path, in)
	if st != status || (reason != "" && e.GetReason() != reason) {
		t.Fatalf("%s: %d %v, want %d %s", what, st, e, status, reason)
	}
}

// crrOn switches continuous recording on for every workspace: other tests build more apps
// (app.New installs its own crr policy as the process default).
func crrOn(t *testing.T) {
	t.Helper()
	crrGate(true)
}

// crrGate sets the kill switch of the shared test app and makes its policy the process default.
func crrGate(on bool) {
	testApp.CRR.SetGate(crr.NewGate(on, nil))
	crr.Configure(testApp.CRR)
}

// jsonFlag reads {"enabled": …} of a journal entry.
func jsonFlag(s string) bool {
	var f struct{ Enabled bool }
	_ = json.Unmarshal([]byte(s), &f)
	return f.Enabled
}

// TestContinuousRecordingSettings (ADR-0181 stage 3a): the workspace key is the owner's and
// Business only (409 CRR_NOT_AVAILABLE otherwise), switching it on freezes the rooms that followed
// the workspace; new public rooms inherit the default, private ones do not; the room setting is
// MANAGE_RECORDINGS' (no MANAGE_ROOM needed for it alone); retention is validated; a temporary room
// takes meeting autorecord; every change is journaled and reaches clients as ROOM_UPDATE with
// Room.recording_mode; a downgraded plan and the kill switch turn the mode off.
func TestContinuousRecordingSettings(t *testing.T) {
	crrOn(t)
	o, bob, ws, old := setupTeam(t)
	wid := ws.GetId()
	wpath := "/api/workspaces/" + wid
	on, off := true, false
	if r := crrRoom(t, o, old.GetId()); r.GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_UNSPECIFIED || r.ContinuousRecording != nil {
		t.Fatalf("a new room: %v %v", r.GetRecordingMode(), r.ContinuousRecording)
	}
	if ws.GetCrrEnabled() || ws.GetCrrAudioKeepDays() != 30 || ws.GetCrrTextKeepDays() != 365 {
		t.Fatalf("workspace defaults: %v", ws)
	}

	// The key: the owner's alone, Business only.
	crrWant(t, "member switches the key", bob, "PATCH", wpath, &v1.UpdateWorkspaceRequest{CrrEnabled: &on}, 403, "OWNER_ONLY")
	crrWant(t, "free plan", o, "PATCH", wpath, &v1.UpdateWorkspaceRequest{CrrEnabled: &on}, 409, "CRR_NOT_AVAILABLE")
	crrWant(t, "member sets the default", bob, "PATCH", wpath, &v1.UpdateWorkspaceRequest{CrrDefaultNewRooms: &on}, 403, "")
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	var wr v1.UpdateWorkspaceResponse
	o.must(200, "PATCH", wpath, &v1.UpdateWorkspaceRequest{CrrEnabled: &on, CrrDefaultNewRooms: &on}, &wr)
	if !wr.GetWorkspace().GetCrrEnabled() || !wr.GetWorkspace().GetCrrDefaultNewRooms() || !wr.GetWorkspace().GetPlan().GetLimits().GetContinuousRecording() {
		t.Fatalf("key on: %v", wr.GetWorkspace())
	}
	// The room that existed before is fixed to «off».
	if r := crrRoom(t, o, old.GetId()); r.ContinuousRecording == nil || r.GetContinuousRecording() || r.GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_UNSPECIFIED {
		t.Fatalf("room from before the key: %v %v", r.ContinuousRecording, r.GetRecordingMode())
	}
	var cr v1.CreateRoomResponse
	o.must(201, "POST", wpath+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_VOICE, Name: "new"}, &cr)
	fresh := cr.GetRoom()
	if fresh.GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_CONTINUOUS || fresh.ContinuousRecording != nil {
		t.Fatalf("new public room: %v", fresh.GetRecordingMode())
	}
	o.must(201, "POST", wpath+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_VOICE, Name: "secret", IsPrivate: true}, &cr)
	if cr.GetRoom().GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_UNSPECIFIED {
		t.Fatal("a private room inherits the default")
	}
	o.must(201, "POST", wpath+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_TEXT, Name: "text"}, &cr)
	text := cr.GetRoom()

	g := dialGW(t)
	g.identify(bob.token)

	// The room setting: MANAGE_RECORDINGS, for it alone no MANAGE_ROOM.
	rpath := "/api/rooms/" + old.GetId()
	set := func(s v1.RecordingSetting) *v1.UpdateRoomRequest {
		return &v1.UpdateRoomRequest{ContinuousRecording: s}
	}
	bob.must(403, "PATCH", rpath, set(v1.RecordingSetting_RECORDING_SETTING_ON), nil)
	rec := newRole(t, o, wid, "Записи", perm.ManageRecordings)
	if st, _ := setMemberRoles(o, wid, bob.id, rec.GetId()); st != 200 {
		t.Fatalf("give bob the recordings role: %d", st)
	}
	var ur v1.UpdateRoomResponse
	bob.must(200, "PATCH", rpath, set(v1.RecordingSetting_RECORDING_SETTING_ON), &ur)
	if ur.GetRoom().GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_CONTINUOUS || !ur.GetRoom().GetContinuousRecording() {
		t.Fatalf("room on: %v", ur.GetRoom())
	}
	g.wait("ROOM_UPDATE continuous", func(e *v1.DispatchEvent) bool {
		r := e.GetRoomUpdate().GetRoom()
		return r.GetId() == old.GetId() && r.GetRecordingMode() == v1.RecordingMode_RECORDING_MODE_CONTINUOUS
	})
	name := "renamed"
	bob.must(403, "PATCH", rpath, &v1.UpdateRoomRequest{Name: &name, ContinuousRecording: v1.RecordingSetting_RECORDING_SETTING_OFF}, nil)
	o.must(422, "PATCH", "/api/rooms/"+text.GetId(), set(v1.RecordingSetting_RECORDING_SETTING_ON), nil)
	o.must(422, "PATCH", rpath, set(v1.RecordingSetting(9)), nil)
	o.must(422, "PATCH", rpath, &v1.UpdateRoomRequest{MeetingAutorecord: v1.RecordingSetting_RECORDING_SETTING_ON}, nil)
	o.must(200, "PATCH", rpath, set(v1.RecordingSetting_RECORDING_SETTING_INHERIT), &ur)
	if ur.GetRoom().ContinuousRecording != nil || ur.GetRoom().GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_CONTINUOUS {
		t.Fatalf("room inherits: %v", ur.GetRoom())
	}

	// Retention: audio never longer than text; text 0 = forever.
	days := func(a, t uint32) *v1.UpdateWorkspaceRequest {
		return &v1.UpdateWorkspaceRequest{CrrAudioKeepDays: &a, CrrTextKeepDays: &t}
	}
	o.must(422, "PATCH", wpath, days(400, 365), nil)
	o.must(422, "PATCH", wpath, days(0, 365), nil)
	o.must(422, "PATCH", wpath, days(30, 4000), nil)
	o.must(200, "PATCH", wpath, days(400, 0), &wr)
	if wr.GetWorkspace().GetCrrAudioKeepDays() != 400 || wr.GetWorkspace().GetCrrTextKeepDays() != 0 {
		t.Fatalf("retention: %v", wr.GetWorkspace())
	}
	hundred := uint32(100)
	o.must(422, "PATCH", wpath, &v1.UpdateWorkspaceRequest{CrrTextKeepDays: &hundred}, nil)
	// MANAGE_RECORDINGS sets the retention without MANAGE_WORKSPACE.
	bob.must(200, "PATCH", wpath, days(30, 365), nil)

	// The default off: the rooms that follow it change (ROOM_UPDATE), the others do not.
	bob.must(200, "PATCH", wpath, &v1.UpdateWorkspaceRequest{CrrDefaultNewRooms: &off}, nil)
	g.wait("ROOM_UPDATE of the inheriting room", func(e *v1.DispatchEvent) bool {
		r := e.GetRoomUpdate().GetRoom()
		return r.GetId() == fresh.GetId() && r.GetRecordingMode() == v1.RecordingMode_RECORDING_MODE_UNSPECIFIED
	})

	// A temporary room: meeting autorecord (mode B), never continuous.
	tr := tempRoom(t, o, wid, &v1.CreateTempRoomRequest{Name: "Встреча", TtlSeconds: 3600, Guests: noGuests()}).GetRoom()
	tpath := "/api/rooms/" + tr.GetId()
	o.must(422, "PATCH", tpath, set(v1.RecordingSetting_RECORDING_SETTING_ON), nil)
	o.must(200, "PATCH", tpath, &v1.UpdateRoomRequest{MeetingAutorecord: v1.RecordingSetting_RECORDING_SETTING_ON}, &ur)
	if ur.GetRoom().GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_MEETING_AUTO || !ur.GetRoom().GetMeetingAutorecord() {
		t.Fatalf("temp room autorecord: %v", ur.GetRoom())
	}
	allowOff := false
	o.must(200, "PATCH", tpath, &v1.UpdateRoomRequest{AllowRecording: &allowOff}, &ur)
	if ur.GetRoom().GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_UNSPECIFIED {
		t.Fatal("allow_recording off keeps the autorecord")
	}
	// Made permanent, it enters continuous recording switched off.
	o.must(200, "PATCH", tpath, &v1.UpdateRoomRequest{MakePermanent: true}, &ur)
	if ur.GetRoom().ContinuousRecording == nil || ur.GetRoom().GetContinuousRecording() {
		t.Fatalf("made permanent: %v", ur.GetRoom().ContinuousRecording)
	}

	// The journal: the owner or VIEW_JOURNALS.
	bob.must(403, "GET", wpath+"/recording-log", nil, nil)
	es := crrLog(t, o, wid)
	kinds := crrKinds(es)
	for _, k := range []string{crr.KindWorkspaceKey, crr.KindDefaultNewRooms, crr.KindRetention, crr.KindRoom, crr.KindRoomMeetingAutorecord} {
		if !slices.Contains(kinds, k) {
			t.Fatalf("journal without %s: %v", k, kinds)
		}
	}
	if es[len(es)-1].GetKind() != crr.KindWorkspaceKey || es[len(es)-1].GetActorId() != o.id || !jsonFlag(es[len(es)-1].GetAfter()) || jsonFlag(es[len(es)-1].GetBefore()) {
		t.Fatalf("oldest entry: %v", es[len(es)-1])
	}
	var roomEntry *v1.RecordingPolicyLogEntry
	for _, e := range es {
		if e.GetKind() == crr.KindRoom && e.GetActorId() == bob.id {
			roomEntry = e
		}
	}
	var after struct{ On *bool }
	if roomEntry == nil || roomEntry.GetRoomId() != old.GetId() || json.Unmarshal([]byte(roomEntry.GetAfter()), &after) != nil || after.On == nil || !*after.On {
		t.Fatalf("room entry: %v", roomEntry)
	}
	var page v1.ListRecordingPolicyLogResponse
	o.must(200, "GET", wpath+"/recording-log?limit=1&before="+es[0].GetId(), nil, &page)
	if len(page.GetEntries()) != 1 || page.GetEntries()[0].GetId() != es[1].GetId() {
		t.Fatalf("second page: %v", page.GetEntries())
	}

	// Plan downgraded: nothing is recorded; the key stays and cannot be switched on again.
	bob.must(200, "PATCH", rpath, set(v1.RecordingSetting_RECORDING_SETTING_ON), nil)
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_TEAM})
	if r := crrRoom(t, o, old.GetId()); r.GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_UNSPECIFIED {
		t.Fatal("recording on Team")
	}
	o.must(200, "PATCH", wpath, &v1.UpdateWorkspaceRequest{CrrEnabled: &off}, nil)
	crrWant(t, "team plan", o, "PATCH", wpath, &v1.UpdateWorkspaceRequest{CrrEnabled: &on}, 409, "CRR_NOT_AVAILABLE")

	// The kill switch (CRR_ENABLED=off) on Business: nothing is recorded, the key does not go on.
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	crrGate(false)
	t.Cleanup(func() { crrGate(true) })
	crrWant(t, "kill switch", o, "PATCH", wpath, &v1.UpdateWorkspaceRequest{CrrEnabled: &on}, 409, "CRR_NOT_AVAILABLE")
	crrGate(true)
	o.must(200, "PATCH", wpath, &v1.UpdateWorkspaceRequest{CrrEnabled: &on}, nil)
	if r := crrRoom(t, o, old.GetId()); r.GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_CONTINUOUS {
		t.Fatal("room not recorded with the key back on")
	}
	// Only the first switch-on freezes the rooms that follow the workspace (ADR-0181 §6.2): the
	// room created while the key was on still follows the workspace after off → on.
	if r := crrRoom(t, o, fresh.GetId()); r.ContinuousRecording != nil {
		t.Fatalf("the key switched on again froze a room: %v", r.GetContinuousRecording())
	}
	crrGate(false)
	if r := crrRoom(t, o, old.GetId()); r.GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_UNSPECIFIED {
		t.Fatal("recording with the kill switch off")
	}
}

// TestViewConversationsGrants (ADR-0181 §6.4): VIEW_CONVERSATIONS is not in ADMINISTRATOR; only
// the workspace owner puts it on a role, assigns such a role or sets it in a room override; the
// owner has it in public rooms; a role carrying it gives it in public rooms, not in private ones;
// every grant is journaled.
func TestViewConversationsGrants(t *testing.T) {
	crrOn(t)
	o, bob, ws, room := setupTeam(t)
	wid := ws.GetId()
	carol := register(t, invite(t, o, wid))
	admin := builtinRole(t, o, wid, v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN)
	if st, _ := setMemberRoles(o, wid, bob.id, admin.GetId()); st != 200 {
		t.Fatalf("bob admin: %d", st)
	}
	vc := perm.ViewConversations
	has := func(u *user, roomID string) bool {
		t.Helper()
		bits, st := roomPerms(t, u, roomID)
		if st != 200 {
			t.Fatalf("room perms: %d", st)
		}
		return perm.Bits(bits).Has(vc)
	}
	if !has(o, room.GetId()) || has(bob, room.GetId()) || has(carol, room.GetId()) {
		t.Fatal("defaults: the owner only")
	}

	// Roles: the owner's alone, an administrator gets 403 OWNER_ONLY.
	rolesPath := "/api/workspaces/" + wid + "/roles"
	crrWant(t, "admin creates an auditor role", bob, "POST", rolesPath, &v1.CreateRoleRequest{Name: "A", Permissions: uint64(vc)}, 403, "OWNER_ONLY")
	aud := newRole(t, o, wid, "Аудитор записей", vc)
	plain := newRole(t, o, wid, "Обычная", 0)
	all := uint64(vc)
	crrWant(t, "admin puts the bit on a role", bob, "PATCH", rolesPath+"/"+plain.GetId(), &v1.UpdateRoleRequest{Permissions: &all}, 403, "OWNER_ONLY")
	if st, _ := setMemberRoles(bob, wid, carol.id, aud.GetId()); st != 403 {
		t.Fatalf("admin assigns the auditor role: %d", st)
	}
	if st, _ := setMemberRoles(o, wid, carol.id, aud.GetId()); st != 200 {
		t.Fatalf("owner assigns the auditor role: %d", st)
	}
	if !has(carol, room.GetId()) {
		t.Fatal("auditor without the bit in a public room")
	}

	// A private room: the role's bit does not reach in, a room override does.
	var cr v1.CreateRoomResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_VOICE, Name: "private", IsPrivate: true}, &cr)
	priv := cr.GetRoom().GetId()
	userOv := func(id string, allow perm.Bits) *v1.RoomPermissionOverride {
		return &v1.RoomPermissionOverride{TargetType: v1.PermissionTargetType_PERMISSION_TARGET_TYPE_USER, TargetId: id, Allow: uint64(allow)}
	}
	o.must(200, "PUT", "/api/rooms/"+priv+"/permissions", &v1.SetRoomPermissionsRequest{Overrides: append(cr.GetRoom().GetPermissionOverrides(), userOv(carol.id, perm.ViewRoom))}, nil)
	if has(carol, priv) {
		t.Fatal("the auditor role reaches into a private room")
	}

	// Room overrides: an administrator cannot give it (not even to themself), the owner can.
	pub := "/api/rooms/" + room.GetId() + "/permissions"
	crrWant(t, "admin allows himself", bob, "PUT", pub, &v1.SetRoomPermissionsRequest{Overrides: []*v1.RoomPermissionOverride{userOv(bob.id, vc)}}, 403, "OWNER_ONLY")
	o.must(200, "PUT", pub, &v1.SetRoomPermissionsRequest{Overrides: []*v1.RoomPermissionOverride{userOv(bob.id, vc)}}, nil)
	if !has(bob, room.GetId()) {
		t.Fatal("admin with a personal allow has no bit")
	}
	// An administrator still edits other overrides as long as the bit stays as it is.
	bob.must(200, "PUT", pub, &v1.SetRoomPermissionsRequest{Overrides: []*v1.RoomPermissionOverride{userOv(bob.id, vc), userOv(carol.id, perm.ManageMessages)}}, nil)
	crrWant(t, "admin drops it", bob, "PUT", pub, &v1.SetRoomPermissionsRequest{}, 403, "OWNER_ONLY")

	// Deleting the auditor role revokes: the owner's alone.
	crrWant(t, "admin deletes the auditor role", bob, "DELETE", rolesPath+"/"+aud.GetId(), nil, 403, "OWNER_ONLY")
	o.must(204, "DELETE", rolesPath+"/"+aud.GetId(), nil, nil)
	if has(carol, room.GetId()) {
		t.Fatal("the bit outlived its role")
	}

	// A role a room override gives the bit to is the owner's to assign too: an administrator
	// would otherwise take the role and read the room.
	o.must(200, "PUT", pub, &v1.SetRoomPermissionsRequest{Overrides: []*v1.RoomPermissionOverride{userOv(bob.id, vc), roleOv(plain.GetId(), vc, 0)}}, nil)
	crrWant(t, "admin assigns a role with a room allow of the bit", bob, "PUT", "/api/workspaces/"+wid+"/members/"+carol.id+"/roles",
		&v1.SetMemberRolesRequest{RoleIds: []string{plain.GetId()}}, 403, "OWNER_ONLY")
	if has(carol, room.GetId()) {
		t.Fatal("the refused role gave the bit")
	}
	if st, _ := setMemberRoles(o, wid, carol.id, plain.GetId()); st != 200 || !has(carol, room.GetId()) {
		t.Fatalf("owner assigns the role with a room allow: %d", st)
	}

	var grants []string
	for _, e := range crrLog(t, o, wid) {
		if e.GetKind() == crr.KindGrant {
			grants = append(grants, e.GetAfter())
		}
	}
	// Created, assigned, the room allow, deleted, the role's room allow, its assignment (newest
	// first).
	if len(grants) != 6 {
		t.Fatalf("grant entries: %v", grants)
	}
	var del struct {
		RoleID            string `json:"role_id"`
		ViewConversations bool   `json:"view_conversations"`
	}
	if json.Unmarshal([]byte(grants[2]), &del) != nil || del.RoleID != aud.GetId() || del.ViewConversations {
		t.Fatalf("delete entry: %s", grants[2])
	}
}

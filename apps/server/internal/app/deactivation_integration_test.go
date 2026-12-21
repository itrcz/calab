//go:build integration

package app_test

import (
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// Disabling a dismissed employee's access (ADR-0197, CBF-329): not a ban. The person leaves and
// no way back under their account works — invitation, open join, adding, email invitation, a
// room link, their own temporary room's link — while an anonymous name-only guest still comes
// in by a room link. The owner's bot does it on the owner's behalf; «Включить обратно» leaves
// no ban.

const errDeactivated = v1.ErrorCode_ERROR_CODE_MEMBER_DEACTIVATED

func TestMemberDeactivation(t *testing.T) {
	o := owner(t)
	ws := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_OPEN)
	wid := ws.GetId()
	path := "/api/workspaces/" + wid
	code := invite(t, o, wid)
	bob, admin, admin2, carol, dave := register(t, code), register(t, code), register(t, code), register(t, code), register(t, code)
	adminRole := v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN
	for _, a := range []*user{admin, admin2} {
		o.must(200, "PATCH", path+"/members/"+a.id, &v1.UpdateMemberRequest{Role: &adminRole}, nil)
	}

	// Rights: as a ban — members cannot, nobody disables the owner, themself, or (as an admin)
	// an admin; a bot is not a person.
	bob.wantErr(403, v1.ErrorCode_ERROR_CODE_FORBIDDEN, "POST", path+"/deactivated/"+carol.id, nil)
	bob.wantErr(403, v1.ErrorCode_ERROR_CODE_FORBIDDEN, "GET", path+"/deactivated", nil)
	bob.wantErr(403, v1.ErrorCode_ERROR_CODE_FORBIDDEN, "DELETE", path+"/deactivated/"+carol.id, nil)
	admin.wantErr(403, v1.ErrorCode_ERROR_CODE_FORBIDDEN, "POST", path+"/deactivated/"+o.id, nil)
	admin.wantErr(403, v1.ErrorCode_ERROR_CODE_FORBIDDEN, "POST", path+"/deactivated/"+admin2.id, nil)
	admin.wantErr(403, v1.ErrorCode_ERROR_CODE_FORBIDDEN, "POST", path+"/deactivated/"+admin.id, nil)
	admin.wantErr(404, v1.ErrorCode_ERROR_CODE_NOT_FOUND, "POST", path+"/deactivated/00000000-0000-0000-0000-000000000001", nil)

	// Carol's own things in the workspace: a temporary room with its link, a bot with a token.
	own := tempRoom(t, carol, wid, &v1.CreateTempRoomRequest{Name: "Диталир", TtlSeconds: 3600, Guests: noGuests()})
	botsRole := newRole(t, o, wid, "bots", perm.ManageBots|perm.InviteMembers)
	if st, _ := setMemberRoles(o, wid, carol.id, botsRole.GetId()); st != 200 {
		t.Fatalf("assign bots role: %d", st)
	}
	carolBot := createBot(t, carol, wid, "carolbot")
	carolBot.must(200, "GET", path, nil, nil)
	// Her bot from her own workspace, added here by the owner.
	home := createWorkspace(t, carol, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()
	awayBot := createBot(t, carol, home, "carolaway")
	o.must(201, "POST", path+"/bots/add", &v1.AddBotRequest{BotUserId: awayBot.id}, nil)
	awayBot.must(200, "GET", path, nil, nil)
	// An invite link Carol made here: it goes with her access, the owner's links stay.
	carolCode := invite(t, carol, wid)
	// A room link the owner shares with outsiders.
	var tr v1.CreateRoomResponse
	o.must(201, "POST", path+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_TEXT, Name: "outside"}, &tr)
	var link v1.CreateRoomInviteResponse
	o.must(201, "POST", "/api/rooms/"+tr.GetRoom().GetId()+"/invites", &v1.CreateRoomInviteRequest{}, &link)

	// The owner's dismissal robot: a bot acting on the owner's behalf.
	robot := createBot(t, o, wid, "offboarding")
	if st, _ := setActsAsOwner(o, wid, robot.id, true); st != 200 {
		t.Fatalf("acts_as_owner: %d", st)
	}
	ob := asOwner(robot)

	gAdmin := dialGW(t)
	gAdmin.identify(admin.token)
	gBob := dialGW(t)
	gBob.identify(bob.token)
	gCarol := dialGW(t)
	gCarol.identify(carol.token)

	// The preview for the confirmation: both bots and the one link, nothing changed yet.
	var pv v1.DeactivationPreview
	admin.must(200, "GET", path+"/deactivated/"+carol.id+"/preview", nil, &pv)
	if len(pv.GetBots()) != 2 || pv.GetRevokedInvites() != 1 {
		t.Fatalf("preview: %v", &pv)
	}
	bob.wantErr(403, v1.ErrorCode_ERROR_CODE_FORBIDDEN, "GET", path+"/deactivated/"+carol.id+"/preview", nil)
	carolBot.must(200, "GET", path, nil, nil)

	var dr v1.DeactivateMemberResponse
	ob.must(201, "POST", path+"/deactivated/"+carol.id, nil, &dr)
	if d := dr.GetDeactivation(); d.GetUser().GetId() != carol.id || d.GetDeactivatedBy() != o.id || d.GetCreatedAt() == nil {
		t.Fatalf("deactivation: %v", &dr)
	}
	effects := map[string]v1.DeactivationBotAction{}
	for _, b := range dr.GetBots() {
		effects[b.GetBotUserId()] = b.GetAction()
	}
	if dr.GetRevokedInvites() != 1 || len(effects) != 2 ||
		effects[carolBot.id] != v1.DeactivationBotAction_DEACTIVATION_BOT_ACTION_TOKEN_REVOKED ||
		effects[awayBot.id] != v1.DeactivationBotAction_DEACTIVATION_BOT_ACTION_REMOVED {
		t.Fatalf("deactivation effects: %v", &dr)
	}
	// Her link no longer admits a fresh account of hers; the owner's link still works.
	other := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()
	fresh := register(t, invite(t, o, other))
	fresh.wantErr(404, v1.ErrorCode_ERROR_CODE_INVITE_INVALID, "POST", "/api/invites/"+carolCode+"/join", nil)
	fresh.must(200, "POST", "/api/invites/"+code+"/join", nil, nil)
	gAdmin.wait("DEACTIVATION_ADD", func(e *v1.DispatchEvent) bool {
		return e.GetWorkspaceDeactivationAdd().GetDeactivation().GetUser().GetId() == carol.id
	})
	gBob.wait("MEMBER_REMOVE (deactivated)", func(e *v1.DispatchEvent) bool {
		rm := e.GetWorkspaceMemberRemove()
		return rm.GetUserId() == carol.id && rm.GetFormer().GetReason() == v1.FormerMemberReason_FORMER_MEMBER_REASON_DEACTIVATED
	})
	gBob.quiet("DEACTIVATION_ADD to a member", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetWorkspaceDeactivationAdd() != nil })
	gCarol.wait("WORKSPACE_DELETE (deactivated)", func(e *v1.DispatchEvent) bool {
		return e.GetWorkspaceDelete().GetWorkspaceId() == wid && e.GetWorkspaceDelete().GetDeactivated()
	})
	carol.wantErr(404, v1.ErrorCode_ERROR_CODE_NOT_FOUND, "GET", path, nil)
	// Her bot's token no longer works anywhere; the bot itself stays.
	if st := carolBot.do("GET", path, nil, nil); st != 401 {
		t.Fatalf("carol's bot after deactivation: %d (%s)", st, carolBot.lastBody)
	}
	// Her bot from elsewhere left with her, works at home, and is not added back while her
	// access is disabled: its token is hers.
	if st := awayBot.do("GET", path, nil, nil); st == 200 {
		t.Fatalf("carol's foreign bot still reads the workspace: %s", awayBot.lastBody)
	}
	awayBot.must(200, "GET", "/api/workspaces/"+home, nil, nil)
	o.wantErr(403, errDeactivated, "POST", path+"/bots/add", &v1.AddBotRequest{BotUserId: awayBot.id})
	// A disabled access is not a ban: the ban routes do not see or lift it.
	admin.wantErr(404, v1.ErrorCode_ERROR_CODE_NOT_FOUND, "DELETE", path+"/bans/"+carol.id, nil)
	// Again: idempotent.
	ob.must(200, "POST", path+"/deactivated/"+carol.id, nil, nil)

	// No way back under her account.
	carol.wantErr(403, errDeactivated, "POST", "/api/invites/"+code+"/join", nil)
	carol.wantErr(403, errDeactivated, "POST", path+"/join", nil)
	carol.wantErr(403, errDeactivated, "POST", "/api/room-invites/"+link.GetInvite().GetCode()+"/join", &v1.JoinRoomInviteRequest{})
	carol.wantErr(403, errDeactivated, "POST", "/api/room-invites/"+own.GetInviteCode()+"/join", &v1.JoinRoomInviteRequest{})
	// A manager trying to bring her back is told the same: re-enable first.
	o.wantErr(403, errDeactivated, "POST", path+"/members", &v1.AddMemberRequest{UserId: carol.id})
	o.wantErr(403, errDeactivated, "POST", path+"/invites/email", &v1.CreateEmailInviteRequest{Email: carol.email})
	// But anyone without an account still comes in by name through a room link.
	gc := newClient(t)
	gc.must(201, "POST", "/api/room-invites/"+link.GetInvite().GetCode()+"/join", &v1.JoinRoomInviteRequest{Nickname: "Сюта"}, nil)

	// Lists: «Отключённые» (with the date and who), not «Забаненные»; former members say so.
	var ld v1.ListDeactivatedMembersResponse
	admin.must(200, "GET", path+"/deactivated", nil, &ld)
	if len(ld.GetDeactivated()) != 1 || ld.GetDeactivated()[0].GetUser().GetId() != carol.id || ld.GetDeactivated()[0].GetDeactivatedBy() != o.id {
		t.Fatalf("deactivated: %v", &ld)
	}
	var lb v1.ListBansResponse
	admin.must(200, "GET", path+"/bans", nil, &lb)
	if len(lb.GetBans()) != 0 {
		t.Fatalf("a deactivation is not a ban: %v", &lb)
	}
	var lf v1.ListFormerMembersResponse
	admin.must(200, "GET", path+"/former-members", nil, &lf)
	found := false
	for _, f := range lf.GetMembers() {
		if f.GetUser().GetUserId() == carol.id {
			found = f.GetUser().GetReason() == v1.FormerMemberReason_FORMER_MEMBER_REASON_DEACTIVATED && f.GetRemovedBy() == o.id
		}
	}
	if !found {
		t.Fatalf("former members: %v", &lf)
	}

	// A former member (left earlier) is disabled too; a banned one is a conflict.
	dave.must(204, "DELETE", path+"/members/@me", nil, nil)
	admin.must(201, "POST", path+"/deactivated/"+dave.id, nil, nil)
	dave.wantErr(403, errDeactivated, "POST", path+"/join", nil)
	admin.must(201, "POST", path+"/bans", &v1.CreateBanRequest{UserId: bob.id}, nil)
	admin.wantErr(409, v1.ErrorCode_ERROR_CODE_CONFLICT, "POST", path+"/deactivated/"+bob.id, nil)
	// A ban replaces a deactivation; lifting the ban then leaves nothing.
	admin.must(201, "POST", path+"/bans", &v1.CreateBanRequest{UserId: dave.id}, nil)
	dave.wantErr(403, v1.ErrorCode_ERROR_CODE_BANNED, "POST", path+"/join", nil)
	admin.wantErr(404, v1.ErrorCode_ERROR_CODE_NOT_FOUND, "DELETE", path+"/deactivated/"+dave.id, nil)
	admin.must(204, "DELETE", path+"/bans/"+dave.id, nil, nil)

	// «Включить обратно» on behalf of the owner: no ban is left, she may be invited again.
	ob.must(204, "DELETE", path+"/deactivated/"+carol.id, nil, nil)
	gAdmin.wait("DEACTIVATION_REMOVE", func(e *v1.DispatchEvent) bool { return e.GetWorkspaceDeactivationRemove().GetUserId() == carol.id })
	ob.wantErr(404, v1.ErrorCode_ERROR_CODE_NOT_FOUND, "DELETE", path+"/deactivated/"+carol.id, nil)
	carol.wantErr(404, v1.ErrorCode_ERROR_CODE_NOT_FOUND, "GET", path, nil) // not restored by itself
	carol.must(200, "POST", "/api/invites/"+code+"/join", nil, nil)
	carol.must(200, "GET", path, nil, nil)
	o.must(201, "POST", path+"/bots/add", &v1.AddBotRequest{BotUserId: awayBot.id}, nil)
	admin.must(200, "GET", path+"/deactivated", nil, &ld)
	if len(ld.GetDeactivated()) != 0 {
		t.Fatalf("deactivated after re-enable: %v", &ld)
	}
}

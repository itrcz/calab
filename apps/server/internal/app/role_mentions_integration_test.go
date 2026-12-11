//go:build integration

package app_test

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/notifications"
	"github.com/calaba/calaba/server/internal/perm"
)

// TestRoleMentions (CBF-268, ADR-0188): "@&<role_id>" mentions the holders of a mentionable role
// (any role with MENTION_EVERYONE) who see the room, never the author; the server expands it at
// send time into direct mention rows, so the inbox, counters and push read it like @<user_id>.
func TestRoleMentions(t *testing.T) {
	o := owner(t)
	ws := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	wid := ws.GetId()
	code := invite(t, o, wid)
	ann, bob, carl, dave := register(t, code), register(t, code), register(t, code), register(t, code)
	base := "/api/workspaces/" + wid + "/roles"
	design, secret := newRole(t, o, wid, "design", 0), newRole(t, o, wid, "secret", 0)
	on := true
	o.must(200, "PATCH", base+"/"+design.GetId(), &v1.UpdateRoleRequest{Mentionable: &on}, nil)
	for _, u := range []*user{ann, bob, carl} {
		ids := []string{design.GetId()}
		if u == ann {
			ids = append(ids, secret.GetId())
		}
		if st, _ := setMemberRoles(o, wid, u.id, ids...); st != 200 {
			t.Fatalf("assign roles: %d", st)
		}
	}
	general := textRoom(t, o, wid, "general", false)
	ctx := context.Background()
	rows := func(msg *v1.Message) []string {
		t.Helper()
		r, err := testDB.Pool.Query(ctx, "SELECT user_id::text FROM message_mentions WHERE message_id = $1 ORDER BY 1", msg.GetId())
		if err != nil {
			t.Fatal(err)
		}
		defer r.Close()
		var out []string
		for r.Next() {
			var s string
			if err := r.Scan(&s); err != nil {
				t.Fatal(err)
			}
			out = append(out, s)
		}
		return out
	}
	want := func(name string, msg *v1.Message, us ...*user) {
		t.Helper()
		var ids []string
		for _, u := range us {
			ids = append(ids, u.id)
		}
		slices.Sort(ids)
		if got := rows(msg); !slices.Equal(got, ids) {
			t.Errorf("%s: mentioned %v, want %v", name, got, ids)
		}
	}

	// A member mentions a mentionable role: its holders, not the author (bob holds it), not dave.
	m1 := send(t, bob, general, "review please @&"+design.GetId(), "")
	want("mentionable role", m1, ann, carl)
	// A role that is not mentionable is plain text for a member, a role for the owner
	// (MENTION_EVERYONE); an unknown role, or one in code, is plain text for anybody.
	want("not mentionable, member", send(t, bob, general, "@&"+secret.GetId(), ""))
	want("not mentionable, owner", send(t, o, general, "@&"+secret.GetId(), ""), ann)
	want("unknown role", send(t, o, general, "@&"+uuid.NewString(), ""))
	want("in code", send(t, o, general, "`@&"+design.GetId()+"`", ""))
	// A direct mention and the role together: one row each.
	want("role + direct", send(t, bob, general, "@"+ann.id+" @&"+design.GetId(), ""), ann, carl)

	// A private room: only the holders who see it (ann is invited; carl and bob are not).
	var cr v1.CreateRoomResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/rooms", &v1.CreateRoomRequest{
		Type: v1.RoomType_ROOM_TYPE_TEXT, Name: "secret", IsPrivate: true, MemberIds: []string{ann.id},
	}, &cr)
	want("private room", send(t, o, cr.GetRoom().GetId(), "@&"+design.GetId()+" plans", ""), ann)

	// A bot follows the same rule.
	b := createBot(t, o, wid, "notifier")
	var bm v1.CreateMessageResponse
	b.must(201, "POST", "/api/rooms/"+general+"/messages", &v1.CreateMessageRequest{Content: "build failed @&" + design.GetId()}, &bm)
	want("bot sender", bm.GetMessage(), ann, bob, carl)
	b.must(201, "POST", "/api/rooms/"+general+"/messages", &v1.CreateMessageRequest{Content: "@&" + secret.GetId()}, &bm)
	want("bot, not mentionable", bm.GetMessage())

	// The inbox and the counters read the rows.
	var inbox v1.ListMessagesResponse
	carl.must(200, "GET", "/api/me/mentions?workspace_id="+wid, nil, &inbox)
	if !slices.ContainsFunc(inbox.GetMessages(), func(m *v1.Message) bool { return m.GetId() == m1.GetId() }) {
		t.Errorf("carl's inbox lacks the role mention: %v", inbox.GetMessages())
	}
	dave.must(200, "GET", "/api/me/mentions?workspace_id="+wid, nil, &inbox)
	if len(inbox.GetMessages()) != 0 {
		t.Errorf("dave (no role) has mentions: %v", inbox.GetMessages())
	}
	var count uint32
	for _, rs := range dialGW(t).identify(carl.token).GetReadStates() {
		if rs.GetRoomId() == general {
			count = rs.GetMentionCount()
		}
	}
	if count != 3 { // m1, role + direct, the bot's
		t.Errorf("carl's mention counter: %d, want 3", count)
	}

	// A muted recipient keeps the mention (counters) but is not notified, like a direct mention.
	carl.must(200, "PUT", "/api/rooms/"+general+"/notifications", &v1.UpdateRoomNotificationSettingsRequest{
		MutedUntil: timestamppb.New(time.Now().Add(time.Hour)),
	}, nil)
	wsID := uuid.MustParse(wid)
	for name, u := range map[string]*user{"ann": ann, "carl (muted)": carl} {
		f, err := testDB.Q.PushMessageFacts(ctx, sqlc.PushMessageFactsParams{
			MessageID: uuid.MustParse(m1.GetId()), UserID: uuid.MustParse(u.id), RoomID: uuid.MustParse(general), WorkspaceID: &wsID,
		})
		if err != nil {
			t.Fatal(err)
		}
		notifies := notifications.Notifies(notifications.Facts{
			Mention: f.Mentioned, RoomMuted: f.RoomMuted, WorkspaceMuted: f.WorkspaceMuted,
			Room:      notifications.LevelFromDB(f.RoomLevel, v1.NotificationLevel_NOTIFICATION_LEVEL_INHERIT),
			Workspace: notifications.LevelFromDB(f.WorkspaceLevel, v1.NotificationLevel_NOTIFICATION_LEVEL_MENTIONS),
		})
		if !f.Mentioned || notifies != (u == ann) {
			t.Errorf("%s: mentioned %v notifies %v", name, f.Mentioned, notifies)
		}
	}

	// The built-in member role is everybody: flagged or not, only MENTION_EVERYONE mentions it
	// (it would be @everyone for a rank-and-file member otherwise).
	base1 := builtinRole(t, o, wid, v1.WorkspaceRole_WORKSPACE_ROLE_MEMBER)
	o.must(200, "PATCH", base+"/"+base1.GetId(), &v1.UpdateRoleRequest{Mentionable: &on}, nil)
	want("built-in member role, member", sendRetry(t, bob, general, "@&"+base1.GetId()))
	want("built-in member role, owner", sendRetry(t, o, general, "@&"+base1.GetId()), ann, bob, carl, dave, &user{id: b.id})

	// A guest's role token is plain text: a guest sees only the people of its rooms.
	guestRole := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+dave.id, &v1.UpdateMemberRequest{Role: &guestRole}, nil)
	o.must(200, "PUT", "/api/rooms/"+general+"/permissions", &v1.SetRoomPermissionsRequest{Overrides: []*v1.RoomPermissionOverride{
		userOv(dave.id, perm.ViewRoom|perm.SendMessages, 0),
	}}, nil)
	want("guest sender", send(t, dave, general, "@&"+design.GetId(), ""))
	want("guest sender, direct", send(t, dave, general, "@"+ann.id, ""), ann)

	// An edit recomputes (like @<user_id>): the token gone, the rows go; back, they return.
	bob.must(200, "PATCH", "/api/messages/"+m1.GetId(), &v1.UpdateMessageRequest{Content: "never mind"}, nil)
	want("edited away", m1)
	bob.must(200, "PATCH", "/api/messages/"+m1.GetId(), &v1.UpdateMessageRequest{Content: "again @&" + design.GetId()}, nil)
	want("edited back", m1, ann, carl)

	// Turning the flag off: new mentions by a member are plain text, sent ones stay.
	off := false
	o.must(200, "PATCH", base+"/"+design.GetId(), &v1.UpdateRoleRequest{Mentionable: &off}, nil)
	want("flag off", sendRetry(t, bob, general, "@&"+design.GetId()))
	want("sent before the flag went off", m1, ann, carl)

	// A deleted role: the sent message keeps its text and its mentions; new ones notify nobody.
	o.must(204, "DELETE", base+"/"+design.GetId(), nil, nil)
	want("after the role is deleted", m1, ann, carl)
	want("deleted role", sendRetry(t, o, general, "@&"+design.GetId()))
	var got v1.ListMessagesResponse
	ann.must(200, "GET", "/api/me/mentions?workspace_id="+wid, nil, &got)
	if !slices.ContainsFunc(got.GetMessages(), func(m *v1.Message) bool {
		return m.GetId() == m1.GetId() && m.GetContent() == "again @&"+design.GetId()
	}) {
		t.Errorf("ann's inbox after the role was deleted: %v", got.GetMessages())
	}
}

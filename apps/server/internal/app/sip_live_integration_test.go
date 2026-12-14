//go:build integration

package app_test

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/rtc"
)

// TestSIPLiveAudience (ADR-0128 as amended by CBF-314 R3): the live calls (GET …/sip/calls) and
// SIP_CALLS_CHANGED go to MANAGE_INTEGRATIONS or VIEW_JOURNALS — the number whole only with
// VIEW_JOURNALS, caller ID to people with it only — never to a plain member, a guest or a
// member of another workspace (404, as a workspace that does not exist); a bot reads them only
// with MANAGE_INTEGRATIONS, without caller ID, and never gets the event; a role given or taken,
// or a role that loses the bit, counts for a session that is already connected.
func TestSIPLiveAudience(t *testing.T) {
	ctx := context.Background()
	a, server, _, _ := inboundApp(t)
	o := owner(t)
	wid := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	base := "/api/workspaces/" + wid + "/sip"
	bob := register(t, invite(t, o, wid))   // the number the calls ring
	jo := register(t, invite(t, o, wid))    // VIEW_JOURNALS without MANAGE_INTEGRATIONS
	dave := register(t, invite(t, o, wid))  // MANAGE_INTEGRATIONS without VIEW_JOURNALS
	carol := register(t, invite(t, o, wid)) // a plain member, later given VIEW_JOURNALS
	journals := newRole(t, o, wid, "Журналы", perm.ViewJournals)
	tel := newRole(t, o, wid, "Телефония", perm.ManageIntegrations)
	for _, r := range []struct{ who, role string }{{jo.id, journals.GetId()}, {dave.id, tel.GetId()}} {
		if st, _ := setMemberRoles(o, wid, r.who, r.role); st != 200 {
			t.Fatalf("role of %s: %d", r.who, st)
		}
	}
	rid := textRoom(t, o, wid, "general", false)
	link := roomLink(t, o, rid, &v1.CreateRoomInviteRequest{})
	gina := register(t, invite(t, o, createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()))
	gina.must(200, "POST", "/api/room-invites/"+link.GetCode()+"/join", nil, nil)
	// A guest given VIEW_JOURNALS by a role still sees nothing.
	if st, _ := setMemberRoles(o, wid, gina.id, journals.GetId()); st != 200 {
		t.Logf("a guest's role: %d (refused is fine too)", st)
	}
	b := createBot(t, o, wid, "Watcher")
	giveBot(t, o, wid, b, "Журналы бота", perm.ViewJournals)

	// A member of another workspace only.
	eve := register(t, invite(t, o, createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()))

	oG, eveG := dialGW(t), dialGW(t)
	oG.identify(o.token)
	eveG.identify(eve.token)
	joG, daveG, bobG, carolG, ginaG, botG := dialGW(t), dialGW(t), dialGW(t), dialGW(t), dialGW(t), dialGW(t)
	joG.identify(jo.token)
	daveG.identify(dave.token)
	bobG.identify(bob.token)
	carolG.identify(carol.token)
	ginaG.identify(gina.token)
	botG.identify(b.token)
	changed := func(e *v1.DispatchEvent) bool { return e.GetSipCallsChanged().GetWorkspaceId() == wid }
	anyChanged := func(e *v1.DispatchEvent) bool { return e.GetSipCallsChanged() != nil }

	o.must(200, "PUT", base, &v1.PutSipSettingsRequest{Enabled: true, Provider: "Zadarma", Host: "203.0.113.10", CallerId: "+74951239914"}, nil)
	var ext v1.SipExtensionResponse
	o.must(201, "POST", base+"/extensions", &v1.CreateSipExtensionRequest{Number: "101", UserId: bob.id}, &ext)
	toBob := &v1.SipRouteTarget{Kind: v1.SipRouteKind_SIP_ROUTE_KIND_EXTENSION, Id: ext.GetExtension().GetId()}
	pushHTTP(t, server, o, 200, "PUT", base+"/inbound", &v1.PutSipInboundRequest{Enabled: true, Target: toBob}, nil)
	o.must(201, "POST", base+"/contacts", &v1.SipContactInput{Name: "Анна Петрова", Company: "ООО Ромашка",
		Phones: []*v1.SipContactPhone{{Number: "+79169914001"}}}, nil)
	ring := func(number string) string {
		t.Helper()
		room := rtc.InboundRoomPrefix(uuid.MustParse(wid)) + "_" + number + "_" + uniq("")
		if err := a.SIP.Inbound(ctx, rtc.EventParticipantJoined, room, inboundLine(number)); err != nil {
			t.Fatal(err)
		}
		return bobG.wait("ring "+number, func(e *v1.DispatchEvent) bool {
			return e.GetSipInboundRing().GetCall().GetNumber() == number
		}).GetSipInboundRing().GetCall().GetId()
	}

	// A call rings bob: the event to VIEW_JOURNALS and MANAGE_INTEGRATIONS, nobody else.
	cid := ring("+79169914001")
	joG.wait("SIP_CALLS_CHANGED to VIEW_JOURNALS", changed)
	daveG.wait("SIP_CALLS_CHANGED to MANAGE_INTEGRATIONS", changed)
	oG.wait("SIP_CALLS_CHANGED to the owner", changed)
	for _, q := range []struct {
		g    *gw
		what string
	}{{carolG, "a plain member"}, {ginaG, "a guest"}, {botG, "a bot"}, {bobG, "the member it rings"}, {eveG, "another workspace's member"}} {
		q.g.quiet("SIP_CALLS_CHANGED to "+q.what, 300*time.Millisecond, anyChanged)
	}

	// The list: whole for VIEW_JOURNALS, masked without it, refused to the rest.
	var full v1.ListSipActiveCallsResponse
	pushHTTP(t, server, jo, 200, "GET", base+"/calls", nil, &full)
	if len(full.GetCalls()) != 1 {
		t.Fatalf("jo's live calls: %v", full.GetCalls())
	}
	// The owner (every bit): whole, as the journal reader.
	var own v1.ListSipActiveCallsResponse
	pushHTTP(t, server, o, 200, "GET", base+"/calls", nil, &own)
	if len(own.GetCalls()) != 1 || own.GetCalls()[0].GetNumberMasked() || own.GetCalls()[0].GetCall().GetCallerName() != "Анна Петрова" {
		t.Fatalf("the owner's live calls: %v", own.GetCalls())
	}
	if c := full.GetCalls()[0]; c.GetCall().GetId() != cid || c.GetNumberMasked() || c.GetCall().GetNumber() != "+79169914001" ||
		c.GetStep() != v1.SipActiveStep_SIP_ACTIVE_STEP_RINGING || c.GetCall().GetCallerName() != "Анна Петрова" || c.GetCall().GetCallerCompany() != "ООО Ромашка" {
		t.Fatalf("whole for VIEW_JOURNALS, with the caller's name: %v", c)
	}
	var masked v1.ListSipActiveCallsResponse
	pushHTTP(t, server, dave, 200, "GET", base+"/calls", nil, &masked)
	if len(masked.GetCalls()) != 1 {
		t.Fatalf("dave's live calls: %v", masked.GetCalls())
	}
	if c := masked.GetCalls()[0]; !c.GetNumberMasked() || c.GetCall().GetNumber() != "+7916*****01" ||
		c.GetCall().GetParticipantIdentity() != "" || c.GetCall().GetProviderCallId() != "" || c.GetCall().GetCallerName() != "" ||
		c.GetCall().GetCallerCompany() != "" || c.GetCall().GetContactId() != "" || c.GetCall().GetCallerUserId() != "" ||
		c.GetCall().GetId() != cid || c.GetStep() != v1.SipActiveStep_SIP_ACTIVE_STEP_RINGING ||
		strings.Contains(protojson.Format(c), "9914001") || strings.Contains(protojson.Format(c), "Петрова") || strings.Contains(protojson.Format(c), "Ромашка") {
		t.Fatalf("masked without VIEW_JOURNALS: %v", c)
	}
	// Another workspace's member: 404, the same as for a workspace that does not exist.
	pushHTTP(t, server, eve, 404, "GET", base+"/calls", nil, nil)
	pushHTTP(t, server, eve, 404, "GET", "/api/workspaces/"+uuid.NewString()+"/sip/calls", nil, nil)
	pushHTTP(t, server, carol, 403, "GET", base+"/calls", nil, nil)
	pushHTTP(t, server, bob, 403, "GET", base+"/calls", nil, nil)
	pushHTTP(t, server, gina, 403, "GET", base+"/calls", nil, nil)
	pushHTTP(t, server, o, 404, "GET", "/api/workspaces/"+uuid.NewString()+"/sip/calls", nil, nil)
	// A bot: VIEW_JOURNALS is not enough (people only); MANAGE_INTEGRATIONS as before, masked.
	if st := b.do("GET", base+"/calls", nil, nil); st != 403 {
		t.Fatalf("a bot with VIEW_JOURNALS: %d", st)
	}
	giveBot(t, o, wid, b, "Телефония бота", perm.ManageIntegrations)
	var botList v1.ListSipActiveCallsResponse
	b.must(200, "GET", base+"/calls", nil, &botList)
	// The bot has both bits now: the number whole, as before R3 — and no caller ID (people only).
	if len(botList.GetCalls()) != 1 {
		t.Fatalf("a bot with MANAGE_INTEGRATIONS and VIEW_JOURNALS: %v", botList.GetCalls())
	}
	if c := botList.GetCalls()[0].GetCall(); c.GetNumber() != "+79169914001" || c.GetCallerName() != "" || c.GetCallerCompany() != "" ||
		c.GetContactId() != "" || c.GetCallerUserId() != "" {
		t.Fatalf("a bot's live call: the number, no caller ID: %v", c)
	}

	// A role given to a connected member counts at once: carol gets the next change and the list.
	if st, _ := setMemberRoles(o, wid, carol.id, journals.GetId()); st != 200 {
		t.Fatalf("carol's role: %d", st)
	}
	carolG.wait("carol's new role", func(e *v1.DispatchEvent) bool {
		m := e.GetWorkspaceMemberUpdate().GetMember()
		return m.GetUser().GetId() == carol.id && slices.Contains(m.GetRoleIds(), journals.GetId())
	})
	pushHTTP(t, server, bob, 204, "POST", "/api/sip/inbound/"+cid+"/decline", nil, nil)
	carolG.wait("SIP_CALLS_CHANGED after VIEW_JOURNALS was given", changed)
	joG.wait("SIP_CALLS_CHANGED on the end", changed)
	var none v1.ListSipActiveCallsResponse
	pushHTTP(t, server, carol, 200, "GET", base+"/calls", nil, &none)
	if len(none.GetCalls()) != 0 {
		t.Fatalf("live calls after the end: %v", none.GetCalls())
	}

	// And taken away: nothing more.
	if st, _ := setMemberRoles(o, wid, carol.id); st != 200 {
		t.Fatalf("carol's role taken: %d", st)
	}
	carolG.wait("carol's role taken", func(e *v1.DispatchEvent) bool {
		m := e.GetWorkspaceMemberUpdate().GetMember()
		return m.GetUser().GetId() == carol.id && !slices.Contains(m.GetRoleIds(), journals.GetId())
	})
	cid2 := ring("+79169914002")
	joG.wait("SIP_CALLS_CHANGED, second call", changed)
	carolG.quiet("SIP_CALLS_CHANGED after VIEW_JOURNALS was taken", 300*time.Millisecond, anyChanged)
	// The bot holds both bits by now: still no event (it reads the endpoint itself).
	botG.quiet("SIP_CALLS_CHANGED to a bot with MANAGE_INTEGRATIONS", 300*time.Millisecond, anyChanged)
	pushHTTP(t, server, carol, 403, "GET", base+"/calls", nil, nil)

	// The role itself loses the bit: its holder (jo), connected, is out at once too.
	none64 := uint64(0)
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/roles/"+journals.GetId(), &v1.UpdateRoleRequest{Permissions: &none64}, nil)
	joG.wait("the role lost VIEW_JOURNALS", func(e *v1.DispatchEvent) bool {
		r := e.GetRoleUpdate().GetRole()
		return r.GetId() == journals.GetId() && r.GetPermissions() == 0
	})
	pushHTTP(t, server, bob, 204, "POST", "/api/sip/inbound/"+cid2+"/decline", nil, nil)
	bobG.wait("the second call ended", func(e *v1.DispatchEvent) bool {
		c := e.GetSipJournalEntry().GetEntry().GetCall()
		return c.GetId() == cid2 && c.GetEndedAt() != nil
	})
	joG.quiet("SIP_CALLS_CHANGED after the role lost VIEW_JOURNALS", 300*time.Millisecond, anyChanged)
	pushHTTP(t, server, jo, 403, "GET", base+"/calls", nil, nil)
}

//go:build integration

package app_test

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// The `conversations` scope (ADR-0181 addendum 2026-12-07): agents read the archive only with the
// person's own grant, and then exactly what the person reads.

// mcpConnect connects u's MCP client through OAuth and returns the access token and the id of the
// MCP session.
func mcpConnect(t *testing.T, u *user) (access, sid string) {
	t.Helper()
	cid := mcpRegister(t, mcpTestRedirect)
	f := mcpAuthorize(t, cid)
	access, _ = mcpExchange(t, f, codeOf(t, f.consent(t, u.token, f.cookie, true, 200)))
	var ls v1.ListSessionsResponse
	u.must(200, "GET", "/api/me/sessions", nil, &ls)
	for _, s := range ls.GetSessions() {
		if strings.HasPrefix(s.GetDeviceName(), "MCP · ") {
			if s.GetMcpConversations() {
				t.Fatalf("a new MCP connection has the conversations scope: %v", s)
			}
			sid = s.GetId()
		}
	}
	if sid == "" {
		t.Fatal("no MCP session")
	}
	return access, sid
}

// mcpToolRes calls a tool with an MCP session's token: the text and whether it is an error.
func mcpToolRes(t *testing.T, access, name string, args map[string]any) (string, bool) {
	t.Helper()
	st, out, _ := mcpCall(t, access, "tools/call", map[string]any{"name": name, "arguments": args})
	res, _ := out["result"].(map[string]any)
	if st != 200 || res == nil {
		t.Fatalf("%s: %d %v", name, st, out)
	}
	isErr, _ := res["isError"].(bool)
	return res["content"].([]any)[0].(map[string]any)["text"].(string), isErr
}

type convList struct {
	Conversations []struct {
		ID, Room, When, Summary string
		People                  []string
		Partial                 bool
		Remarks                 int
	}
}

type convRead struct {
	ID, When, Summary string
	Partial           bool
	Remarks           []struct{ At, Who, Text string }
}

func TestMCPConversationsScope(t *testing.T) {
	crrOn(t)
	o, bob, ws, room := setupTeam(t)
	wid, rid := ws.GetId(), room.GetId()
	code := invite(t, o, wid)
	carol, dave, aud := register(t, code), register(t, code), register(t, code)
	if st, _ := setMemberRoles(o, wid, aud.id, newRole(t, o, wid, "Аудитор записей", perm.ViewConversations).GetId()); st != 200 {
		t.Fatalf("auditor role: %d", st)
	}
	// Bob is there all along; carol comes in for her remark only.
	conv, _ := crrSeed(t, wid, rid,
		[]crrRemark{{bob.id, 1, "начинаем планёрку"}, {carol.id, 30, "дизайн готов к релизу"}, {bob.id, 50, "релиз в пятницу"}},
		[]crrPresence{{bob.id, 0, -1}, {carol.id, 29, 31}})
	room2 := voiceRoom(t, o, wid, "без carol", 0)
	crrSeed(t, wid, room2, []crrRemark{{bob.id, 2, "секрет"}}, []crrPresence{{bob.id, 0, -1}})
	listArgs := map[string]any{"from": time.Now().Add(-3 * time.Hour).UTC().Format(time.RFC3339)}

	// 1. A person's MCP connection: nothing without the grant, whatever the tool.
	access, sid := mcpConnect(t, carol)
	for _, c := range []struct {
		tool string
		args map[string]any
	}{
		{"conversations", listArgs},
		{"conversations", map[string]any{"room": rid}},
		{"conversation", map[string]any{"conversation": conv.String()}},
	} {
		if text, isErr := mcpToolRes(t, access, c.tool, c.args); !isErr || !strings.Contains(text, "CONVERSATIONS_NOT_GRANTED") {
			t.Fatalf("no scope, %s %v: %s", c.tool, c.args, text)
		}
	}
	// Only the person in the app grants it: not another person, not the MCP token itself.
	on, off := true, false
	bob.must(404, "PATCH", "/api/me/sessions/"+sid, &v1.UpdateSessionRequest{McpConversations: &on}, nil)
	carol.must(404, "PATCH", "/api/me/sessions/"+carol.session, &v1.UpdateSessionRequest{McpConversations: &on}, nil) // an app session
	if st, e := (&client{t: t, token: access}).apiErrBody("PATCH", "/api/me/sessions/"+sid, &v1.UpdateSessionRequest{McpConversations: &on}); st != 403 || e.GetReason() != "MCP_TOKEN" {
		t.Fatalf("the MCP token grants itself: %d %v", st, e)
	}
	var sess v1.Session
	carol.must(200, "PATCH", "/api/me/sessions/"+sid, &v1.UpdateSessionRequest{McpConversations: &on}, &sess)
	if !sess.GetMcpConversations() {
		t.Fatalf("granted: %v", &sess)
	}

	// 2. With the scope: exactly carol's archive — the conversation she was in, only what she
	// heard, the bounds of what she heard (ADR-0181 §6.4), names as the archive labels them.
	var part v1.ListConversationsResponse
	carol.must(200, "GET", "/api/rooms/"+rid+"/conversations", nil, &part)
	var g v1.GetConversationResponse
	carol.must(200, "GET", "/api/conversations/"+conv.String(), nil, &g)
	heard := part.GetConversations()[0]
	wantWhen := heard.GetStartedAt().AsTime().UTC().Format("2006-01-02 15:04") + "–" + heard.GetEndedAt().AsTime().UTC().Format("15:04")
	for _, args := range []map[string]any{listArgs, {"room": rid}, {"room": "voice"}} {
		text, isErr := mcpToolRes(t, access, "conversations", args)
		var l convList
		_ = json.Unmarshal([]byte(text), &l)
		if isErr || len(l.Conversations) != 1 {
			t.Fatalf("carol's list %v: %s", args, text)
		}
		c := l.Conversations[0]
		if c.ID != conv.String() || !c.Partial || c.Summary != "" || c.Remarks != 1 || c.When != wantWhen || len(c.People) != 1 || c.People[0] != g.GetRemarks()[0].GetName() || c.Room != "voice" {
			t.Fatalf("carol's conversation %v: %s (want when %s)", args, text, wantWhen)
		}
	}
	text, isErr := mcpToolRes(t, access, "conversation", map[string]any{"conversation": conv.String()})
	var r convRead
	_ = json.Unmarshal([]byte(text), &r)
	if isErr || !r.Partial || r.Summary != "" || r.When != wantWhen || len(r.Remarks) != 1 || r.Remarks[0].Text != "дизайн готов к релизу" || r.Remarks[0].Who != g.GetRemarks()[0].GetName() {
		t.Fatalf("carol reads: %s", text)
	}
	// Taking it back works at once.
	carol.must(200, "PATCH", "/api/me/sessions/"+sid, &v1.UpdateSessionRequest{McpConversations: &off}, nil)
	if text, isErr := mcpToolRes(t, access, "conversation", map[string]any{"conversation": conv.String()}); !isErr || !strings.Contains(text, "CONVERSATIONS_NOT_GRANTED") {
		t.Fatalf("revoked: %s", text)
	}
	// No audio through any agent: the MCP token never reaches the route.
	if st, e := (&client{t: t, token: access}).apiErrBody("GET", "/api/conversations/"+conv.String()+"/remarks/"+g.GetRemarks()[0].GetId()+"/audio", nil); st != 403 || e.GetReason() != "MCP_TOKEN" {
		t.Fatalf("audio through MCP: %d %v", st, e)
	}

	// 3. A member who was not there sees nothing; the auditor bit reads all of it.
	dAccess, dSid := mcpConnect(t, dave)
	dave.must(200, "PATCH", "/api/me/sessions/"+dSid, &v1.UpdateSessionRequest{McpConversations: &on}, nil)
	if text, isErr := mcpToolRes(t, dAccess, "conversations", listArgs); isErr || strings.Contains(text, conv.String()) {
		t.Fatalf("dave lists: %s", text)
	}
	if text, isErr := mcpToolRes(t, dAccess, "conversation", map[string]any{"conversation": conv.String()}); !isErr || !strings.Contains(text, "404") {
		t.Fatalf("dave reads: %s", text)
	}
	aAccess, aSid := mcpConnect(t, aud)
	aud.must(200, "PATCH", "/api/me/sessions/"+aSid, &v1.UpdateSessionRequest{McpConversations: &on}, nil)
	text, _ = mcpToolRes(t, aAccess, "conversations", listArgs)
	var al convList
	_ = json.Unmarshal([]byte(text), &al)
	if len(al.Conversations) != 2 {
		t.Fatalf("auditor lists: %s", text)
	}
	text, _ = mcpToolRes(t, aAccess, "conversation", map[string]any{"conversation": conv.String()})
	r = convRead{}
	_ = json.Unmarshal([]byte(text), &r)
	if r.Partial || r.Summary != "Итог: релиз в пятницу" || len(r.Remarks) != 3 {
		t.Fatalf("auditor reads: %s", text)
	}

	// 4. A bot on behalf of its owner: only with the owner's own grant, which lives and dies with
	// acts_as_owner; the bot as itself never.
	admin := v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+bob.id, &v1.UpdateMemberRequest{Role: &admin}, nil)
	bt := createBot(t, bob, wid, "convagent")
	if st, text, _ := mcpToolAs(t, bt, "", "conversations", map[string]any{"room": rid}); st != 200 || !strings.Contains(text, "BOT_NOT_ALLOWED") {
		t.Fatalf("the bot itself, a room: %d %s", st, text)
	}
	if st, text, _ := mcpToolAs(t, bt, "", "conversations", listArgs); st != 200 || !strings.Contains(text, "BOT_NOT_ALLOWED") {
		t.Fatalf("the bot itself: %d %s", st, text)
	}
	botPath := "/api/workspaces/" + wid + "/bots/" + bt.id
	if st, e := bob.apiErrBody("PATCH", botPath, &v1.UpdateBotRequest{OwnerConversations: &on}); st != 409 || e.GetReason() != "ON_BEHALF_DISABLED" {
		t.Fatalf("the scope without acts_as_owner: %d %v", st, e)
	}
	if st, _ := setActsAsOwner(bob, wid, bt.id, true); st != 200 {
		t.Fatalf("acts_as_owner: %d", st)
	}
	if _, text, _ := mcpToolAs(t, bt, "owner", "conversations", listArgs); !strings.Contains(text, "CONVERSATIONS_NOT_GRANTED") {
		t.Fatalf("on behalf without the grant: %s", text)
	}
	if st, e := o.apiErrBody("PATCH", botPath, &v1.UpdateBotRequest{OwnerConversations: &on}); st != 403 || e.GetReason() != "ON_BEHALF_OWNER_ONLY" {
		t.Fatalf("an admin grants the owner's archive: %d %v", st, e)
	}
	var ub v1.UpdateBotResponse
	bob.must(200, "PATCH", botPath, &v1.UpdateBotRequest{OwnerConversations: &on}, &ub)
	if !ub.GetBot().GetOwnerConversations() {
		t.Fatalf("granted: %v", ub.GetBot())
	}
	text = mustTool(t, bt, "owner", "conversations", listArgs)
	var bl convList
	_ = json.Unmarshal([]byte(text), &bl)
	if len(bl.Conversations) != 2 {
		t.Fatalf("bob's bot lists: %s", text)
	}
	if st, e := bt.apiErrBody("GET", "/api/conversations/"+conv.String()+"/remarks/"+g.GetRemarks()[0].GetId()+"/audio", nil); st != 403 || e.GetReason() != "BOT_NOT_ALLOWED" {
		t.Fatalf("audio, the bot itself: %d %v", st, e)
	}
	if st, _ := setActsAsOwner(bob, wid, bt.id, false); st != 200 {
		t.Fatal("off")
	}
	if st, b := setActsAsOwner(bob, wid, bt.id, true); st != 200 || b.GetOwnerConversations() {
		t.Fatalf("acts_as_owner again brings the archive back: %v", b)
	}
	if _, text, _ := mcpToolAs(t, bt, "owner", "conversation", map[string]any{"conversation": conv.String()}); !strings.Contains(text, "CONVERSATIONS_NOT_GRANTED") {
		t.Fatalf("after off/on: %s", text)
	}

	// 5. A bot on behalf of a consenting member: the consent alone does not open the archive.
	ob := createBot(t, o, wid, "convdeleg")
	delegPath := "/api/workspaces/" + wid + "/bots/" + ob.id + "/delegations/" + carol.id
	carol.must(200, "PUT", delegPath, nil, nil)
	if _, text, _ := mcpToolAs(t, ob, carol.id, "conversations", map[string]any{"room": rid}); !strings.Contains(text, "CONVERSATIONS_NOT_GRANTED") {
		t.Fatalf("member consent without the grant: %s", text)
	}
	if st, e := o.apiErrBody("PUT", "/api/workspaces/"+wid+"/bots/"+ob.id+"/delegations/"+carol.id, &v1.GrantBotDelegationRequest{Conversations: &on}); st != 403 || e.GetReason() != "ON_BEHALF_SELF_ONLY" {
		t.Fatalf("someone else grants carol's archive: %d %v", st, e)
	}
	var gb v1.GetBotResponse
	carol.must(200, "PUT", delegPath, &v1.GrantBotDelegationRequest{Conversations: &on}, &gb)
	if len(gb.GetDelegations()) != 1 || !gb.GetDelegations()[0].GetConversations() {
		t.Fatalf("carol's consent: %v", &gb)
	}
	var seen v1.GetBotResponse
	o.must(200, "GET", "/api/workspaces/"+wid+"/bots/"+ob.id, nil, &seen)
	if len(seen.GetDelegations()) != 1 || seen.GetDelegations()[0].GetConversations() {
		t.Fatalf("carol's scope is shown to others: %v", &seen)
	}
	text = mustTool(t, ob, carol.id, "conversations", map[string]any{"room": rid})
	var ml convList
	_ = json.Unmarshal([]byte(text), &ml)
	if len(ml.Conversations) != 1 || !ml.Conversations[0].Partial || ml.Conversations[0].When != wantWhen {
		t.Fatalf("on behalf of carol: %s", text)
	}
	if _, text, isErr := mcpToolAs(t, ob, carol.id, "conversations", listArgs); !isErr || !strings.Contains(text, "ON_BEHALF_ROUTE") {
		t.Fatalf("across rooms on behalf of a member: %s", text)
	}
	// A renewed consent starts without the scope.
	carol.must(200, "DELETE", delegPath, nil, nil)
	carol.must(200, "PUT", delegPath, nil, &gb)
	if gb.GetDelegations()[0].GetConversations() {
		t.Fatalf("a renewed consent keeps the scope: %v", &gb)
	}
}

type convFound struct {
	Hits []struct {
		Conversation string
		Partial      bool
		Remarks      []struct{ At, Who, Text string }
	}
}

// foundTexts: the remark texts of each hit of conversations_search, in order.
func foundTexts(t *testing.T, text string) [][]string {
	t.Helper()
	var f convFound
	if err := json.Unmarshal([]byte(text), &f); err != nil {
		t.Fatalf("%v: %s", err, text)
	}
	var out [][]string
	for _, h := range f.Hits {
		var s []string
		for _, r := range h.Remarks {
			s = append(s, r.Text)
		}
		out = append(out, s)
	}
	return out
}

// restTexts: the same of POST /api/conversations/search as the person.
func restTexts(u *user, q string) [][]string {
	var r v1.SearchConversationsResponse
	u.must(200, "POST", "/api/conversations/search", &v1.SearchConversationsRequest{Query: q, Limit: 10}, &r)
	var out [][]string
	for _, h := range r.GetHits() {
		var s []string
		for _, rm := range h.GetRemarks() {
			s = append(s, rm.GetText())
		}
		out = append(out, s)
	}
	return out
}

// TestMCPConversationsSearch (ADR-0186 step 4): conversations_search finds what the person finds
// through POST /api/conversations/search — only where RAG is on and with the person's
// `conversations` grant; a partial participant's agent finds nothing she did not hear; a bot on
// behalf of its owner finds exactly what the owner does; a bot as itself never; on behalf of a
// member the search is closed.
func TestMCPConversationsSearch(t *testing.T) {
	crrOn(t)
	o, bob, ws, room := setupTeam(t)
	wid, rid := ws.GetId(), room.GetId()
	code := invite(t, o, wid)
	carol, dave := register(t, code), register(t, code)
	crrSeed(t, wid, rid,
		[]crrRemark{{bob.id, 1, "релиз в пятницу, план релиза и бюджет релиза"}, {carol.id, 30, "дизайн готов к релизу"}, {bob.id, 50, "бюджет релиза на пятницу"}},
		[]crrPresence{{bob.id, 0, -1}, {carol.id, 29, 31}})
	const q = "релиз бюджет пятница"
	args := map[string]any{"query": q}
	on, off := true, false

	access, sid := mcpConnect(t, carol)
	carol.must(200, "PATCH", "/api/me/sessions/"+sid, &v1.UpdateSessionRequest{McpConversations: &on}, nil)
	// RAG off (the default): a plain refusal, not an empty archive.
	if text, isErr := mcpToolRes(t, access, "conversations_search", args); !isErr || !strings.Contains(text, "not enabled") {
		t.Fatalf("RAG off: %s", text)
	}
	testApp.Conversations.SetRAGWorkspaces([]uuid.UUID{uuid.MustParse(wid)})
	t.Cleanup(func() { testApp.Conversations.SetRAGWorkspaces(nil) })
	testApp.Conversations.Chunks(context.Background())

	// 1. The MCP connection of a partial participant: her remark only, as she finds it herself.
	text, isErr := mcpToolRes(t, access, "conversations_search", args)
	if got := foundTexts(t, text); isErr || !slices.EqualFunc(got, [][]string{{"дизайн готов к релизу"}}, slices.Equal) || !slices.EqualFunc(got, restTexts(carol, q), slices.Equal) {
		t.Fatalf("carol: %s", text)
	}
	var f convFound
	_ = json.Unmarshal([]byte(text), &f)
	if !f.Hits[0].Partial || f.Hits[0].Conversation == "" {
		t.Fatalf("carol's hit: %s", text)
	}
	// Words of remarks she did not hear: nothing; by room name and «me»: her remark.
	if text, isErr := mcpToolRes(t, access, "conversations_search", map[string]any{"query": "бюджет пятница"}); isErr || len(foundTexts(t, text)) != 0 {
		t.Fatalf("carol finds unheard remarks: %s", text)
	}
	if text, _ := mcpToolRes(t, access, "conversations_search", map[string]any{"query": q, "room": "voice", "people": []string{"me"}}); len(foundTexts(t, text)) != 1 {
		t.Fatalf("carol by room and me: %s", text)
	}
	// Without the grant: refused.
	carol.must(200, "PATCH", "/api/me/sessions/"+sid, &v1.UpdateSessionRequest{McpConversations: &off}, nil)
	if text, isErr := mcpToolRes(t, access, "conversations_search", args); !isErr || !strings.Contains(text, "CONVERSATIONS_NOT_GRANTED") {
		t.Fatalf("no grant: %s", text)
	}
	// A member who was not there finds nothing.
	dAccess, dSid := mcpConnect(t, dave)
	dave.must(200, "PATCH", "/api/me/sessions/"+dSid, &v1.UpdateSessionRequest{McpConversations: &on}, nil)
	if text, isErr := mcpToolRes(t, dAccess, "conversations_search", args); isErr || len(foundTexts(t, text)) != 0 {
		t.Fatalf("dave: %s", text)
	}

	// 2. A bot on behalf of its owner: exactly the owner's hits, only with the owner's grant; the
	// bot as itself never.
	admin := v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+bob.id, &v1.UpdateMemberRequest{Role: &admin}, nil)
	bt := createBot(t, bob, wid, "ragagent")
	if _, text, _ := mcpToolAs(t, bt, "", "conversations_search", args); !strings.Contains(text, "BOT_NOT_ALLOWED") {
		t.Fatalf("the bot itself: %s", text)
	}
	if st, _ := setActsAsOwner(bob, wid, bt.id, true); st != 200 {
		t.Fatalf("acts_as_owner: %d", st)
	}
	if _, text, _ := mcpToolAs(t, bt, "owner", "conversations_search", args); !strings.Contains(text, "CONVERSATIONS_NOT_GRANTED") {
		t.Fatalf("on behalf without the grant: %s", text)
	}
	bob.must(200, "PATCH", "/api/workspaces/"+wid+"/bots/"+bt.id, &v1.UpdateBotRequest{OwnerConversations: &on}, nil)
	text = mustTool(t, bt, "owner", "conversations_search", args)
	if got, want := foundTexts(t, text), restTexts(bob, q); len(got) != 3 || !slices.EqualFunc(got, want, slices.Equal) {
		t.Fatalf("on behalf of bob: %v, bob finds %v", got, want)
	}

	// 3. On behalf of a consenting member, even with her grant: closed (her consent is one
	// workspace's, the search spans hers).
	ob := createBot(t, o, wid, "ragdeleg")
	carol.must(200, "PUT", "/api/workspaces/"+wid+"/bots/"+ob.id+"/delegations/"+carol.id, &v1.GrantBotDelegationRequest{Conversations: &on}, nil)
	if _, text, isErr := mcpToolAs(t, ob, carol.id, "conversations_search", args); !isErr || !strings.Contains(text, "ON_BEHALF_ROUTE") {
		t.Fatalf("on behalf of a member: %s", text)
	}
}

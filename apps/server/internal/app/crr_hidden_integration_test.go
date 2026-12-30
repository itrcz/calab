//go:build integration

package app_test

import (
	"context"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/conversations"
	"github.com/calaba/calaba/server/internal/embed"
	"github.com/calaba/calaba/server/internal/embed/embedtest"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/qdrant"
	"github.com/calaba/calaba/server/internal/qdrant/qdranttest"
)

// TestHiddenRemarkLeavesByOneRoute (ADR-0200 §7): once a remark is hidden its text is in no answer
// of the server but GET …/hidden to the owner — the archive, both searches (by words and by
// meaning, with an index that still has the old points), the request of /ask to the model, the MCP
// tools, the audio, the events, the journal —, for no reader, the owner included; brought back it
// is everywhere again.
func TestHiddenRemarkLeavesByOneRoute(t *testing.T) {
	crrOn(t)
	ctx := context.Background()
	o, bob, ws, room := setupTeam(t)
	wid, rid := ws.GetId(), room.GetId()
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	code := invite(t, o, wid)
	carol, aud, gus := register(t, code), register(t, code), register(t, code)
	guest := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+gus.id, &v1.UpdateMemberRequest{Role: &guest}, nil)
	if st, _ := setMemberRoles(o, wid, aud.id, newRole(t, o, wid, "Аудитор записей", perm.ViewConversations).GetId()); st != 200 {
		t.Fatalf("auditor role: %d", st)
	}
	const hiddenWord = "увольнение"
	conv, p := crrSeed(t, wid, rid,
		[]crrRemark{{bob.id, 1, "бюджет релиза согласован"}, {bob.id, 1.2, "готовим увольнение Петрова"}, {carol.id, 1.4, "дизайн релиза готов"}},
		[]crrPresence{{bob.id, 0, -1}, {carol.id, 0, -1}, {gus.id, 0, -1}})
	if _, err := testDB.Pool.Exec(ctx, `UPDATE crr_conversations SET summary = 'Обсудили увольнение' WHERE id = $1`, conv); err != nil {
		t.Fatal(err)
	}
	base := "/api/conversations/" + conv.String()
	hide, hidden := base+"/remarks/"+p[1].String()+"/hide", base+"/remarks/"+p[1].String()+"/hidden"

	testApp.Conversations.SetRAGWorkspaces([]uuid.UUID{uuid.MustParse(wid)})
	emb, fq := embedtest.New(), qdranttest.New()
	x := conversations.NewIndex(embed.New(emb.URL, "fake", "", 5*time.Second), qdrant.New(fq.URL, "", 5*time.Second), "calab_crr_chunks_hidden")
	testApp.Conversations.SetVectors(x)
	testApp.Search.SetVectors(x)
	asker, limit, searches := testApp.Search.Ask, testApp.Search.AskLimit, testApp.Search.Limit
	fake := &fakeAsker{reply: "Согласован [1]."}
	testApp.Search.Ask, testApp.Search.AskLimit, testApp.Search.Limit = fake, nil, nil // the shared owner's bucket stays full for other tests
	t.Cleanup(func() {
		testApp.Search.Ask, testApp.Search.AskLimit, testApp.Search.Limit = asker, limit, searches
		testApp.Conversations.SetRAGWorkspaces(nil)
		testApp.Conversations.SetVectors(nil)
		testApp.Search.SetVectors(nil)
		emb.Close()
		fq.Close()
	})
	index := func() {
		t.Helper()
		testApp.Conversations.Chunks(ctx)
		for range 10 {
			if n, err := testApp.Conversations.EmbedDue(ctx); err != nil {
				t.Fatal(err)
			} else if n == 0 {
				return
			}
		}
	}
	index()
	on := true
	mcp := map[string]string{}
	for name, u := range map[string]*user{"bob": bob, "aud": aud, "owner": o} {
		access, sid := mcpConnect(t, u)
		u.must(200, "PATCH", "/api/me/sessions/"+sid, &v1.UpdateSessionRequest{McpConversations: &on}, nil)
		mcp[name] = access
	}

	// has reports, route by route, which answers have the word.
	has := func() (out []string) {
		t.Helper()
		note := func(name, body string) {
			if strings.Contains(strings.ToLower(body), hiddenWord) || strings.Contains(body, "Петров") {
				out = append(out, name)
			}
		}
		for name, u := range map[string]*user{"bob": bob, "carol": carol, "aud": aud, "owner": o} {
			call := func(what, method, path string, in proto.Message) {
				t.Helper()
				u.must(200, method, path, in, nil)
				note(name+" "+what, string(u.lastBody))
			}
			call("archive", "GET", base, nil)
			call("list", "GET", "/api/rooms/"+rid+"/conversations", nil)
			call("search", "GET", "/api/search?"+url.Values{"scope": {wid}, "type": {"conversations"}, "q": {hiddenWord}}.Encode(), nil)
			call("search by the filters", "GET", "/api/search?"+url.Values{"scope": {wid}, "type": {"conversations"}, "room": {rid}}.Encode(), nil)
			call("search everything", "GET", "/api/search?"+url.Values{"scope": {wid}, "q": {hiddenWord}}.Encode(), nil)
			for _, m := range []v1.ConversationSearchMode{v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_UNSPECIFIED,
				v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_WORDS, v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_MEANING} {
				call("rag "+m.String(), "POST", "/api/conversations/search", &v1.SearchConversationsRequest{Query: hiddenWord + " бюджет", WorkspaceId: wid, Mode: m})
			}
			call("ask", "POST", "/api/conversations/ask", &v1.AskConversationsRequest{Question: "кого готовим и какой бюджет?", WorkspaceId: wid})
			for _, sent := range fake.take() {
				note(name+" the model", sent)
			}
		}
		for name, access := range mcp {
			for tool, args := range map[string]map[string]any{
				"conversations": {"room": rid}, "conversation": {"conversation": conv.String()}, "conversations_search": {"query": hiddenWord + " бюджет"}} {
				text, isErr := mcpToolRes(t, access, tool, args)
				if isErr {
					t.Fatalf("%s %s: %s", name, tool, text)
				}
				note(name+" mcp "+tool, text)
			}
		}
		slices.Sort(out)
		return out
	}
	want := has()
	for _, s := range []string{"bob archive", "carol search", "aud rag CONVERSATION_SEARCH_MODE_MEANING", "owner the model", "aud mcp conversation", "bob mcp conversations_search", "owner list"} {
		if !slices.Contains(want, s) {
			t.Fatalf("before hiding, %q has no text: the check checks nothing (%v)", s, want)
		}
	}

	gw := dialGW(t)
	gw.identify(bob.token)
	gwGuest := dialGW(t)
	gwGuest.identify(gus.token)
	points := len(fq.Points(x.Collection()))
	bob.must(204, "POST", hide, nil, nil)
	ev := gw.wait("ROOM_CONVERSATION remarks_changed", func(e *v1.DispatchEvent) bool { return e.GetRoomConversation().GetRemarksChanged() }).GetRoomConversation()
	if ev.GetConversation().GetId() != conv.String() || strings.Contains(ev.String(), p[1].String()) || len(ev.GetAudience()) != 0 {
		t.Fatalf("event: %v", ev)
	}
	gwGuest.quiet("ROOM_CONVERSATION to a guest", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetRoomConversation() != nil })
	if got := has(); len(got) != 0 { // the old point is still in the index, no chunk is cut again yet
		t.Fatalf("right after hiding the text is in: %v", got)
	}
	index()
	if got := has(); len(got) != 0 {
		t.Fatalf("after the chunk pass the text is in: %v", got)
	}
	if points == 0 {
		t.Fatal("no points: the search by meaning checked nothing")
	}
	testApp.Conversations.VectorDeletes(ctx)
	if n := len(fq.Points(x.Collection())); n != 2 { // before the remark and after it
		t.Fatalf("points after the outbox: %d, want 2", n)
	}
	for name, u := range map[string]*user{"bob": bob, "carol": carol, "aud": aud, "owner": o} {
		if st, _ := crrAudio(t, u, conv, p[1]); st != 404 {
			t.Errorf("%s: audio of the hidden remark: %d", name, st)
		}
	}
	if text, _ := mcpToolRes(t, mcp["aud"], "conversation", map[string]any{"conversation": conv.String()}); !strings.Contains(text, `"status":"hidden"`) {
		t.Errorf("the MCP tool does not say that the remark is hidden: %s", text)
	}

	// Who opens it: the owner alone; the bit's holder sees the placeholder. The stranger owns
	// another workspace.
	stranger := register(t, invite(t, o, createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()))
	createWorkspace(t, stranger, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	for name, u := range map[string]*user{"bob": bob, "carol": carol, "aud": aud, "guest": gus, "stranger": stranger} {
		if st := u.do("GET", hidden, nil, nil); st != 404 {
			t.Errorf("%s opens the hidden remark: %d %s", name, st, u.lastBody)
		}
	}
	gus.must(404, "POST", hide, nil, nil)
	stranger.must(404, "POST", hide, nil, nil)
	stranger.must(404, "DELETE", hide, nil, nil)
	var r v1.GetHiddenRemarkResponse
	o.must(200, "GET", hidden, nil, &r)
	if rm := r.GetRemark(); rm.GetText() != "готовим увольнение Петрова" || !rm.GetHidden() || rm.GetHasAudio() || rm.GetHiddenBy() != bob.id {
		t.Fatalf("the owner opens it: %v", rm)
	}
	// Agents: the owner's own MCP connection, a bot, a bot on behalf of the owner with the grant.
	bt := createBot(t, o, wid, "hider")
	if st, _ := setActsAsOwner(o, wid, bt.id, true); st != 200 {
		t.Fatalf("acts_as_owner: %d", st)
	}
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/bots/"+bt.id, &v1.UpdateBotRequest{OwnerConversations: &on}, nil)
	for _, c := range [][2]string{{"POST", hide}, {"DELETE", hide}, {"GET", hidden}} {
		if st, e := (&client{t: t, token: mcp["owner"]}).apiErrBody(c[0], c[1], nil); st != 403 || e.GetReason() != "MCP_TOKEN" {
			t.Errorf("MCP %s: %d %v", c[0], st, e)
		}
		if st, e := bt.apiErrBody(c[0], c[1], nil); st != 403 || e.GetReason() != "BOT_NOT_ALLOWED" {
			t.Errorf("bot %s: %d %v", c[0], st, e)
		}
		if st, e := asOwner(bt).apiErrBody(c[0], c[1], nil); st != 403 {
			t.Errorf("bot on behalf of the owner %s: %d %v", c[0], st, e)
		}
	}

	log := crrLog(t, o, wid)
	if kinds := crrKinds(log); !slices.Contains(kinds, "remark_hide") || !slices.Contains(kinds, "remark_reveal") {
		t.Fatalf("journal: %v", kinds)
	}
	if strings.Contains(string(o.lastBody), hiddenWord) {
		t.Fatalf("the journal has the text: %s", o.lastBody)
	}

	o.must(204, "DELETE", hide, nil, nil)
	o.must(404, "GET", hidden, nil, nil)
	index()
	want = slices.DeleteFunc(want, func(s string) bool { // the summary is being written again
		return strings.HasSuffix(s, " list") || strings.HasSuffix(s, " search by the filters") || strings.HasSuffix(s, " mcp conversations")
	})
	if got := has(); !slices.Equal(got, want) {
		t.Fatalf("brought back, the text is in\n%v\nwant\n%v", got, want)
	}
	if kinds := crrKinds(crrLog(t, o, wid)); !slices.Contains(kinds, "remark_unhide") {
		t.Fatalf("journal: %v", kinds)
	}
}

// TestHiddenRemarkPrivateRoom (ADR-0200 §7): in a private room the owner opens a hidden remark and
// brings it back only with «Владелец видит приватное» — not as a member of the room either.
func TestHiddenRemarkPrivateRoom(t *testing.T) {
	crrOn(t)
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	var cr v1.CreateRoomResponse
	bobRole := v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+bob.id, &v1.UpdateMemberRequest{Role: &bobRole}, nil)
	for _, c := range []struct {
		name    string
		members []string
		off     int // the owner's answers without «Владелец видит приватное»: bringing back
	}{{"without the owner", nil, 404}, {"with the owner", []string{o.id}, 403}} {
		setOwnerSeesPrivate(t, wid, false)
		bob.must(201, "POST", "/api/workspaces/"+wid+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_VOICE, Name: "secret", IsPrivate: true, MemberIds: c.members}, &cr)
		conv, p := crrSeed(t, wid, cr.GetRoom().GetId(), []crrRemark{{bob.id, 1, "секретное"}}, []crrPresence{{bob.id, 0, -1}, {o.id, 0, -1}})
		path := "/api/conversations/" + conv.String() + "/remarks/" + p[0].String()
		bob.must(204, "POST", path+"/hide", nil, nil)
		if st := o.do("GET", path+"/hidden", nil, nil); st != 404 || strings.Contains(string(o.lastBody), "секретное") {
			t.Fatalf("%s, off: opens %d %s", c.name, st, o.lastBody)
		}
		if st := o.do("DELETE", path+"/hide", nil, nil); st != c.off {
			t.Fatalf("%s, off: brings back %d %s, want %d", c.name, st, o.lastBody, c.off)
		}
		setOwnerSeesPrivate(t, wid, true)
		var r v1.GetHiddenRemarkResponse
		o.must(200, "GET", path+"/hidden", nil, &r)
		if r.GetRemark().GetText() != "секретное" {
			t.Fatalf("%s, on: %v", c.name, &r)
		}
		o.must(204, "DELETE", path+"/hide", nil, nil)
	}
}

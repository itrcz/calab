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
	"github.com/calaba/calaba/server/internal/perm"
)

func ragSearch(t *testing.T, u *user, req *v1.SearchConversationsRequest) *v1.SearchConversationsResponse {
	t.Helper()
	var r v1.SearchConversationsResponse
	u.must(200, "POST", "/api/conversations/search", req, &r)
	return &r
}

// ragRemarks: the remark ids of each hit, in order.
func ragRemarks(r *v1.SearchConversationsResponse) [][]string {
	var out [][]string
	for _, h := range r.GetHits() {
		var ids []string
		for _, rm := range h.GetRemarks() {
			ids = append(ids, rm.GetId())
		}
		out = append(out, ids)
	}
	return out
}

// TestConversationRAGSearch (ADR-0186 step 1): POST /api/conversations/search finds chunks by
// words only where RAG is on, and only what each reader may read whole — the visibility rule in
// the same query as the match: a partial participant finds the chunk she heard and nothing of the
// rest (not in the hits, not in their number, not in the scores), a member who was not there,
// MANAGE_RECORDINGS alone, a guest find nothing, a bot is refused; the filters; a deleted
// conversation is not found.
func TestConversationRAGSearch(t *testing.T) {
	crrOn(t)
	o, bob, ws, room := setupTeam(t)
	wid, rid := ws.GetId(), room.GetId()
	code := invite(t, o, wid)
	carol, dave, mgr, aud, gus := register(t, code), register(t, code), register(t, code), register(t, code), register(t, code)
	guest := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+gus.id, &v1.UpdateMemberRequest{Role: &guest}, nil)
	if st, _ := setMemberRoles(o, wid, mgr.id, newRole(t, o, wid, "Записи", perm.ManageRecordings).GetId()); st != 200 {
		t.Fatalf("manager role: %d", st)
	}
	if st, _ := setMemberRoles(o, wid, aud.id, newRole(t, o, wid, "Аудитор записей", perm.ViewConversations).GetId()); st != 200 {
		t.Fatalf("auditor role: %d", st)
	}
	// Bob is there all along; Карина comes in for her remark only. Every remark has «релиз»; the
	// ones she did not hear have more of the question's words (they would rank above hers).
	conv, p := crrSeed(t, wid, rid,
		[]crrRemark{{bob.id, 1, "релиз в пятницу, план релиза и бюджет релиза"}, {carol.id, 30, "дизайн готов к релизу"}, {bob.id, 50, "бюджет релиза на пятницу"}},
		[]crrPresence{{bob.id, 0, -1}, {carol.id, 29, 31}, {gus.id, 0, -1}})
	q := &v1.SearchConversationsRequest{Query: "релиз бюджет пятница", WorkspaceId: wid}

	// RAG off (the default): 404, the route is there.
	bob.must(404, "POST", "/api/conversations/search", q, nil)
	testApp.Conversations.SetRAGWorkspaces([]uuid.UUID{uuid.MustParse(wid)})
	t.Cleanup(func() { testApp.Conversations.SetRAGWorkspaces(nil) })
	testApp.Conversations.Chunks(context.Background())

	// Validation.
	bob.must(422, "POST", "/api/conversations/search", &v1.SearchConversationsRequest{Query: " ?! "}, nil)
	bob.must(422, "POST", "/api/conversations/search", &v1.SearchConversationsRequest{Query: "релиз", Limit: 51}, nil)
	bob.must(422, "POST", "/api/conversations/search", &v1.SearchConversationsRequest{Query: "релиз", People: []string{"x"}}, nil)
	bob.must(404, "POST", "/api/conversations/search", &v1.SearchConversationsRequest{Query: "релиз", WorkspaceId: uuid.NewString()}, nil)

	all := [][]string{{p[2].String()}, {p[0].String()}, {p[1].String()}} // by rank: all three words (the shorter first), then one
	for _, c := range []struct {
		name string
		u    *user
		want [][]string
	}{
		{"owner (public room)", o, all},
		{"bob heard everything", bob, all},
		{"the auditor role", aud, all},
		{"carol heard her remark", carol, [][]string{{p[1].String()}}},
		{"a member who was not there", dave, nil},
		{"MANAGE_RECORDINGS alone", mgr, nil},
	} {
		r := ragSearch(t, c.u, q)
		if got := ragRemarks(r); !slices.EqualFunc(got, c.want, slices.Equal) || r.GetSemantic() || r.GetTruncated() {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	// Without workspace_id: every RAG workspace of the caller — the same.
	if got := ragRemarks(ragSearch(t, carol, &v1.SearchConversationsRequest{Query: q.GetQuery()})); !slices.EqualFunc(got, [][]string{{p[1].String()}}, slices.Equal) {
		t.Errorf("carol without a workspace: %v", got)
	}

	// What carol gets is what the archive shows her: her remark only, the bounds of what she
	// heard, no status, no summary; and a score that is her chunk's own — the same bob gets for it
	// (nothing of the chunks ranked above it leaks into it).
	cr := ragSearch(t, carol, q)
	h := cr.GetHits()[0]
	cv := h.GetConversation()
	if cv.GetId() != conv.String() || cv.GetAccess() != v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL || cv.GetStatus() != v1.ConversationStatus_CONVERSATION_STATUS_UNSPECIFIED ||
		cv.GetSummary() != "" || cv.GetSpeechMs() != 5000 || cv.GetRemarkCount() != 1 ||
		h.GetRemarks()[0].GetText() != "дизайн готов к релизу" || h.GetRemarks()[0].GetUserId() != carol.id || h.GetRemarks()[0].GetName() == "" {
		t.Fatalf("carol's hit: %v", h)
	}
	br := ragSearch(t, bob, q)
	if br.GetHits()[2].GetScore() != h.GetScore() || br.GetHits()[0].GetConversation().GetSummary() == "" {
		t.Fatalf("scores: bob %v, carol %v", br.GetHits()[2].GetScore(), h.GetScore())
	}
	// A limit of one: carol still gets her chunk (the rule is before the limit, not after).
	if got := ragRemarks(ragSearch(t, carol, &v1.SearchConversationsRequest{Query: q.GetQuery(), Limit: 1})); !slices.EqualFunc(got, [][]string{{p[1].String()}}, slices.Equal) {
		t.Errorf("carol, limit 1: %v", got)
	}
	// Words she never heard: nothing.
	if r := ragSearch(t, carol, &v1.SearchConversationsRequest{Query: "бюджет пятница"}); len(r.GetHits()) != 0 {
		t.Fatalf("carol finds unheard remarks: %v", r)
	}

	// Filters: people (an author of the chunk; a listener — with the room's bit), the room, the start.
	if got := ragRemarks(ragSearch(t, bob, &v1.SearchConversationsRequest{Query: q.GetQuery(), People: []string{carol.id}})); !slices.EqualFunc(got, [][]string{{p[1].String()}}, slices.Equal) {
		t.Errorf("bob by carol: %v", got)
	}
	// A listener who said nothing is found by the room's bit only: readers by presence — bob who
	// heard everything, carol who heard her remark — learn nobody's silent presence from the filter.
	if got := ragRemarks(ragSearch(t, o, &v1.SearchConversationsRequest{Query: q.GetQuery(), People: []string{gus.id}})); len(got) != 3 {
		t.Errorf("the owner by the guest who listened: %v", got)
	}
	for name, u := range map[string]*user{"bob": bob, "carol": carol} {
		if r := ragSearch(t, u, &v1.SearchConversationsRequest{Query: q.GetQuery(), People: []string{gus.id}}); len(r.GetHits()) != 0 {
			t.Errorf("%s by the guest who listened: %v", name, r)
		}
	}
	if got := ragRemarks(ragSearch(t, carol, &v1.SearchConversationsRequest{Query: q.GetQuery(), People: []string{carol.id}})); !slices.EqualFunc(got, [][]string{{p[1].String()}}, slices.Equal) {
		t.Errorf("carol by herself: %v", got)
	}
	if r := ragSearch(t, bob, &v1.SearchConversationsRequest{Query: q.GetQuery(), RoomId: uuid.NewString()}); len(r.GetHits()) != 0 {
		t.Errorf("another room: %v", r)
	}
	if r := ragSearch(t, bob, &v1.SearchConversationsRequest{Query: q.GetQuery(), From: timestamppb.New(time.Now())}); len(r.GetHits()) != 0 {
		t.Errorf("after now: %v", r)
	}
	if got := ragRemarks(ragSearch(t, bob, &v1.SearchConversationsRequest{Query: q.GetQuery(), RoomId: rid, Limit: 2})); len(got) != 2 {
		t.Errorf("the room, limit 2: %v", got)
	}

	// A guest finds nothing; a bot is refused.
	if r := ragSearch(t, gus, &v1.SearchConversationsRequest{Query: q.GetQuery()}); len(r.GetHits()) != 0 {
		t.Fatalf("guest: %v", r)
	}
	b := createBot(t, o, wid, "Archivist")
	if st, _ := b.apiErrBody("POST", "/api/conversations/search", q); st != 403 {
		t.Fatalf("bot: %d", st)
	}

	// Deleted: not found from the deletion's commit on.
	mgr.must(204, "DELETE", "/api/conversations/"+conv.String(), nil, nil)
	if r := ragSearch(t, bob, q); len(r.GetHits()) != 0 {
		t.Fatalf("a deleted conversation: %v", r)
	}
}

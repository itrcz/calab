//go:build integration

package app_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/search"
)

// fakeAsker is the model of the answers: it records what it was sent and answers reply.
type fakeAsker struct {
	mu    sync.Mutex
	sent  []string
	reply string
	err   error
}

func (f *fakeAsker) Ready(context.Context, uuid.UUID) error { return nil }

func (f *fakeAsker) Answer(_ context.Context, _ uuid.UUID, system, user string) (search.AskReply, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, system+"\n"+user)
	return search.AskReply{Text: f.reply, Model: "fake-model", PromptTokens: 100, CompletionTokens: 10}, f.err
}

func (f *fakeAsker) take() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.sent
	f.sent = nil
	return out
}

type denyAll struct{}

func (denyAll) Allow(context.Context, string) (bool, time.Duration, error) {
	return false, time.Hour, nil
}

func (denyAll) Take(context.Context, string) error { return httpx.RateLimited() }

func ragAsk(t *testing.T, u *user, req *v1.AskConversationsRequest) *v1.AskConversationsResponse {
	t.Helper()
	var r v1.AskConversationsResponse
	u.must(200, "POST", "/api/conversations/ask", req, &r)
	return &r
}

func citedRemarks(r *v1.AskConversationsResponse) []string {
	var out []string
	for _, c := range r.GetCitations() {
		out = append(out, c.GetRemarkId())
	}
	return out
}

// TestConversationRAGAsk (ADR-0186 step 2): POST /api/conversations/ask sends the model only the
// remarks the caller may read whole — a partial participant's context has her remark and nothing
// she did not hear, and her citations can only be hers; citations of anything outside the context
// are dropped; nothing found or no valid citation is NO_ANSWER, no GPTunneL integration NO_AI,
// the daily cap LIMITED, a failed call FAILED (each with the sources); bots are refused.
func TestConversationRAGAsk(t *testing.T) {
	crrOn(t)
	o, bob, ws, room := setupTeam(t)
	wid, rid := ws.GetId(), room.GetId()
	code := invite(t, o, wid)
	carol, dave := register(t, code), register(t, code)
	conv, p := crrSeed(t, wid, rid,
		[]crrRemark{{bob.id, 1, "релиз в пятницу, бюджет релиза утверждён"}, {carol.id, 30, "дизайн готов к релизу"}, {bob.id, 50, "секретный бюджет релиза на пятницу"}},
		[]crrPresence{{bob.id, 0, -1}, {carol.id, 29, 31}})
	q := &v1.AskConversationsRequest{Question: "Что решили про релиз и бюджет?", WorkspaceId: wid, TimeZone: "Europe/Moscow"}

	// rag_available of the snapshot: recording available and RAG on in the workspace.
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	ragAvailable := func() bool {
		for _, s := range dialGW(t).identify(bob.token).GetWorkspaces() {
			if s.GetWorkspace().GetId() == wid {
				return s.GetRagAvailable()
			}
		}
		return false
	}

	// RAG off: 404, the route is there.
	bob.must(404, "POST", "/api/conversations/ask", q, nil)
	if ragAvailable() {
		t.Fatal("rag_available while RAG is off")
	}
	testApp.Conversations.SetRAGWorkspaces([]uuid.UUID{uuid.MustParse(wid)})
	t.Cleanup(func() { testApp.Conversations.SetRAGWorkspaces(nil) })
	testApp.Conversations.Chunks(context.Background())
	if !ragAvailable() {
		t.Fatal("no rag_available while RAG is on")
	}
	limit, daily, asker := testApp.Search.AskLimit, testApp.Search.AskDaily, testApp.Search.Ask
	t.Cleanup(func() { testApp.Search.AskLimit, testApp.Search.AskDaily, testApp.Search.Ask = limit, daily, asker })
	testApp.Search.AskLimit = nil

	bob.must(422, "POST", "/api/conversations/ask", &v1.AskConversationsRequest{Question: " ?! ", WorkspaceId: wid}, nil)
	bob.must(404, "POST", "/api/conversations/ask", &v1.AskConversationsRequest{Question: "релиз", WorkspaceId: uuid.NewString()}, nil)

	// The workspace has no AI integration: NO_AI through the real wiring, the sources still come.
	if r := ragAsk(t, bob, q); r.GetResult() != v1.AskConversationsResult_ASK_CONVERSATIONS_RESULT_NO_AI || len(r.GetHits()) != 3 || r.GetAnswer() != "" {
		t.Fatalf("no AI: %v", r)
	}

	fake := &fakeAsker{reply: "Релиз в пятницу [1], бюджет утверждён [1, 2]; дизайн готов [3] [99]."}
	testApp.Search.Ask = fake
	// Bob heard everything: all three in the context; [99] is dropped.
	r := ragAsk(t, bob, &v1.AskConversationsRequest{Question: q.GetQuestion(), TimeZone: "Europe/Moscow"}) // his only RAG workspace
	sent := fake.take()
	if r.GetResult() != v1.AskConversationsResult_ASK_CONVERSATIONS_RESULT_OK || r.GetModel() != "fake-model" || strings.Contains(r.GetAnswer(), "99") ||
		len(r.GetCitations()) != 3 || len(sent) != 1 || !strings.Contains(sent[0], "секретный бюджет") || !strings.Contains(sent[0], "Что решили про релиз") {
		t.Fatalf("bob: %v %q", r, sent)
	}
	for _, c := range r.GetCitations() {
		if c.GetConversationId() != conv.String() || c.GetRoomId() != rid || c.GetAt() == nil {
			t.Fatalf("citation: %v", c)
		}
	}

	// Carol heard her remark only: the model gets that one and nothing else; whatever it cites,
	// the citations are hers.
	r = ragAsk(t, carol, q)
	sent = fake.take()
	if len(sent) != 1 || !strings.Contains(sent[0], "дизайн готов к релизу") || strings.Contains(sent[0], "бюджет релиза") ||
		strings.Contains(sent[0][strings.Index(sent[0], "Реплики переговоров:"):], "[2]") {
		t.Fatalf("carol's context: %q", sent)
	}
	if !slices.Equal(citedRemarks(r), []string{p[1].String()}) || len(r.GetHits()) != 1 || len(r.GetHits()[0].GetRemarks()) != 1 {
		t.Fatalf("carol: %v", r)
	}

	// Dave was not there: nothing found, the model is not called.
	if r := ragAsk(t, dave, q); r.GetResult() != v1.AskConversationsResult_ASK_CONVERSATIONS_RESULT_NO_ANSWER || len(r.GetHits()) != 0 || len(fake.take()) != 0 {
		t.Fatalf("dave: %v", r)
	}
	// An answer without a valid citation: NO_ANSWER with the sources.
	fake.reply = "В доступных вам переговорах этого нет."
	if r := ragAsk(t, bob, q); r.GetResult() != v1.AskConversationsResult_ASK_CONVERSATIONS_RESULT_NO_ANSWER || r.GetAnswer() != "" || len(r.GetHits()) != 3 {
		t.Fatalf("no answer: %v", r)
	}
	// The call fails: FAILED with the sources.
	fake.err = errors.New("ai: timeout")
	if r := ragAsk(t, bob, q); r.GetResult() != v1.AskConversationsResult_ASK_CONVERSATIONS_RESULT_FAILED || len(r.GetHits()) != 3 {
		t.Fatalf("failed: %v", r)
	}
	fake.take()
	// The daily cap of the workspace: LIMITED, nothing sent.
	testApp.Search.AskDaily = denyAll{}
	if r := ragAsk(t, bob, q); r.GetResult() != v1.AskConversationsResult_ASK_CONVERSATIONS_RESULT_LIMITED || len(r.GetHits()) != 3 || len(fake.take()) != 0 {
		t.Fatalf("limited: %v", r)
	}
	// The per-person rate: 429.
	testApp.Search.AskLimit = denyAll{}
	bob.must(429, "POST", "/api/conversations/ask", q, nil)
	testApp.Search.AskLimit = nil

	// A bot is refused.
	b := createBot(t, o, wid, "Archivist")
	if st, _ := b.apiErrBody("POST", "/api/conversations/ask", q); st != 403 {
		t.Fatalf("bot: %d", st)
	}
}

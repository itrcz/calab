//go:build integration

package app_test

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/conversations"
	"github.com/calaba/calaba/server/internal/embed"
	"github.com/calaba/calaba/server/internal/embed/embedtest"
	"github.com/calaba/calaba/server/internal/qdrant"
	"github.com/calaba/calaba/server/internal/qdrant/qdranttest"
)

// remarksOf: every remark id of the hits.
func remarksOf(r *v1.SearchConversationsResponse) []string {
	var out []string
	for _, h := range r.GetHits() {
		for _, rm := range h.GetRemarks() {
			out = append(out, rm.GetId())
		}
	}
	return out
}

// TestConversationRAGSemantic (ADR-0186 step 3, §4 (б)): the hybrid search through the real wiring
// with a fake embeddings API and a HOSTILE Qdrant that ignores every filter and returns the nearest
// points of the whole collection. Whatever it returns, a reader gets only chunks Postgres confirms:
// a partial participant never gets an unheard chunk (search by meaning, hybrid, and the context of
// ask), a stranger gets nothing, a point without a chunk is dropped, a deleted conversation is not
// found while its point still lives; Qdrant or the embeddings API down — by words, semantic false.
func TestConversationRAGSemantic(t *testing.T) {
	crrOn(t)
	o, bob, ws, room := setupTeam(t)
	wid, rid := ws.GetId(), room.GetId()
	code := invite(t, o, wid)
	carol, dave := register(t, code), register(t, code)
	// Bob is there all along; Карина comes in for her remark only. The remarks she did not hear are
	// the nearest to the question.
	_, p := crrSeed(t, wid, rid,
		[]crrRemark{{bob.id, 1, "бюджет релиза на пятницу"}, {carol.id, 30, "дизайн готов к показу"}, {bob.id, 50, "бюджет квартала утверждён"}},
		[]crrPresence{{bob.id, 0, -1}, {carol.id, 29, 31}})
	convB, pb := crrSeed(t, wid, rid, []crrRemark{{bob.id, 1, "бюджет отпусков"}}, []crrPresence{{bob.id, 0, -1}})

	ctx := context.Background()
	testApp.Conversations.SetRAGWorkspaces([]uuid.UUID{uuid.MustParse(wid)})
	emb, fq := embedtest.New(), qdranttest.New()
	x := conversations.NewIndex(embed.New(emb.URL, "fake", "", 5*time.Second), qdrant.New(fq.URL, "", 5*time.Second), "calab_crr_chunks_apptest")
	testApp.Conversations.SetVectors(x)
	testApp.Search.SetVectors(x)
	t.Cleanup(func() {
		testApp.Conversations.SetRAGWorkspaces(nil)
		testApp.Conversations.SetVectors(nil)
		testApp.Search.SetVectors(nil)
		emb.Close()
		fq.Close()
	})
	testApp.Conversations.Chunks(ctx)
	for range 10 {
		if n, err := testApp.Conversations.EmbedDue(ctx); err != nil {
			t.Fatal(err)
		} else if n == 0 {
			break
		}
	}
	if pts := fq.Points(x.Collection()); len(pts) != 4 {
		t.Fatalf("points: %v", pts)
	}
	// A point with no chunk behind it (a restore, a lost outbox row, another instance's data): it
	// is the nearest to the question and never reaches anyone.
	fq.Put(x.Collection(), uuid.NewString(), embedtest.Vector("бюджет"), map[string]any{"workspace_id": wid, "room_id": rid})

	q := func(mode v1.ConversationSearchMode) *v1.SearchConversationsRequest {
		return &v1.SearchConversationsRequest{Query: "бюджет", WorkspaceId: wid, Mode: mode}
	}
	hybrid, meaning, words := v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_UNSPECIFIED, v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_MEANING,
		v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_WORDS
	ids := func(ps ...uuid.UUID) []string {
		var out []string
		for _, x := range ps {
			out = append(out, x.String())
		}
		return out
	}
	sameSet := func(a, b []string) bool {
		a, b = slices.Clone(a), slices.Clone(b)
		slices.Sort(a)
		slices.Sort(b)
		return slices.Equal(a, b)
	}

	// Bob heard everything: by meaning and hybrid he gets his chunks, the budget ones first.
	for _, mode := range []v1.ConversationSearchMode{hybrid, meaning} {
		r := ragSearch(t, bob, q(mode))
		got := remarksOf(r)
		if !r.GetSemantic() || r.GetTruncated() || !sameSet(got, ids(p[0], p[1], p[2], pb[0])) || got[len(got)-1] != p[1].String() {
			t.Fatalf("bob, mode %v: %v semantic=%v", mode, got, r.GetSemantic())
		}
		for _, h := range r.GetHits() {
			if h.GetScore() <= 0 || h.GetScore() > 2.0/61 {
				t.Fatalf("a score that is not the merged rank: %v", h.GetScore())
			}
		}
	}
	// Carol heard her remark only: whatever Qdrant returns, she gets that one — by meaning, hybrid
	// and in the context of ask.
	for _, mode := range []v1.ConversationSearchMode{hybrid, meaning} {
		r := ragSearch(t, carol, q(mode))
		if got := remarksOf(r); !slices.Equal(got, ids(p[1])) || !r.GetSemantic() {
			t.Fatalf("carol, mode %v: %v", mode, got)
		}
		if c := r.GetHits()[0].GetConversation(); c.GetAccess() != v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL || c.GetSummary() != "" {
			t.Fatalf("carol's conversation: %v", c)
		}
		// Its rank is counted among what she may find (first), not among what Qdrant returned
		// (last of four): nothing of the unheard chunks shows through the score.
		if sc := r.GetHits()[0].GetScore(); sc != 1.0/61 {
			t.Fatalf("carol's score %v, want 1/61", sc)
		}
	}
	asker := testApp.Search.Ask
	limit := testApp.Search.AskLimit
	t.Cleanup(func() { testApp.Search.Ask, testApp.Search.AskLimit = asker, limit })
	fake := &fakeAsker{reply: "Дизайн готов [1]."}
	testApp.Search.Ask, testApp.Search.AskLimit = fake, nil
	if r := ragAsk(t, carol, &v1.AskConversationsRequest{Question: "какой бюджет?", WorkspaceId: wid}); r.GetResult() != v1.AskConversationsResult_ASK_CONVERSATIONS_RESULT_OK {
		t.Fatalf("carol's answer: %v", r)
	}
	if sent := fake.take(); len(sent) != 1 || strings.Contains(sent[0], "бюджет релиза") || strings.Contains(sent[0], "квартала") ||
		strings.Contains(sent[0], "отпусков") || !strings.Contains(sent[0], "дизайн готов") {
		t.Fatalf("carol's context: %q", sent)
	}
	// Dave was never there: nothing, by any branch.
	if r := ragSearch(t, dave, q(meaning)); len(r.GetHits()) != 0 {
		t.Fatalf("dave: %v", r)
	}

	// A deleted conversation: its chunks go in the commit, its point lives until the outbox is
	// drained — and is not found in between.
	if _, err := testDB.Pool.Exec(ctx, "UPDATE crr_conversations SET deleted_at = now() WHERE id = $1", convB); err != nil {
		t.Fatal(err)
	}
	if pts := fq.Points(x.Collection()); len(pts) != 5 {
		t.Fatalf("the point is gone before the sweep: %v", pts)
	}
	for _, u := range []*user{bob, o} {
		if got := remarksOf(ragSearch(t, u, q(meaning))); slices.Contains(got, pb[0].String()) || len(got) != 3 {
			t.Fatalf("a deleted conversation is found: %v", got)
		}
	}
	testApp.Conversations.VectorDeletes(ctx)
	if pts := fq.Points(x.Collection()); len(pts) != 4 {
		t.Fatalf("points after the sweep: %v", pts)
	}

	// Words only: as step 1. Qdrant or the embeddings API down: by words, semantic false.
	lexical := ragSearch(t, bob, q(words))
	if lexical.GetSemantic() || len(lexical.GetHits()) != 2 {
		t.Fatalf("words: %v", lexical)
	}
	fq.Down(true)
	if r := ragSearch(t, bob, q(hybrid)); r.GetSemantic() || !slices.Equal(remarksOf(r), remarksOf(lexical)) {
		t.Fatalf("Qdrant down: %v", r)
	}
	fq.Down(false)
	emb.Fail(http.StatusServiceUnavailable)
	if r := ragSearch(t, carol, q(meaning)); r.GetSemantic() || len(r.GetHits()) != 0 {
		t.Fatalf("embeddings down: %v", r)
	}
	emb.Fail(0)
	bob.must(422, "POST", "/api/conversations/search", &v1.SearchConversationsRequest{Query: "бюджет", Mode: 9}, nil)
}

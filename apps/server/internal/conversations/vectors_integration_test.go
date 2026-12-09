//go:build integration

package conversations

import (
	"context"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/calaba/calaba/server/internal/embed"
	"github.com/calaba/calaba/server/internal/embed/embedtest"
	"github.com/calaba/calaba/server/internal/qdrant"
)

// testQdrant is the real Qdrant of the integration tests (TEST_QDRANT_URL) and a collection base of
// this test alone (TEST_QDRANT_COLLECTION + a random suffix: agents and packages share the
// instance); its collections go at the end. In CI the address is required: the test fails, it is
// not skipped (ADR-0186 §3).
func testQdrant(t *testing.T) (*qdrant.Client, string) {
	t.Helper()
	url := os.Getenv("TEST_QDRANT_URL")
	if url == "" {
		if os.Getenv("CI") != "" {
			t.Fatal("TEST_QDRANT_URL required in CI")
		}
		t.Skip("TEST_QDRANT_URL not set")
	}
	prefix := os.Getenv("TEST_QDRANT_COLLECTION")
	if prefix == "" {
		prefix = "calab_test"
	}
	base := prefix + "_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	q := qdrant.New(url, os.Getenv("TEST_QDRANT_API_KEY"), 10*time.Second)
	t.Cleanup(func() {
		ctx := context.Background()
		all, _ := q.Collections(ctx)
		for _, c := range all {
			if c == base || strings.HasPrefix(c, base+"_") {
				_ = q.DeleteCollection(ctx, c)
			}
		}
	})
	return q, base
}

// foreignCollection plants a collection of another application in the instance — one point whose
// payload names workspace ws, so a deletion by a filter sent to it would show — with an alias on
// it, and returns the check that both are as they were. They go at the end of the test.
func foreignCollection(t *testing.T, q *qdrant.Client, name, alias string, ws uuid.UUID) (point uuid.UUID, intact func(when string)) {
	t.Helper()
	ctx := context.Background()
	point = uuid.New()
	if err := q.CreateCollection(ctx, name, len(embedtest.Vector("x"))); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = q.DeleteCollection(context.Background(), name) })
	if err := q.Upsert(ctx, name, []qdrant.Point{{ID: point, Vector: embedtest.Vector("чужое"), Payload: map[string]any{"workspace_id": ws.String()}}}); err != nil {
		t.Fatal(err)
	}
	if err := q.SetAlias(ctx, alias, name, false); err != nil {
		t.Fatal(err)
	}
	return point, func(when string) {
		t.Helper()
		if pts := points(t, q, name); !slices.Equal(pts, []uuid.UUID{point}) {
			t.Fatalf("%s: the points of the foreign collection %s: %v", when, name, pts)
		}
		if al, err := q.Aliases(ctx); err != nil || al[alias] != name {
			t.Fatalf("%s: the foreign alias %s: %v %v", when, alias, al[alias], err)
		}
	}
}

// embedAll steps through the embedding queue until it is empty.
func (e *env) embedAll() {
	e.t.Helper()
	for range 20 {
		n, err := e.s.EmbedDue(e.ctx)
		if err != nil {
			e.t.Fatal(err)
		}
		if n == 0 {
			return
		}
	}
	e.t.Fatal("the embedding queue does not drain")
}

func (e *env) embedState(conv uuid.UUID) map[string]int {
	e.t.Helper()
	rows, err := e.d.Pool.Query(e.ctx, "SELECT embed_status, count(*) FROM crr_chunks WHERE conversation_id = $1 GROUP BY 1", conv)
	if err != nil {
		e.t.Fatal(err)
	}
	out := map[string]int{}
	for rows.Next() {
		var s string
		var n int
		if err := rows.Scan(&s, &n); err != nil {
			e.t.Fatal(err)
		}
		out[s] = n
	}
	return out
}

func points(t *testing.T, q *qdrant.Client, coll string) []uuid.UUID {
	t.Helper()
	ids, _, err := q.Scroll(context.Background(), coll, qdrant.Filter{}, 1000, nil)
	if err != nil {
		t.Fatal(err)
	}
	slices.SortFunc(ids, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	return ids
}

func sortedIDs(ids []uuid.UUID) []uuid.UUID {
	out := slices.Clone(ids)
	slices.SortFunc(out, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	return out
}

// TestVectorIndex (ADR-0186 step 3) against a real Qdrant: the queue embeds the chunks of RAG
// workspaces in batches and upserts points with ids only; a re-cut embeds only what changed and the
// replaced chunk's point goes through the outbox; the filter of the vector branch (rooms,
// conversations, workspace, period) narrows in Qdrant; a deletion of any kind empties the points
// through the outbox; the reconciliation deletes a point without a chunk and queues a chunk
// without a point; a failing embeddings API retries or fails the chunks; a new model gets a
// collection of its own and the archive again. The instance is shared: collections of another
// application — one of an unrelated name, one whose name only starts like the index's — and
// their aliases live through all of it.
func TestVectorIndex(t *testing.T) {
	q, base := testQdrant(t)
	e := newEnv(t, Config{})
	other := "other_app_" + strings.TrimPrefix(base, "calab_")
	_, otherIntact := foreignCollection(t, q, other, other+"_alias", e.ws)
	// Not a model of this index: the name alone does not make it the index's to drop.
	_, alikeIntact := foreignCollection(t, q, base+"_all_prod", base+"_all", e.ws)
	foreignIntact := func(when string) {
		t.Helper()
		otherIntact(when)
		alikeIntact(when)
	}
	emb := embedtest.New()
	defer emb.Close()
	x := NewIndex(embed.New(emb.URL, "fake-1", "", 10*time.Second), q, base)
	e.s.SetVectors(x)
	e.s.SetRAGWorkspaces([]uuid.UUID{e.ws})
	carol := uuid.New()
	e.exec(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'Карина')`, carol, "c-"+carol.String()[:8]+"@crr.test")
	type rm = struct {
		author uuid.UUID
		at     int
		text   string
	}
	type pr = struct {
		user     uuid.UUID
		from, to int
	}
	conv, p := e.seedChunked([]rm{{e.alice, 0, "бюджет релиза согласован"}, {carol, 30, "дизайн готов к релизу"}, {e.alice, 60, "запись падает по ночам"}},
		[]pr{{e.alice, 0, -1}, {carol, 28, 35}})
	e.s.Chunks(e.ctx)
	chunks := e.chunkIDs(conv)
	if len(chunks) != 3 || e.embedState(conv)["pending"] != 3 {
		t.Fatalf("chunks: %v %v", chunks, e.embedState(conv))
	}
	if err := e.s.prepareIndex(e.ctx); err != nil {
		t.Fatal(err)
	}
	emb.Inputs() // the probe
	e.embedAll()
	if st := e.embedState(conv); st["done"] != 3 {
		t.Fatalf("after the queue: %v", st)
	}
	if in := emb.Inputs(); len(in) != 3 || !slices.Contains(in, "дизайн готов к релизу") {
		t.Fatalf("embedded texts: %q", in)
	}
	coll := x.Collection()
	if coll != base+"_fake-1" || !slices.Equal(points(t, q, coll), sortedIDs(chunks)) {
		t.Fatalf("points of %s: %v, chunks %v", coll, points(t, q, coll), chunks)
	}
	if al, _ := q.Aliases(e.ctx); al[base] != coll {
		t.Fatalf("alias: %v", al)
	}
	var model string
	if err := e.d.Pool.QueryRow(e.ctx, "SELECT DISTINCT embed_model FROM crr_chunks WHERE conversation_id = $1", conv).Scan(&model); err != nil || model != "fake-1" {
		t.Fatalf("embed_model: %q %v", model, err)
	}

	// The filter narrows in Qdrant itself: the room, the conversation, another workspace, the period.
	vec, err := x.EmbedQuery(e.ctx, "релиз")
	if err != nil {
		t.Fatal(err)
	}
	emb.Inputs()
	t0 := time.Now().Add(-2 * time.Hour)
	for name, c := range map[string]struct {
		f    VectorFilter
		want int
	}{
		"the room":              {VectorFilter{Workspaces: []uuid.UUID{e.ws}, Rooms: []uuid.UUID{e.room}}, 3},
		"the conversation":      {VectorFilter{Workspaces: []uuid.UUID{e.ws}, Conversations: []uuid.UUID{conv}}, 3},
		"another room":          {VectorFilter{Workspaces: []uuid.UUID{e.ws}, Rooms: []uuid.UUID{uuid.New()}}, 0},
		"another conversation":  {VectorFilter{Workspaces: []uuid.UUID{e.ws}, Conversations: []uuid.UUID{uuid.New()}}, 0},
		"another workspace":     {VectorFilter{Workspaces: []uuid.UUID{uuid.New()}, Rooms: []uuid.UUID{e.room}}, 0},
		"from after the chunks": {VectorFilter{Workspaces: []uuid.UUID{e.ws}, Rooms: []uuid.UUID{e.room}, From: ptr(time.Now())}, 0},
		"to before the chunks":  {VectorFilter{Workspaces: []uuid.UUID{e.ws}, Rooms: []uuid.UUID{e.room}, To: &t0}, 0},
	} {
		ids, err := x.Nearest(e.ctx, vec, c.f, 10, 0)
		if err != nil || len(ids) != c.want {
			t.Errorf("%s: %v %v", name, ids, err)
		}
	}
	// Nearest first, a page at a time.
	if ids, _ := x.Nearest(e.ctx, vec, VectorFilter{Workspaces: []uuid.UUID{e.ws}, Rooms: []uuid.UUID{e.room}}, 1, 2); len(ids) != 1 {
		t.Fatalf("page: %v", ids)
	}

	// A re-cut of the same text embeds nothing; a changed remark gives one new chunk, embedded
	// alone, and the old point goes through the outbox.
	e.exec(`UPDATE crr_conversations SET chunked_at = NULL WHERE id = $1`, conv)
	e.s.Chunks(e.ctx)
	e.embedAll()
	if in := emb.Inputs(); len(in) != 0 {
		t.Fatalf("an unchanged re-cut embedded %q", in)
	}
	e.exec(`UPDATE crr_phrases SET text = 'запись падает по утрам' WHERE id = $1`, p[2])
	e.exec(`UPDATE crr_conversations SET chunked_at = NULL WHERE id = $1`, conv)
	e.s.Chunks(e.ctx)
	if n := e.count(`SELECT count(*) FROM crr_vector_deletes`); n != 1 {
		t.Fatalf("outbox after the re-cut: %d", n)
	}
	e.embedAll()
	if in := emb.Inputs(); !slices.Equal(in, []string{"запись падает по утрам"}) {
		t.Fatalf("the re-cut embedded %q", in)
	}
	e.s.VectorDeletes(e.ctx)
	chunks = e.chunkIDs(conv)
	if n := e.count(`SELECT count(*) FROM crr_vector_deletes`); n != 0 || !slices.Equal(points(t, q, coll), sortedIDs(chunks)) {
		t.Fatalf("after the sweep: outbox %d, points %v, chunks %v", n, points(t, q, coll), chunks)
	}

	// A chunk whose remarks changed after the cut is not embedded (the re-cut replaces it).
	conv2, p2 := e.seedChunked([]rm{{e.alice, 0, "отпуск в августе"}}, []pr{{e.alice, 0, -1}})
	e.s.Chunks(e.ctx)
	e.exec(`UPDATE crr_phrases SET text = 'отпуск в июле' WHERE id = $1`, p2[0])
	e.embedAll()
	if st := e.embedState(conv2); st["pending"] != 1 || len(emb.Inputs()) != 0 {
		t.Fatalf("a stale chunk: %v", st)
	}

	// The embeddings API fails: overload → pending with a backoff; a refusal → failed.
	e.exec(`UPDATE crr_conversations SET chunked_at = NULL WHERE id = $1`, conv2)
	e.s.Chunks(e.ctx)
	emb.Fail(http.StatusServiceUnavailable)
	if n, _ := e.s.EmbedDue(e.ctx); n != 1 {
		t.Fatalf("claimed %d", n)
	}
	var next time.Time
	var attempts int
	if err := e.d.Pool.QueryRow(e.ctx, "SELECT embed_next_at, embed_attempts FROM crr_chunks WHERE conversation_id = $1", conv2).Scan(&next, &attempts); err != nil ||
		e.embedState(conv2)["pending"] != 1 || !next.After(time.Now()) || attempts != 1 {
		t.Fatalf("after a 503: %v %v %d %v", e.embedState(conv2), next, attempts, err)
	}
	e.exec(`UPDATE crr_chunks SET embed_next_at = now() WHERE conversation_id = $1`, conv2)
	emb.Fail(http.StatusBadRequest)
	e.embedAll()
	if st := e.embedState(conv2); st["failed"] != 1 {
		t.Fatalf("after a 400: %v", st)
	}
	emb.Fail(0)

	// The reconciliation: a planted point without a chunk goes, a done chunk without a point is
	// queued again.
	orphan := uuid.New()
	if err := q.Upsert(e.ctx, coll, []qdrant.Point{{ID: orphan, Vector: embedtest.Vector("чужое"), Payload: map[string]any{"workspace_id": e.ws.String()}}}); err != nil {
		t.Fatal(err)
	}
	if err := q.Delete(e.ctx, coll, chunks[:1]); err != nil {
		t.Fatal(err)
	}
	if err := e.s.ReconcileNow(e.ctx); err != nil {
		t.Fatal(err)
	}
	if st := e.embedState(conv); st["pending"] != 1 || slices.Contains(points(t, q, coll), orphan) {
		t.Fatalf("after the reconciliation: %v %v", st, points(t, q, coll))
	}
	e.embedAll()
	if err := e.s.ReconcileNow(e.ctx); err != nil { // idempotent: nothing left to mend
		t.Fatal(err)
	}
	if st := e.embedState(conv); st["done"] != 3 || !slices.Equal(points(t, q, coll), sortedIDs(chunks)) {
		t.Fatalf("after the second reconciliation: %v", st)
	}

	foreignIntact("after the reconciliation")

	// A person's deletion: the chunks go in that commit, their points through the outbox.
	e.s.VectorDeletes(e.ctx) // conv2's stale chunk, replaced by the re-cut
	e.exec(`UPDATE crr_conversations SET deleted_at = now() WHERE id = $1`, conv)
	if n := e.count(`SELECT count(*) FROM crr_vector_deletes WHERE chunk_id IS NOT NULL`); n != 3 {
		t.Fatalf("outbox after the deletion: %d", n)
	}
	e.s.VectorDeletes(e.ctx)
	e.s.VectorDeletes(e.ctx) // idempotent
	if pts := points(t, q, coll); len(pts) != 0 || e.count(`SELECT count(*) FROM crr_vector_deletes`) != 0 {
		t.Fatalf("points after the deletion: %v", pts)
	}

	foreignIntact("after a person's deletion")

	// A new model: its own collection, the old one dropped, the archive queued again.
	conv3, _ := e.seedChunked([]rm{{e.alice, 0, "квартальный отчёт"}}, []pr{{e.alice, 0, -1}})
	e.s.Chunks(e.ctx)
	e.embedAll()
	conv4, _ := e.seedChunked([]rm{{e.alice, 0, "договор с подрядчиком"}}, []pr{{e.alice, 0, -1}})
	e.s.Chunks(e.ctx)
	e.embedAll()
	gone := e.chunkIDs(conv4)
	x2 := NewIndex(embed.New(emb.URL, "fake/2", "", 10*time.Second), q, base)
	e.s.SetVectors(x2)
	// Before the new model has answered once the points are still in the old collection: a
	// deletion reaches them there (through the alias), it is not lost on the missing new one.
	e.exec(`UPDATE crr_conversations SET deleted_at = now() WHERE id = $1`, conv4)
	e.s.VectorDeletes(e.ctx)
	if pts := points(t, q, coll); len(gone) != 1 || slices.Contains(pts, gone[0]) || len(pts) != 1 || e.count(`SELECT count(*) FROM crr_vector_deletes`) != 0 {
		t.Fatalf("a deletion between the model's change and its collection: points %v, chunk %v", pts, gone)
	}
	if err := e.s.prepareIndex(e.ctx); err != nil {
		t.Fatal(err)
	}
	all, _ := q.Collections(e.ctx)
	if x2.Collection() != base+"_fake_2" || slices.Contains(all, coll) || !slices.Contains(all, x2.Collection()) || e.embedState(conv3)["pending"] != 1 {
		t.Fatalf("model switch: %v %v", all, e.embedState(conv3))
	}
	e.embedAll()
	if len(points(t, q, x2.Collection())) != 1 {
		t.Fatal("the archive is not in the new collection")
	}

	foreignIntact("after the model switch")

	// The workspace's deletion: one outbox row for all of it, no row per chunk.
	e.clearVoice()
	if _, err := e.d.Pool.Exec(e.ctx, "DELETE FROM workspaces WHERE id = $1", e.ws); err != nil {
		t.Fatal(err)
	}
	rows, _ := e.d.Pool.Query(e.ctx, "SELECT chunk_id FROM crr_vector_deletes")
	outbox, err := pgx.CollectRows(rows, pgx.RowTo[*uuid.UUID])
	if err != nil || len(outbox) != 1 || outbox[0] != nil {
		t.Fatalf("outbox of a deleted workspace: %v %v", outbox, err)
	}
	e.s.VectorDeletes(e.ctx)
	if pts := points(t, q, x2.Collection()); len(pts) != 0 {
		t.Fatalf("points of a deleted workspace: %v", pts)
	}
	foreignIntact("after the workspace's deletion")
}

// TestVectorIndexForeignAlias: the name of the index's alias (CRR_QDRANT_COLLECTION) is taken by
// another application of a shared instance — an alias on its collection. The index refuses to
// start and its deletions wait in the outbox: the alias is not moved, the collection is neither
// dropped nor written to, and not one of its points goes — by id or by the workspace filter.
func TestVectorIndexForeignAlias(t *testing.T) {
	q, base := testQdrant(t)
	e := newEnv(t, Config{})
	emb := embedtest.New()
	defer emb.Close()
	other := "other_app_" + strings.TrimPrefix(base, "calab_")
	point, intact := foreignCollection(t, q, other, base, e.ws)
	for name, x := range map[string]*Index{
		"with the embeddings API": NewIndex(embed.New(emb.URL, "fake-1", "", 10*time.Second), q, base),
		"Qdrant alone":            NewIndex(nil, q, base),
	} {
		e.s.SetVectors(x)
		if x.Semantic() {
			if err := e.s.prepareIndex(e.ctx); err == nil {
				t.Fatalf("%s: the index took an alias that is not its own", name)
			}
			if all, _ := q.Collections(e.ctx); slices.Contains(all, x.Collection()) {
				t.Fatalf("%s: a collection was created next to a foreign alias: %v", name, all)
			}
		}
		e.exec(`INSERT INTO crr_vector_deletes (chunk_id, workspace_id) VALUES ($1, $2), (NULL, $2)`, point, e.ws)
		e.s.VectorDeletes(e.ctx)
		if n := e.count(`SELECT count(*) FROM crr_vector_deletes`); n != 2 {
			t.Fatalf("%s: the outbox was drained into a foreign collection: %d rows left", name, n)
		}
		intact(name)
		e.exec(`DELETE FROM crr_vector_deletes`)
	}
}

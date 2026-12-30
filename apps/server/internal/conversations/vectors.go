package conversations

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"

	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/embed"
	"github.com/calaba/calaba/server/internal/qdrant"
)

// The vector index of the chunks, RAG step 3 (ADR-0186 §2–§4). Qdrant holds only vectors and ids —
// a point is a chunk: id = crr_chunks.id, payload {workspace_id, room_id, conversation_id,
// started_at}; no text, no names, no people. It is a derived index: Postgres is the truth about
// text, rights and terms, and a point is found only after Bound.Chunk has confirmed its chunk.
//
//   - The embedding queue (embedLoop): crr_chunks.embed_status pending → leased → done | failed,
//     batches of up to embed.MaxBatch texts, AIMD concurrency per replica, backoff. A chunk's text
//     is made again from its remarks (chunkText) and embedded only if it still has the hash of the
//     cut; a re-cut keeps unchanged chunks (and their points) and gives changed ones new ids.
//   - The deletion outbox (VectorDeletes): triggers write crr_vector_deletes in the transaction of
//     every deletion of a chunk that may have a point and of a workspace; one replica at a time
//     deletes the points and the rows.
//   - The reconciliation (Reconcile, daily): a point without a chunk is deleted, a done chunk
//     without a point (or of another model) is embedded again.

// SetVectors sets the vector index of the chunks (CRR_QDRANT_URL, CRR_EMBED_URL); nil = none:
// search is lexical, nothing is embedded, the outbox is not drained. The background loops start
// with Run: set it before (tests step through EmbedDue, VectorDeletes and ReconcileNow).
func (s *Service) SetVectors(x *Index) { s.vec.Store(x) }

func (s *Service) vectors() *Index { return s.vec.Load() }

// Index is the vector index: the embeddings API (nil: nothing is embedded, search stays lexical)
// and Qdrant. Collections are one per model, base + "_" + the model, with the alias base on the
// current one; searches and writes go to the current model's collection.
//
// The instance may hold collections and aliases of other applications, and the key may reach all
// of them: the index never acts on a list of the instance's collections. It creates, writes,
// reads and drops only names it derives itself — base + "_" + a model its own chunks name in
// Postgres — and follows its alias only to such a name (owns); anything else is left untouched.
type Index struct {
	embed *embed.Client
	q     *qdrant.Client
	alias string
	coll  string // "" without the embeddings API: only deletions (they go through the alias)

	mu    sync.Mutex
	ready bool // the collection, its payload indexes and the alias are there
}

// NewIndex is the index over Qdrant q with collection base (the alias); e may be nil.
func NewIndex(e *embed.Client, q *qdrant.Client, base string) *Index {
	x := &Index{embed: e, q: q, alias: base}
	if e != nil {
		x.coll = base + "_" + collectionSuffix(e.Model())
	}
	return x
}

// collectionSuffix is model as a part of a collection name: lowercase letters, digits, - and _.
func collectionSuffix(model string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(model) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "default"
	}
	return b.String()
}

// Semantic reports whether the index can search by meaning (both addresses are set).
func (x *Index) Semantic() bool { return x != nil && x.embed != nil }

// Collection is the collection searches and writes go to (tests).
func (x *Index) Collection() string { return x.coll }

// owns reports whether name is a collection of this index: base + "_" + a model.
func (x *Index) owns(name string) bool {
	return len(name) > len(x.alias)+1 && strings.HasPrefix(name, x.alias+"_")
}

// errForeignAlias: the name of the index's alias is taken by something that is not the index's.
var errForeignAlias = errors.New("qdrant: the alias CRR_QDRANT_COLLECTION points to a collection that is not this index's — nothing is touched; choose another CRR_QDRANT_COLLECTION")

// deleteTarget is the collection the outbox's deletions go to: the one the alias names — after a
// change of CRR_EMBED_MODEL the points stay in the old model's collection until ensure has run
// here (the new model must answer first), and a deletion sent to the not yet created collection
// of the new one would be a 404 taken for "nothing to delete". Once ensure has run it is the
// current collection (the alias is on it). "" = no collection of the index: nothing to delete.
// An alias on a collection that is not the index's is an error: the rows wait, nothing is sent.
func (x *Index) deleteTarget(ctx context.Context) (string, error) {
	if x.isReady() {
		return x.coll, nil
	}
	aliases, err := x.q.Aliases(ctx)
	if err != nil {
		return "", err
	}
	cur, ok := aliases[x.alias]
	switch {
	case !ok:
		return x.coll, nil
	case !x.owns(cur):
		return "", errForeignAlias
	}
	return cur, nil
}

// Timeouts of the request path (ADR-0186 §3): past them search is lexical.
const (
	QueryEmbedTimeout = 3 * time.Second
	QueryTimeout      = 2 * time.Second
)

// EmbedQuery is the vector of a question (the same model as the chunks).
func (x *Index) EmbedQuery(ctx context.Context, text string) ([]float32, error) {
	ctx, cancel := context.WithTimeout(ctx, QueryEmbedTimeout)
	defer cancel()
	v, err := x.embed.Embed(ctx, []string{text})
	if err != nil {
		return nil, err
	}
	return v[0], nil
}

// VectorFilter is what a reader may have among the points (ADR-0186 §4 (б)): any of Workspaces,
// the start of the chunk in [From, To), and its room in Rooms (the reader's Full rooms) or its
// conversation in Conversations (the reader's own conversations of Heard rooms). Never empty
// both: the caller does not ask then.
type VectorFilter struct {
	Workspaces    []uuid.UUID
	From, To      *time.Time
	Rooms         []uuid.UUID
	Conversations []uuid.UUID
}

func idStrings(ids []uuid.UUID) []string {
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = id.String()
	}
	return out
}

func (f VectorFilter) qdrant() qdrant.Filter {
	must := []any{qdrant.Any("workspace_id", idStrings(f.Workspaces))}
	if f.From != nil || f.To != nil {
		var gte, lt *int64
		if f.From != nil {
			// A chunk's start is whole seconds in the payload: round the bound down, the check in
			// Postgres is exact.
			s := f.From.Unix()
			gte = &s
		}
		if f.To != nil {
			s := f.To.Unix() + 1
			lt = &s
		}
		must = append(must, qdrant.Range("started_at", gte, lt))
	}
	var should []any
	if len(f.Rooms) > 0 {
		should = append(should, qdrant.Any("room_id", idStrings(f.Rooms)))
	}
	if len(f.Conversations) > 0 {
		should = append(should, qdrant.Any("conversation_id", idStrings(f.Conversations)))
	}
	return qdrant.Filter{Must: append(must, qdrant.Filter{Should: should})}
}

// Nearest returns the ids of the chunks nearest to vector among those f lets through, best first,
// skipping offset. Only ids: the similarities never leave the index (ADR-0186 §4).
func (x *Index) Nearest(ctx context.Context, vector []float32, f VectorFilter, limit, offset int) ([]uuid.UUID, error) {
	ctx, cancel := context.WithTimeout(ctx, QueryTimeout)
	defer cancel()
	pts, err := x.q.Query(ctx, x.coll, vector, f.qdrant(), limit, offset)
	if err != nil {
		return nil, err
	}
	ids := make([]uuid.UUID, len(pts))
	for i, p := range pts {
		ids[i] = p.ID
	}
	return ids, nil
}

// ensure makes the current collection of dim-sized vectors, its payload indexes and the alias,
// once per process; the collections of the index's other models go (their vectors are of no use
// to a question embedded by this model) and the chunks done by another model are queued again.
// Which collections those are is never read from the instance (it may be shared): they are the
// one the alias was on and the ones of the models the chunks name in Postgres. The alias is
// looked at first: on a collection that is not the index's, nothing is created or changed.
func (x *Index) ensure(ctx context.Context, s *Service, dim int) error {
	x.mu.Lock()
	defer x.mu.Unlock()
	if x.ready {
		return nil
	}
	aliases, err := x.q.Aliases(ctx)
	if err != nil {
		return err
	}
	cur, aliased := aliases[x.alias]
	if aliased && !x.owns(cur) {
		return errForeignAlias
	}
	if err := x.q.CreateCollection(ctx, x.coll, dim); err != nil {
		return err
	}
	if have, err := x.q.VectorSize(ctx, x.coll); err != nil {
		return err
	} else if have != dim {
		return errors.New("qdrant: the collection of CRR_EMBED_MODEL has vectors of another size (a different model under the same name?)")
	}
	for _, f := range []struct {
		name   string
		schema any
	}{{"workspace_id", qdrant.Tenant}, {"room_id", qdrant.UUID}, {"conversation_id", qdrant.UUID}, {"started_at", qdrant.Integer}} {
		if err := x.q.CreateIndex(ctx, x.coll, f.name, f.schema); err != nil {
			return err
		}
	}
	// Before the alias moves: a failure here leaves the old collection findable for the next try.
	var models []string
	err = s.db.ReadTx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT DISTINCT embed_model FROM crr_chunks WHERE embed_model IS NOT NULL AND embed_model <> $1", x.embed.Model())
		if err != nil {
			return err
		}
		models, err = pgx.CollectRows(rows, pgx.RowTo[string])
		return err
	})
	if err != nil {
		return err
	}
	if cur != x.coll {
		if err := x.q.SetAlias(ctx, x.alias, x.coll, aliased); err != nil {
			return err
		}
	}
	var old []string
	if aliased {
		old = append(old, cur)
	}
	for _, m := range models {
		old = append(old, x.alias+"_"+collectionSuffix(m))
	}
	slices.Sort(old)
	for _, c := range slices.Compact(old) {
		if c == x.coll {
			continue
		}
		switch err := x.q.DeleteCollection(ctx, c); {
		case qdrant.NotFound(err):
		case err != nil:
			return err
		default:
			slog.InfoContext(ctx, "crr: vector collection of another model dropped", "collection", c)
		}
	}
	n, err := s.vexec(ctx, "UPDATE crr_chunks SET embed_status = 'pending', embed_next_at = now()"+
		" WHERE embed_status = 'done' AND embed_model IS DISTINCT FROM $1", x.embed.Model())
	if err != nil {
		return err
	}
	if n > 0 {
		slog.InfoContext(ctx, "crr: chunks of another model queued for embedding", "chunks", n)
	}
	x.ready = true
	return nil
}

// unready makes the next write ensure the collection again (it was deleted under us).
func (x *Index) unready() {
	x.mu.Lock()
	x.ready = false
	x.mu.Unlock()
}

// vexec runs one statement of the index's bookkeeping in a transaction behind the write
// boundary (as every write of the pipeline) and returns the rows it changed.
func (s *Service) vexec(ctx context.Context, sql string, args ...any) (int64, error) {
	var n int64
	err := s.db.TxRaw(ctx, func(_ *sqlc.Queries, tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, sql, args...)
		n = tag.RowsAffected()
		return err
	})
	return n, err
}

// vwriteIDs runs one writing statement that returns ids (… RETURNING id).
func (s *Service) vwriteIDs(ctx context.Context, sql string, args ...any) ([]uuid.UUID, error) {
	var ids []uuid.UUID
	err := s.db.TxRaw(ctx, func(_ *sqlc.Queries, tx pgx.Tx) error {
		rows, err := tx.Query(ctx, sql, args...)
		if err != nil {
			return err
		}
		ids, err = pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
		return err
	})
	return ids, err
}

// vreadIDs reads ids in a read-only transaction.
func (s *Service) vreadIDs(ctx context.Context, sql string, args ...any) ([]uuid.UUID, error) {
	var ids []uuid.UUID
	err := s.db.ReadTx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, sql, args...)
		if err != nil {
			return err
		}
		ids, err = pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
		return err
	})
	return ids, err
}

// Limits of the queue.
const (
	embedLease      = 2 * time.Minute
	embedTimeout    = time.Minute
	embedMaxBackoff = 10 * time.Minute
	// embedMaxStale: a chunk whose remarks no longer give its hash is retried (a re-cut replaces
	// it) this many times, then left failed.
	embedMaxStale = 10
	// vectorDeleteBatch: point ids one delete request carries; vectorDeleteSteps batches a pass.
	vectorDeleteBatch = 1000
	vectorDeleteSteps = 50
	vectorDeleteEvery = time.Minute
	reconcileEvery    = time.Hour
	reconcileBatch    = 1000
	// reconcileKey: the Redis key that lets one replica reconcile a day.
	reconcileKey = "crr:vector-reconcile"
)

var (
	metricEmbedChunks = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_embed_chunks_total",
		Help: "Chunks through the embedding queue by result: done, retry, stale (the remarks changed since the cut), failed, gone (deleted while embedded)."},
		[]string{"result"})
	metricEmbedLimit = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_embed_concurrency",
		Help: "The AIMD limit of embedding requests at once on this replica."})
	metricEmbedDepth = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_embed_queue_depth",
		Help: "Chunks waiting for their vector (pending or leased)."})
	metricEmbedOldest = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_embed_oldest_pending_seconds",
		Help: "How long the oldest due chunk has waited for its vector."})
	metricDeletesPending = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_vector_deletes_pending",
		Help: "Rows of the outbox of point deletions."})
	metricDeletesOldest = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_vector_deletes_oldest_seconds",
		Help: "Age of the oldest row of the outbox of point deletions (alert over an hour)."})
	metricReconcile = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_vector_reconcile_total",
		Help: "Fixes of the reconciliation: orphan (a point without a chunk, deleted), missing (a done chunk without a point, queued again)."},
		[]string{"kind"})
)

func init() {
	for _, r := range []string{"done", "retry", "stale", "failed", "gone"} {
		metricEmbedChunks.WithLabelValues(r)
	}
	for _, k := range []string{"orphan", "missing"} {
		metricReconcile.WithLabelValues(k)
	}
}

// embedBackoff is the delay before the next attempt after n of them: 10 s doubling, at most 10 min.
func embedBackoff(n int32) time.Duration {
	d := 10 * time.Second
	for i := int32(1); i < n && d < embedMaxBackoff; i++ {
		d *= 2
	}
	return min(d, embedMaxBackoff)
}

// embedChunk is a leased chunk.
type embedChunk struct {
	id, conv, ws, room uuid.UUID
	started            time.Time
	hash               []byte
	attempts           int32
}

// claimEmbed leases up to n due chunks of the RAG workspaces.
func (s *Service) claimEmbed(ctx context.Context, n int) ([]embedChunk, error) {
	ws := s.ragWorkspaces()
	if len(ws) == 0 || n <= 0 {
		return nil, nil
	}
	var out []embedChunk
	err := s.db.TxRaw(ctx, func(_ *sqlc.Queries, tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "UPDATE crr_chunks k SET embed_status = 'leased', embed_next_at = now() + $1 * interval '1 second', embed_attempts = k.embed_attempts + 1"+
			" FROM (SELECT id FROM crr_chunks WHERE embed_status IN ('pending', 'leased') AND embed_next_at <= now() AND workspace_id = ANY($2::uuid[])"+
			" ORDER BY embed_next_at LIMIT $3 FOR UPDATE SKIP LOCKED) d WHERE k.id = d.id"+
			" RETURNING k.id, k.conversation_id, k.workspace_id, k.room_id, k.started_at, k.text_hash, k.embed_attempts",
			embedLease.Seconds(), ws, n)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (embedChunk, error) {
			var c embedChunk
			return c, r.Scan(&c.id, &c.conv, &c.ws, &c.room, &c.started, &c.hash, &c.attempts)
		})
		return err
	})
	return out, err
}

// chunkTexts makes the texts of chunks again from their remarks (as the cut did).
func (s *Service) chunkTexts(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]string, map[uuid.UUID][]byte, error) {
	parts := map[uuid.UUID][]string{}
	err := s.db.ReadTx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT k.id, CASE WHEN p.asr_status = 'done' THEN coalesce("+ShownText("p")+", '') ELSE '' END"+
			" FROM crr_chunks k JOIN crr_phrases p ON "+ChunkRemarks("k", "p")+" WHERE k.id = ANY($1::uuid[]) ORDER BY k.id, p.started_at, p.id", ids)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id uuid.UUID
			var t string
			if err := rows.Scan(&id, &t); err != nil {
				return err
			}
			parts[id] = append(parts[id], t)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, nil, err
	}
	texts, hashes := map[uuid.UUID]string{}, map[uuid.UUID][]byte{}
	for id, p := range parts {
		texts[id], hashes[id] = chunkText(p)
	}
	return texts, hashes, nil
}

// setEmbed stores the outcome of chunks still leased: status pending (due at next), failed.
func (s *Service) setEmbed(ctx context.Context, ids []uuid.UUID, status string, next *time.Time) {
	if len(ids) == 0 {
		return
	}
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if _, err := s.vexec(wctx, "UPDATE crr_chunks SET embed_status = $2, embed_next_at = $3 WHERE id = ANY($1::uuid[]) AND embed_status = 'leased'",
		ids, status, next); err != nil {
		slog.WarnContext(ctx, "crr: store the embedding outcome", "chunks", len(ids), "err", err)
	}
	result := "retry"
	if status == "failed" {
		result = "failed"
	}
	metricEmbedChunks.WithLabelValues(result).Add(float64(len(ids)))
}

// retryEmbed puts chunks back with the backoff of their attempts.
func (s *Service) retryEmbed(ctx context.Context, cs []embedChunk) {
	byDelay := map[time.Duration][]uuid.UUID{}
	for _, c := range cs {
		d := embedBackoff(c.attempts)
		byDelay[d] = append(byDelay[d], c.id)
	}
	for d, ids := range byDelay {
		next := time.Now().Add(d)
		s.setEmbed(ctx, ids, "pending", &next)
	}
}

// embedBatch embeds leased chunks and upserts their points; ok / overload feed the AIMD. Texts are
// never logged.
func (s *Service) embedBatch(ctx context.Context, cs []embedChunk) (ok, overload bool) {
	x := s.vectors()
	ids := make([]uuid.UUID, len(cs))
	for i, c := range cs {
		ids[i] = c.id
	}
	texts, hashes, err := s.chunkTexts(ctx, ids)
	if err != nil {
		slog.WarnContext(ctx, "crr: read the chunks to embed", "err", err)
		s.retryEmbed(ctx, cs)
		return false, false
	}
	var todo []embedChunk
	var input []string
	var stale, empty []embedChunk
	for _, c := range cs {
		switch t := texts[c.id]; {
		case t == "":
			empty = append(empty, c) // no remark with text left (or the chunk is gone)
		case string(hashes[c.id]) != string(c.hash):
			stale = append(stale, c)
		default:
			todo = append(todo, c)
			input = append(input, t)
		}
	}
	if len(empty) > 0 {
		s.setEmbed(ctx, chunkIDs(empty), "failed", nil)
	}
	// The remarks changed since the cut: the re-cut (the transcript is assembled again) replaces
	// the chunk; until then it waits.
	var giveUp, wait []embedChunk
	for _, c := range stale {
		if c.attempts >= embedMaxStale {
			giveUp = append(giveUp, c)
		} else {
			wait = append(wait, c)
		}
	}
	metricEmbedChunks.WithLabelValues("stale").Add(float64(len(stale)))
	s.setEmbed(ctx, chunkIDs(giveUp), "failed", nil)
	s.retryEmbed(ctx, wait)
	if len(todo) == 0 {
		return true, false
	}
	ectx, cancel := context.WithTimeout(ctx, embedTimeout)
	vecs, err := x.embed.Embed(ectx, input)
	cancel()
	var ee *embed.Error
	if errors.As(err, &ee) && ee.Permanent() && len(todo) > 1 {
		// One text may be refused (too long for the model): each alone, the rest go through.
		ok = true
		for _, c := range todo {
			o, ov := s.embedBatch(ctx, []embedChunk{c})
			ok, overload = ok && o, overload || ov
		}
		return ok, overload
	}
	switch {
	case errors.As(err, &ee) && ee.Permanent():
		slog.WarnContext(ctx, "crr: the embeddings API refused a chunk", "chunk", todo[0].id, "status", ee.Status)
		s.setEmbed(ctx, chunkIDs(todo), "failed", nil)
		return false, false
	case err != nil:
		s.retryEmbed(ctx, todo)
		return false, errors.As(err, &ee) && ee.Overload()
	}
	if err := x.ensure(ctx, s, len(vecs[0])); err != nil {
		slog.WarnContext(ctx, "crr: prepare the vector collection", "err", err)
		s.retryEmbed(ctx, todo)
		return false, false
	}
	points := make([]qdrant.Point, len(todo))
	for i, c := range todo {
		points[i] = qdrant.Point{ID: c.id, Vector: vecs[i], Payload: map[string]any{
			"workspace_id": c.ws.String(), "room_id": c.room.String(), "conversation_id": c.conv.String(), "started_at": c.started.Unix(),
		}}
	}
	qctx, cancel := context.WithTimeout(ctx, embedTimeout)
	err = x.q.Upsert(qctx, x.coll, points)
	cancel()
	if err != nil {
		if qdrant.NotFound(err) {
			x.unready()
		}
		slog.WarnContext(ctx, "crr: upsert the chunks' points", "chunks", len(points), "err", err)
		s.retryEmbed(ctx, todo)
		return true, false // the embeddings API did its part
	}
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	done, err := s.vwriteIDs(wctx, "UPDATE crr_chunks SET embed_status = 'done', embed_model = $2, embed_next_at = NULL"+
		" WHERE id = ANY($1::uuid[]) AND embed_status = 'leased' RETURNING id", chunkIDs(todo), x.embed.Model())
	if err != nil {
		slog.WarnContext(ctx, "crr: store the embedded chunks", "err", err)
		return true, false // the lease runs out: embedded and upserted again, idempotent
	}
	metricEmbedChunks.WithLabelValues("done").Add(float64(len(done)))
	// Deleted (or taken by another replica after the lease ran out) while being embedded: a point
	// of a deleted chunk must not outlive the outbox row already drained — delete it now. A chunk
	// re-leased elsewhere is upserted again there.
	var gone []uuid.UUID
	for _, c := range todo {
		if !containsID(done, c.id) {
			gone = append(gone, c.id)
		}
	}
	if len(gone) > 0 {
		still, err := s.vreadIDs(wctx, "SELECT id FROM crr_chunks WHERE id = ANY($1::uuid[])", gone)
		if err != nil {
			return true, false
		}
		var del []uuid.UUID
		for _, id := range gone {
			if !containsID(still, id) {
				del = append(del, id)
			}
		}
		if len(del) > 0 {
			metricEmbedChunks.WithLabelValues("gone").Add(float64(len(del)))
			if err := x.q.Delete(wctx, x.coll, del); err != nil {
				slog.WarnContext(ctx, "crr: delete the points of chunks deleted while embedded (left to the reconciliation)", "err", err)
			}
		}
	}
	return true, false
}

func chunkIDs(cs []embedChunk) []uuid.UUID {
	ids := make([]uuid.UUID, len(cs))
	for i, c := range cs {
		ids[i] = c.id
	}
	return ids
}

func containsID(ids []uuid.UUID, id uuid.UUID) bool {
	for _, x := range ids {
		if x == id {
			return true
		}
	}
	return false
}

// prepare ensures the collection before the queue runs: a probe text (a constant, nothing of the
// archive) tells the size of the model's vectors. A change of the model queues the archive again
// here even when nothing new waits.
func (s *Service) prepareIndex(ctx context.Context) error {
	ectx, cancel := context.WithTimeout(ctx, embedTimeout)
	defer cancel()
	v, err := s.vectors().embed.Embed(ectx, []string{"проверка"})
	if err != nil {
		return err
	}
	return s.vectors().ensure(ctx, s, len(v[0]))
}

// embedLoop runs the embedding queue until ctx ends: the AIMD's free slots, a batch each.
func (s *Service) embedLoop(ctx context.Context) {
	for d := 5 * time.Second; ctx.Err() == nil; d = min(2*d, embedMaxBackoff) {
		err := s.prepareIndex(ctx)
		if err == nil {
			break
		}
		slog.WarnContext(ctx, "crr: the vector index is not ready, embedding waits", "err", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(d):
		}
	}
	var wg sync.WaitGroup
	defer wg.Wait()
	idle := time.NewTicker(2 * time.Second)
	defer idle.Stop()
	wake := make(chan struct{}, 1)
	for ctx.Err() == nil {
		for n := s.embedAIMD.free(); n > 0; n-- {
			cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			cs, err := s.claimEmbed(cctx, embed.MaxBatch)
			cancel()
			if err != nil {
				if ctx.Err() == nil {
					slog.WarnContext(ctx, "crr: claim chunks to embed", "err", err)
				}
				break
			}
			if len(cs) == 0 {
				break
			}
			s.embedAIMD.take(1)
			wg.Add(1)
			go func() {
				defer wg.Done()
				ok, overload := s.embedBatch(ctx, cs)
				s.embedAIMD.done(ok, overload)
				select {
				case wake <- struct{}{}:
				default:
				}
			}()
			if len(cs) < embed.MaxBatch {
				break
			}
		}
		select {
		case <-ctx.Done():
		case <-wake:
		case <-idle.C:
		}
	}
}

// EmbedDue embeds one batch of due chunks and returns how many it claimed (tests and tools step
// through the queue with this).
func (s *Service) EmbedDue(ctx context.Context) (int, error) {
	if !s.vectors().Semantic() {
		return 0, nil
	}
	cs, err := s.claimEmbed(ctx, embed.MaxBatch)
	if err != nil || len(cs) == 0 {
		return 0, err
	}
	s.embedBatch(ctx, cs)
	return len(cs), nil
}

// VectorDeletes drains the outbox of point deletions (one replica at a time): a batch of chunk
// ids per request, a workspace by a filter; the rows go once Qdrant has deleted their points. A
// missing collection has nothing to delete.
func (s *Service) VectorDeletes(ctx context.Context) {
	if s.vectors() == nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		ok, err := q.CrrTryLockNamed(ctx, "crr_vector_deletes")
		if err != nil || !ok {
			return err
		}
		for range vectorDeleteSteps {
			n, err := s.drainVectorDeletes(ctx)
			if err != nil || n < vectorDeleteBatch {
				return err
			}
		}
		return nil
	})
	if err != nil && ctx.Err() == nil {
		slog.WarnContext(ctx, "crr: delete points of deleted chunks", "err", err)
	}
}

// drainVectorDeletes deletes one batch of the outbox; returns its size.
func (s *Service) drainVectorDeletes(ctx context.Context) (int, error) {
	x := s.vectors()
	type row struct {
		id    int64
		chunk *uuid.UUID
		ws    uuid.UUID
	}
	var batch []row
	err := s.db.ReadTx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT id, chunk_id, workspace_id FROM crr_vector_deletes ORDER BY id LIMIT $1", vectorDeleteBatch)
		if err != nil {
			return err
		}
		batch, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
			var x row
			return x, r.Scan(&x.id, &x.chunk, &x.ws)
		})
		return err
	})
	if err != nil || len(batch) == 0 {
		return 0, err
	}
	target, err := x.deleteTarget(ctx)
	if err != nil {
		return 0, err
	}
	var chunks []uuid.UUID
	var rowIDs []int64
	for _, r := range batch {
		rowIDs = append(rowIDs, r.id)
		if r.chunk != nil {
			chunks = append(chunks, *r.chunk)
			continue
		}
		if target == "" {
			continue
		}
		f := qdrant.Filter{Must: []any{qdrant.Any("workspace_id", []string{r.ws.String()})}}
		if err := x.q.DeleteWhere(ctx, target, f); err != nil && !qdrant.NotFound(err) {
			return 0, err
		}
	}
	if len(chunks) > 0 && target != "" {
		if err := x.q.Delete(ctx, target, chunks); err != nil && !qdrant.NotFound(err) {
			return 0, err
		}
	}
	if _, err := s.vexec(ctx, "DELETE FROM crr_vector_deletes WHERE id = ANY($1::bigint[])", rowIDs); err != nil {
		return 0, err
	}
	return len(batch), nil
}

// Reconcile compares the index with Postgres once a day (one replica: a Redis key): a point
// without a chunk is deleted (orphan), a done chunk without a point is embedded again (missing).
// It mends a lost outbox row, a restore of either side and manual edits.
func (s *Service) Reconcile(ctx context.Context) {
	if !s.vectors().Semantic() || !s.vectors().isReady() {
		return
	}
	if s.redis != nil {
		ok, err := s.redis.Do(ctx, s.redis.B().Set().Key(reconcileKey).Value("1").Nx().Ex(23*time.Hour).Build()).AsBool()
		if err != nil || !ok {
			return
		}
	}
	if err := s.ReconcileNow(ctx); err != nil && ctx.Err() == nil {
		slog.WarnContext(ctx, "crr: reconcile the vector index", "err", err)
	}
}

func (x *Index) isReady() bool {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.ready
}

// ReconcileNow is one reconciliation (tests call it directly).
func (s *Service) ReconcileNow(ctx context.Context) error {
	x := s.vectors()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Hour)
	defer cancel()
	// Orphans: a page of points at a time against the chunks.
	var offset *uuid.UUID
	for {
		ids, next, err := x.q.Scroll(ctx, x.coll, qdrant.Filter{}, reconcileBatch, offset)
		if err != nil {
			return err
		}
		if len(ids) > 0 {
			have, err := s.vreadIDs(ctx, "SELECT id FROM crr_chunks WHERE id = ANY($1::uuid[])", ids)
			if err != nil {
				return err
			}
			var orphans []uuid.UUID
			for _, id := range ids {
				if !containsID(have, id) {
					orphans = append(orphans, id)
				}
			}
			if len(orphans) > 0 {
				if err := x.q.Delete(ctx, x.coll, orphans); err != nil {
					return err
				}
				metricReconcile.WithLabelValues("orphan").Add(float64(len(orphans)))
			}
		}
		if next == nil {
			break
		}
		offset = next
	}
	// Missing: the done chunks, a batch at a time, against the points.
	after := uuid.Nil
	for {
		ids, err := s.vreadIDs(ctx, "SELECT id FROM crr_chunks WHERE embed_status = 'done' AND id > $1 ORDER BY id LIMIT $2", after, reconcileBatch)
		if err != nil || len(ids) == 0 {
			return err
		}
		after = ids[len(ids)-1]
		have, err := x.q.Retrieve(ctx, x.coll, ids)
		if err != nil {
			return err
		}
		var missing []uuid.UUID
		for _, id := range ids {
			if !containsID(have, id) {
				missing = append(missing, id)
			}
		}
		if len(missing) > 0 {
			if _, err := s.vexec(ctx, "UPDATE crr_chunks SET embed_status = 'pending', embed_next_at = now() WHERE id = ANY($1::uuid[]) AND embed_status = 'done'", missing); err != nil {
				return err
			}
			metricReconcile.WithLabelValues("missing").Add(float64(len(missing)))
		}
		if len(ids) < reconcileBatch {
			return nil
		}
	}
}

// vectorMetrics refreshes the gauges of the embedding queue and the outbox.
func (s *Service) vectorMetrics(ctx context.Context) {
	var depth int64
	var oldest, delPending, delOldest float64
	err := s.db.ReadTx(ctx, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT (SELECT count(*) FROM crr_chunks WHERE embed_status IN ('pending', 'leased')),"+
			" coalesce((SELECT extract(epoch FROM now() - min(embed_next_at)) FROM crr_chunks WHERE embed_status IN ('pending', 'leased') AND embed_next_at <= now()), 0)::float8,"+
			" (SELECT count(*) FROM crr_vector_deletes)::float8,"+
			" coalesce((SELECT extract(epoch FROM now() - min(at)) FROM crr_vector_deletes), 0)::float8").Scan(&depth, &oldest, &delPending, &delOldest)
	})
	if err != nil {
		if ctx.Err() == nil {
			slog.WarnContext(ctx, "crr: vector index metrics", "err", err)
		}
		return
	}
	metricEmbedDepth.Set(float64(depth))
	metricEmbedOldest.Set(oldest)
	metricDeletesPending.Set(delPending)
	metricDeletesOldest.Set(delOldest)
}

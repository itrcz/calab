package search

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/boards"
	"github.com/calaba/calaba/server/internal/conversations"
)

// RAG over the archive, step 3 (ADR-0186 §4 (б), §5): the hybrid retrieval. The full-text branch is
// step 1's query (the rule in its WHERE). The vector branch asks Qdrant with a filter computed from
// the reader's rights on this request — the reader's Full rooms, or their own conversations of
// Heard rooms (at most ragVectorConversations, newest first) — and every point it returns is
// checked again in Postgres, in the same snapshot, by the same condition as the full-text branch
// (ragWhere: Bound.Chunk, the deletion, the filters). What fails is dropped silently; a short page
// is topped up (at most ragVectorRounds calls). The vector ranks are counted again among what
// passed, then both branches merge by reciprocal rank (RRF, k = 60): the outside sees only the
// merged rank, never Qdrant's similarity, the number dropped or the rounds.

const (
	// ragCandidates: the candidates of each branch the merge takes (and the vector branch tops up to).
	ragCandidates = 50
	// ragVectorPage: Qdrant's page — with room to spare for a reader by presence, whose filter is a
	// superset (their conversations whole, unheard chunks too).
	ragVectorPageFull  = 50
	ragVectorPageHeard = 150
	ragVectorRounds    = 3
	// ragVectorConversations: the cap of a reader's conversations in the filter (truncated past it).
	ragVectorConversations = 2000
	ragRRFK                = 60
)

var (
	metricRAGSemantic = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_rag_semantic",
		Help: "1 when the last search by meaning on this replica worked (embedding and Qdrant), 0 when it fell back to words."})
	metricPostcheckDropped = promauto.NewCounter(prometheus.CounterOpts{Name: "calaba_crr_rag_postcheck_dropped_total",
		Help: "Points of the vector branch Postgres did not confirm (not heard, deleted, filtered out, no chunk)."})
	metricTopupRounds = promauto.NewHistogram(prometheus.HistogramOpts{Name: "calaba_crr_rag_topup_rounds",
		Help: "Extra pages the vector branch asked Qdrant for in one search.", Buckets: []float64{0, 1, 2}})
)

// errVectorDown is a failure of Qdrant: the search goes on by words.
type errVectorDown struct{ err error }

func (e errVectorDown) Error() string { return "vector branch: " + e.err.Error() }

// ragRetrieve finds the hits of req (best first, at most req.limit) in tx: by words only without
// vec, else both branches merged; it sets out.Semantic and out.Truncated.
func (s *Service) ragRetrieve(ctx context.Context, tx pgx.Tx, req *ragRequest, sc *scope, v conversations.Viewer, rooms []uuid.UUID, vec []float32, out *v1.SearchConversationsResponse) ([]ragHit, error) {
	wss := sc.workspaceIDs()
	fts := func(limit int) ([]ragHit, error) {
		started := time.Now()
		sql, vals := ragSQL(req, wss, rooms, v, limit)
		rows, err := tx.Query(ctx, sql, vals...)
		if err != nil {
			return nil, err
		}
		hits, err := pgx.CollectRows(rows, scanRAGHit)
		metricRAGSeconds.WithLabelValues("fts").Observe(time.Since(started).Seconds())
		return hits, err
	}
	if vec == nil {
		return fts(req.limit)
	}
	started := time.Now()
	vhits, truncated, err := s.vectorBranch(ctx, tx, req, wss, rooms, v, vec)
	var down errVectorDown
	switch {
	case errors.As(err, &down):
		metricRAGSemantic.Set(0)
		slog.WarnContext(ctx, "conversations search: Qdrant failed, by words only", "err", down.err)
		return fts(req.limit)
	case err != nil:
		return nil, err
	}
	metricRAGSeconds.WithLabelValues("vector").Observe(time.Since(started).Seconds())
	metricRAGSemantic.Set(1)
	out.Semantic, out.Truncated = true, truncated
	var lex []ragHit
	if req.mode != v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_MEANING {
		if lex, err = fts(ragCandidates); err != nil {
			return nil, err
		}
	}
	return fuse(lex, vhits, req.limit), nil
}

// fuse merges the branches by reciprocal rank: a chunk scores Σ 1/(k + its rank) over the branches
// that found it (ranks from 1, among what the reader may find). Best first, at most limit; the
// tie-break is step 1's (conversation, start).
func fuse(lex, vec []ragHit, limit int) []ragHit {
	byID := map[uuid.UUID]*ragHit{}
	var all []*ragHit
	for _, branch := range [][]ragHit{lex, vec} {
		for i, h := range branch {
			x := byID[h.chunk]
			if x == nil {
				c := h
				c.score = 0
				x = &c
				byID[h.chunk] = x
				all = append(all, x)
			}
			x.score += 1 / float64(ragRRFK+i+1)
		}
	}
	slices.SortStableFunc(all, func(a, b *ragHit) int {
		switch {
		case a.score != b.score:
			if a.score > b.score {
				return -1
			}
			return 1
		case a.conv != b.conv:
			return slices.Compare(a.conv[:], b.conv[:])
		}
		return a.started.Compare(b.started)
	})
	out := make([]ragHit, 0, min(limit, len(all)))
	for _, h := range all[:min(limit, len(all))] {
		out = append(out, *h)
	}
	return out
}

// vectorBranch is the vector branch of ADR-0186 §4 (б) in tx: the filter from the reader's rights,
// Qdrant's pages, the check of every point by ragWhere. Its hits are in Qdrant's order among those
// that passed (score unset); truncated: the reader's conversations were capped.
func (s *Service) vectorBranch(ctx context.Context, tx pgx.Tx, req *ragRequest, wss, rooms []uuid.UUID, v conversations.Viewer, vec []float32) ([]ragHit, bool, error) {
	f := conversations.VectorFilter{Workspaces: wss, From: req.from, To: req.to}
	// 1. The filter. Full rooms by room; with people, by conversation there too (people are not in
	// the payload). Heard rooms: the reader's own conversations, newest first.
	var a boards.Args
	b := v.Bind(a.Add)
	sql := "SELECT c.id FROM crr_conversations c WHERE c.workspace_id = ANY(" + a.Add(wss) + "::uuid[]) AND c.deleted_at IS NULL"
	mine := "c.id IN (SELECT pr.conversation_id FROM crr_presence pr WHERE pr.user_id = " + b.U() + ")"
	switch {
	case len(req.people) > 0:
		p := a.Add(req.people) + "::uuid[]"
		sql += " AND (c.room_id = ANY(" + b.F() + ") OR (c.room_id = ANY(" + b.H() + ") AND " + mine + "))" +
			" AND (c.id IN (SELECT pp.conversation_id FROM crr_presence pp WHERE pp.user_id = ANY(" + p + "))" +
			" OR EXISTS (SELECT 1 FROM crr_phrases ph WHERE ph.conversation_id = c.id AND ph.author_user_id = ANY(" + p + ")))"
	case len(v.Heard) > 0 && v.User != uuid.Nil:
		f.Rooms = v.Full
		sql += " AND c.room_id = ANY(" + b.H() + ") AND " + mine
	default:
		f.Rooms = v.Full
		sql = ""
	}
	truncated := false
	if sql != "" {
		// A chunk starts inside its conversation: the period bounds the conversations too.
		if req.to != nil {
			sql += " AND c.started_at < " + a.Add(*req.to)
		}
		if req.from != nil {
			sql += " AND (c.ended_at IS NULL OR c.ended_at >= " + a.Add(*req.from) + ")"
		}
		sql += " ORDER BY c.started_at DESC, c.id LIMIT " + strconv.Itoa(ragVectorConversations+1)
		rows, err := tx.Query(ctx, sql, a.Values()...)
		if err != nil {
			return nil, false, err
		}
		if f.Conversations, err = pgx.CollectRows(rows, pgx.RowTo[uuid.UUID]); err != nil {
			return nil, false, err
		}
		if len(f.Conversations) > ragVectorConversations {
			f.Conversations, truncated = f.Conversations[:ragVectorConversations], true
		}
	}
	if len(f.Rooms) == 0 && len(f.Conversations) == 0 {
		return nil, truncated, nil // nothing to ask Qdrant about
	}
	page := ragVectorPageFull
	if len(f.Conversations) > 0 {
		page = ragVectorPageHeard
	}
	// 2–3. Qdrant's pages, each point checked in Postgres.
	var hits []ragHit
	seen := map[uuid.UUID]bool{}
	rounds := 0
	for round := range ragVectorRounds {
		ids, err := s.vec.Load().Nearest(ctx, vec, f, page, round*page)
		if err != nil {
			return nil, false, errVectorDown{err}
		}
		rounds = round
		passed, err := postcheck(ctx, tx, req, wss, rooms, v, ids)
		if err != nil {
			return nil, false, err
		}
		dropped := 0
		for _, id := range ids {
			h, ok := passed[id]
			switch {
			case !ok:
				dropped++
			case !seen[id]:
				seen[id] = true
				hits = append(hits, h)
			}
		}
		metricPostcheckDropped.Add(float64(dropped))
		if len(hits) >= ragCandidates || len(ids) < page {
			break
		}
	}
	metricTopupRounds.Observe(float64(rounds))
	return hits[:min(len(hits), ragCandidates)], truncated, nil
}

// postcheck returns which of the chunks ids reader v may find with the filters of req — the
// full-text branch's condition, without the match.
func postcheck(ctx context.Context, tx pgx.Tx, req *ragRequest, wss, rooms []uuid.UUID, v conversations.Viewer, ids []uuid.UUID) (map[uuid.UUID]ragHit, error) {
	out := map[uuid.UUID]ragHit{}
	if len(ids) == 0 {
		return out, nil
	}
	var a boards.Args
	sql := "SELECT k.id, k.conversation_id, k.workspace_id, k.started_at, 0::float8 FROM crr_chunks k JOIN crr_conversations c ON c.id = k.conversation_id" +
		" WHERE k.id = ANY(" + a.Add(ids) + "::uuid[]) AND " + conversations.ChunkShown("k") + " AND " + ragWhere(req, wss, rooms, v, &a)
	rows, err := tx.Query(ctx, sql, a.Values()...)
	if err != nil {
		return nil, err
	}
	hits, err := pgx.CollectRows(rows, scanRAGHit)
	if err != nil {
		return nil, err
	}
	for _, h := range hits {
		out[h.chunk] = h
	}
	return out, nil
}

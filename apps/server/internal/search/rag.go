package search

import (
	"context"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/boards"
	"github.com/calaba/calaba/server/internal/conversations"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/searchq"
)

// RAG over the archive, step 1 (ADR-0186 §8): POST /api/conversations/search finds chunks of
// conversations (crr_chunks, conversations/chunks.go) by words. The visibility rule of a chunk
// (conversations.Bound.Chunk) is in the same WHERE as the full-text match, so the ranking and
// the limit see only what the caller may read whole; the remarks are read from crr_phrases under
// Bound.Remark. No count of anything is returned.

// Limits of POST /api/conversations/search.
const (
	ragDefault = 12
	ragMax     = 50
	ragTimeout = 3 * time.Second
)

var metricRAGSeconds = promauto.NewHistogramVec(prometheus.HistogramOpts{Name: "calaba_crr_rag_search_seconds",
	Help:    "Time of the branches of POST /api/conversations/search and /ask: fts (the full-text query), vector (the filter, Qdrant and the check of its points).",
	Buckets: []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5}}, []string{"branch"})

// ragRequest is a validated SearchConversationsRequest (or AskConversationsRequest).
type ragRequest struct {
	query    string // the question as asked (the vector branch embeds it)
	tsq      string // searchq.AnyOf
	mode     v1.ConversationSearchMode
	ws       *uuid.UUID
	room     *uuid.UUID
	from, to *time.Time
	people   []uuid.UUID
	limit    int
}

// ragFilters are the filters search and ask share.
type ragFilters interface {
	GetWorkspaceId() string
	GetRoomId() string
	GetFrom() *timestamppb.Timestamp
	GetTo() *timestamppb.Timestamp
	GetPeople() []string
}

// parseRAG validates the question (field: its name in the request) and the filters.
func parseRAG(field, query string, in ragFilters, limit uint32) (*ragRequest, error) {
	r := &ragRequest{limit: ragDefault, query: strings.TrimSpace(query)}
	var err error
	if r.tsq, err = searchq.AnyOf(query); err != nil {
		return nil, httpx.Validation(field, field+" must have a word and at most "+strconv.Itoa(searchq.MaxQuestion)+" characters")
	}
	for _, f := range []struct {
		name, v string
		dst     **uuid.UUID
	}{{"workspace_id", in.GetWorkspaceId(), &r.ws}, {"room_id", in.GetRoomId(), &r.room}} {
		if f.v == "" {
			continue
		}
		id, err := uuid.Parse(f.v)
		if err != nil {
			return nil, httpx.Validation(f.name, f.name+" must be a uuid")
		}
		*f.dst = &id
	}
	if in.GetFrom() != nil {
		t := in.GetFrom().AsTime()
		r.from = &t
	}
	if in.GetTo() != nil {
		t := in.GetTo().AsTime()
		r.to = &t
	}
	if len(in.GetPeople()) > 50 {
		return nil, httpx.Validation("people", "at most 50 people")
	}
	for _, p := range in.GetPeople() {
		id, err := uuid.Parse(p)
		if err != nil {
			return nil, httpx.Validation("people", "people must be user ids")
		}
		r.people = append(r.people, id)
	}
	if limit > 0 {
		if limit > ragMax {
			return nil, httpx.Validation("limit", "limit must be 1..50")
		}
		r.limit = int(limit)
	}
	return r, nil
}

// ragOn reports whether RAG runs in workspace ws.
func (s *Service) ragOn(ws uuid.UUID) bool { return s.RAG != nil && s.RAG(ws) }

// ragWorkspaces are the workspaces a request runs over: the one asked for (404 when RAG is off
// there, as when not a member), else every workspace of the caller where it is on (404: none).
func (s *Service) ragWorkspaces(ctx context.Context, req *ragRequest, user uuid.UUID) ([]uuid.UUID, error) {
	if req.ws != nil {
		if !s.ragOn(*req.ws) {
			return nil, httpx.NotFound("workspace")
		}
		return []uuid.UUID{*req.ws}, nil
	}
	all, err := s.db.Q.ListUserWorkspaceIDs(ctx, user)
	if err != nil {
		return nil, err
	}
	var wss []uuid.UUID
	for _, ws := range all {
		if s.ragOn(ws) {
			wss = append(wss, ws)
		}
	}
	if len(wss) == 0 {
		return nil, httpx.NotFound("workspace")
	}
	return wss, nil
}

// ragReader is the caller as a reader of the archive of workspaces wss (the scope, the rule and
// the rooms it reads anything in — none: nothing to search).
func (s *Service) ragReader(ctx context.Context, req *ragRequest, wss []uuid.UUID) (*scope, conversations.Viewer, []uuid.UUID, error) {
	id := auth.MustFromContext(ctx)
	sc := &scope{user: id.UserID, bot: id.IsBot}
	if err := s.addSpaces(ctx, &request{all: req.ws == nil, types: []v1.SearchType{v1.SearchType_SEARCH_TYPE_CONVERSATIONS}}, sc, wss); err != nil {
		return nil, conversations.Viewer{}, nil, err
	}
	open, err := s.conversationGrants(ctx, sc)
	if err != nil {
		return nil, conversations.Viewer{}, nil, err
	}
	if open == nil && conversations.Agent(ctx) {
		return nil, conversations.Viewer{}, nil, conversations.ErrNotGranted
	}
	v, rooms := conversationViewer(sc, req.room, open)
	return sc, v, rooms, nil
}

// searchConversations: POST /api/conversations/search (SearchConversationsResponse).
func (s *Service) searchConversations(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	id := auth.MustFromContext(ctx)
	var in v1.SearchConversationsRequest
	if err := httpx.Decode(w, r, &in); err != nil {
		return err
	}
	req, err := parseRAG("query", in.GetQuery(), &in, in.GetLimit())
	if err != nil {
		return err
	}
	switch m := in.GetMode(); m {
	case v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_UNSPECIFIED, v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_WORDS,
		v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_MEANING:
		req.mode = m
	default:
		return httpx.Validation("mode", "unknown mode")
	}
	if s.Limit != nil {
		if err := s.Limit.Take(ctx, id.UserID.String()); err != nil {
			return err
		}
	}
	wss, err := s.ragWorkspaces(ctx, req, id.UserID)
	if err != nil {
		return err
	}
	if id.IsBot {
		return auth.ErrBotNotAllowed // never a bot as itself (ADR-0181 §6.4, §12.6)
	}
	sc, v, rooms, err := s.ragReader(ctx, req, wss)
	if err != nil {
		return err
	}
	out := &v1.SearchConversationsResponse{Hits: []*v1.ConversationSearchHit{}}
	if len(rooms) == 0 {
		httpx.Write(w, http.StatusOK, out)
		return nil
	}
	if err := s.ragHits(ctx, req, sc, v, rooms, out); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// ragWhere is the condition that chunk k (joined with its conversation c) is one reader v may
// find with the filters of req in rooms of workspaces wss: the visibility rule of a chunk, the
// deletion, the period and the people. Both branches go through it — the full-text one in the
// same WHERE as the match, the vector one on every point Qdrant returned (ADR-0186 §4) — and both
// ask conversations.ChunkShown next to it.
func ragWhere(req *ragRequest, wss, rooms []uuid.UUID, v conversations.Viewer, a *boards.Args) string {
	b := v.Bind(a.Add)
	sql := "k.workspace_id = ANY(" + a.Add(wss) + "::uuid[]) AND k.room_id = ANY(" + a.Add(rooms) + "::uuid[])" +
		" AND c.deleted_at IS NULL AND " + b.Chunk("k")
	if req.from != nil {
		sql += " AND k.started_at >= " + a.Add(*req.from)
	}
	if req.to != nil {
		sql += " AND k.started_at < " + a.Add(*req.to)
	}
	if len(req.people) > 0 {
		// An author of a remark of the chunk; its listeners too only with the room's bit (the
		// rule's own filter: a reader by presence learns nobody else's presence).
		sql += " AND " + b.ChunkPeople("k", a.Add(req.people))
	}
	return sql
}

// ragSQL is the statement of the chunks found by words for req in rooms of workspaces wss by
// reader v (id, conversation, workspace, start, score; best first), at most limit.
func ragSQL(req *ragRequest, wss, rooms []uuid.UUID, v conversations.Viewer, limit int) (string, []any) {
	var a boards.Args
	q := conversations.ChunkQuery(a.Add(req.tsq))
	// The rule in the same WHERE as the match: what is ranked and limited is only what the
	// caller may read whole (ADR-0186 §4, ADR-0181 §12.3). The tie-break orders nothing in
	// time the caller does not see (conversation ids are random, a chunk's start is theirs).
	// The hidden remarks (ChunkShown) are asked outside the ranking, best chunks first (OFFSET 0
	// keeps the condition there) and before the limit: a few probes instead of one for each match.
	const order = " ORDER BY k.score DESC, k.conversation_id, k.started_at"
	sql := "SELECT k.id, k.conversation_id, k.workspace_id, k.started_at, k.score FROM (SELECT * FROM (" +
		"SELECT k.id, k.conversation_id, k.workspace_id, k.started_at, k.first_phrase_id, k.last_started_at, k.last_phrase_id, ts_rank(k.tsv, q.q, 1) AS score" +
		" FROM crr_chunks k JOIN crr_conversations c ON c.id = k.conversation_id, " + q + " AS q(q)" +
		" WHERE k.tsv @@ q.q AND " + ragWhere(req, wss, rooms, v, &a) +
		") k" + order + " OFFSET 0) k WHERE " + conversations.ChunkShown("k") + order + " LIMIT " + strconv.Itoa(limit)
	return sql, a.Values()
}

// ragHit is a chunk found.
type ragHit struct {
	chunk, conv, ws uuid.UUID
	started         time.Time
	score           float64
}

func scanRAGHit(r pgx.CollectableRow) (ragHit, error) {
	var h ragHit
	return h, r.Scan(&h.chunk, &h.conv, &h.ws, &h.started, &h.score)
}

// ragHits finds the chunks and reads what the caller sees of them, in one read-only snapshot.
func (s *Service) ragHits(ctx context.Context, req *ragRequest, sc *scope, v conversations.Viewer, rooms []uuid.UUID, out *v1.SearchConversationsResponse) error {
	// The question's vector before the slot and the transaction: the embeddings API is the slow
	// part, and a hung one must not hold the slots every search of the process shares. Without it
	// (not configured, down, too slow) the search is by words, as in step 1.
	var vec []float32
	if req.mode != v1.ConversationSearchMode_CONVERSATION_SEARCH_MODE_WORDS && s.vec.Load().Semantic() {
		var err error
		if vec, err = s.vec.Load().EmbedQuery(ctx, req.query); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			metricRAGSemantic.Set(0)
			slog.WarnContext(ctx, "conversations search: the question's vector failed, by words only", "err", err)
			vec = nil
		}
	}
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	case <-ctx.Done():
		return ctx.Err()
	}
	var hits []ragHit
	convs := map[uuid.UUID]conversations.Row{}
	remarks := map[uuid.UUID][]conversations.Remark{}
	read := func(vec []float32) error {
		hits = nil
		clear(convs)
		clear(remarks)
		out.Semantic, out.Truncated = false, false
		return s.readRAG(ctx, req, sc, v, rooms, vec, out, &hits, convs, remarks)
	}
	err := read(vec)
	if err != nil && vec != nil && ctx.Err() == nil {
		// A failure with the vector branch in the transaction (its statements ran into the timeout,
		// say) is not the caller's error either: once more by words alone, as when Qdrant is down
		// (ADR-0186 §3). A failure that is not the branch's shows again here.
		metricRAGSemantic.Set(0)
		slog.WarnContext(ctx, "conversations search: the search by meaning failed, by words only", "err", err)
		err = read(nil)
	}
	if err != nil {
		return err
	}
	return s.showRAG(ctx, v, out, hits, convs, remarks)
}

// readRAG finds the chunks of req (ragRetrieve) and reads what reader v sees of them — the
// conversations and the remarks — in one read-only snapshot.
func (s *Service) readRAG(ctx context.Context, req *ragRequest, sc *scope, v conversations.Viewer, rooms []uuid.UUID, vec []float32,
	out *v1.SearchConversationsResponse, found *[]ragHit, convs map[uuid.UUID]conversations.Row, remarks map[uuid.UUID][]conversations.Remark) error {
	return s.db.ReadTx(ctx, func(tx pgx.Tx) error {
		// No sequential scans: the match has the GIN index of crr_chunks (as every search query).
		if _, err := tx.Exec(ctx, "SELECT set_config('statement_timeout', $1, true), set_config('enable_seqscan', 'off', true)",
			strconv.FormatInt(ragTimeout.Milliseconds(), 10)); err != nil {
			return err
		}
		hits, err := s.ragRetrieve(ctx, tx, req, sc, v, rooms, vec, out)
		if err != nil || len(hits) == 0 {
			return err
		}
		*found = hits
		chunkIDs := make([]uuid.UUID, len(hits))
		convIDs := make([]uuid.UUID, 0, len(hits))
		for i, h := range hits {
			chunkIDs[i] = h.chunk
			if _, ok := convs[h.conv]; !ok {
				convs[h.conv] = conversations.Row{}
				convIDs = append(convIDs, h.conv)
			}
		}
		// The conversations as the archive shows them to this reader (conversations.Row.Proto).
		var ca boards.Args
		cb := v.Bind(ca.Add)
		rows, err := tx.Query(ctx, "SELECT "+conversations.Columns(cb)+" FROM crr_conversations c"+cb.HeardSpan("c")+
			" WHERE c.id = ANY("+ca.Add(convIDs)+"::uuid[]) AND "+cb.Readable("c"), ca.Values()...)
		if err != nil {
			return err
		}
		list, err := pgx.CollectRows(rows, conversations.ScanRow)
		if err != nil {
			return err
		}
		for _, x := range list {
			convs[x.ID()] = x
		}
		// The remarks of the chunks, each under the remark rule as everywhere.
		var ra boards.Args
		rb := v.Bind(ra.Add)
		rows, err = tx.Query(ctx, "SELECT k.id, "+conversations.RemarkColumns+" FROM crr_chunks k JOIN crr_phrases p ON "+conversations.ChunkRemarks("k", "p")+
			" WHERE k.id = ANY("+ra.Add(chunkIDs)+"::uuid[]) AND "+conversations.Spoken("p")+" AND "+rb.Remark("p")+" ORDER BY k.id, p.started_at, p.id", ra.Values()...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var k uuid.UUID
			var x conversations.Remark
			if err := conversations.ScanChunkRemark(rows, &k, &x); err != nil {
				return err
			}
			remarks[k] = append(remarks[k], x)
		}
		return rows.Err()
	})
}

// showRAG fills out.Hits with the hits as reader v sees them.
func (s *Service) showRAG(ctx context.Context, v conversations.Viewer, out *v1.SearchConversationsResponse, hits []ragHit,
	convs map[uuid.UUID]conversations.Row, remarks map[uuid.UUID][]conversations.Remark) error {
	var err error
	shown := map[uuid.UUID]*v1.Conversation{}
	var list []*v1.Conversation
	for id, x := range convs {
		if x.ID() == uuid.Nil {
			continue // not readable after all (cannot happen within one snapshot)
		}
		c := x.Proto(v.User)
		shown[id] = c
		list = append(list, c)
	}
	if err := conversations.NamePeople(ctx, s.db.Q, list...); err != nil {
		return err
	}
	// The remarks of every hit of a workspace labelled at once (one query of names each).
	byWS := map[uuid.UUID][]conversations.Remark{}
	for _, h := range hits {
		byWS[h.ws] = append(byWS[h.ws], remarks[h.chunk]...)
	}
	labelled := map[uuid.UUID][]*v1.ConversationRemark{}
	for ws, rs := range byWS {
		if labelled[ws], err = conversations.RemarkProtos(ctx, s.db.Q, ws, rs); err != nil {
			return err
		}
	}
	for _, h := range hits {
		n := len(remarks[h.chunk])
		rs := labelled[h.ws][:n]
		labelled[h.ws] = labelled[h.ws][n:]
		if c := shown[h.conv]; c != nil && n > 0 {
			out.Hits = append(out.Hits, &v1.ConversationSearchHit{Conversation: c, Remarks: rs, Score: h.score})
		}
	}
	return nil
}

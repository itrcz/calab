package conversations

import (
	"bytes"
	"context"
	"crypto/sha256"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// Chunks of conversations, the index of RAG over the archive (ADR-0186 §1, step 1 of §8). A chunk
// is consecutive remarks of one conversation heard by the same people: it is cut on every change
// of the set of people in the voice (crr_presence), so anyone heard all of it or none of it. A
// chunk keeps no readable text and no names — only the range of its remarks, its times, a hash
// and the full-text vector; the remarks are read from crr_phrases under Bound.Remark every time.

// Sizes of a chunk (ADR-0186 §1): starting numbers, tuned with cmd/rag-eval.
const (
	// chunkTarget: a chunk takes no more remarks once it has this much text (runes).
	chunkTarget = 1500
	// chunkMax: a remark that would take a chunk past this starts the next one (a single longer
	// remark is a chunk of its own: a remark is never split).
	chunkMax = 2400
	// chunkPause: a pause this long between remarks starts a new chunk (a cheap sign of a new topic).
	chunkPause = 2 * time.Minute
	// chunkBatch: conversations one pass cuts (new ones and the backfill alike).
	chunkBatch = 50
	chunkEvery = 5 * time.Second
)

// RAGOn reports whether RAG runs in workspace ws (CRR_RAG on and ws in CRR_WORKSPACES).
func (s *Service) RAGOn(ws uuid.UUID) bool { return slices.Contains(s.ragWorkspaces(), ws) }

// SetRAGWorkspaces changes where RAG runs (tests: the shared app has it off).
func (s *Service) SetRAGWorkspaces(ws []uuid.UUID) { s.rag.Store(&ws) }

func (s *Service) ragWorkspaces() []uuid.UUID {
	if p := s.rag.Load(); p != nil {
		return *p
	}
	return s.cfg.RAGWorkspaces
}

// cutPhrase is a phrase as the cutting sees it.
type cutPhrase struct {
	id         uuid.UUID
	start, end time.Time
	text       string // trimmed; "" = no text (not recognized, failed, skipped, empty, hidden)
	hidden     bool   // ADR-0200 §7: in no chunk
}

// presenceSpan is one interval of a person in the voice of a conversation's room.
type presenceSpan struct {
	user   uuid.UUID
	joined time.Time
	left   *time.Time
}

// cutChunk is a chunk as cut: phrases[first..last] (both with text), the text of its remarks.
type cutChunk struct {
	first, last int
	remarks     int
	chars       int
	text        string // the remarks' texts, one per line: the input of the vector, never stored
	hash        []byte
}

// listeners is the key of the people who heard phrase p — whose interval overlaps it, exactly
// the condition of Bound.heard (overlap, not containment).
func listeners(p cutPhrase, presence []presenceSpan) string {
	var ids []uuid.UUID
	for _, x := range presence {
		if x.joined.Before(p.end) && (x.left == nil || x.left.After(p.start)) && !slices.Contains(ids, x.user) {
			ids = append(ids, x.user)
		}
	}
	slices.SortFunc(ids, func(a, b uuid.UUID) int { return bytes.Compare(a[:], b[:]) })
	var b strings.Builder
	for _, id := range ids {
		b.Write(id[:])
	}
	return b.String()
}

// chunkText is the text of a chunk from the texts of its remarks in order (trimmed, the empty ones
// skipped), one per line — the input of its vector, never stored — and its hash (text_hash). The
// cut and the embedding queue both make it here: the queue embeds a chunk only if its remarks
// still give the hash of the cut.
func chunkText(texts []string) (string, []byte) {
	var b strings.Builder
	for _, t := range texts {
		if t = strings.TrimSpace(t); t == "" {
			continue
		}
		if b.Len() > 0 {
			b.WriteByte('\n')
		}
		b.WriteString(t)
	}
	sum := sha256.Sum256([]byte(b.String()))
	return b.String(), sum[:]
}

// cut cuts the phrases of a conversation (in (started_at, id) order) into chunks. A boundary: a
// different set of listeners (every phrase counts, with text or not — no chunk spans a change),
// a pause of chunkPause, the size. Only a size boundary overlaps: the next chunk starts with the
// last remark of the previous one (the same listeners on both sides by construction). A hidden
// remark (ADR-0200 §7) is in no chunk, not even inside the range of one: it ends the chunk before
// it, the next one starts after it.
func cut(phrases []cutPhrase, presence []presenceSpan) []cutChunk {
	var out []cutChunk
	type run struct {
		start    int // first phrase of the run (an overlap remark included)
		lastText int // last phrase with text, -1 = none
		chars    int
		fresh    bool // it has a remark that is not the overlap
	}
	var cur *run
	key := ""
	var prevEnd time.Time
	flush := func(end int) {
		if cur == nil || !cur.fresh {
			return
		}
		c := cutChunk{first: -1}
		var texts []string
		for i := cur.start; i < end; i++ {
			if phrases[i].text == "" {
				continue
			}
			if c.first < 0 {
				c.first = i
			}
			c.last = i
			c.remarks++
			c.chars += utf8.RuneCountInString(phrases[i].text)
			texts = append(texts, phrases[i].text)
		}
		c.text, c.hash = chunkText(texts)
		out = append(out, c)
	}
	for i, p := range phrases {
		if p.hidden {
			flush(i)
			cur = nil
			if p.end.After(prevEnd) {
				prevEnd = p.end
			}
			continue
		}
		k := listeners(p, presence)
		n := utf8.RuneCountInString(p.text)
		boundary, overlap := false, false
		switch {
		case cur == nil || k != key || (i > 0 && p.start.Sub(prevEnd) >= chunkPause):
			boundary = true
		case n > 0 && cur.fresh && (cur.chars >= chunkTarget || cur.chars+n > chunkMax):
			boundary, overlap = true, true
		}
		if boundary {
			flush(i)
			next := &run{start: i, lastText: -1}
			if overlap && cur.lastText >= 0 {
				if m := utf8.RuneCountInString(phrases[cur.lastText].text); m+n <= chunkMax {
					next = &run{start: cur.lastText, lastText: cur.lastText, chars: m}
				}
			}
			cur, key = next, k
		}
		if n > 0 {
			cur.lastText, cur.fresh = i, true
			cur.chars += n
		}
		if p.end.After(prevEnd) {
			prevEnd = p.end
		}
	}
	flush(len(phrases))
	return out
}

// Chunks is the chunk pass (any replica, every chunkEvery while RAG is on somewhere): the
// conversations of RAG workspaces whose transcript is assembled and not cut yet — new ones, those
// re-assembled after a late phrase and, after switching RAG on, the whole archive — are cut, a
// batch at a time.
func (s *Service) Chunks(ctx context.Context) {
	ws := s.ragWorkspaces()
	if len(ws) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	ids, err := s.db.Q.CrrConversationsToChunk(ctx, sqlc.CrrConversationsToChunkParams{WorkspaceIds: ws, Lim: chunkBatch})
	if err != nil {
		if ctx.Err() == nil {
			slog.WarnContext(ctx, "crr: conversations to cut into chunks", "err", err)
		}
		return
	}
	for _, id := range ids {
		if err := s.chunk(ctx, id); err != nil {
			metricChunkPasses.WithLabelValues("error").Inc()
			if ctx.Err() == nil {
				slog.WarnContext(ctx, "crr: cut into chunks", "conversation", id, "err", err)
			}
		}
	}
}

// oldChunk is a stored chunk of the conversation being cut again.
type oldChunk struct {
	id          uuid.UUID
	first, last uuid.UUID
	hash        []byte
}

// chunk cuts conversation id into chunks in one transaction holding its row (another replica
// skips it; a late phrase's intake waits and re-assembles it after): an unchanged chunk keeps its
// row and id, a changed or vanished one is replaced.
func (s *Service) chunk(ctx context.Context, id uuid.UUID) error {
	return s.db.TxRaw(ctx, func(_ *sqlc.Queries, tx pgx.Tx) error {
		var ws, room uuid.UUID
		err := tx.QueryRow(ctx, "SELECT workspace_id, room_id FROM crr_conversations WHERE id = $1 AND chunked_at IS NULL"+
			" AND transcript_text IS NOT NULL AND deleted_at IS NULL FOR UPDATE SKIP LOCKED", id).Scan(&ws, &room)
		if err == pgx.ErrNoRows {
			return nil // cut by another replica, deleted, or being changed right now (the next pass)
		}
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, "SELECT p.id, p.started_at, p.duration_ms, CASE WHEN p.asr_status = 'done' THEN coalesce("+ShownText("p")+", '') ELSE '' END, NOT "+Shown("p")+
			" FROM crr_phrases p WHERE p.conversation_id = $1 ORDER BY p.started_at, p.id", id)
		if err != nil {
			return err
		}
		phrases, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (cutPhrase, error) {
			var p cutPhrase
			var ms int32
			err := r.Scan(&p.id, &p.start, &ms, &p.text, &p.hidden)
			p.end = p.start.Add(time.Duration(ms) * time.Millisecond)
			p.text = strings.TrimSpace(p.text)
			return p, err
		})
		if err != nil {
			return err
		}
		rows, err = tx.Query(ctx, "SELECT user_id, joined_at, left_at FROM crr_presence WHERE conversation_id = $1", id)
		if err != nil {
			return err
		}
		presence, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (presenceSpan, error) {
			var x presenceSpan
			return x, r.Scan(&x.user, &x.joined, &x.left)
		})
		if err != nil {
			return err
		}
		rows, err = tx.Query(ctx, "SELECT id, first_phrase_id, last_phrase_id, text_hash FROM crr_chunks WHERE conversation_id = $1", id)
		if err != nil {
			return err
		}
		old, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (oldChunk, error) {
			var x oldChunk
			return x, r.Scan(&x.id, &x.first, &x.last, &x.hash)
		})
		if err != nil {
			return err
		}
		chunks := cut(phrases, presence)
		kept := map[uuid.UUID]bool{}
		var (
			firsts, lasts            []uuid.UUID
			starts, lastStarts, ends []time.Time
			remarks, chars           []int32
			hashes                   [][]byte
			texts                    []string
		)
		for _, c := range chunks {
			f, l := phrases[c.first], phrases[c.last]
			if i := slices.IndexFunc(old, func(o oldChunk) bool {
				return !kept[o.id] && o.first == f.id && o.last == l.id && bytes.Equal(o.hash, c.hash)
			}); i >= 0 {
				kept[old[i].id] = true
				continue
			}
			end := l.end
			for _, p := range phrases[c.first : c.last+1] {
				if p.text != "" && p.end.After(end) {
					end = p.end
				}
			}
			firsts, lasts = append(firsts, f.id), append(lasts, l.id)
			starts, lastStarts, ends = append(starts, f.start), append(lastStarts, l.start), append(ends, end)
			remarks, chars = append(remarks, int32(c.remarks)), append(chars, int32(c.chars)) //nolint:gosec // a chunk's remarks and runes
			hashes, texts = append(hashes, c.hash), append(texts, c.text)
		}
		var gone []uuid.UUID
		for _, o := range old {
			if !kept[o.id] {
				gone = append(gone, o.id)
			}
		}
		if len(gone) > 0 {
			if _, err := tx.Exec(ctx, "DELETE FROM crr_chunks WHERE id = ANY($1::uuid[])", gone); err != nil {
				return err
			}
		}
		if len(firsts) > 0 {
			// The texts are the input of the vector only: to_tsvector here, never a column.
			if _, err := tx.Exec(ctx, "INSERT INTO crr_chunks (conversation_id, workspace_id, room_id, first_phrase_id, last_phrase_id,"+
				" started_at, last_started_at, ended_at, remarks, chars, text_hash, tsv)"+
				" SELECT $1, $2, $3, x.f, x.l, x.s, x.ls, x.e, x.r, x.ch, x.h, "+ChunkVector("x.t")+
				" FROM unnest($4::uuid[], $5::uuid[], $6::timestamptz[], $7::timestamptz[], $8::timestamptz[], $9::int[], $10::int[], $11::bytea[], $12::text[])"+
				" AS x(f, l, s, ls, e, r, ch, h, t)",
				id, ws, room, firsts, lasts, starts, lastStarts, ends, remarks, chars, hashes, texts); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, "UPDATE crr_conversations SET chunked_at = now() WHERE id = $1", id); err != nil {
			return err
		}
		metricChunkPasses.WithLabelValues("ok").Inc()
		metricChunks.WithLabelValues("new").Add(float64(len(firsts)))
		metricChunks.WithLabelValues("kept").Add(float64(len(kept)))
		metricChunks.WithLabelValues("gone").Add(float64(len(gone)))
		for _, c := range chars {
			if c < 200 {
				metricChunks.WithLabelValues("short").Inc()
			}
		}
		return nil
	})
}

// ChunkVector is the full-text vector of a chunk's text (russian || simple, like
// crr_phrases_search_idx); ChunkQuery matches it.
func ChunkVector(text string) string {
	return "(to_tsvector('russian', " + text + ") || to_tsvector('simple', " + text + "))"
}

// ChunkQuery is the tsquery of a question for chunks: any of its words (searchq.AnyOf) in the
// russian configuration — stems, without stop words; the ranking puts the chunks with more of
// them first.
func ChunkQuery(p string) string { return "to_tsquery('russian', " + p + ")" }

// ChunkRemarks is the condition that remark p (crr_phrases) is one of chunk k's (crr_chunks): the
// conversation's phrases from (started_at, first_phrase_id) to (last_started_at, last_phrase_id).
// The started_at bounds let the conversation's index serve the range.
func ChunkRemarks(k, p string) string {
	return p + ".conversation_id = " + k + ".conversation_id AND " + p + ".started_at >= " + k + ".started_at AND " + p + ".started_at <= " + k + ".last_started_at" +
		" AND (" + p + ".started_at, " + p + ".id) >= (" + k + ".started_at, " + k + ".first_phrase_id)" +
		" AND (" + p + ".started_at, " + p + ".id) <= (" + k + ".last_started_at, " + k + ".last_phrase_id)"
}

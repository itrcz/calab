//go:build integration

package conversations

import (
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// seedChunked writes a done conversation of e.room: remarks [author, second, text] (5 s each)
// and presence [user, from, to] (seconds; to < 0: still there). Returns it and the remarks' ids.
func (e *env) seedChunked(remarks []struct {
	author uuid.UUID
	at     int
	text   string
}, presence []struct {
	user     uuid.UUID
	from, to int
}) (uuid.UUID, []uuid.UUID) {
	e.t.Helper()
	t0 := time.Now().Add(-time.Hour).Truncate(time.Second)
	at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
	conv := uuid.New()
	e.exec(`INSERT INTO crr_conversations (id, workspace_id, room_id, started_at, ended_at, last_speech_at, speech_ms, status, transcript_text)
		VALUES ($1, $2, $3, $4, $5, $5, 10000, 'done', 'x')`, conv, e.ws, e.room, at(remarks[0].at), at(remarks[len(remarks)-1].at+5))
	ids := make([]uuid.UUID, len(remarks))
	for i, r := range remarks {
		ids[i] = uuid.Must(uuid.NewV7())
		e.exec(`INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind, track_sid, started_at, duration_ms, asr_status, text)
			VALUES ($1, $2, $3, $4, $5, 'user', 'TR', $6, 5000, 'done', $7)`, ids[i], conv, e.ws, e.room, r.author, at(r.at), r.text)
	}
	for _, p := range presence {
		var left *time.Time
		if p.to >= 0 {
			l := at(p.to)
			left = &l
		}
		e.exec(`INSERT INTO crr_presence (conversation_id, user_id, joined_at, left_at) VALUES ($1, $2, $3, $4)`, conv, p.user, at(p.from), left)
	}
	return conv, ids
}

// found: the chunks of conversation conv viewer v finds by the full-text query q (any of the
// words), as (first remark, last remark) — through Bound.Chunk in the same WHERE as the match.
func (e *env) found(v Viewer, conv uuid.UUID, q string) [][2]uuid.UUID {
	e.t.Helper()
	var a args
	b := v.Bind(a.add)
	rows, err := e.d.Pool.Query(e.ctx, "SELECT k.first_phrase_id, k.last_phrase_id FROM crr_chunks k JOIN crr_conversations c ON c.id = k.conversation_id"+
		" WHERE k.tsv @@ "+ChunkQuery(a.add(q))+" AND k.conversation_id = "+a.add(conv)+" AND c.deleted_at IS NULL AND "+b.Chunk("k")+" AND "+ChunkShown("k")+
		" ORDER BY k.started_at", a.vals...)
	if err != nil {
		e.t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) ([2]uuid.UUID, error) {
		var x [2]uuid.UUID
		return x, r.Scan(&x[0], &x[1])
	})
	if err != nil {
		e.t.Fatal(err)
	}
	return out
}

func (e *env) chunkIDs(conv uuid.UUID) []uuid.UUID {
	e.t.Helper()
	rows, err := e.d.Pool.Query(e.ctx, "SELECT id FROM crr_chunks WHERE conversation_id = $1 ORDER BY id", conv)
	if err != nil {
		e.t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		e.t.Fatal(err)
	}
	return ids
}

// TestChunks (ADR-0186 step 1): the chunk pass cuts the conversations of RAG workspaces only, by
// the listeners; a partial participant finds only the chunks they heard whole, the room's bit
// holder all of them; a late phrase they did not hear hides the chunk at once; a re-cut keeps
// unchanged chunks; a person's deletion drops the chunks in the same commit, the row's
// deletion by the cascade.
func TestChunks(t *testing.T) {
	e := newEnv(t, Config{})
	carol := uuid.New()
	e.exec(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'Карина')`, carol, "c-"+carol.String()[:8]+"@crr.test")
	e.exec(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'member')`, e.ws, carol)
	type rm = struct {
		author uuid.UUID
		at     int
		text   string
	}
	type pr = struct {
		user     uuid.UUID
		from, to int
	}
	// Alice is there all along; Карина comes in for remarks 2–3 only.
	conv, p := e.seedChunked([]rm{{e.alice, 0, "начинаем планёрку по релизу"}, {e.alice, 10, "бюджет согласован"},
		{carol, 30, "дизайн готов к релизу"}, {e.alice, 40, "релиз в пятницу"}, {e.alice, 60, "релиз потом обсудим ещё"}},
		[]pr{{e.alice, 0, -1}, {carol, 28, 47}})

	e.s.Chunks(e.ctx) // RAG is off here: nothing is cut
	if ids := e.chunkIDs(conv); len(ids) != 0 {
		t.Fatalf("cut with RAG off: %v", ids)
	}
	e.s.SetRAGWorkspaces([]uuid.UUID{e.ws})
	if !e.s.RAGOn(e.ws) || e.s.RAGOn(uuid.New()) {
		t.Fatal("RAGOn")
	}
	e.s.Chunks(e.ctx)
	first := e.chunkIDs(conv)
	if len(first) != 3 {
		t.Fatalf("chunks: %d", len(first))
	}
	full := Viewer{User: e.alice, Full: []uuid.UUID{e.room}}
	alice := Viewer{User: e.alice, Heard: []uuid.UUID{e.room}}
	part := Viewer{User: carol, Heard: []uuid.UUID{e.room}}
	stranger := Viewer{User: e.bob, Heard: []uuid.UUID{e.room}}
	times := Viewer{User: carol, Times: []uuid.UUID{e.room}}
	all := [][2]uuid.UUID{{p[0], p[1]}, {p[2], p[3]}, {p[4], p[4]}}
	for name, c := range map[string]struct {
		v    Viewer
		want [][2]uuid.UUID
	}{
		"the bit":                       {full, all},
		"alice heard everything":        {alice, all},
		"carol heard remarks 2–3":       {part, [][2]uuid.UUID{{p[2], p[3]}}},
		"not there":                     {stranger, nil},
		"MANAGE_RECORDINGS alone":       {times, nil},
		"a guest or a bot (no user)":    {Viewer{Heard: []uuid.UUID{e.room}}, nil},
		"another room's bit":            {Viewer{User: carol, Full: []uuid.UUID{uuid.New()}}, nil},
		"carol, a word she never heard": {part, nil},
	} {
		q := "'релиз' | 'бюджет'"
		if name == "carol, a word she never heard" {
			q = "'бюджет' | 'планёрка'"
		}
		if got := e.found(c.v, conv, q); !slices.Equal(got, c.want) {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}

	// A re-cut of the same transcript keeps every row.
	e.exec(`UPDATE crr_conversations SET chunked_at = NULL WHERE id = $1`, conv)
	e.s.Chunks(e.ctx)
	if again := e.chunkIDs(conv); !slices.Equal(again, first) {
		t.Fatalf("a re-cut replaced unchanged chunks: %v → %v", first, again)
	}

	// A late phrase inside carol's chunk that she did not hear: she stepped out between remarks 2
	// and 3 (her presence becomes 28–33 and 39–60, both remarks still heard) and Алиса spoke at
	// 36. Before any re-cut the chunk is no longer hers: the rule checks the remarks themselves.
	e.exec(`UPDATE crr_presence SET left_at = joined_at + interval '5 second' WHERE conversation_id = $1 AND user_id = $2`, conv, carol)
	e.exec(`INSERT INTO crr_presence (conversation_id, user_id, joined_at, left_at)
		SELECT $1, $2, started_at - interval '1 second', started_at + interval '20 second' FROM crr_phrases WHERE id = $3`, conv, carol, p[3])
	late := uuid.Must(uuid.NewV7())
	e.exec(`INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind, track_sid, started_at, duration_ms, asr_status, text)
		SELECT $1, conversation_id, workspace_id, room_id, $2, 'user', 'TR', started_at + interval '6 second', 1000, 'done', 'тайное'
		FROM crr_phrases WHERE id = $3`, late, e.alice, p[2])
	if got := e.found(part, conv, "'релиз'"); len(got) != 0 {
		t.Fatalf("a chunk with a remark carol did not hear is still found: %v", got)
	}
	// The pipeline re-assembles and re-cuts it (CrrSetTranscript resets chunked_at): the chunk
	// splits around the unheard phrase — [0,1] [2] [late] [3] [4] — the unchanged [0,1] and [4] keep
	// their rows.
	e.exec(`UPDATE crr_conversations SET chunked_at = NULL WHERE id = $1`, conv)
	e.s.Chunks(e.ctx)
	recut := e.chunkIDs(conv)
	kept := 0
	for _, id := range first {
		if slices.Contains(recut, id) {
			kept++
		}
	}
	if len(recut) != 5 || kept != 2 {
		t.Fatalf("re-cut: %v (was %v), %d kept", recut, first, kept)
	}
	if got := e.found(part, conv, "'релиз'"); !slices.Equal(got, [][2]uuid.UUID{{p[2], p[2]}, {p[3], p[3]}}) {
		t.Fatalf("carol after the re-cut: %v", got)
	}
	if got := e.found(part, conv, "'тайное'"); len(got) != 0 {
		t.Fatalf("carol finds the unheard phrase: %v", got)
	}

	// A person's deletion: no chunks from that commit on (the trigger).
	n, err := e.s.db.Q.CrrMarkConversationDeleted(e.ctx, sqlc.CrrMarkConversationDeletedParams{ID: conv, Actor: &e.alice})
	if err != nil || n != 1 {
		t.Fatalf("mark deleted: %d %v", n, err)
	}
	if ids := e.chunkIDs(conv); len(ids) != 0 {
		t.Fatalf("chunks of a deleted conversation: %v", ids)
	}
	e.s.Chunks(e.ctx) // a deleted conversation is never cut again
	if ids := e.chunkIDs(conv); len(ids) != 0 {
		t.Fatalf("a deleted conversation was cut: %v", ids)
	}

	// Terms: the row goes, the chunks with it (the cascade).
	conv2, _ := e.seedChunked([]rm{{e.alice, 0, "раз"}, {e.alice, 10, "два"}}, []pr{{e.alice, 0, -1}})
	e.s.Chunks(e.ctx)
	if len(e.chunkIDs(conv2)) != 1 {
		t.Fatal("conv2 not cut")
	}
	if err := e.s.DeleteConversations(e.ctx, []uuid.UUID{conv2}); err != nil {
		t.Fatal(err)
	}
	if ids := e.chunkIDs(conv2); len(ids) != 0 {
		t.Fatalf("chunks after the conversation's deletion: %v", ids)
	}

	// The backfill goes in batches: more conversations than a pass takes are all cut in passes.
	var convs []uuid.UUID
	for i := range chunkBatch + 5 {
		c, _ := e.seedChunked([]rm{{e.alice, 0, "реплика " + strconv.Itoa(i)}}, []pr{{e.alice, 0, -1}})
		convs = append(convs, c)
	}
	e.s.Chunks(e.ctx)
	var left int
	if err := e.d.Pool.QueryRow(e.ctx, "SELECT count(*) FROM crr_conversations WHERE id = ANY($1) AND chunked_at IS NULL", convs).Scan(&left); err != nil || left != 5 {
		t.Fatalf("after one pass: %d left (%v)", left, err)
	}
	e.s.Chunks(e.ctx)
	if err := e.d.Pool.QueryRow(e.ctx, "SELECT count(*) FROM crr_conversations WHERE id = ANY($1) AND chunked_at IS NULL", convs).Scan(&left); err != nil || left != 0 {
		t.Fatalf("after two passes: %d left (%v)", left, err)
	}
}

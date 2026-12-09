//go:build integration

package search

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/calaba/calaba/server/internal/conversations"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/searchq"
)

// TestRAGPerf seeds a synthetic archive and records EXPLAIN ANALYZE and the latency of the chunk
// search (ADR-0186 step 1) for a reader of everything, a participant and a stranger. Opt-in, it
// takes a minute or two:
//
//	CALABA_RAG_PERF_URL=postgres://…/calaba_rag_perf go test -tags integration -run TestRAGPerf -v ./internal/search/
//
// The database is created by the caller, migrated here and seeded once (kept for reruns):
// CALABA_RAG_PERF_CONVERSATIONS (default 10000) conversations in 20 rooms, 30 remarks each (40
// words of a skewed vocabulary), cut into chunks of 3 remarks (10 a conversation: 100000 chunks
// by default). The participant was in the voice of 30 % of them: for most from the start to the
// end, for a third of those only from the middle (a chunk straddles their entry).
func TestRAGPerf(t *testing.T) {
	dsn := os.Getenv("CALABA_RAG_PERF_URL")
	if dsn == "" {
		t.Skip("set CALABA_RAG_PERF_URL to run the RAG benchmark")
	}
	ctx := context.Background()
	d, err := db.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	if err := d.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	n := 10000
	if v := os.Getenv("CALABA_RAG_PERF_CONVERSATIONS"); v != "" {
		_, _ = fmt.Sscan(v, &n)
	}
	ws, reader, rooms := seedRAGPerf(ctx, t, d, n)
	var chunks int
	_ = d.Pool.QueryRow(ctx, "SELECT count(*) FROM crr_chunks WHERE workspace_id = $1", ws).Scan(&chunks)

	var report strings.Builder
	fmt.Fprintf(&report, "\n%d chunks, %d rooms\n", chunks, len(rooms))
	viewers := []struct {
		name string
		v    conversations.Viewer
	}{
		{"reader of everything (VIEW_CONVERSATIONS)", conversations.Viewer{User: reader, Full: rooms}},
		{"participant (presence)", conversations.Viewer{User: reader, Heard: rooms}},
		{"stranger (never there)", conversations.Viewer{User: uuid.New(), Heard: rooms}},
	}
	for _, question := range []string{"бюджет", "редкослово", "что решили по релизу и бюджету на пятницу", "wfreq"} {
		tsq, err := searchq.AnyOf(question)
		if err != nil {
			t.Fatal(err)
		}
		for _, vw := range viewers {
			req := &ragRequest{tsq: tsq, limit: ragDefault}
			sql, args := ragSQL(req, []uuid.UUID{ws}, rooms, vw.v, req.limit)
			var ds []time.Duration
			hits := 0
			for range 15 {
				start := time.Now()
				err := d.ReadTx(ctx, func(tx pgx.Tx) error {
					if _, err := tx.Exec(ctx, "SET LOCAL enable_seqscan = off"); err != nil {
						return err
					}
					rows, err := tx.Query(ctx, sql, args...)
					if err != nil {
						return err
					}
					ids, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (uuid.UUID, error) {
						var id, c, w uuid.UUID
						var s float64
						return id, r.Scan(&id, &c, &w, &s)
					})
					hits = len(ids)
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
				ds = append(ds, time.Since(start))
			}
			slices.Sort(ds)
			fmt.Fprintf(&report, "\n=== %q, %s: %d hits, p50 %v, p95 %v, max %v\n", question, vw.name, hits,
				ds[len(ds)/2].Round(100*time.Microsecond), ds[len(ds)*95/100].Round(100*time.Microsecond), ds[len(ds)-1].Round(100*time.Microsecond))
			if vw.name != viewers[2].name || question == "бюджет" {
				report.WriteString(explainRAG(ctx, t, d, sql, args))
			}
		}
	}
	t.Log(report.String())
}

func explainRAG(ctx context.Context, t *testing.T, d *db.DB, sql string, args []any) string {
	t.Helper()
	var b strings.Builder
	err := d.ReadTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SET LOCAL enable_seqscan = off"); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS) "+sql, args...)
		if err != nil {
			return err
		}
		lines, err := pgx.CollectRows(rows, pgx.RowTo[string])
		for _, l := range lines {
			b.WriteString(l + "\n")
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return b.String()
}

func seedRAGPerf(ctx context.Context, t *testing.T, d *db.DB, n int) (ws, reader uuid.UUID, rooms []uuid.UUID) {
	t.Helper()
	load := func() error {
		if err := d.Pool.QueryRow(ctx, "SELECT w.id, u.id FROM workspaces w, users u WHERE w.slug = 'rag-perf' AND u.email = 'rag-reader@example.com'").Scan(&ws, &reader); err != nil {
			return err
		}
		rows, err := d.Pool.Query(ctx, "SELECT id FROM rooms WHERE workspace_id = $1 ORDER BY name", ws)
		if err != nil {
			return err
		}
		rooms, err = pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
		return err
	}
	if load() == nil {
		return ws, reader, rooms
	}
	start := time.Now()
	steps := []string{
		`INSERT INTO users (email, display_name) VALUES ('rag-perf@example.com', 'Perf'), ('rag-reader@example.com', 'Reader') ON CONFLICT DO NOTHING`,
		`INSERT INTO workspaces (slug, name, owner_id) SELECT 'rag-perf-seeding', 'Perf', id FROM users WHERE email = 'rag-perf@example.com'`,
		`INSERT INTO rooms (workspace_id, type, name, position) SELECT w.id, 'voice', 'room' || lpad(g::text, 2, '0'), g FROM workspaces w, generate_series(0, 19) g WHERE slug = 'rag-perf-seeding'`,
		// A skewed vocabulary: wfreq is in most remarks, a few real words for the questions.
		`CREATE TEMP TABLE vocab AS SELECT array_agg(CASE WHEN g = 1 THEN 'wfreq' WHEN g = 40 THEN 'бюджет' WHEN g = 300 THEN 'релиз' WHEN g = 900 THEN 'пятница'
			WHEN g = 1500 THEN 'решили' ELSE 'w' || to_hex(g * 7919) END ORDER BY g) AS w FROM generate_series(1, 3000) g`,
		`CREATE TEMP TABLE perf AS SELECT w.id AS ws, w.owner_id AS u, (SELECT id FROM users WHERE email = 'rag-reader@example.com') AS reader,
			(SELECT array_agg(r.id ORDER BY r.name) FROM rooms r WHERE r.workspace_id = w.id) AS rooms
		 FROM workspaces w WHERE slug = 'rag-perf-seeding'`,
		// Conversations over the last 20 days (inside the phrase partitions of the migration).
		fmt.Sprintf(`CREATE TEMP TABLE convs AS SELECT g, gen_random_uuid() AS id, p.rooms[1 + g %% 20] AS room,
			now() - interval '20 days' + make_interval(secs => g * (1728000.0 / %d)) AS at FROM perf p, generate_series(1, %d) g`, n, n),
		`INSERT INTO crr_conversations (id, workspace_id, room_id, started_at, ended_at, last_speech_at, speech_ms, status, transcript_text, chunked_at)
		 SELECT c.id, p.ws, c.room, c.at, c.at + interval '10 minutes', c.at + interval '10 minutes', 150000, 'done', 'x', now() FROM convs c, perf p`,
		`INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind, track_sid, started_at, duration_ms, asr_status, text)
		 SELECT uuidv7(), c.id, p.ws, c.room, p.u, 'user', 'TR', c.at + make_interval(secs => j * 20), 5000, 'done',
		        (SELECT string_agg(v.w[1 + floor(power(random(), 3) * 3000)::int], ' ') FROM vocab v, generate_series(1, 40) k WHERE j >= 0)
		 FROM convs c, perf p, generate_series(0, 29) j`,
		`INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind, track_sid, started_at, duration_ms, asr_status, text)
		 SELECT uuidv7(), c.id, p.ws, c.room, p.u, 'user', 'TR', c.at + interval '601 seconds', 3000, 'done', 'редкослово номер ' || c.g
		 FROM convs c, perf p WHERE c.g % 2000 = 0`,
		// The reader: in 30 % of the conversations, a third of them only from the middle.
		`INSERT INTO crr_presence (conversation_id, user_id, joined_at, left_at)
		 SELECT c.id, p.reader, CASE WHEN c.g % 10 = 0 THEN c.at + interval '205 seconds' ELSE c.at - interval '1 second' END, c.at + interval '11 minutes'
		 FROM convs c, perf p WHERE c.g % 10 < 3`,
		`INSERT INTO crr_presence (conversation_id, user_id, joined_at, left_at)
		 SELECT c.id, p.u, c.at - interval '1 second', c.at + interval '11 minutes' FROM convs c, perf p`,
		// Chunks of three remarks, as the pass would cut them for one set of listeners.
		`INSERT INTO crr_chunks (conversation_id, workspace_id, room_id, first_phrase_id, last_phrase_id, started_at, last_started_at, ended_at, remarks, chars, text_hash, tsv)
		 SELECT x.conversation_id, x.workspace_id, x.room_id, (array_agg(x.id ORDER BY x.started_at, x.id))[1], (array_agg(x.id ORDER BY x.started_at DESC, x.id DESC))[1],
		        min(x.started_at), max(x.started_at), max(x.started_at) + interval '5 seconds', count(*), sum(length(x.text)), '\x00',
		        to_tsvector('russian', string_agg(x.text, E'\n')) || to_tsvector('simple', string_agg(x.text, E'\n'))
		 FROM (SELECT ph.*, (row_number() OVER (PARTITION BY ph.conversation_id ORDER BY ph.started_at, ph.id) - 1) / 3 AS n
		       FROM crr_phrases ph JOIN convs c ON c.id = ph.conversation_id) x
		 GROUP BY x.conversation_id, x.workspace_id, x.room_id, x.n`,
		`UPDATE workspaces SET slug = 'rag-perf' WHERE slug = 'rag-perf-seeding'`,
		`ANALYZE crr_chunks`, `ANALYZE crr_phrases`, `ANALYZE crr_presence`, `ANALYZE crr_conversations`,
	}
	for _, s := range steps {
		if _, err := d.Pool.Exec(ctx, s); err != nil {
			t.Fatalf("%v\n%s", err, s)
		}
	}
	t.Logf("seeded in %v", time.Since(start).Round(time.Second))
	if err := load(); err != nil {
		t.Fatal(err)
	}
	return ws, reader, rooms
}

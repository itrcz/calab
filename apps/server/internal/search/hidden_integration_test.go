//go:build integration

package search

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/conversations"
	"github.com/calaba/calaba/server/internal/db/dbtest"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/searchq"
)

// TestHiddenRemarkSearch (ADR-0200 §7): the archive section of the search and both branches of RAG
// do not find a hidden remark — for the bit's holder and for a participant —, even while a chunk
// over it is still there (a wrong cut, an older pod's); its neighbours are found.
func TestHiddenRemarkSearch(t *testing.T) {
	ctx := context.Background()
	d := dbtest.Connect(t)
	user, ws, room, conv, chunk := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	p := []uuid.UUID{uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())}
	t0 := time.Now().Add(-time.Hour).Truncate(time.Second)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := d.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%v\n%s", err, sql)
		}
	}
	exec(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'U')`, user, user.String()+"@s.test")
	exec(`INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, $2, 'W', $3)`, ws, "hid-"+ws.String()[:8], user)
	exec(`INSERT INTO rooms (id, workspace_id, name, type) VALUES ($1, $2, 'Голос', 'voice')`, room, ws)
	exec(`INSERT INTO crr_conversations (id, workspace_id, room_id, started_at, ended_at, last_speech_at, status, transcript_text) VALUES ($1, $2, $3, $4, $5, $5, 'done', 'x')`,
		conv, ws, room, t0, t0.Add(20*time.Second))
	exec(`INSERT INTO crr_presence (conversation_id, user_id, joined_at) VALUES ($1, $2, $3)`, conv, user, t0.Add(-time.Minute))
	for i, text := range []string{"бюджет согласован", "увольнение Петрова"} {
		exec(`INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind, track_sid, started_at, duration_ms, asr_status, text)
			VALUES ($1, $2, $3, $4, $5, 'user', 'TR', $6, 5000, 'done', $7)`, p[i], conv, ws, room, user, t0.Add(time.Duration(i)*10*time.Second), text)
	}
	text := "бюджет согласован\nувольнение Петрова"
	exec(`INSERT INTO crr_chunks (id, conversation_id, workspace_id, room_id, first_phrase_id, last_phrase_id, started_at, last_started_at, ended_at, remarks, chars, text_hash, tsv)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, 2, 30, '\x00', `+conversations.ChunkVector("$9::text")+`)`,
		chunk, conv, ws, room, p[0], p[1], t0, t0.Add(10*time.Second), text)

	s := &Service{db: d}
	ctx = auth.WithIdentity(ctx, auth.Identity{UserID: user, SessionID: uuid.New()})
	section := func(bits perm.Bits, q string) int {
		t.Helper()
		pq, err := searchq.Parse(q)
		if err != nil {
			t.Fatal(err)
		}
		sec := &v1.SearchSection{}
		sc := &scope{user: user, wss: []space{{id: ws, m: perm.Member{Role: perm.RoleMember}, bits: map[uuid.UUID]perm.Bits{room: bits}}}}
		if err := d.ReadTx(ctx, func(tx pgx.Tx) error {
			return s.conversations(ctx, tx, &request{raw: q, q: pq, fq: pq, limit: 10}, sc, sec)
		}); err != nil {
			t.Fatal(err)
		}
		if int(sec.GetTotalEstimate()) != len(sec.GetItems()) {
			t.Fatalf("the estimate counts what is not shown: %v", sec)
		}
		return len(sec.GetItems())
	}
	chunks := func(v conversations.Viewer, q string) (words, vector int) {
		t.Helper()
		tsq, err := searchq.AnyOf(q)
		if err != nil {
			t.Fatal(err)
		}
		req := &ragRequest{query: q, tsq: tsq}
		if err := d.ReadTx(ctx, func(tx pgx.Tx) error {
			sql, vals := ragSQL(req, []uuid.UUID{ws}, []uuid.UUID{room}, v, 10)
			rows, err := tx.Query(ctx, sql, vals...)
			if err != nil {
				return err
			}
			hits, err := pgx.CollectRows(rows, scanRAGHit)
			if err != nil {
				return err
			}
			passed, err := postcheck(ctx, tx, req, []uuid.UUID{ws}, []uuid.UUID{room}, v, []uuid.UUID{chunk})
			words, vector = len(hits), len(passed)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return words, vector
	}
	readers := []struct {
		name string
		bits perm.Bits
		v    conversations.Viewer
	}{
		{"VIEW_CONVERSATIONS", perm.ViewRoom | perm.ViewConversations, conversations.Viewer{User: user, Full: []uuid.UUID{room}}},
		{"a participant", perm.ViewRoom, conversations.Viewer{User: user, Heard: []uuid.UUID{room}}},
	}
	check := func(when string, secret, rag int) {
		t.Helper()
		for _, r := range readers {
			if n := section(r.bits, "увольнение"); n != secret {
				t.Errorf("%s, %s: %d remarks by the hidden word, want %d", when, r.name, n, secret)
			}
			if n := section(r.bits, "бюджет"); n != 1 {
				t.Errorf("%s, %s: %d remarks by the neighbour's word", when, r.name, n)
			}
			if w, v := chunks(r.v, "увольнение"); w != rag || v != rag {
				t.Errorf("%s, %s: chunks by words %d, by meaning %d, want %d", when, r.name, w, v, rag)
			}
		}
	}
	check("shown", 1, 1)
	exec(`UPDATE crr_phrases SET hidden_at = now(), hidden_by = $2 WHERE id = $1`, p[1], user)
	check("hidden", 0, 0)
	exec(`UPDATE crr_phrases SET hidden_at = NULL, hidden_by = NULL WHERE id = $1`, p[1])
	check("brought back", 1, 1)
}

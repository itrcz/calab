//go:build integration

package conversations

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// TestASRQueueMetric: the queue gauge counts pending and leased phrases (not done, failed,
// skipped) and ages the oldest of them by created_at — the same answer as the plain
// asr_status IN ('pending', 'leased'), compared in one snapshot (the database is shared).
func TestASRQueueMetric(t *testing.T) {
	e := newEnv(t, Config{})
	now := time.Now().Truncate(time.Second)
	conv := uuid.New()
	e.exec(`INSERT INTO crr_conversations (id, workspace_id, room_id, started_at, last_speech_at, speech_ms, status)
		VALUES ($1, $2, $3, $4, $4, 0, 'open')`, conv, e.ws, e.room, now.Add(-time.Hour))
	for i, c := range []struct {
		status string
		age    time.Duration
	}{{"pending", 10 * time.Minute}, {"leased", 3 * time.Hour}, {"done", 5 * time.Hour}, {"failed", 6 * time.Hour}, {"skipped", 7 * time.Hour}} {
		var lease *time.Time
		if c.status == "leased" {
			l := now.Add(time.Minute)
			lease = &l
		}
		e.exec(`INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind, track_sid, started_at, duration_ms, asr_status, asr_lease_until, created_at)
			VALUES ($1, $2, $3, $4, $5, 'user', 'TR', $6, 1000, $7, $8, $9)`,
			uuid.Must(uuid.NewV7()), conv, e.ws, e.room, e.alice, now.Add(-time.Duration(i+1)*time.Minute), c.status, lease, now.Add(-c.age))
	}

	tx, err := e.d.Pool.BeginTx(e.ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(e.ctx) }()
	got, err := sqlc.New(tx).CrrASRQueue(e.ctx)
	if err != nil {
		t.Fatal(err)
	}
	var want sqlc.CrrASRQueueRow
	if err := tx.QueryRow(e.ctx, `SELECT count(*)::bigint, coalesce(extract(epoch FROM now() - min(created_at)), 0)::float8
		FROM crr_phrases WHERE asr_status IN ('pending', 'leased')`).Scan(&want.Depth, &want.OldestSeconds); err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("queue %+v, the plain IN says %+v", got, want)
	}
	if got.Depth < 2 || got.OldestSeconds < (3*time.Hour).Seconds() {
		t.Fatalf("queue %+v: want at least the pending and the leased phrase, the oldest 3 h old", got)
	}
}

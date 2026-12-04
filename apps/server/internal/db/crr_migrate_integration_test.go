//go:build integration

package db

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/url"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// TestContinuousRecordingMigration (ADR-0181 stage 3a, migration 00172): existing permanent voice
// rooms are fixed to «off», other rooms follow the workspace; the phrase table is partitioned by
// month (the previous, current and two next months exist, more are created idempotently, a row
// outside every partition is refused); the schema keeps the RAG invariants (stable id, one open
// conversation per room); down and up again are clean.
func TestContinuousRecordingMigration(t *testing.T) {
	ctx := context.Background()
	adminURL := envOr("TEST_PG_URL", envOr("TEST_DATABASE_URL", "postgres://calaba:calaba@localhost:55432/calaba"))
	admin, err := pgx.Connect(ctx, adminURL)
	if err != nil {
		t.Fatalf("postgres unavailable: %v", err)
	}
	defer func() { _ = admin.Close(ctx) }()
	var b [4]byte
	_, _ = rand.Read(b[:])
	name := "calaba_mig_" + hex.EncodeToString(b[:])
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = admin.Exec(ctx, "DROP DATABASE "+name+" WITH (FORCE)") }()
	u, _ := url.Parse(adminURL)
	u.Path = "/" + name
	d, err := Connect(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	must := func(sql string, args ...any) {
		t.Helper()
		if _, err := d.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	if err := d.MigrateTo(ctx, 171); err != nil {
		t.Fatal(err)
	}
	owner, ws := uuid.New(), uuid.New()
	must(`INSERT INTO users (id, email, display_name) VALUES ($1, 'o@example.com', 'o')`, owner)
	must(`INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, 'mig-crr', 'W', $2)`, ws, owner)
	room := func(typ string, temp bool) uuid.UUID {
		id := uuid.New()
		must(`INSERT INTO rooms (id, workspace_id, name, type, expires_at)
		      VALUES ($1, $2, 'r', $3, CASE WHEN $4 THEN now() + interval '1 day' END)`, id, ws, typ, temp)
		return id
	}
	voice, temp, text := room("voice", false), room("voice", true), room("text", false)

	if err := d.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	cr := func(id uuid.UUID) *bool {
		t.Helper()
		var v *bool
		if err := d.Pool.QueryRow(ctx, `SELECT continuous_recording FROM rooms WHERE id = $1`, id).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	if v := cr(voice); v == nil || *v {
		t.Fatalf("existing permanent voice room: %v, want false", v)
	}
	if cr(temp) != nil || cr(text) != nil {
		t.Fatal("a temporary or text room got a recording value")
	}
	w, err := d.Q.GetWorkspace(ctx, ws)
	if err != nil {
		t.Fatal(err)
	}
	if w.CrrEnabled || w.CrrDefaultNewRooms || w.MeetingAutorecord || w.CrrAudioKeepDays != 30 || w.CrrTextKeepDays == nil || *w.CrrTextKeepDays != 365 {
		t.Fatalf("workspace defaults: %+v", w)
	}
	// Audio never outlives the text.
	if _, err := d.Pool.Exec(ctx, `UPDATE workspaces SET crr_audio_keep_days = 400 WHERE id = $1`, ws); err == nil {
		t.Fatal("audio kept longer than text was accepted")
	}
	must(`UPDATE workspaces SET crr_text_keep_days = NULL, crr_audio_keep_days = 400 WHERE id = $1`, ws)

	parts := func() int {
		t.Helper()
		var n int
		if err := d.Pool.QueryRow(ctx, `SELECT count(*) FROM pg_inherits WHERE inhparent = 'crr_phrases'::regclass`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := parts(); n != 4 {
		t.Fatalf("partitions after the migration: %d, want 4 (previous, current, two next months)", n)
	}
	if made, err := d.Q.EnsurePhrasePartitions(ctx, 2); err != nil || made != 0 {
		t.Fatalf("ensure again: %d %v, want 0", made, err)
	}
	if made, err := d.Q.EnsurePhrasePartitions(ctx, 4); err != nil || made != 2 || parts() != 6 {
		t.Fatalf("ensure 4 ahead: %d %v, %d partitions", made, err, parts())
	}

	var conv uuid.UUID
	if err := d.Pool.QueryRow(ctx, `INSERT INTO crr_conversations (workspace_id, room_id, started_at, last_speech_at)
	      VALUES ($1, $2, now(), now()) RETURNING id`, ws, voice).Scan(&conv); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Pool.Exec(ctx, `INSERT INTO crr_conversations (workspace_id, room_id, started_at, last_speech_at)
	      VALUES ($1, $2, now(), now())`, ws, voice); err == nil {
		t.Fatal("a second open conversation in one room was accepted")
	}
	phrase := func(at time.Time) error {
		_, err := d.Pool.Exec(ctx, `INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id,
		      author_kind, track_sid, started_at, duration_ms) VALUES ($1, $2, $3, $4, $5, 'user', 'TR_x', $6, 1200)`,
			uuid.Must(uuid.NewV7()), conv, ws, voice, owner, at)
		return err
	}
	if err := phrase(time.Now()); err != nil {
		t.Fatalf("phrase now: %v", err)
	}
	if err := phrase(time.Now().AddDate(0, -1, 0)); err != nil {
		t.Fatalf("phrase a month ago (a spool replayed late): %v", err)
	}
	if err := phrase(time.Now().AddDate(-1, 0, 0)); err == nil {
		t.Fatal("a phrase outside every partition was accepted")
	}
	must(`INSERT INTO crr_presence (conversation_id, user_id, joined_at) VALUES ($1, $2, now())`, conv, owner)
	if err := d.Q.InsertRecordingPolicyLog(ctx, sqlc.InsertRecordingPolicyLogParams{WorkspaceID: ws, ActorID: &owner, Kind: "workspace_key",
		Before: []byte(`{"crr_enabled":false}`), After: []byte(`{"crr_enabled":true}`)}); err != nil {
		t.Fatal(err)
	}
	// Deleting the room takes its archive with it.
	must(`DELETE FROM rooms WHERE id = $1`, voice)
	var left int
	if err := d.Pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM crr_phrases) + (SELECT count(*) FROM crr_presence) + (SELECT count(*) FROM crr_conversations)`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("archive rows after the room was deleted: %d %v", left, err)
	}

	p, err := newProvider(d)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.DownTo(ctx, 171); err != nil {
		t.Fatalf("down to 171: %v", err)
	}
	if err := d.Migrate(ctx); err != nil {
		t.Fatalf("up again: %v", err)
	}
	if n := parts(); n != 4 {
		t.Fatalf("partitions after up again: %d", n)
	}
}

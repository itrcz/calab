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
)

// TestUnifiedRecordingsMigration (ADR-0200, migration 00207): existing conversations become
// `continuous` and their remarks visible; the new constraints hold (one live session per room, a
// speaker label only with its author kind, the journal's new kinds); the row of a migrated
// recording outlives its conversation; the down erases what the older schema would show (the
// text of a hidden remark) and removes migrated recordings; up again is clean.
func TestUnifiedRecordingsMigration(t *testing.T) {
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
	refused := func(what, sql string, args ...any) {
		t.Helper()
		if _, err := d.Pool.Exec(ctx, sql, args...); err == nil {
			t.Fatalf("%s was accepted", what)
		}
	}
	if err := d.MigrateTo(ctx, 206); err != nil {
		t.Fatal(err)
	}
	owner, ws, room := uuid.New(), uuid.New(), uuid.New()
	must(`INSERT INTO users (id, email, display_name) VALUES ($1, 'o@example.com', 'o')`, owner)
	must(`INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, 'mig-unified', 'W', $2)`, ws, owner)
	must(`INSERT INTO rooms (id, workspace_id, name, type) VALUES ($1, $2, 'r', 'voice')`, room, ws)
	conversation := func() uuid.UUID {
		t.Helper()
		var id uuid.UUID
		if err := d.Pool.QueryRow(ctx, `INSERT INTO crr_conversations (workspace_id, room_id, started_at, last_speech_at, status)
		      VALUES ($1, $2, now(), now(), 'done') RETURNING id`, ws, room).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	const phraseSQL = `INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind,
	      track_sid, started_at, duration_ms, asr_status, text) VALUES ($1, $2, $3, $4, $5, $6, '', $7, 1200, 'done', $8)`
	old := conversation()
	oldPhrase := uuid.Must(uuid.NewV7())
	must(phraseSQL, oldPhrase, old, ws, room, owner, "user", time.Now(), "before the migration")

	if err := d.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	var kind string
	var hidden *time.Time
	if err := d.Pool.QueryRow(ctx, `SELECT c.kind, p.hidden_at FROM crr_conversations c JOIN crr_phrases p ON p.conversation_id = c.id
	      WHERE c.id = $1`, old).Scan(&kind, &hidden); err != nil || kind != "continuous" || hidden != nil {
		t.Fatalf("an existing conversation: kind %q, hidden %v, %v", kind, hidden, err)
	}

	// Sessions: one live per room; an ended one carries its end.
	var session uuid.UUID
	if err := d.Pool.QueryRow(ctx, `INSERT INTO crr_sessions (workspace_id, room_id, kind, started_by)
	      VALUES ($1, $2, 'manual', $3) RETURNING id`, ws, room, owner).Scan(&session); err != nil {
		t.Fatal(err)
	}
	refused("a second live session in one room", `INSERT INTO crr_sessions (workspace_id, room_id, kind) VALUES ($1, $2, 'meeting_auto')`, ws, room)
	refused("a continuous session", `INSERT INTO crr_sessions (workspace_id, room_id, kind, status, stopped_at) VALUES ($1, $2, 'continuous', 'stopped', now())`, ws, room)
	refused("a stopped session without its end", `UPDATE crr_sessions SET status = 'stopped' WHERE id = $1`, session)
	manual := conversation()
	must(`UPDATE crr_conversations SET kind = 'manual', session_id = $2 WHERE id = $1`, manual, session)
	must(`UPDATE crr_sessions SET status = 'stopped', stopped_at = now(), stopped_by = $2, stop_reason = 'user', conversation_id = $3
	      WHERE id = $1`, session, owner, manual)
	must(`INSERT INTO crr_sessions (workspace_id, room_id, kind) VALUES ($1, $2, 'meeting_auto')`, ws, room)
	refused("an unknown kind of conversation", `UPDATE crr_conversations SET kind = 'meeting' WHERE id = $1`, manual)

	// Hidden remarks and speaker labels.
	must(`UPDATE crr_phrases SET hidden_at = now(), hidden_by = $2 WHERE id = $1`, oldPhrase, owner)
	shown := uuid.Must(uuid.NewV7())
	must(phraseSQL, shown, old, ws, room, owner, "user", time.Now(), "stays readable")
	refused("who hid a remark that is not hidden", `UPDATE crr_phrases SET hidden_by = $2 WHERE id = $1`, shown, owner)
	refused("a speaker without a label", phraseSQL, uuid.Must(uuid.NewV7()), manual, ws, room, nil, "speaker", time.Now(), "x")
	refused("a label on a person's remark", `UPDATE crr_phrases SET speaker_label = 'Спикер 1' WHERE id = $1`, shown)

	// A migrated recording: its row is the idempotency key and outlives the conversation.
	legacy, deleted := conversation(), conversation()
	must(`UPDATE crr_conversations SET kind = 'meeting_auto' WHERE id = ANY ($1)`, []uuid.UUID{legacy, deleted})
	must(`INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_kind, speaker_label, track_sid, started_at,
	      duration_ms, asr_status, asr_model, text) VALUES ($1, $2, $3, $4, 'speaker', 'Спикер 2', '', now(), 900, 'done', 'scribe', 'hello')`,
		uuid.Must(uuid.NewV7()), legacy, ws, room)
	recLegacy, recDeleted := uuid.New(), uuid.New()
	must(`INSERT INTO crr_legacy_recordings (recording_id, conversation_id) VALUES ($1, $2), ($3, $4)`, recLegacy, legacy, recDeleted, deleted)
	refused("the same recording migrated twice", `INSERT INTO crr_legacy_recordings (recording_id) VALUES ($1)`, recLegacy)
	refused("two recordings in one conversation", `INSERT INTO crr_legacy_recordings (recording_id, conversation_id) VALUES ($1, $2)`, uuid.New(), legacy)
	must(`DELETE FROM crr_conversations WHERE id = $1`, deleted)
	var kept int
	if err := d.Pool.QueryRow(ctx, `SELECT count(*) FROM crr_legacy_recordings WHERE recording_id = $1 AND conversation_id IS NULL`,
		recDeleted).Scan(&kept); err != nil || kept != 1 {
		t.Fatalf("the row of a migrated recording after its conversation was deleted: %d %v", kept, err)
	}

	// An event's conversation and the journal's new kinds.
	event := uuid.New()
	must(`INSERT INTO events (id, workspace_id, room_id, title, starts_at, ends_at, tz, organizer_id)
	      VALUES ($1, $2, $3, 'e', now(), now() + interval '1 hour', 'UTC', $4)`, event, ws, room, owner)
	must(`INSERT INTO event_conversations (event_id, occurrence_at, conversation_id) VALUES ($1, now(), $2)`, event, manual)
	for _, k := range []string{"remark_hide", "remark_unhide", "remark_reveal"} {
		must(`INSERT INTO room_recording_policy_log (workspace_id, room_id, actor_id, kind, after) VALUES ($1, $2, $3, $4, $5)`,
			ws, room, owner, k, []byte(`{"conversation_id":"`+old.String()+`","remark_id":"`+oldPhrase.String()+`"}`))
	}
	refused("an unknown journal kind", `INSERT INTO room_recording_policy_log (workspace_id, kind) VALUES ($1, 'remark_text')`, ws)

	p, err := newProvider(d)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.DownTo(ctx, 206); err != nil {
		t.Fatalf("down to 206: %v", err)
	}
	var hiddenText, shownText string
	if err := d.Pool.QueryRow(ctx, `SELECT (SELECT coalesce(text, '') FROM crr_phrases WHERE id = $1),
	      (SELECT coalesce(text, '') FROM crr_phrases WHERE id = $2)`, oldPhrase, shown).Scan(&hiddenText, &shownText); err != nil {
		t.Fatal(err)
	}
	if hiddenText != "" || shownText != "stays readable" {
		t.Fatalf("after the down: hidden remark %q (want erased), visible remark %q", hiddenText, shownText)
	}
	var convs, journal int
	if err := d.Pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM crr_conversations WHERE id = ANY ($1)),
	      (SELECT count(*) FROM room_recording_policy_log)`, []uuid.UUID{old, manual, legacy}).Scan(&convs, &journal); err != nil {
		t.Fatal(err)
	}
	if convs != 2 || journal != 0 {
		t.Fatalf("after the down: %d of the conversations (want 2: the migrated one is gone), %d journal rows (want 0)", convs, journal)
	}
	if err := d.Migrate(ctx); err != nil {
		t.Fatalf("up again: %v", err)
	}
	if err := d.Pool.QueryRow(ctx, `SELECT kind FROM crr_conversations WHERE id = $1`, manual).Scan(&kind); err != nil || kind != "continuous" {
		t.Fatalf("after up again: kind %q %v", kind, err)
	}
	// 00207 adds the CHECKs of crr_phrases NOT VALID (no scan under its lock), 00208 validates
	// them: on the table and on every partition.
	var checks, pending int
	if err := d.Pool.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE NOT convalidated) FROM pg_constraint
	      WHERE conname IN ('crr_phrases_hidden_check', 'crr_phrases_author_kind_check', 'crr_phrases_speaker_label_check')`).Scan(&checks, &pending); err != nil {
		t.Fatal(err)
	}
	if checks < 6 || pending != 0 {
		t.Fatalf("the CHECKs of crr_phrases: %d (the table and its partitions), %d not validated", checks, pending)
	}
}

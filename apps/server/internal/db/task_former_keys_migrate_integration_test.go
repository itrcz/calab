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

// TestTaskFormerKeysBackfill (CBF-349, migration 00205): every key a moved_board entry left behind
// points at its task; an entry without a usable key is skipped, a key left twice (its board was
// purged and its name reused) goes to the later move; down and up again gives the same rows.
func TestTaskFormerKeysBackfill(t *testing.T) {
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
	if err := d.MigrateTo(ctx, 204); err != nil {
		t.Fatal(err)
	}
	owner, ws, board, status := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	must(`INSERT INTO users (id, email, display_name) VALUES ($1, 'fk@example.com', 'u')`, owner)
	must(`INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, 'mig-fk', 'W', $2)`, ws, owner)
	must(`INSERT INTO boards (id, workspace_id, name, key, position) VALUES ($1, $2, 'B', 'GA', 0)`, board, ws)
	must(`INSERT INTO board_statuses (id, board_id, name, type, is_default) VALUES ($1, $2, 'Todo', 'unstarted', true)`, status, board)
	task := func(n int) uuid.UUID {
		t.Helper()
		id := uuid.New()
		var room uuid.UUID
		if err := d.Pool.QueryRow(ctx, `INSERT INTO rooms (workspace_id, name, type) VALUES ($1, 'GA', 'task') RETURNING id`, ws).Scan(&room); err != nil {
			t.Fatal(err)
		}
		must(`INSERT INTO tasks (id, board_id, number, title, status_id, room_id, created_by) VALUES ($1, $2, $3, 'T', $4, $5, $6)`, id, board, n, status, room, owner)
		return id
	}
	t0 := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	entry := func(task uuid.UUID, kind, before string, at time.Time) {
		t.Helper()
		must(`INSERT INTO task_activity (task_id, board_id, kind, before, created_at) VALUES ($1, $2, $3, $4::jsonb, $5)`, task, board, kind, before, at)
	}
	one, two := task(98), task(99)
	entry(one, "moved_board", `{"key": "DEV-7976"}`, t0)
	entry(one, "moved_board", `{"key": "OPS-5"}`, t0.Add(time.Hour))
	entry(two, "moved_board", `{"key": "DEV-1"}`, t0.Add(time.Hour))
	entry(one, "moved_board", `{"key": "DEV-1"}`, t0)
	entry(two, "moved_board", `{"board_id": "x"}`, t0)
	entry(two, "moved_board", `{"key": "nonsense"}`, t0)
	entry(two, "parent", `{"key": "DEV-3"}`, t0)
	check := func() {
		t.Helper()
		rows, err := d.Pool.Query(ctx, `SELECT board_key || '-' || number, task_id FROM task_former_keys WHERE workspace_id = $1`, ws)
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]uuid.UUID{}
		var k string
		var id uuid.UUID
		if _, err := pgx.ForEachRow(rows, []any{&k, &id}, func() error { got[k] = id; return nil }); err != nil {
			t.Fatal(err)
		}
		if len(got) != 3 || got["DEV-7976"] != one || got["OPS-5"] != one || got["DEV-1"] != two {
			t.Fatalf("former keys %v", got)
		}
	}
	for _, v := range []int64{205, 204, 205} {
		if err := d.MigrateTo(ctx, v); err != nil {
			t.Fatal(err)
		}
		if v == 205 {
			check()
		}
	}
	must(`DELETE FROM tasks WHERE id = $1`, one)
	var left int
	if err := d.Pool.QueryRow(ctx, `SELECT count(*) FROM task_former_keys`).Scan(&left); err != nil || left != 1 {
		t.Fatalf("after the task is deleted: %d rows, %v", left, err)
	}
}

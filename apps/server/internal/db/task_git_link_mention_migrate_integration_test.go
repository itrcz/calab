//go:build integration

package db

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/url"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// TestTaskGitLinkMentionBackfill (CBF-315, migration 00199) on a populated database: a commit link
// whose subject does not name its task (the key was in the body — a squash commit's description)
// becomes a mention; a subject with the key, a merge commit naming the merged branch in lower
// case, and links other than commits stay as they were; DEV-12 does not match DEV-120.
func TestTaskGitLinkMentionBackfill(t *testing.T) {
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
	if err := d.MigrateTo(ctx, 198); err != nil {
		t.Fatal(err)
	}
	owner, ws, board, status := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	must(`INSERT INTO users (id, email, display_name) VALUES ($1, 'mention@example.com', 'u')`, owner)
	must(`INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, 'mig-mention', 'W', $2)`, ws, owner)
	must(`INSERT INTO boards (id, workspace_id, name, key, position) VALUES ($1, $2, 'B', 'DEV', 0)`, board, ws)
	must(`INSERT INTO board_statuses (id, board_id, name, type, is_default) VALUES ($1, $2, 'Todo', 'unstarted', true)`, status, board)
	task := func(n int) uuid.UUID {
		t.Helper()
		id := uuid.New()
		var room uuid.UUID
		if err := d.Pool.QueryRow(ctx, `INSERT INTO rooms (workspace_id, name, type) VALUES ($1, 'DEV', 'task') RETURNING id`, ws).Scan(&room); err != nil {
			t.Fatal(err)
		}
		must(`INSERT INTO tasks (id, board_id, number, title, status_id, room_id, created_by) VALUES ($1, $2, $3, 'T', $4, $5, $6)`, id, board, n, status, room, owner)
		return id
	}
	link := func(task uuid.UUID, kind, ref, title string) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		if err := d.Pool.QueryRow(ctx, `INSERT INTO task_git_links (task_id, kind, provider, repo, ref, title)
			VALUES ($1, $2, 'gitlab', 'g/r', $3, $4) RETURNING id`, task, kind, ref, title).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	t12, t13 := task(12), task(13)
	own := link(t12, "commit", "a1", "[DEV-12] Feature")
	merge := link(t12, "commit", "a2", "Merge branch 'dev-12-feature' into 'main'")
	body := link(t13, "commit", "a1", "[DEV-12] Feature")       // DEV-13 only in the body
	prefix := link(t12, "commit", "a3", "[DEV-120] Other task") // DEV-12 ≠ DEV-120
	pr := link(t13, "pr", "5", "Cleanup")                       // pull requests: untouched

	if err := d.MigrateTo(ctx, 199); err != nil {
		t.Fatal(err)
	}
	mention := func(id uuid.UUID) bool {
		t.Helper()
		var m bool
		if err := d.Pool.QueryRow(ctx, `SELECT mention FROM task_git_links WHERE id = $1`, id).Scan(&m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	for _, c := range []struct {
		what string
		id   uuid.UUID
		want bool
	}{{"subject names the task", own, false}, {"merge of the task's branch", merge, false}, {"key only in the body", body, true},
		{"a longer number", prefix, true}, {"a pull request", pr, false}} {
		if got := mention(c.id); got != c.want {
			t.Errorf("%s: mention %v, want %v", c.what, got, c.want)
		}
	}
}

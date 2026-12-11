//go:build integration

package db

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// TestTaskReleaseShasBackfill (CBF-285, migration 00184) on a populated database: a task's
// release row gets the SHAs of its commit links and merged pull requests known when it entered
// the release; a pull request merged after it (the stuck case) is left out, one merged before it
// and touched after (the journal knows the merge) is in; a task without links keeps an empty list.
func TestTaskReleaseShasBackfill(t *testing.T) {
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
	if err := d.MigrateTo(ctx, 183); err != nil {
		t.Fatal(err)
	}
	owner, ws, board, status, rel := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	must(`INSERT INTO users (id, email, display_name) VALUES ($1, 'rel@example.com', 'u')`, owner)
	must(`INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, 'mig-rel', 'W', $2)`, ws, owner)
	must(`INSERT INTO boards (id, workspace_id, name, key, position) VALUES ($1, $2, 'B', 'BB', 0)`, board, ws)
	must(`INSERT INTO board_statuses (id, board_id, name, type, is_default) VALUES ($1, $2, 'Todo', 'unstarted', true)`, status, board)
	sha := func(c byte) string {
		s := make([]byte, 40)
		for i := range s {
			s[i] = c
		}
		return string(s)
	}
	t0 := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	must(`INSERT INTO board_releases (id, board_id, environment, sha, name, created_at) VALUES ($1, $2, 'prod', $3, 'A', $4)`, rel, board, sha('d'), t0)
	task := func(n int) uuid.UUID {
		t.Helper()
		id := uuid.New()
		var room uuid.UUID
		if err := d.Pool.QueryRow(ctx, `INSERT INTO rooms (workspace_id, name, type) VALUES ($1, 'BB', 'task') RETURNING id`, ws).Scan(&room); err != nil {
			t.Fatal(err)
		}
		must(`INSERT INTO tasks (id, board_id, number, title, status_id, room_id, created_by) VALUES ($1, $2, $3, 'T', $4, $5, $6)`, id, board, n, status, room, owner)
		must(`INSERT INTO task_releases (task_id, environment, release_id, created_at) VALUES ($1, 'prod', $2, $3)`, id, rel, t0)
		return id
	}
	link := func(task uuid.UUID, kind, ref string, merge []string, at time.Time) {
		t.Helper()
		must(`INSERT INTO task_git_links (task_id, kind, provider, repo, ref, merge_shas, created_at, updated_at)
			VALUES ($1, $2, 'gitlab', 'g/r', $3, $4, $5, $5)`, task, kind, ref, merge, at)
	}
	stuck, bare, touched := task(1), task(2), task(3)
	link(stuck, "pr", "10", []string{sha('a'), sha('b')}, t0.Add(-time.Hour)) // shipped in A
	link(stuck, "commit", sha('c'), []string{}, t0.Add(-time.Minute))         // shipped in A
	link(stuck, "pr", "11", []string{sha('e'), sha('f')}, t0.Add(time.Hour))  // merged after A
	link(stuck, "branch", "feature/bb-1", []string{}, t0.Add(-time.Hour))
	// Merged before A (the journal says so), touched after it (an approval after the merge moves
	// updated_at): shipped in A, so a whole history sent later does not move the task.
	link(touched, "pr", "12", []string{sha('1'), sha('2')}, t0.Add(48*time.Hour))
	journal := func(task uuid.UUID, ref, state string, at time.Time) {
		t.Helper()
		must(`INSERT INTO task_activity (task_id, board_id, kind, after, created_at) VALUES ($1, $2, 'git',
			jsonb_build_object('event', 'PR_MERGED', 'kind', 'pr', 'provider', 'gitlab', 'repo', 'g/r', 'ref', $3::text, 'state', $4::text), $5)`,
			task, board, ref, state, at)
	}
	journal(touched, "12", "open", t0.Add(-3*time.Hour))
	journal(touched, "12", "merged", t0.Add(-2*time.Hour))
	journal(touched, "12", "merged", t0.Add(47*time.Hour)) // a title edit after the merge
	journal(stuck, "11", "merged", t0.Add(time.Hour))

	if err := d.MigrateTo(ctx, 184); err != nil {
		t.Fatal(err)
	}
	shas := func(id uuid.UUID) []string {
		t.Helper()
		var out []string
		if err := d.Pool.QueryRow(ctx, `SELECT shas FROM task_releases WHERE task_id = $1`, id).Scan(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	if got, want := shas(stuck), []string{sha('a'), sha('b'), sha('c')}; !slices.Equal(got, want) {
		t.Fatalf("stuck: %q, want %q", got, want)
	}
	if got, want := shas(touched), []string{sha('1'), sha('2')}; !slices.Equal(got, want) {
		t.Fatalf("touched after the merge: %q, want %q", got, want)
	}
	if got := shas(bare); len(got) != 0 {
		t.Fatalf("no links: %q", got)
	}
}

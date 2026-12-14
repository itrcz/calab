//go:build integration

package db

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/url"
	"testing"

	"github.com/jackc/pgx/v5"
)

// TestMigrationThreads (ADR-0192 §1): 00195/00196 add the thread columns, tables and indexes to a
// database with messages (the constraints validate on existing rows, the indexes build
// CONCURRENTLY and come out valid), and Down removes all of it; up again works.
func TestMigrationThreads(t *testing.T) {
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

	if err := d.MigrateTo(ctx, 194); err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{
		`INSERT INTO users (id, email, display_name) VALUES ('00000000-0000-7000-8000-000000000001', 'a@mig.test', 'A')`,
		`INSERT INTO workspaces (id, name, slug, owner_id) VALUES ('00000000-0000-7000-8000-000000000002', 'w', 'mig-threads', '00000000-0000-7000-8000-000000000001')`,
		`INSERT INTO rooms (id, workspace_id, type, name) VALUES ('00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000002', 'text', 'r')`,
		`INSERT INTO messages (room_id, author_id, content) SELECT '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000001', 'm' || g FROM generate_series(1, 100) g`,
	} {
		if _, err := d.Pool.Exec(ctx, s); err != nil {
			t.Fatalf("seed: %v\n%s", err, s)
		}
	}
	count := func(q string) int {
		t.Helper()
		var n int
		if err := d.Pool.QueryRow(ctx, q).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	const (
		cols    = `SELECT count(*) FROM information_schema.columns WHERE (table_name = 'messages' AND column_name IN ('thread_root_id', 'thread_broadcast')) OR (table_name = 'message_mentions' AND column_name = 'thread_root_id')`
		tables  = `SELECT count(*) FROM pg_tables WHERE tablename IN ('message_threads', 'thread_subscriptions')`
		indexes = `SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname IN ('messages_thread_idx', 'messages_feed_idx', 'message_mentions_user_thread_idx') AND i.indisvalid`
		valid   = `SELECT count(*) FROM pg_constraint WHERE conname IN ('messages_thread_root_id_fkey', 'messages_thread_broadcast_check') AND convalidated`
	)
	up := func(when string) {
		t.Helper()
		if err := d.Migrate(ctx); err != nil {
			t.Fatalf("%s: %v", when, err)
		}
		if c, tb, ix, v := count(cols), count(tables), count(indexes), count(valid); c != 3 || tb != 2 || ix != 3 || v != 2 {
			t.Fatalf("%s: columns %d tables %d valid indexes %d validated constraints %d", when, c, tb, ix, v)
		}
		// The check: a broadcast flag needs a root.
		if _, err := d.Pool.Exec(ctx, `UPDATE messages SET thread_broadcast = true WHERE id = (SELECT min(id) FROM messages)`); err == nil {
			t.Fatalf("%s: thread_broadcast without thread_root_id accepted", when)
		}
	}
	up("up")
	p, err := newProvider(d)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.DownTo(ctx, 194); err != nil {
		t.Fatalf("down to 194: %v", err)
	}
	if c, tb, ix := count(cols), count(tables), count(indexes); c != 0 || tb != 0 || ix != 0 {
		t.Fatalf("down: columns %d tables %d indexes %d", c, tb, ix)
	}
	if n := count(`SELECT count(*) FROM messages`); n != 100 {
		t.Fatalf("messages after down: %d", n)
	}
	up("up again")
}

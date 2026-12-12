//go:build integration

package db

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/url"
	"strconv"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// TestBotContentOwnershipMigration (CBF-267, ADR-0190 §5, migration 00191) on a populated
// database: a live bot's boards, wiki pages, disk items and persistent rooms go to its author (a
// member, not a guest), closed sections and everything of a deleted bot — to the workspace
// owner; the live bot keeps what ownership gave it (personal overrides); private transfers are
// journaled; the dead bot's stale rows are dropped. Applying the statements again changes
// nothing (idempotent).
func TestBotContentOwnershipMigration(t *testing.T) {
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
	one := func(sql string, args ...any) string {
		t.Helper()
		var s string
		if err := d.Pool.QueryRow(ctx, sql, args...).Scan(&s); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
		return s
	}
	if err := d.MigrateTo(ctx, 190); err != nil {
		t.Fatal(err)
	}

	owner, author, guest := uuid.New(), uuid.New(), uuid.New()
	for _, id := range []uuid.UUID{owner, author, guest} {
		must(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'N')`, id, "u-"+id.String()[:8]+"@example.com")
	}
	ws := uuid.New()
	must(`INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, 'mig-cbf267', 'W', $2)`, ws, owner)
	must(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'guest')`, ws, owner, author, guest)

	live := uuid.New() // a live bot of author
	must(`INSERT INTO users (id, display_name, is_bot) VALUES ($1, 'Live', true)`, live)
	must(`INSERT INTO bots (user_id, owner_user_id, workspace_id, username, token_prefix) VALUES ($1, $2, $3, 'live267', 'p')`, live, author, ws)
	dead := uuid.New() // a bot deleted before: the account stays, the bots row is gone
	must(`INSERT INTO users (id, display_name, is_bot, disabled_at) VALUES ($1, 'Dead', true, now())`, dead)
	stranger := uuid.New() // a member's personal row: never touched
	must(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'S')`, stranger, "u-"+stranger.String()[:8]+"@example.com")
	must(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'member')`, ws, stranger)

	board := func(by uuid.UUID, private bool, key string) uuid.UUID {
		t.Helper()
		id := uuid.New()
		must(`INSERT INTO boards (id, workspace_id, name, key, is_private, restricted, created_by) VALUES ($1, $2, 'B', $3, $4, $4, $5)`, id, ws, key, private, by)
		return id
	}
	page := func(by, parent uuid.UUID, restricted bool) uuid.UUID {
		t.Helper()
		id := uuid.New()
		var pid *uuid.UUID
		if parent != uuid.Nil {
			pid = &parent
		}
		must(`INSERT INTO wiki_pages (id, workspace_id, parent_id, title, owner_id, restricted) VALUES ($1, $2, $3, 'P', $4, $5)`, id, ws, pid, by, restricted)
		return id
	}
	item := func(by uuid.UUID, restricted bool, kind string) uuid.UUID {
		t.Helper()
		id := uuid.New()
		must(`INSERT INTO disk_items (id, workspace_id, kind, name, owner_id, restricted) VALUES ($1, $2, $3, $4, $5, $6)`, id, ws, kind, "D"+kind[:1]+strconv.Itoa(int(id[0]%97))+id.String()[:4], by, restricted)
		return id
	}
	room := func(by uuid.UUID, private bool) uuid.UUID {
		t.Helper()
		id := uuid.New()
		must(`INSERT INTO rooms (id, workspace_id, name, type, is_private, restricted, created_by) VALUES ($1, $2, 'R', 'text', $3, $3, $4)`, id, ws, private, by)
		return id
	}

	// A live bot's content: a public and a private board, a root page, a closed page with a
	// child, an open and a closed disk folder, a private and a public room.
	pubB, privB := board(live, false, "LPB"), board(live, true, "LPR")
	rootP := page(live, uuid.Nil, false)
	shutP := page(live, uuid.Nil, true)
	innerP := page(live, shutP, false)
	openD, shutD := item(live, false, "folder"), item(live, true, "folder")
	privR, pubR := room(live, true), room(live, false)
	tempR := uuid.New() // a temporary room of the bot: not moved
	must(`INSERT INTO rooms (id, workspace_id, name, type, is_private, created_by, expires_at) VALUES ($1, $2, 'T', 'voice', false, $3, now() + interval '1 day')`, tempR, ws, live)
	// The dead bot's content and a stale personal row; a stranger's row stays.
	deadB, deadP := board(dead, true, "DBR"), page(dead, uuid.Nil, false)
	deadD := item(dead, false, "folder")
	must(`INSERT INTO wiki_permissions (page_id, target_type, target_id, allow, deny) VALUES ($1, 'user', $2, 824633720832, 0), ($3, 'user', $4, 824633720832, 0)`, deadP, dead, rootP, stranger)

	if err := d.MigrateTo(ctx, 191); err != nil {
		t.Fatal(err)
	}

	str := func(id uuid.UUID) string { return id.String() }
	if got := one(`SELECT created_by::text FROM boards WHERE id = $1`, pubB); got != str(author) {
		t.Fatalf("public board of the live bot -> %s", got)
	}
	if got := one(`SELECT created_by::text FROM boards WHERE id = $1`, privB); got != str(author) {
		t.Fatalf("private board of the live bot -> %s", got)
	}
	if got := one(`SELECT created_by::text FROM boards WHERE id = $1`, deadB); got != str(owner) {
		t.Fatalf("board of the dead bot -> %s", got)
	}
	if got := one(`SELECT owner_id::text FROM wiki_pages WHERE id = $1`, rootP); got != str(author) {
		t.Fatalf("root page of the live bot -> %s", got)
	}
	if got := one(`SELECT owner_id::text FROM wiki_pages WHERE id = $1`, shutP); got != str(owner) {
		t.Fatalf("closed page of the live bot -> %s", got)
	}
	if got := one(`SELECT owner_id::text FROM wiki_pages WHERE id = $1`, innerP); got != str(owner) {
		t.Fatalf("page inside the closed one -> %s", got)
	}
	if got := one(`SELECT owner_id::text FROM wiki_pages WHERE id = $1`, deadP); got != str(owner) {
		t.Fatalf("page of the dead bot -> %s", got)
	}
	if got := one(`SELECT owner_id::text FROM disk_items WHERE id = $1`, openD); got != str(author) {
		t.Fatalf("open folder of the live bot -> %s", got)
	}
	if got := one(`SELECT owner_id::text FROM disk_items WHERE id = $1`, shutD); got != str(owner) {
		t.Fatalf("closed folder of the live bot -> %s", got)
	}
	if got := one(`SELECT owner_id::text FROM disk_items WHERE id = $1`, deadD); got != str(owner) {
		t.Fatalf("item of the dead bot -> %s", got)
	}
	if got := one(`SELECT created_by::text FROM rooms WHERE id = $1`, privR); got != str(author) {
		t.Fatalf("private room of the live bot -> %s", got)
	}
	if got := one(`SELECT created_by::text FROM rooms WHERE id = $1`, pubR); got != str(author) {
		t.Fatalf("public room of the live bot -> %s", got)
	}
	if got := one(`SELECT created_by::text FROM rooms WHERE id = $1`, tempR); got != str(live) {
		t.Fatalf("temporary room of the live bot -> %s (not moved)", got)
	}

	// The recipient's grants and the live bot's preserved access.
	if got := one(`SELECT allow::text FROM board_permissions WHERE board_id = $1 AND target_type = 'user' AND target_id = $2`, pubB, str(author)); got != "1966080" {
		t.Fatalf("author's board override %s", got)
	}
	if got := one(`SELECT allow::text FROM room_permissions WHERE room_id = $1 AND target_type = 'user' AND target_id = $2`, privR, str(author)); got != "23095807" {
		t.Fatalf("author's room override %s", got)
	}
	if got := one(`SELECT allow::text FROM wiki_permissions WHERE page_id = $1 AND target_type = 'user' AND target_id = $2`, rootP, str(live)); got != "824633720832" {
		t.Fatalf("the live bot's wiki override %s", got)
	}
	if got := one(`SELECT allow::text FROM disk_permissions WHERE item_id = $1 AND target_type = 'user' AND target_id = $2`, openD, str(live)); got != "240518168576" {
		t.Fatalf("the live bot's disk override %s", got)
	}
	if got := one(`SELECT allow::text FROM room_permissions WHERE room_id = $1 AND target_type = 'user' AND target_id = $2`, privR, str(live)); got != "1" {
		t.Fatalf("the live bot's room override %s", got)
	}

	// The journal: the private board and room, the closed page, its child and the closed folder.
	var audit int
	if err := d.Pool.QueryRow(ctx, `SELECT count(*) FROM workspace_audit WHERE kind = 'take_over' AND previous_owner_id = ANY($1)`, []uuid.UUID{live, dead}).Scan(&audit); err != nil || audit != 6 {
		t.Fatalf("audit rows %d %v, want 6", audit, err)
	}
	// The dead bot's stale rows are gone; the stranger's stay.
	var rows int
	if err := d.Pool.QueryRow(ctx, `SELECT count(*) FROM wiki_permissions WHERE target_type = 'user' AND target_id = $1`, dead).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("dead bot rows %d %v", rows, err)
	}
	if err := d.Pool.QueryRow(ctx, `SELECT count(*) FROM wiki_permissions WHERE target_type = 'user' AND target_id = $1`, stranger).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("stranger rows %d %v", rows, err)
	}

	// Idempotent: the Up statements again change nothing.
	sql, err := migrationsFS.ReadFile("migrations/00191_bot_content_ownership.sql")
	if err != nil {
		t.Fatal(err)
	}
	tx, err := d.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, string(sql)); err != nil {
		t.Fatalf("re-run: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if got := one(`SELECT owner_id::text FROM wiki_pages WHERE id = $1`, rootP); got != str(author) {
		t.Fatalf("after the re-run the page moved to %s", got)
	}
	if err := d.Pool.QueryRow(ctx, `SELECT count(*) FROM workspace_audit`).Scan(&audit); err != nil || audit != 6 {
		t.Fatalf("audit rows after the re-run %d %v", audit, err)
	}
}

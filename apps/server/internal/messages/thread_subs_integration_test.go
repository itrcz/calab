//go:build integration

package messages

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/calaba/calaba/server/internal/db/dbtest"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/perm"
)

// Thread subscriptions (ADR-0192 §2, CBF-258 S2): the cost of a reply and the plans of the reads.

// countingTx counts the statements sent through it.
type countingTx struct {
	pgx.Tx
	n int
}

func (c *countingTx) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	c.n++
	return c.Tx.Exec(ctx, sql, args...)
}

func (c *countingTx) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	c.n++
	return c.Tx.Query(ctx, sql, args...)
}

func (c *countingTx) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	c.n++
	return c.Tx.QueryRow(ctx, sql, args...)
}

// seedTeam creates a workspace with members people (the first is the owner) and a text room
// everyone sees.
func seedTeam(ctx context.Context, t *testing.T, pool *pgxpool.Pool, members int) (ws, room uuid.UUID, users []uuid.UUID) {
	t.Helper()
	ws, room = uuid.New(), uuid.New()
	if err := pool.QueryRow(ctx, `WITH u AS (
	    INSERT INTO users (id, email, display_name)
	    SELECT g, g::text || '@subs.test', 'Member' FROM (SELECT gen_random_uuid() AS g FROM generate_series(1, $1::int)) x
	    RETURNING id)
	  SELECT array_agg(id ORDER BY id) FROM u`, members).Scan(&users); err != nil {
		t.Fatal(err)
	}
	for _, s := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, $2, 'Subs', $3)`, []any{ws, "subs-" + ws.String()[:12], users[0]}},
		{`INSERT INTO workspace_members (workspace_id, user_id, role, joined_at)
		  SELECT $1, u, CASE WHEN u = $3 THEN 'owner' ELSE 'member' END, now() - interval '1 day' FROM unnest($2::uuid[]) u`, []any{ws, users, users[0]}},
		{`INSERT INTO rooms (id, workspace_id, type, name) VALUES ($1, $2, 'text', 'subs')`, []any{room, ws}},
	} {
		if _, err := pool.Exec(ctx, s.sql, s.args...); err != nil {
			t.Fatalf("seed: %v\n%s", err, s.sql)
		}
	}
	return ws, room, users
}

func insertMessage(ctx context.Context, t *testing.T, pool *pgxpool.Pool, room, author uuid.UUID, content string, root *uuid.UUID) sqlc.Message {
	t.Helper()
	var id uuid.UUID
	if err := pool.QueryRow(ctx, `INSERT INTO messages (room_id, author_id, content, thread_root_id) VALUES ($1, $2, $3, $4) RETURNING id`, room, author, content, root).Scan(&id); err != nil {
		t.Fatal(err)
	}
	m, err := sqlc.New(pool).GetMessageAny(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// reply runs the thread part of a reply's transaction (aggregate, then followReply) and returns
// the addressees and the number of statements followReply sent.
func reply(ctx context.Context, t *testing.T, pool *pgxpool.Pool, ws uuid.UUID, m sqlc.Message) ([]uuid.UUID, int) {
	t.Helper()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	c := &countingTx{Tx: tx}
	q := sqlc.New(c)
	th, err := replyAdded(ctx, q, m)
	if err != nil {
		t.Fatal(err)
	}
	c.n = 0
	to, _, err := followReply(ctx, q, m, perm.RoomAccess{WorkspaceID: ws}, th)
	if err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	slices.SortFunc(to, func(a, b uuid.UUID) int { return slices.Compare(a[:], b[:]) })
	return to, c.n
}

// subscriptionVersions is (user, xmin) of a thread's subscription rows: unchanged = not written.
func subscriptionVersions(ctx context.Context, t *testing.T, pool *pgxpool.Pool, root uuid.UUID) string {
	t.Helper()
	var s string
	if err := pool.QueryRow(ctx, `SELECT coalesce(string_agg(user_id::text || ':' || xmin::text, ',' ORDER BY user_id), '') FROM thread_subscriptions WHERE root_id = $1`, root).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

// TestThreadReplyCostIndependentOfRoom (ADR-0192 §2): the statements a reply sends for its
// subscriptions do not depend on the number of people in the room (100 and 1000 members, the
// first reply of a thread with two mentions, then a second reply); the second reply in a row
// writes no row of thread_subscriptions; the addressees are the root's author and the mentioned.
func TestThreadReplyCostIndependentOfRoom(t *testing.T) {
	ctx := context.Background()
	d := dbtest.Connect(t)
	var counts [][2]int
	for _, n := range []int{100, 1000} {
		ws, room, users := seedTeam(ctx, t, d.Pool, n)
		a, b, m1, m2 := users[1], users[2], users[3], users[4]
		root := insertMessage(ctx, t, d.Pool, room, a, "root", nil)
		first := insertMessage(ctx, t, d.Pool, room, b, fmt.Sprintf("hi @%s and @%s", m1, m2), &root.ID)
		to, firstN := reply(ctx, t, d.Pool, ws, first)
		want := []uuid.UUID{a, m1, m2}
		slices.SortFunc(want, func(x, y uuid.UUID) int { return slices.Compare(x[:], y[:]) })
		if !slices.Equal(to, want) {
			t.Fatalf("%d members: addressees %v, want %v", n, to, want)
		}
		before := subscriptionVersions(ctx, t, d.Pool, root.ID)
		second := insertMessage(ctx, t, d.Pool, room, b, "again", &root.ID)
		to, secondN := reply(ctx, t, d.Pool, ws, second)
		if !slices.Equal(to, want) {
			t.Fatalf("%d members: second addressees %v, want %v", n, to, want)
		}
		if after := subscriptionVersions(ctx, t, d.Pool, root.ID); after != before {
			t.Fatalf("%d members: the second reply in a row wrote subscriptions:\n%s\n%s", n, before, after)
		}
		counts = append(counts, [2]int{firstN, secondN})
		t.Logf("%4d members: first reply %d statements, second %d", n, firstN, secondN)
	}
	if counts[0] != counts[1] {
		t.Fatalf("statements per reply depend on the room's size: %v", counts)
	}
}

// seedFollowed gives reader `threads` followed threads in room (one reply each, by author; every
// tenth unread), and each thread `others` more followers — the noise of a busy workspace.
func seedFollowed(ctx context.Context, t *testing.T, pool *pgxpool.Pool, room, author, reader uuid.UUID, others []uuid.UUID, threads int) {
	t.Helper()
	for _, s := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO messages (room_id, author_id, content) SELECT $1, $2, 'followed root ' || g FROM generate_series(1, $3::int) g`, []any{room, author, threads}},
		{`INSERT INTO messages (room_id, author_id, content, thread_root_id)
		  SELECT room_id, author_id, 'followed reply', id FROM messages WHERE room_id = $1 AND content LIKE 'followed root %'`, []any{room}},
		{`INSERT INTO message_threads (root_id, room_id, reply_count, last_reply_id, last_reply_at, participants)
		  SELECT thread_root_id, room_id, 1, id, created_at, ARRAY[author_id] FROM messages WHERE room_id = $1 AND content = 'followed reply'`, []any{room}},
		{`INSERT INTO thread_subscriptions (user_id, root_id, room_id, subscribed, last_read_id, unread)
		  SELECT $2, t.root_id, t.room_id, true, CASE WHEN g % 10 = 0 THEN NULL ELSE t.last_reply_id END, g % 10 = 0
		  FROM (SELECT root_id, room_id, last_reply_id, row_number() OVER (ORDER BY root_id) AS g FROM message_threads WHERE room_id = $1) t`, []any{room, reader}},
		{`INSERT INTO thread_subscriptions (user_id, root_id, room_id, subscribed, last_read_id)
		  SELECT o, t.root_id, t.room_id, true, t.last_reply_id FROM message_threads t, unnest($2::uuid[]) o WHERE t.room_id = $1`, []any{room, others}},
		{`VACUUM ANALYZE messages, message_threads, thread_subscriptions`, nil},
	} {
		if _, err := pool.Exec(ctx, s.sql, s.args...); err != nil {
			t.Fatalf("seed: %v\n%s", err, s.sql)
		}
	}
}

// TestThreadSubscriptionPlans (ADR-0192 §2): under a generic plan, with a reader following 5000
// threads (500 unread) among 250 000 subscription rows of 25 000 threads: READY's thread states read
// thread_subscriptions_unread_idx; a reply's flag UPDATE and addressees read
// thread_subscriptions_root_idx (the addressees index-only); the unread counts of «Треды» are
// ranges of messages_thread_idx; the «Треды» page query stays well within the 30 ms budget of
// GET /api/me/threads (the time is logged).
func TestThreadSubscriptionPlans(t *testing.T) {
	ctx := context.Background()
	d := dbtest.Connect(t)
	ws, room, users := seedTeam(ctx, t, d.Pool, 2012)
	author, reader, others, crowd := users[1], users[2], users[3:12], users[12:]
	seedFollowed(ctx, t, d.Pool, room, author, reader, others, 5000)
	// Noise: 20 000 threads of another room the reader does not follow, ten followers each spread
	// over 2000 people — the statistics of a busy server, where one user's subscriptions are few
	// among many.
	noise := uuid.New()
	if _, err := d.Pool.Exec(ctx, `INSERT INTO rooms (id, workspace_id, type, name) VALUES ($1, $2, 'text', 'noise')`, noise, ws); err != nil {
		t.Fatal(err)
	}
	seedFollowed(ctx, t, d.Pool, noise, author, crowd[0], nil, 20000)
	if _, err := d.Pool.Exec(ctx, `INSERT INTO thread_subscriptions (user_id, root_id, room_id, subscribed, last_read_id)
	    SELECT ($2::uuid[])[1 + (t.g * 7 + k * 211) % cardinality($2::uuid[])], t.root_id, t.room_id, true, t.last_reply_id
	    FROM (SELECT root_id, room_id, last_reply_id, row_number() OVER (ORDER BY root_id) AS g FROM message_threads WHERE room_id = $1) t,
	         generate_series(1, 10) k
	    ON CONFLICT DO NOTHING`, noise, crowd); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Pool.Exec(ctx, `VACUUM ANALYZE thread_subscriptions`); err != nil {
		t.Fatal(err)
	}
	var root, last uuid.UUID
	if err := d.Pool.QueryRow(ctx, `SELECT root_id, last_reply_id FROM message_threads WHERE room_id = $1 ORDER BY root_id LIMIT 1`, room).Scan(&root, &last); err != nil {
		t.Fatal(err)
	}
	conn, err := d.Pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	if _, err := conn.Exec(ctx, `SET plan_cache_mode = force_generic_plan`); err != nil {
		t.Fatal(err)
	}
	q := sqlc.New(conn)
	rooms := []uuid.UUID{room, uuid.New(), uuid.New()}
	page, err := q.ListFollowedThreads(ctx, sqlc.ListFollowedThreadsParams{UserID: reader, RoomIds: rooms, Lim: 31})
	if err != nil || len(page) != 31 {
		t.Fatalf("page: %d %v", len(page), err)
	}
	for i := 1; i < len(page); i++ {
		if slices.Compare(page[i-1].MessageThread.LastReplyID[:], page[i].MessageThread.LastReplyID[:]) <= 0 {
			t.Fatal("the page is not the latest reply first")
		}
	}
	states, err := q.ListUnreadThreadStates(ctx, sqlc.ListUnreadThreadStatesParams{UserID: reader, RoomIds: rooms, Lim: 51})
	if err != nil || len(states) != 51 {
		t.Fatalf("unread states: %d %v", len(states), err)
	}
	if _, err := q.CountThreadUnreadReplies(ctx, sqlc.CountThreadUnreadRepliesParams{UserID: reader, RootIds: []uuid.UUID{root}, AfterIds: []uuid.UUID{uuid.Nil}}); err != nil {
		t.Fatal(err)
	}
	if _, err := q.ListThreadAddressees(ctx, sqlc.ListThreadAddresseesParams{RootID: root, RoomID: room, AuthorID: author, Mentioned: []uuid.UUID{}}); err != nil {
		t.Fatal(err)
	}
	if _, err := q.ClearThreadUnreadCaughtUp(ctx, root); err != nil {
		t.Fatal(err)
	}
	if _, err := q.MarkThreadUnread(ctx, sqlc.MarkThreadUnreadParams{Mentioned: []uuid.UUID{}, RootID: root, AuthorID: reader}); err != nil {
		t.Fatal(err)
	}
	ids := fmt.Sprintf("'{%s}'", joinIDs(rooms))
	for _, c := range []struct {
		query, args, index string
		budget             float64 // ms; 0 = no timing check
	}{
		{"ListFollowedThreads", fmt.Sprintf("'%s', %s, NULL, false, 31", reader, ids), "thread_subscriptions_pkey", 30},
		{"ListUnreadThreadStates", fmt.Sprintf("'%s', %s, 51", reader, ids), "thread_subscriptions_unread_idx", 0},
		{"CountThreadUnreadReplies", fmt.Sprintf("'%s', '{%s}', '{%s}'", reader, root, uuid.Nil), "messages_thread_idx", 0},
		{"ListThreadAddressees", fmt.Sprintf("'%s', '%s', '%s', '{}'", root, author, room), "thread_subscriptions_root_idx", 0},
		{"MarkThreadUnread", fmt.Sprintf("'{}', '%s', '%s'", root, reader), "thread_subscriptions_root_idx", 0},
		{"ClearThreadUnreadCaughtUp", fmt.Sprintf("'%s'", root), "messages_thread_idx", 0}, // after MarkThreadUnread: the followers are unread
	} {
		stmt := preparedStatement(ctx, t, conn, "name", c.query)
		var plan subsPlan
		best := 0.0
		for i := 0; i < 5; i++ {
			p, ms := explainSubs(ctx, t, conn, stmt, c.args)
			if i == 0 || ms < best {
				best, plan = ms, p
			}
		}
		var found bool
		for _, s := range plan.scans() {
			if s.NodeType == "Seq Scan" && s.ActualLoops > 0 && (s.Relation == "messages" || s.Relation == "thread_subscriptions" || s.Relation == "message_threads") {
				t.Fatalf("%s: a sequential scan of %s: %s", c.query, s.Relation, plan.describe())
			}
			found = found || s.IndexName == c.index
		}
		if !found {
			t.Fatalf("%s: not on %s: %s", c.query, c.index, plan.describe())
		}
		t.Logf("%-26s %8.3f ms (%s)", c.query, best, plan.describe())
		if c.budget > 0 && best > c.budget {
			t.Fatalf("%s: %.3f ms over the %.0f ms budget", c.query, best, c.budget)
		}
	}
}

// subsPlan is a plan node with the relation and whether it ran (a subplan of a false branch
// does not).
type subsPlan struct {
	NodeType    string     `json:"Node Type"`
	Relation    string     `json:"Relation Name"`
	IndexName   string     `json:"Index Name"`
	ActualLoops float64    `json:"Actual Loops"`
	Plans       []subsPlan `json:"Plans"`
}

func (p subsPlan) scans() []subsPlan {
	var out []subsPlan
	if strings.Contains(p.NodeType, "Scan") {
		out = append(out, p)
	}
	for _, c := range p.Plans {
		out = append(out, c.scans()...)
	}
	return out
}

func (p subsPlan) describe() string {
	var out []string
	for _, s := range p.scans() {
		if s.ActualLoops > 0 {
			out = append(out, s.NodeType+" "+s.Relation+" "+s.IndexName)
		}
	}
	return strings.Join(out, ", ")
}

// explainSubs runs EXPLAIN ANALYZE of a prepared statement; returns the plan and the time.
func explainSubs(ctx context.Context, t *testing.T, conn *pgxpool.Conn, stmt, args string) (subsPlan, float64) {
	t.Helper()
	var raw []byte
	if err := conn.QueryRow(ctx, fmt.Sprintf(`EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE %q(%s)`, stmt, args)).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var out []struct {
		Plan          subsPlan `json:"Plan"`
		ExecutionTime float64  `json:"Execution Time"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || len(out) == 0 {
		t.Fatalf("explain: %v %s", err, raw)
	}
	return out[0].Plan, out[0].ExecutionTime
}

// TestThreadReadWaitsForReplyInFlight (review of S2): a read marker that arrives while a reply is
// in its transaction — the aggregate already moved, the follower's flag left alone because it was
// set — waits for the reply and keeps unread: the marker is behind the reply that committed.
func TestThreadReadWaitsForReplyInFlight(t *testing.T) {
	ctx := context.Background()
	d := dbtest.Connect(t)
	ws, room, users := seedTeam(ctx, t, d.Pool, 3)
	a, b := users[1], users[2]
	root := insertMessage(ctx, t, d.Pool, room, a, "root", nil)
	first := insertMessage(ctx, t, d.Pool, room, b, "first", &root.ID)
	reply(ctx, t, d.Pool, ws, first) // a follows it, unread, nothing read

	second := insertMessage(ctx, t, d.Pool, room, b, "second", &root.ID)
	tx, err := d.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlc.New(tx)
	th, err := replyAdded(ctx, q, second)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := followReply(ctx, q, second, perm.RoomAccess{WorkspaceID: ws}, th); err != nil {
		t.Fatal(err)
	}
	type result struct {
		s   sqlc.ThreadSubscription
		err error
	}
	done := make(chan result, 1)
	go func() {
		s, err := sqlc.New(d.Pool).AdvanceThreadRead(ctx, sqlc.AdvanceThreadReadParams{ReplyID: first.ID, UserID: a, RootID: root.ID})
		done <- result{s, err}
	}()
	select {
	case r := <-done:
		t.Fatalf("the read did not wait for the reply in flight: %+v %v", r.s, r.err)
	case <-time.After(300 * time.Millisecond):
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	r := <-done
	if r.err != nil || !r.s.Unread || r.s.LastReadID == nil || *r.s.LastReadID != first.ID {
		t.Fatalf("read up to the first reply of two: %+v %v", r.s, r.err)
	}
	if s, err := sqlc.New(d.Pool).AdvanceThreadRead(ctx, sqlc.AdvanceThreadReadParams{ReplyID: second.ID, UserID: a, RootID: root.ID}); err != nil || s.Unread {
		t.Fatalf("read up to the last reply: %+v %v", s, err)
	}
}

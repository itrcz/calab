//go:build integration

package messages

import (
	"bytes"
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/calaba/calaba/server/internal/db/dbtest"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// feedPredicate matches the feed filter of ADR-0192 in the queries' text (messages and
// message_mentions); removing it gives the query as it was before threads.
var feedPredicate = regexp.MustCompile(`\s+AND \((m\.)?thread_root_id IS NULL OR (m\.)?thread_broadcast\)|\s+AND mm\.thread_root_id IS NULL`)

// seedThreads adds to the big room of seedRoom a reader with a membership and a DM between the
// reader and the author with n messages, and `replies` replies outside the feed under the newest
// roots of both (thread_root_id set, not broadcast).
func seedThreads(ctx context.Context, t *testing.T, pool *pgxpool.Pool, room uuid.UUID, n, replies int) (reader, dm uuid.UUID) {
	t.Helper()
	reader, dm = uuid.New(), uuid.New()
	var author, ws uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT m.author_id, r.workspace_id FROM messages m JOIN rooms r ON r.id = m.room_id WHERE m.room_id = $1 LIMIT 1`, room).Scan(&author, &ws); err != nil {
		t.Fatal(err)
	}
	for _, s := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'Reader')`, []any{reader, reader.String() + "@pages.test"}},
		{`INSERT INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES ($1, $2, 'member', now() - interval '1 year')`, []any{ws, reader}},
		{`INSERT INTO rooms (id, type, name, dm_key) VALUES ($1, 'dm', 'dm', $2)`, []any{dm, dm.String()}},
		{`INSERT INTO dm_members (room_id, user_id) VALUES ($1, $2), ($1, $3)`, []any{dm, reader, author}},
		{`INSERT INTO messages (room_id, author_id, content) SELECT $1, $2, 'dm ' || g FROM generate_series(1, $3::int) g`, []any{dm, author, n}},
		// Replies outside the feed, newest after every root: the worst case for a feed read
		// (each newest-first page and count would cross them on the room's index).
		{`INSERT INTO messages (room_id, author_id, content, thread_root_id)
		  SELECT r.room_id, $2, 'reply ' || g, r.id FROM generate_series(1, $3::int) g,
		  LATERAL (SELECT id, room_id FROM messages WHERE room_id = $1 AND deleted_at IS NULL AND thread_root_id IS NULL ORDER BY id DESC LIMIT 1) r`, []any{room, author, replies}},
		{`INSERT INTO messages (room_id, author_id, content, thread_root_id)
		  SELECT r.room_id, $2, 'reply ' || g, r.id FROM generate_series(1, $3::int) g,
		  LATERAL (SELECT id, room_id FROM messages WHERE room_id = $1 AND thread_root_id IS NULL ORDER BY id DESC LIMIT 1) r`, []any{dm, author, replies}},
		// The visibility map as autovacuum keeps it on a live server: index-only scans need it.
		{`VACUUM ANALYZE messages`, nil},
	} {
		if _, err := pool.Exec(ctx, s.sql, s.args...); err != nil {
			t.Fatalf("seed: %v\n%s", err, s.sql)
		}
	}
	return reader, dm
}

// TestFeedReadsOnFeedIndex (ADR-0192 §1, CBF-258 S1): on a room of 20 000 messages with 2 000
// replies outside the feed after its newest message (and a DM like it), the history page, READY's
// unread counts (ListReadStates) and the DM list (ListDMs) under a generic plan read
// messages_feed_idx — index-only for the counts — never return a reply, and are not slower than the
// same queries without the feed predicate (the pre-thread text on messages_live_room_id_idx). The
// numbers are logged for docs/14.
func TestFeedReadsOnFeedIndex(t *testing.T) {
	ctx := context.Background()
	d := dbtest.Connect(t)
	room, _ := seedRoom(ctx, t, d.Pool, 20000, 400)
	reader, dm := seedThreads(ctx, t, d.Pool, room, 20000, 2000)
	var rooms []uuid.UUID
	if err := d.Pool.QueryRow(ctx, `SELECT array_agg(id) FROM rooms WHERE workspace_id = (SELECT workspace_id FROM rooms WHERE id = $1)`, room).Scan(&rooms); err != nil {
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

	// Results: no reply anywhere.
	page, err := q.ListMessagesBefore(ctx, sqlc.ListMessagesBeforeParams{RoomID: room, Lim: 51})
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range page {
		if m.ThreadRootID != nil {
			t.Fatalf("a reply outside the feed in the history page: %s", m.ID)
		}
	}
	states, err := q.ListReadStates(ctx, sqlc.ListReadStatesParams{UserID: reader, RoomIds: rooms})
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range states {
		if s.RoomID == room && s.UnreadCount != 999 {
			t.Fatalf("big room unread %d, want the 999 cap", s.UnreadCount)
		}
	}
	previews, err := q.LastMessages(ctx, rooms)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range previews {
		if p.RoomID == room && p.Preview == "" || strings.HasPrefix(p.Preview, "reply ") {
			t.Fatalf("room preview of a reply outside the feed: %+v", p)
		}
	}
	dms, err := q.ListDMs(ctx, sqlc.ListDMsParams{UserID: reader, Lim: 100})
	if err != nil {
		t.Fatal(err)
	}
	var last sqlc.Message
	if err := conn.QueryRow(ctx, `SELECT id, thread_root_id FROM messages WHERE id = $1`, dms[0].LastMessageID).Scan(&last.ID, &last.ThreadRootID); err != nil || len(dms) != 1 || dms[0].RoomID != dm || last.ThreadRootID != nil {
		t.Fatalf("DM preview: %+v %v (want the newest feed message of %s)", last, err, dm)
	}

	// Plans: the new texts against the same texts without the feed predicate.
	for _, c := range []struct {
		what, query, args string
	}{
		{"history page (newest)", "ListMessagesBefore", fmt.Sprintf("'%s', NULL, NULL, 51", room)},
		{"READY unread counts (51 rooms)", "ListReadStates", fmt.Sprintf("'%s', '{%s}'", reader, joinIDs(rooms))},
		{"DM list", "ListDMs", fmt.Sprintf("'%s', NULL, 100", reader)},
		{"room previews (51 rooms)", "LastMessages", fmt.Sprintf("'{%s}'", joinIDs(rooms))},
	} {
		stmt := preparedStatement(ctx, t, conn, "statement", c.query)
		old := feedPredicate.ReplaceAllString(stmt, "")
		if old == stmt {
			t.Fatalf("%s: no feed predicate in the query", c.query)
		}
		oldName, newName := "old_"+strings.ToLower(c.query), "new_"+strings.ToLower(c.query)
		for _, s := range []string{`PREPARE ` + oldName + ` AS ` + old, `PREPARE ` + newName + ` AS ` + stmt} {
			if _, err := conn.Exec(ctx, s); err != nil {
				t.Fatal(err)
			}
		}
		best := func(name string) (planNode, float64) {
			var plan planNode
			b := 0.0
			for i := 0; i < 4; i++ { // warm, then the best of the rest
				p, ms := explainPrepared(ctx, t, conn, name, c.args)
				if i == 0 || ms < b {
					b, plan = ms, p
				}
			}
			return plan, b
		}
		oldPlan, oldMS := best(oldName)
		newPlan, newMS := best(newName)
		onFeed, indexOnly := false, false
		for _, s := range newPlan.scans() {
			if s.IndexName == "messages_live_room_id_idx" {
				t.Fatalf("%s: still on messages_live_room_id_idx: %+v", c.what, newPlan.scans())
			}
			if s.IndexName == "messages_feed_idx" {
				onFeed, indexOnly = true, indexOnly || s.NodeType == "Index Only Scan"
			}
		}
		// The unread counts (ListReadStates, ListDMs) are index-only, as on the old index.
		if !onFeed || ((c.query == "ListReadStates" || c.query == "ListDMs") && !indexOnly) {
			t.Fatalf("%s: not on messages_feed_idx (index-only for counts): %+v", c.what, newPlan.scans())
		}
		t.Logf("%-32s before %8.3f ms (%s) · after %8.3f ms (%s)", c.what, oldMS, indexes(oldPlan), newMS, indexes(newPlan))
		// Generous: a slow CI runner jitters; a plan regression is an order of magnitude.
		if newMS > 3*oldMS+2 {
			t.Fatalf("%s: %.3f ms on the feed index, %.3f ms before", c.what, newMS, oldMS)
		}
	}
}

// TestThreadPageOnThreadIndex (ADR-0192 §1): a thread's page of replies, both directions, under a
// generic plan is one range scan of messages_thread_idx. The index is partial and a row
// comparison does not prove its predicate: without "thread_root_id IS NOT NULL" in the query's
// text the page was a sequential scan of messages (review of CBF-258 S1, 40 ms at 900 000 rows).
func TestThreadPageOnThreadIndex(t *testing.T) {
	ctx := context.Background()
	d := dbtest.Connect(t)
	room, _ := seedRoom(ctx, t, d.Pool, 20000, 400)
	seedThreads(ctx, t, d.Pool, room, 100, 2000)
	var root uuid.UUID
	if err := d.Pool.QueryRow(ctx, `SELECT thread_root_id FROM messages WHERE room_id = $1 AND thread_root_id IS NOT NULL LIMIT 1`, room).Scan(&root); err != nil {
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
	newest, err := q.ListThreadRepliesBefore(ctx, sqlc.ListThreadRepliesBeforeParams{RootID: root, Lim: 51})
	if err != nil || len(newest) != 51 {
		t.Fatalf("newest replies: %d %v", len(newest), err)
	}
	oldest, err := q.ListThreadRepliesAfter(ctx, sqlc.ListThreadRepliesAfterParams{RootID: root, After: uuid.Nil, Lim: 51})
	if err != nil || len(oldest) != 51 {
		t.Fatalf("oldest replies: %d %v", len(oldest), err)
	}
	for _, c := range []struct{ query, args string }{
		{"ListThreadRepliesBefore", fmt.Sprintf("'%s', NULL, NULL, 51", root)},
		{"ListThreadRepliesAfter", fmt.Sprintf("'%s', '%s', 51", root, uuid.Nil)},
	} {
		plan, ms := explainPrepared(ctx, t, conn, preparedStatement(ctx, t, conn, "name", c.query), c.args)
		scans := plan.scans()
		if len(scans) != 1 || scans[0].IndexName != "messages_thread_idx" || scans[0].RowsRemoved != 0 {
			t.Fatalf("%s: not one range scan of messages_thread_idx: %+v", c.query, scans)
		}
		t.Logf("%-24s %.3f ms", c.query, ms)
	}
}

// TestRoomThreadsOnActivityIndex (CBF-337): GET /api/rooms/{id}/threads on a room with ~17 000
// threads (every live message a root, every 50th root deleted) and threads in 50 other rooms is,
// under a generic plan, one backward range of message_threads_room_activity_idx cut by LIMIT —
// the first page and a page after a cursor — never every thread of the room sorted; pages are in
// last_reply_id order, without a deleted root, and meet without a gap.
func TestRoomThreadsOnActivityIndex(t *testing.T) {
	ctx := context.Background()
	d := dbtest.Connect(t)
	room, _ := seedRoom(ctx, t, d.Pool, 20000, 40)
	for _, s := range []string{
		`INSERT INTO message_threads (root_id, room_id, reply_count, last_reply_id, last_reply_at, participants, root_deleted)
		 SELECT m.id, m.room_id, 1, gen_random_uuid(), now(), ARRAY[m.author_id], row_number() OVER (ORDER BY m.id) % 50 = 0
		 FROM messages m JOIN rooms r ON r.id = m.room_id
		 WHERE r.workspace_id = (SELECT workspace_id FROM rooms WHERE id = $1) AND m.deleted_at IS NULL`,
		`ANALYZE message_threads`,
	} {
		args := []any{room}
		if !strings.Contains(s, "$1") {
			args = nil
		}
		if _, err := d.Pool.Exec(ctx, s, args...); err != nil {
			t.Fatalf("seed: %v\n%s", err, s)
		}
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
	first, err := q.ListRoomThreads(ctx, sqlc.ListRoomThreadsParams{RoomID: room, Lim: 31})
	if err != nil || len(first) != 31 {
		t.Fatalf("first page: %d %v", len(first), err)
	}
	cursor := first[29].LastReplyID
	next, err := q.ListRoomThreads(ctx, sqlc.ListRoomThreadsParams{RoomID: room, Before: &cursor, Lim: 31})
	if err != nil || len(next) != 31 || next[0].RootID != first[30].RootID {
		t.Fatalf("next page: %d %v (want it to start at the first page's 31st)", len(next), err)
	}
	pages := append(slices.Clone(first[:30]), next...)
	for i, th := range pages {
		if th.RoomID != room || th.RootDeleted {
			t.Fatalf("row %d: another room's or a deleted root's thread: %+v", i, th)
		}
		if i > 0 && bytes.Compare(pages[i-1].LastReplyID[:], th.LastReplyID[:]) <= 0 {
			t.Fatalf("row %d: not the latest reply first", i)
		}
	}
	for _, args := range []string{fmt.Sprintf("'%s', NULL, NULL, 31", room), fmt.Sprintf("'%s', '%s', NULL, 31", room, cursor)} {
		plan, ms := explainPrepared(ctx, t, conn, preparedStatement(ctx, t, conn, "name", "ListRoomThreads"), args)
		scans := plan.scans()
		if len(scans) != 1 || scans[0].IndexName != "message_threads_room_activity_idx" || plan.NodeType != "Limit" {
			t.Fatalf("ListRoomThreads(%s): not one range of message_threads_room_activity_idx under LIMIT: %s %+v", args, plan.NodeType, scans)
		}
		t.Logf("ListRoomThreads %-60s %.3f ms", args, ms)
	}
}

func joinIDs(ids []uuid.UUID) string {
	s := make([]string, len(ids))
	for i, id := range ids {
		s[i] = id.String()
	}
	return strings.Join(s, ",")
}

// indexes lists the message index scans of a plan.
func indexes(p planNode) string {
	var out []string
	for _, s := range p.scans() {
		if strings.HasPrefix(s.IndexName, "messages_") {
			out = append(out, s.NodeType+" "+s.IndexName)
		}
	}
	return strings.Join(out, ", ")
}

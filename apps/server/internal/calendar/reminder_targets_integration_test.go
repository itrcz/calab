//go:build integration

package calendar

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/calaba/calaba/server/internal/db/dbtest"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// TestReminderTargets: the reminder targets are the organizer and the attendee members of each
// event, minus guests, bots and disabled users and external addresses; the organizer once even
// when also on the list, with the list's answer (else accepted) — the same rows as the plain join
// on organizer OR attendee, compared in one snapshot.
func TestReminderTargets(t *testing.T) {
	ctx := context.Background()
	d := dbtest.Connect(t)
	ws := uuid.New()
	org, ann, guest, bot, gone := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	one, two := uuid.New(), uuid.New()
	start := time.Now().Add(2 * time.Hour).Truncate(time.Minute)
	tag := ws.String()[:8]
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := d.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%v\n%s", err, sql)
		}
	}
	exec(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'Org'), ($3, $4, 'Ann')`, org, "o-"+tag+"@rt.test", ann, "a-"+tag+"@rt.test")
	exec(`INSERT INTO users (id, display_name, is_guest) VALUES ($1, 'Guest', true)`, guest)
	exec(`INSERT INTO users (id, email, display_name, is_bot) VALUES ($1, $2, 'Bot', true)`, bot, "b-"+tag+"@rt.test")
	exec(`INSERT INTO users (id, email, display_name, disabled_at) VALUES ($1, $2, 'Gone', now())`, gone, "g-"+tag+"@rt.test")
	exec(`INSERT INTO workspaces (id, slug, name, owner_id) VALUES ($1, $2, 'RT', $3)`, ws, "rt-"+tag, org)
	exec(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'guest'), ($1, $5, 'member'), ($1, $6, 'member')`,
		ws, org, ann, guest, bot, gone)
	t.Cleanup(func() {
		_, _ = d.Pool.Exec(context.Background(), `DELETE FROM workspaces WHERE id = $1`, ws)
		_, _ = d.Pool.Exec(context.Background(), `DELETE FROM users WHERE id = ANY($1)`, []uuid.UUID{org, ann, guest, bot, gone})
	})
	for _, ev := range []uuid.UUID{one, two} {
		exec(`INSERT INTO events (id, workspace_id, title, starts_at, ends_at, tz, organizer_id) VALUES ($1, $2, 'Sync', $3, $4, 'UTC', $5)`,
			ev, ws, start, start.Add(time.Hour), org)
	}
	// one: Ann maybe, the guest, the bot, the disabled user and an address; the organizer is not listed.
	exec(`INSERT INTO event_attendees (event_id, user_id, status) VALUES ($1, $2, 'maybe'), ($1, $3, 'accepted'), ($1, $4, 'accepted'), ($1, $5, 'accepted')`, one, ann, guest, bot, gone)
	exec(`INSERT INTO event_attendees (event_id, email) VALUES ($1, $2)`, one, "x-"+tag+"@outside.test")
	// two: the organizer listed (declined) and Ann pending.
	exec(`INSERT INTO event_attendees (event_id, user_id, status) VALUES ($1, $2, 'declined'), ($1, $3, 'pending')`, two, org, ann)

	tx, err := d.Pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ids := []uuid.UUID{one, two}
	got, err := sqlc.New(tx).ListReminderTargets(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := tx.Query(ctx, `SELECT e.id, u.id, u.event_reminders, u.event_reminders_dnd, coalesce(a.status, 'accepted')::text
		FROM events e
		JOIN users u ON (u.id = e.organizer_id OR u.id IN (SELECT ea.user_id FROM event_attendees ea WHERE ea.event_id = e.id AND ea.user_id IS NOT NULL))
		JOIN workspace_members m ON m.workspace_id = e.workspace_id AND m.user_id = u.id AND m.role <> 'guest'
		LEFT JOIN event_attendees a ON a.event_id = e.id AND a.user_id = u.id
		WHERE e.id = ANY($1) AND u.disabled_at IS NULL AND NOT u.is_bot`, ids)
	if err != nil {
		t.Fatal(err)
	}
	want, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (sqlc.ListReminderTargetsRow, error) {
		var x sqlc.ListReminderTargetsRow
		return x, r.Scan(&x.EventID, &x.UserID, &x.EventReminders, &x.EventRemindersDnd, &x.Status)
	})
	if err != nil {
		t.Fatal(err)
	}
	key := func(r sqlc.ListReminderTargetsRow) string { return r.EventID.String() + r.UserID.String() + r.Status }
	short := func(rs []sqlc.ListReminderTargetsRow) []string {
		out := make([]string, len(rs))
		for i, r := range rs {
			out[i] = key(r)
		}
		slices.Sort(out)
		return out
	}
	if !slices.Equal(short(got), short(want)) {
		t.Fatalf("targets %v, the plain join says %v", short(got), short(want))
	}
	expect := []string{
		one.String() + org.String() + "accepted", one.String() + ann.String() + "maybe",
		two.String() + org.String() + "declined", two.String() + ann.String() + "pending",
	}
	slices.Sort(expect)
	if !slices.Equal(short(got), expect) {
		t.Fatalf("targets %v, want %v", short(got), expect)
	}
}

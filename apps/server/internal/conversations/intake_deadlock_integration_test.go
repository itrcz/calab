//go:build integration

package conversations

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/voice"
)

// lockWaiters is the number of sessions of this database waiting for a lock.
func (e *env) lockWaiters() int {
	return e.count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)
}

// TestIntakeLockOrder: two rooms of one workspace and a multi-row UPDATE of conversations (what
// the sweeper's CrrCloseIdleConversations does) used to form a cycle. Intake A closed the idle
// conversation of room A (row A) and only then wanted the workspace's quota row; intake B held
// the quota row (Reserve) and waited for its conversation row B, held by the sweeper, which went
// on to row A. With the quota row taken first, A queues behind B and the cycle never closes. No
// retry is allowed here: the order itself must hold.
func TestIntakeLockOrder(t *testing.T) {
	old := intakeAttempts
	intakeAttempts = 1
	t.Cleanup(func() { intakeAttempts = old })
	e := newEnv(t, Config{Gap: 10 * time.Minute})
	alice := voice.Identity(e.alice, uuid.New())
	e.lease(1, time.Now().Add(-time.Hour))
	roomA, roomB := e.room, uuid.New()
	e.exec(`INSERT INTO rooms (id, workspace_id, name, type, continuous_recording) VALUES ($1, $2, 'Второй', 'voice', true)`, roomB, e.ws)
	e.exec(`INSERT INTO crr_room_leases (room_id, agent_id, generation, lease_until, updated_at) VALUES ($1, 'a1', 1, now() + interval '30 seconds', now() - interval '1 hour')`, roomB)
	t.Cleanup(func() { // later tests' sweeps must not assign these rooms
		e.exec(`UPDATE rooms SET continuous_recording = false WHERE workspace_id = $1`, e.ws)
		e.exec(`DELETE FROM crr_room_leases WHERE room_id IN ($1, $2)`, roomA, roomB)
	})
	now := time.Now()
	openConv := func(room uuid.UUID, idle time.Duration) uuid.UUID {
		id := uuid.New()
		last := now.Add(-idle)
		e.exec(`INSERT INTO crr_conversations (id, workspace_id, room_id, started_at, last_speech_at, status) VALUES ($1, $2, $3, $4, $4, 'open')`, id, e.ws, room, last)
		return id
	}
	convA := openConv(roomA, 30*time.Minute) // idle: the next phrase of room A closes it and opens a new one
	convB := openConv(roomB, time.Minute)    // the phrase of room B joins it

	// The sweeper: row B first, row A later.
	sweep, err := e.d.Pool.Begin(e.ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer sweep.Rollback(context.Background()) //nolint:errcheck // rolled back unless committed
	if _, err := sweep.Exec(e.ctx, `UPDATE crr_conversations SET status = status WHERE id = $1`, convB); err != nil {
		t.Fatal(err)
	}
	pB := e.phrase(alice, 1, now, 2*time.Second, "b")
	pB.Room = roomB
	pA := e.phrase(alice, 1, now, 2*time.Second, "a")
	errs := make(chan error, 2)
	run := func(p Phrase) {
		_, err := e.s.Intake(e.ctx, p)
		errs <- err
	}
	go run(pB)
	waitFor(t, "intake B waits for its conversation row", func() bool { return e.lockWaiters() == 1 })
	go run(pA)
	waitFor(t, "intake A waits for a lock", func() bool { return e.lockWaiters() == 2 })
	// Closing the circle: before the fix this deadlocks (one of the three is the victim).
	if _, err := sweep.Exec(e.ctx, `UPDATE crr_conversations SET status = status WHERE id = $1`, convA); err != nil {
		t.Fatalf("sweeper: %v", err)
	}
	if err := sweep.Commit(e.ctx); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := <-errs; err != nil {
			t.Fatalf("intake: %v", err)
		}
	}
	if n := e.count(`SELECT count(*) FROM crr_phrases WHERE workspace_id = $1`, e.ws); n != 2 {
		t.Fatalf("%d phrases stored", n)
	}
}

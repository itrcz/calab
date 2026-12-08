//go:build integration

package app_test

import (
	"context"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/livekit/protocol/livekit"
	"github.com/prometheus/client_golang/prometheus"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/recording"
	"github.com/calaba/calaba/server/internal/redisx"
)

// Meeting autorecord (ADR-0181 §2, mode B) against the recording fakes of
// recording_integration_test: a temporary room with the autorecord on starts the meeting
// recording of ADR-0025 by itself once two people are in its call.

// autoRoom creates a temporary voice room with the meeting autorecord on (guests allowed: its
// link is the guest page's).
func autoRoom(t *testing.T, o *user, wsID string) *v1.TempRoomResponse {
	t.Helper()
	crrOn(t)
	tr := tempRoom(t, o, wsID, &v1.CreateTempRoomRequest{Name: "Встреча", TtlSeconds: 3600})
	var ur v1.UpdateRoomResponse
	o.must(200, "PATCH", "/api/rooms/"+tr.GetRoom().GetId(), &v1.UpdateRoomRequest{MeetingAutorecord: v1.RecordingSetting_RECORDING_SETTING_ON}, &ur)
	if ur.GetRoom().GetRecordingMode() != v1.RecordingMode_RECORDING_MODE_MEETING_AUTO {
		t.Fatalf("autorecord: %v", ur.GetRoom())
	}
	t.Cleanup(func() {
		// Free the server-wide slots for the tests that follow. The people stay in the call, so
		// the autorecord goes off first: else the app's worker (AutoMaintain) starts it again
		// and the recording holds a slot for the rest of the run.
		ctx := context.Background()
		_, _ = testDB.Pool.Exec(ctx, `UPDATE rooms SET meeting_autorecord = false WHERE id = $1`, tr.GetRoom().GetId())
		_, _ = testDB.Pool.Exec(ctx, `DELETE FROM room_recordings WHERE room_id = $1`, tr.GetRoom().GetId())
	})
	return tr
}

// autoAgain forgets the room's last attempt (AutoRetry spaces them by a minute).
func autoAgain(t *testing.T, rid string) {
	t.Helper()
	if err := testRedis.Do(context.Background(), testRedis.B().Del().Key(redisx.Key("rec:auto:"+rid)).Build()).Error(); err != nil {
		t.Fatal(err)
	}
}

func autoStart(t *testing.T, rid string) string {
	t.Helper()
	autoAgain(t, rid)
	res, err := testApp.Recording.AutoStart(context.Background(), uuid.MustParse(rid))
	if err != nil {
		t.Fatal(err)
	}
	return res
}

// activeRec returns the room's recording in progress: id and started_by ("" = none / the system).
func activeRec(t *testing.T, rid string) (id, by string, ok bool) {
	t.Helper()
	var starter *uuid.UUID
	var rec uuid.UUID
	err := testDB.Pool.QueryRow(context.Background(), `SELECT id, started_by FROM room_recordings WHERE room_id = $1 AND status IN ('pending', 'recording')`, rid).Scan(&rec, &starter)
	if err != nil {
		return "", "", false
	}
	if starter != nil {
		by = starter.String()
	}
	return rec.String(), by, true
}

func recordingsOf(t *testing.T, rid string) int {
	t.Helper()
	var n int
	if err := testDB.Pool.QueryRow(context.Background(), `SELECT count(*) FROM room_recordings WHERE room_id = $1`, rid).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// autostartMetric reads calaba_recording_autostart_total{result}.
func autostartMetric(t *testing.T, result string) float64 {
	t.Helper()
	mfs, err := prometheus.DefaultGatherer.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != "calaba_recording_autostart_total" {
			continue
		}
		for _, m := range mf.GetMetric() {
			for _, l := range m.GetLabel() {
				if l.GetName() == "result" && l.GetValue() == result {
					return m.GetCounter().GetValue()
				}
			}
		}
	}
	return 0
}

// endEgress ends the room's egress as LiveKit would (egress_ended with a file).
func endEgress(t *testing.T, rid string) {
	t.Helper()
	var egressID string
	if err := testDB.Pool.QueryRow(context.Background(), `SELECT egress_id FROM room_recordings WHERE room_id = $1 AND egress_id IS NOT NULL ORDER BY id DESC LIMIT 1`, rid).Scan(&egressID); err != nil {
		t.Fatal(err)
	}
	ended := egFake.end(egressID, 1024)
	if st := webhook(t, &livekit.WebhookEvent{Event: "egress_ended", Id: uniq("EV_eg"), CreatedAt: time.Now().Unix(), EgressInfo: ended}, "secret"); st != 200 {
		t.Fatalf("egress_ended: %d", st)
	}
}

// TestMeetingAutorecord: one person waiting is not a meeting; the second one's participant_joined
// starts the recording on behalf of the system (ROOM_RECORDING ACTIVE without a starter, the
// guest page says so); a second start changes nothing; a manual stop switches the autorecord off
// until the call ends; a room without the autorecord never starts.
func TestMeetingAutorecord(t *testing.T) {
	liveKitUp(t)
	o, bob, ws, plain := setupTeam(t)
	pairWorkspace(t, o, ws.GetId())
	tr := autoRoom(t, o, ws.GetId())
	rid := tr.GetRoom().GetId()

	// The guest page: the room records its meetings.
	var pv v1.GetRoomInviteResponse
	(&client{t: t, ip: "10.181.0.2"}).must(200, "GET", "/api/room-invites/"+tr.GetInviteCode(), nil, &pv)
	if !pv.GetRecorded() {
		t.Fatalf("guest preview of an autorecorded room: %v", &pv)
	}

	g := dialGW(t)
	g.identify(o.token)
	inCall(t, bob, ws, rid)
	if res := autoStart(t, rid); res != "" {
		t.Fatalf("one person: %q", res)
	}
	if recordingsOf(t, rid) != 0 {
		t.Fatal("recorded one person waiting")
	}

	started := autostartMetric(t, recording.AutoStarted)
	inCall(t, o, ws, rid)
	ev := g.wait("ROOM_RECORDING active (autorecord)", func(e *v1.DispatchEvent) bool {
		r := e.GetRoomRecording()
		return r.GetRoomId() == rid && r.GetState() == v1.RoomRecordingState_ROOM_RECORDING_STATE_ACTIVE
	}).GetRoomRecording()
	if ev.GetByUserId() != "" || ev.GetSince() == nil {
		t.Fatalf("autorecord event: %v", ev)
	}
	id, by, ok := activeRec(t, rid)
	if !ok || by != "" || id != ev.GetRecordingId() {
		t.Fatalf("active: %s %q %v", id, by, ok)
	}
	if got := autostartMetric(t, recording.AutoStarted); got != started+1 {
		t.Fatalf("started metric: %v → %v", started, got)
	}
	// Idempotent: another start (a redelivered join, the worker) and a manual one find it running.
	if res := autoStart(t, rid); res != "" {
		t.Fatalf("second start: %q", res)
	}
	if e := bob.rawErr("POST", "/api/rooms/"+rid+"/recording/start"); e.GetCode() != v1.ErrorCode_ERROR_CODE_ALREADY_RECORDING {
		t.Fatalf("manual over auto: %v", e)
	}
	if recordingsOf(t, rid) != 1 {
		t.Fatal("two recordings")
	}

	// A participant stops it: no new autorecord in this call.
	var stop v1.StopRecordingResponse
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/stop", nil, &stop)
	if stop.GetRecording().GetStopReason() != "user" {
		t.Fatalf("stop: %v", stop.GetRecording())
	}
	endEgress(t, rid)
	// The card: no starter («Автозапись»), posted on behalf of the room's organizer.
	posted := g.wait("autorecord card", func(e *v1.DispatchEvent) bool {
		return card(e) != nil && e.GetMessageCreate() != nil && card(e).GetRecordingId() == id
	})
	if card(posted).GetStartedBy() != "" || posted.GetMessageCreate().GetMessage().GetAuthorId() != o.id {
		t.Fatalf("autorecord card: %v", posted.GetMessageCreate().GetMessage())
	}
	if res := autoStart(t, rid); res != "" {
		t.Fatalf("after a manual stop: %q", res)
	}
	testApp.Recording.AutoMaintain(context.Background())
	testApp.Recording.WaitAuto() // the starts run off the worker
	if _, _, ok := activeRec(t, rid); ok {
		t.Fatal("autorecord after a manual stop in the same call")
	}
	// …but a participant may still start it by hand.
	var start v1.StartRecordingResponse
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/start", nil, &start)
	if start.GetRecording().GetByUserId() != bob.id {
		t.Fatalf("manual start: %v", start.GetRecording())
	}
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/stop", nil, nil)
	endEgress(t, rid)

	// A permanent room and a temporary room with the autorecord off never start.
	inCall(t, bob, ws, plain.GetId())
	inCall(t, o, ws, plain.GetId())
	if res := autoStart(t, plain.GetId()); res != "" || recordingsOf(t, plain.GetId()) != 0 {
		t.Fatalf("permanent room: %q", res)
	}
	off := tempRoom(t, o, ws.GetId(), &v1.CreateTempRoomRequest{Name: "Без записи", TtlSeconds: 3600, Guests: noGuests()}).GetRoom().GetId()
	inCall(t, bob, ws, off)
	inCall(t, o, ws, off)
	if res := autoStart(t, off); res != "" || recordingsOf(t, off) != 0 {
		t.Fatalf("autorecord off: %q", res)
	}
	// Recording forbidden in the room: no autorecord either (crr.Mode).
	f := false
	o.must(200, "PATCH", "/api/rooms/"+rid, &v1.UpdateRoomRequest{AllowRecording: &f}, nil)
	sqlExec(t, `DELETE FROM room_recordings WHERE room_id = $1`, rid) // a new call as far as the manual stop goes
	if res := autoStart(t, rid); res != "" {
		t.Fatalf("allow_recording off: %q", res)
	}
}

// TestMeetingAutorecordLimits: without the GPTunneL pairing nothing starts (not_paired); without a
// free server-wide slot neither (no_slot), and the worker starts it once a slot frees up; racing
// starts (two API instances, the worker and a join) leave one recording.
func TestMeetingAutorecordLimits(t *testing.T) {
	liveKitUp(t)
	// The test makes the attempts itself, each right after forgetting the spacing key: the app's
	// worker (AutoMaintain every Maintain) must not slip an attempt of its own in between — it
	// would take the key (our attempt returns "") or still be starting the recording when the
	// test counts the rows. The test runs the worker's pass itself where it matters.
	holdRecordingWorker(t)
	o, bob, ws, _ := setupTeam(t)
	tr := autoRoom(t, o, ws.GetId())
	rid := tr.GetRoom().GetId()
	notPaired := autostartMetric(t, recording.AutoNotPaired)
	inCall(t, bob, ws, rid)
	inCall(t, o, ws, rid)
	// The second join tries by itself (off the webhook): wait for that attempt to finish.
	for deadline := time.Now().Add(5 * time.Second); autostartMetric(t, recording.AutoNotPaired) < notPaired+1; {
		if time.Now().After(deadline) {
			t.Fatal("the join did not try the autorecord")
		}
		time.Sleep(20 * time.Millisecond)
	}
	testApp.Recording.WaitAuto() // the joins' starts have returned
	if res := autoStart(t, rid); res != recording.AutoNotPaired {
		t.Fatalf("not paired: %q", res)
	}
	if autostartMetric(t, recording.AutoNotPaired) < notPaired+2 || recordingsOf(t, rid) != 0 {
		t.Fatal("not_paired: metric or a recording")
	}
	// The attempt is spaced: right after it nothing is tried again.
	res, err := testApp.Recording.AutoStart(context.Background(), uuid.MustParse(rid))
	if err != nil || res != "" {
		t.Fatalf("retry within a minute: %q %v", res, err)
	}
	pairWorkspace(t, o, ws.GetId())

	// Every slot taken elsewhere: no_slot, nothing recorded.
	var others []string
	for range testCfg.RecordingMaxConcurrent {
		var cr v1.CreateRoomResponse
		o.must(201, "POST", "/api/workspaces/"+ws.GetId()+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_VOICE, Name: "busy"}, &cr)
		var id string
		if err := testDB.Pool.QueryRow(context.Background(), `INSERT INTO room_recordings (workspace_id, room_id, status, file)
			VALUES ($1, $2, 'pending', 'x.mp4') RETURNING id`, ws.GetId(), cr.GetRoom().GetId()).Scan(&id); err != nil {
			t.Fatal(err)
		}
		others = append(others, id)
	}
	noSlot := autostartMetric(t, recording.AutoNoSlot)
	g := dialGW(t)
	g.identify(bob.token)
	if res := autoStart(t, rid); res != recording.AutoNoSlot {
		t.Fatalf("no slot: %q", res)
	}
	if autostartMetric(t, recording.AutoNoSlot) < noSlot+1 || recordingsOf(t, rid) != 0 {
		t.Fatal("no_slot: metric or a recording")
	}
	// Those in the call learn it did not start (the clients' «нет свободных слотов»).
	g.wait("ROOM_RECORDING no slot", func(e *v1.DispatchEvent) bool {
		r := e.GetRoomRecording()
		return r.GetRoomId() == rid && r.GetState() == v1.RoomRecordingState_ROOM_RECORDING_STATE_NO_SLOT && r.GetRecordingId() == ""
	})
	// The chat gets one line «Запись не началась» per call: the retry a minute later is silent.
	skippedLines := func() int {
		var n int
		if err := testDB.Pool.QueryRow(context.Background(), `SELECT count(*) FROM messages WHERE room_id = $1 AND kind = 'system' AND payload ? 'autorecordSkipped'`, rid).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := skippedLines(); n != 1 {
		t.Fatalf("no-slot lines after the first attempt: %d", n)
	}
	if res := autoStart(t, rid); res != recording.AutoNoSlot {
		t.Fatalf("no slot again: %q", res)
	}
	if n := skippedLines(); n != 1 {
		t.Fatalf("no-slot lines after the retry: %d", n)
	}
	sqlExec(t, `DELETE FROM room_recordings WHERE id = ANY($1::uuid[])`, others)

	// A minute later the worker tries again and starts it.
	autoAgain(t, rid)
	testApp.Recording.AutoMaintain(context.Background())
	testApp.Recording.WaitAuto() // the starts run off the worker
	if _, by, ok := activeRec(t, rid); !ok || by != "" {
		t.Fatalf("worker retry: %v %q", ok, by)
	}
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/stop", nil, nil)
	endEgress(t, rid)
	sqlExec(t, `DELETE FROM room_recordings WHERE room_id = $1`, rid) // forget the manual stop

	// Racing starts: each forgets the spacing key first (as instances whose attempts are a
	// minute apart would), and the worker's pass races them too: still one recording and one
	// egress.
	egFake.mu.Lock()
	before := len(egFake.starts)
	egFake.mu.Unlock()
	var wg sync.WaitGroup
	results := make(chan string, 6)
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = testRedis.Do(context.Background(), testRedis.B().Del().Key(redisx.Key("rec:auto:"+rid)).Build()).Error()
			res, err := testApp.Recording.AutoStart(context.Background(), uuid.MustParse(rid))
			if err != nil {
				t.Error(err)
			}
			results <- res
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		testApp.Recording.AutoMaintain(context.Background())
	}()
	wg.Wait()
	testApp.Recording.WaitAuto() // the worker's start runs off it
	close(results)
	n := 0
	for r := range results {
		if r == recording.AutoStarted {
			n++
		}
	}
	egFake.mu.Lock()
	starts := len(egFake.starts) - before
	egFake.mu.Unlock()
	// The worker may win the race too: then no goroutine reports started.
	if n > 1 || starts != 1 || recordingsOf(t, rid) != 1 {
		t.Fatalf("race: %d started, %d egresses, %d rows", n, starts, recordingsOf(t, rid))
	}
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/stop", nil, nil)
	endEgress(t, rid)
}

// TestMeetingAutorecordStops (ADR-0181 §2): an autorecord with one person alone in the call for
// 10 min stops ("alone"; a manual recording does not); egress failures back the attempts off
// (2^n minutes after the last) and after 5 in a call stop them until the call ends.
func TestMeetingAutorecordStops(t *testing.T) {
	liveKitUp(t)
	// The test runs Maintain and AutoStart itself and moves the service's clock: the app's worker
	// must not run them at the same time (its Maintain or AutoMaintain under the moved clock would
	// make attempts of their own, and Now would be read while the test sets it).
	holdRecordingWorker(t)
	ctx := context.Background()
	o, bob, ws, _ := setupTeam(t)
	pairWorkspace(t, o, ws.GetId())
	rid := autoRoom(t, o, ws.GetId()).GetRoom().GetId()
	roomName := "ws_" + ws.GetId() + "_room_" + rid
	bobID := inCall(t, bob, ws, rid)
	inCall(t, o, ws, rid) // the second join starts it (off the webhook)
	var id string
	// Recording, not just pending: Maintain skips a recording whose egress is still starting.
	waitFor(t, "the autorecord of two people", func() bool {
		cur, by, ok := activeRec(t, rid)
		if !ok || by != "" {
			return false
		}
		id = cur
		st, _, _, _ := recState(t, cur)
		return st == "recording"
	})
	setAlone := func(rec string, d time.Duration) {
		t.Helper()
		v := strconv.FormatInt(time.Now().Add(-d).UnixMilli(), 10)
		if err := testRedis.Do(ctx, testRedis.B().Set().Key(redisx.Key("rec:alone:"+rec)).Value(v).Build()).Error(); err != nil {
			t.Fatal(err)
		}
	}
	// Bob leaves: the owner is alone. Under 10 min the recording goes on…
	if st := webhook(t, whEvent("participant_left", roomName, bobID, nil), "secret"); st != 200 {
		t.Fatalf("participant_left: %d", st)
	}
	testApp.Recording.Maintain(ctx)
	if _, _, ok := activeRec(t, rid); !ok {
		t.Fatal("stopped at once with one person")
	}
	// …past 10 min it stops.
	setAlone(id, 11*time.Minute)
	testApp.Recording.Maintain(ctx)
	var reason string
	if err := testDB.Pool.QueryRow(ctx, `SELECT stop_reason FROM room_recordings WHERE id = $1`, id).Scan(&reason); err != nil || reason != recording.StopAlone {
		t.Fatalf("alone for 10 min: %q %v", reason, err)
	}
	endEgress(t, rid)
	// A manual recording is not an autorecord: one person may record alone.
	var start v1.StartRecordingResponse
	o.must(200, "POST", "/api/rooms/"+rid+"/recording/start", nil, &start)
	mid := start.GetRecording().GetRecordingId()
	setAlone(mid, 11*time.Minute)
	testApp.Recording.Maintain(ctx)
	if cur, _, ok := activeRec(t, rid); !ok || cur != mid {
		t.Fatal("a manual recording stopped as alone")
	}
	o.must(200, "POST", "/api/rooms/"+rid+"/recording/stop", nil, nil)
	endEgress(t, rid)
	sqlExec(t, `DELETE FROM room_recordings WHERE room_id = $1`, rid) // forget the manual stop

	// The egress fails: each failure doubles the pause before the next attempt.
	setFail := func(on bool) {
		egFake.mu.Lock()
		egFake.fail = on
		egFake.mu.Unlock()
	}
	setFail(true)
	t.Cleanup(func() { setFail(false) })
	failures := func() int {
		t.Helper()
		var n int
		if err := testDB.Pool.QueryRow(ctx, `SELECT count(*) FROM room_recordings WHERE room_id = $1 AND error = 'recorder_failed'`, rid).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	try := func() {
		t.Helper()
		autoAgain(t, rid)
		if _, err := testApp.Recording.AutoStart(ctx, uuid.MustParse(rid)); err == nil {
			t.Fatal("a failing egress started")
		}
	}
	// Bob is back: his join tries at once (off the webhook) and fails.
	autoAgain(t, rid)
	inCall(t, bob, ws, rid)
	waitFor(t, "the join's failed attempt", func() bool { return failures() == 1 })
	testApp.Recording.WaitAuto() // the join's start has returned: it reads Now no more
	// The rows are of this call (since its start), so the clock moves instead of them.
	clock := testApp.Recording.Now
	t.Cleanup(func() { testApp.Recording.Now = clock })
	ahead := func(d time.Duration) {
		testApp.Recording.Now = func() time.Time { return time.Now().Add(d) }
	}
	// A minute later (the usual spacing) nothing is tried: the pause is 2 min after one failure.
	ahead(61 * time.Second)
	autoAgain(t, rid)
	if res := autoStart(t, rid); res != "" || failures() != 1 {
		t.Fatalf("within the backoff: %q, %d failures", res, failures())
	}
	ahead(121 * time.Second)
	try()
	if failures() != 2 {
		t.Fatalf("after the backoff: %d failures", failures())
	}
	// Five failures in the call: no more attempts until it ends, even with a working egress.
	for range 3 {
		sqlExec(t, `INSERT INTO room_recordings (workspace_id, room_id, status, error, stop_reason, file, started_at, auto)
			VALUES ($1, $2, 'failed', 'recorder_failed', 'egress', 'x.mp4', now(), true)`, ws.GetId(), rid)
	}
	ahead(24 * time.Hour)
	setFail(false)
	if res := autoStart(t, rid); res != recording.AutoGaveUp || failures() != 5 {
		t.Fatalf("after 5 failures: %q, %d failures", res, failures())
	}
	if _, _, ok := activeRec(t, rid); ok {
		t.Fatal("an autorecord after 5 failures in the call")
	}
}

// TestRecordingCardAutoBackfill: migration 00181 puts "auto" on the cards (and forwarded copies)
// of autorecords posted before the flag, and touches nothing else.
func TestRecordingCardAutoBackfill(t *testing.T) {
	o, _, ws, room := setupTeam(t)
	rid := room.GetId()
	card := func(nonce string) string {
		id := send(t, o, rid, "x", nonce).GetId()
		sqlExec(t, `UPDATE messages SET kind = 'system', content = '', payload = '{"recording":{"recordingId":"r","status":"RECORDING_STATUS_DONE"}}' WHERE id = $1`, id)
		return id
	}
	rec := func(msg string, auto bool) {
		sqlExec(t, `INSERT INTO room_recordings (workspace_id, room_id, status, file, auto, message_id) VALUES ($1, $2, 'done', 'x.mp4', $3, $4)`, ws.GetId(), rid, auto, msg)
	}
	oldAuto, manual, flagged, orphan := card("bf1"), card("bf2"), card("bf3"), card("bf5")
	rec(oldAuto, true)
	rec(manual, false)
	rec(flagged, true)
	// A manual recording whose starter's account is gone: 00177 marked the row auto, but the card
	// still names the starter — it is not an autorecord.
	rec(orphan, true)
	sqlExec(t, `UPDATE messages SET payload = '{"recording":{"recordingId":"r","startedBy":"0193a8c0-0000-7000-8000-000000000001"}}' WHERE id = $1`, orphan)
	sqlExec(t, `UPDATE messages SET payload = '{"recording":{"recordingId":"r","auto":true}}' WHERE id = $1`, flagged)
	copyID := send(t, o, rid, "x", "bf4").GetId()
	sqlExec(t, `UPDATE messages SET kind = 'system', content = '', payload = '{"recording":{"recordingId":"r"}}', forwarded_from = $2, forward_sent_at = now() WHERE id = $1`, copyID, oldAuto)

	raw, err := os.ReadFile("../db/migrations/00181_recording_card_auto_backfill.sql")
	if err != nil {
		t.Fatal(err)
	}
	up := strings.SplitN(strings.SplitN(string(raw), "-- +goose Up", 2)[1], "-- +goose Down", 2)[0]
	sqlExec(t, up)
	sqlExec(t, up) // idempotent

	auto := func(id string) string {
		var v *string
		if err := testDB.Pool.QueryRow(context.Background(), `SELECT payload -> 'recording' ->> 'auto' FROM messages WHERE id = $1`, id).Scan(&v); err != nil {
			t.Fatal(err)
		}
		if v == nil {
			return ""
		}
		return *v
	}
	if auto(oldAuto) != "true" || auto(copyID) != "true" || auto(flagged) != "true" || auto(manual) != "" || auto(orphan) != "" {
		t.Fatalf("backfill: old %q copy %q flagged %q manual %q orphan %q", auto(oldAuto), auto(copyID), auto(flagged), auto(manual), auto(orphan))
	}
}

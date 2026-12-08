//go:build integration

package app_test

import (
	"context"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/recording"
	"github.com/calaba/calaba/server/internal/redisx"
)

// The tails of the meeting autorecord (ADR-0181 §2, backlog 07.12): the explicit auto flag, the
// «gave up» state, the alone timer's key, the switch-off mid-call, the starts off the worker.

// TestAutorecordFlag: the autorecord carries auto (the event and the card), a manual recording
// whose starter's account is gone is not one — it is not stopped as «one person alone» and its
// failure does not count for the autorecord's pause.
func TestAutorecordFlag(t *testing.T) {
	liveKitUp(t)
	ctx := context.Background()
	o, bob, ws, _ := setupTeam(t)
	pairWorkspace(t, o, ws.GetId())
	rid := autoRoom(t, o, ws.GetId()).GetRoom().GetId()

	// Bob records alone by hand; then his account «is deleted» (started_by is set NULL).
	inCall(t, bob, ws, rid)
	var start v1.StartRecordingResponse
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/start", nil, &start)
	manual := start.GetRecording().GetRecordingId()
	sqlExec(t, `UPDATE room_recordings SET started_by = NULL WHERE id = $1`, manual)
	row, err := testDB.Q.GetRecording(ctx, uuid.MustParse(manual))
	if err != nil {
		t.Fatal(err)
	}
	if row.Auto || row.StartedBy != nil || pbconv.RoomRecording(row).GetAuto() || pbconv.RecordingCard(row).GetRecording().GetAuto() {
		t.Fatalf("a manual recording of a deleted account: %+v", row)
	}
	// Alone for 11 min: an autorecord would stop, this one does not.
	v := strconv.FormatInt(time.Now().Add(-11*time.Minute).UnixMilli(), 10)
	if err := testRedis.Do(ctx, testRedis.B().Set().Key(redisx.Key("rec:alone:"+manual)).Value(v).Build()).Error(); err != nil {
		t.Fatal(err)
	}
	testApp.Recording.Maintain(ctx)
	if cur, _, ok := activeRec(t, rid); !ok || cur != manual {
		t.Fatal("a manual recording of a deleted account was stopped as alone")
	}
	// Its failure is not the autorecord's: no pause for the next start. (A row of the same call.)
	sqlExec(t, `INSERT INTO room_recordings (workspace_id, room_id, status, error, stop_reason, file, started_at)
		VALUES ($1, $2, 'failed', 'recorder_failed', 'egress', 'x.mp4', now())`, ws.GetId(), rid)
	f, err := testDB.Q.AutoRecordingFailures(ctx, sqlc.AutoRecordingFailuresParams{RoomID: uuid.MustParse(rid), Since: time.Now().Add(-time.Hour)})
	if err != nil || f.Failures != 0 {
		t.Fatalf("failures of the autorecord: %d %v", f.Failures, err)
	}
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/stop", nil, nil)
	endEgress(t, rid)
	sqlExec(t, `DELETE FROM room_recordings WHERE room_id = $1`, rid)

	// The autorecord: auto on the event, the row and the card.
	g := dialGW(t)
	g.identify(bob.token)
	autoAgain(t, rid)
	inCall(t, o, ws, rid)
	ev := g.wait("ROOM_RECORDING active (autorecord)", func(e *v1.DispatchEvent) bool {
		r := e.GetRoomRecording()
		return r.GetRoomId() == rid && r.GetState() == v1.RoomRecordingState_ROOM_RECORDING_STATE_ACTIVE
	}).GetRoomRecording()
	if !ev.GetAuto() || ev.GetByUserId() != "" {
		t.Fatalf("autorecord event: %v", ev)
	}
	id, _, _ := activeRec(t, rid)
	row, err = testDB.Q.GetRecording(ctx, uuid.MustParse(id))
	if err != nil || !row.Auto || !pbconv.RecordingCard(row).GetRecording().GetAuto() {
		t.Fatalf("autorecord row: %+v %v", row, err)
	}
}

// TestAutorecordGivesUp: after 5 failures in a call (an egress that died late counts too) the
// autorecord does not start, and says so — once a minute, as ROOM_RECORDING AUTO_FAILED to the
// workspace — so the people in the call do not think they are recorded.
func TestAutorecordGivesUp(t *testing.T) {
	liveKitUp(t)
	ctx := context.Background()
	o, bob, ws, _ := setupTeam(t)
	rid := autoRoom(t, o, ws.GetId()).GetRoom().GetId() // not paired: the joins' own attempts end at once
	notPaired := autostartMetric(t, recording.AutoNotPaired)
	inCall(t, bob, ws, rid)
	inCall(t, o, ws, rid)
	waitFor(t, "the join's attempt", func() bool { return autostartMetric(t, recording.AutoNotPaired) >= notPaired+1 })
	g := dialGW(t)
	g.identify(bob.token)

	for range 4 {
		sqlExec(t, `INSERT INTO room_recordings (workspace_id, room_id, status, error, stop_reason, file, started_at, auto)
			VALUES ($1, $2, 'failed', 'recorder_failed', 'egress', 'x.mp4', now(), true)`, ws.GetId(), rid)
	}
	// A fifth: the egress ran for ten minutes (a minute is the old limit) and died by itself.
	sqlExec(t, `INSERT INTO room_recordings (workspace_id, room_id, status, stop_reason, file, started_at, stopped_at, auto)
		VALUES ($1, $2, 'done', 'egress', 'x.mp4', now(), now() + interval '10 minutes', true)`, ws.GetId(), rid)
	f, err := testDB.Q.AutoRecordingFailures(ctx, sqlc.AutoRecordingFailuresParams{RoomID: uuid.MustParse(rid), Since: time.Now().Add(-time.Hour)})
	if err != nil || f.Failures != 5 {
		t.Fatalf("failures: %d %v", f.Failures, err)
	}
	// The background passes (the joins' autostarts, the worker) may give up before our call, even
	// between the Del and the call: they take the notice and ours is silent. Either way the notice
	// goes out once, so count the metric instead of insisting that the call was ours.
	if err := testRedis.Do(ctx, testRedis.B().Del().Key(redisx.Key("rec:autofail:"+rid)).Build()).Error(); err != nil {
		t.Fatal(err)
	}
	gaveUp := autostartMetric(t, recording.AutoGaveUp)
	if res := autoStart(t, rid); res != recording.AutoGaveUp && res != "" {
		t.Fatalf("5 failures: %q", res)
	}
	waitFor(t, "gave_up metric", func() bool { return autostartMetric(t, recording.AutoGaveUp) >= gaveUp+1 })
	g.wait("ROOM_RECORDING AUTO_FAILED", func(e *v1.DispatchEvent) bool {
		r := e.GetRoomRecording()
		return r.GetRoomId() == rid && r.GetState() == v1.RoomRecordingState_ROOM_RECORDING_STATE_AUTO_FAILED && r.GetRecordingId() == ""
	})
	// Once a minute: the next attempt right away says nothing.
	if res := autoStart(t, rid); res != "" {
		t.Fatalf("repeat within a minute: %q", res)
	}
	if got := autostartMetric(t, recording.AutoGaveUp); got != gaveUp+1 {
		t.Fatalf("gave_up metric: %v → %v", gaveUp, got)
	}
	if recordingsOf(t, rid) != 5 {
		t.Fatal("started a recording after giving up")
	}
}

// TestAutorecordAloneKey: the start of the «alone» stretch lives longer than the recording can,
// so a stop that keeps failing does not restart the 10 minutes when the key expires.
func TestAutorecordAloneKey(t *testing.T) {
	liveKitUp(t)
	ctx := context.Background()
	o, bob, ws, _ := setupTeam(t)
	pairWorkspace(t, o, ws.GetId())
	rid := autoRoom(t, o, ws.GetId()).GetRoom().GetId()
	bobID := inCall(t, bob, ws, rid)
	inCall(t, o, ws, rid)
	var id string
	waitFor(t, "the autorecord", func() bool {
		cur, _, ok := activeRec(t, rid)
		id = cur
		return ok
	})
	if st := webhook(t, whEvent("participant_left", "ws_"+ws.GetId()+"_room_"+rid, bobID, nil), "secret"); st != 200 {
		t.Fatalf("participant_left: %d", st)
	}
	testApp.Recording.Maintain(ctx)
	ttl, err := testRedis.Do(ctx, testRedis.B().Pttl().Key(redisx.Key("rec:alone:"+id)).Build()).AsInt64()
	if err != nil {
		t.Fatal(err)
	}
	if want := testApp.Recording.MaxDuration + testApp.Recording.AloneTimeout; time.Duration(ttl)*time.Millisecond <= want {
		t.Fatalf("the alone key's TTL %v does not outlive MaxDuration+AloneTimeout (%v)", time.Duration(ttl)*time.Millisecond, want)
	}
}

// TestAutorecordSwitchedOff (ADR-0181 §2): «Записывать встречу» switched off during the call stops
// the running autorecord ("autorecord_off"); a manual recording of that room goes on.
func TestAutorecordSwitchedOff(t *testing.T) {
	liveKitUp(t)
	ctx := context.Background()
	o, bob, ws, _ := setupTeam(t)
	pairWorkspace(t, o, ws.GetId())
	rid := autoRoom(t, o, ws.GetId()).GetRoom().GetId()
	inCall(t, bob, ws, rid)
	inCall(t, o, ws, rid)
	var id string
	waitFor(t, "the autorecord", func() bool {
		cur, _, ok := activeRec(t, rid)
		id = cur
		return ok
	})
	testApp.Recording.Maintain(ctx)
	if _, _, ok := activeRec(t, rid); !ok {
		t.Fatal("stopped with the autorecord on")
	}
	g := dialGW(t)
	g.identify(bob.token)
	o.must(200, "PATCH", "/api/rooms/"+rid, &v1.UpdateRoomRequest{MeetingAutorecord: v1.RecordingSetting_RECORDING_SETTING_OFF}, nil)
	testApp.Recording.Maintain(ctx)
	ev := g.wait("ROOM_RECORDING stopped", func(e *v1.DispatchEvent) bool {
		r := e.GetRoomRecording()
		return r.GetRoomId() == rid && r.GetState() == v1.RoomRecordingState_ROOM_RECORDING_STATE_STOPPED
	}).GetRoomRecording()
	if ev.GetStopReason() != recording.StopAutoOff || !ev.GetAuto() || ev.GetRecordingId() != id {
		t.Fatalf("stop event: %v", ev)
	}
	endEgress(t, rid)
	// A manual recording in the room with the autorecord off is not touched.
	var start v1.StartRecordingResponse
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/start", nil, &start)
	testApp.Recording.Maintain(ctx)
	if cur, _, ok := activeRec(t, rid); !ok || cur != start.GetRecording().GetRecordingId() {
		t.Fatal("a manual recording was stopped by the autorecord switch")
	}
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/stop", nil, nil)
	endEgress(t, rid)
}

// TestAutoMaintainOffTheWorker: a hung egress start does not hold the worker's pass (it holds the
// cluster-wide lock): AutoMaintain returns at once and the start finishes by itself.
func TestAutoMaintainOffTheWorker(t *testing.T) {
	liveKitUp(t)
	o, bob, ws, _ := setupTeam(t)
	rid := autoRoom(t, o, ws.GetId()).GetRoom().GetId() // not paired yet: the joins start nothing
	notPaired := autostartMetric(t, recording.AutoNotPaired)
	inCall(t, bob, ws, rid)
	inCall(t, o, ws, rid)
	waitFor(t, "the join's attempt", func() bool { return autostartMetric(t, recording.AutoNotPaired) >= notPaired+1 })
	pairWorkspace(t, o, ws.GetId())
	const hang = time.Second
	egFake.mu.Lock()
	egFake.delay = hang
	egFake.mu.Unlock()
	t.Cleanup(func() {
		egFake.mu.Lock()
		egFake.delay = 0
		egFake.mu.Unlock()
	})
	autoAgain(t, rid)
	began := time.Now()
	testApp.Recording.AutoMaintain(context.Background())
	if took := time.Since(began); took > hang/2 {
		t.Fatalf("AutoMaintain waited for the egress: %v", took)
	}
	testApp.Recording.WaitAuto()
	if _, by, ok := activeRec(t, rid); !ok || by != "" {
		t.Fatalf("the start did not finish: %v %q", ok, by)
	}
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/stop", nil, nil)
	endEgress(t, rid)
}

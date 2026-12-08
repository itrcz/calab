//go:build integration

package app_test

import (
	"context"
	"crypto/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/livekit/protocol/livekit"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/gptunnel/gptunneltest"
)

// TestRecordingSpeakerNamesRecorder (ADR-0181 addendum 2026-12-08, option (a)): with
// CRR_MEETING_SPEECH=on the room recorder's speech times name the transcript's speakers when they
// cover the recording — without any client report, a phone line by its call — and the recording
// remembers the source; deleting the recording clears the recorder's timeline too.
func TestRecordingSpeakerNamesRecorder(t *testing.T) {
	liveKitUp(t)
	o, bob, ws, room := setupTeam(t)
	rid := room.GetId()
	pairWorkspace(t, o, ws.GetId())
	inCall(t, o, ws, rid)
	inCall(t, bob, ws, rid)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := testDB.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%v\n%s", err, sql)
		}
	}
	testApp.Recording.SetMeetingSpeech("on")
	t.Cleanup(func() { testApp.Recording.SetMeetingSpeech("off") })
	fake := func(f func()) {
		gptFake.Lock()
		defer gptFake.Unlock()
		f()
	}
	defer fake(func() { gptFake.Statuses, gptFake.Language, gptFake.Transcript = nil, "", nil })
	zero, one, two := 0, 1, 2
	fake(func() {
		gptFake.Statuses, gptFake.Language = []string{"done"}, "ru"
		gptFake.Transcript = []gptunneltest.Segment{
			{Speaker: &zero, Start: 0.6, End: 9.8, Text: "Начнём."},
			{Speaker: &one, Start: 12.1, End: 18.9, Text: "Эталоны пересняли."},
			{Speaker: &two, Start: 20.2, End: 24.8, Text: "Алло, это клиент."},
		}
	})
	var start v1.StartRecordingResponse
	bob.must(200, "POST", "/api/rooms/"+rid+"/recording/start", nil, &start)
	recID := start.GetRecording().GetRecordingId()
	exec(`UPDATE room_recordings SET started_at = now() - interval '60 seconds' WHERE id = $1`, recID)
	// What the conversations intake stores from the recorder's batches (covered there): the owner,
	// bob and a phone line of a call in the room.
	var call string
	if err := testDB.Pool.QueryRow(ctx, `INSERT INTO sip_calls (id, workspace_id, room_id, number, participant_identity, status, origin, started_at, answered_at)
		VALUES (gen_random_uuid(), $1, $2, '+79160000009', 'sip_x', 'ended', 'room', now() - interval '2 minutes', now() - interval '2 minutes') RETURNING id`,
		ws.GetId(), rid).Scan(&call); err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO room_recording_track_speech (recording_id, identity, kind, user_id, sip_call_id, start_ms, end_ms) VALUES
		($1, $2, 'user', $3, NULL, 500, 10000), ($1, $4, 'user', $5, NULL, 12000, 19000), ($1, 'sip_x', 'sip', NULL, $6, 20000, 25000)`,
		recID, o.id+":s", o.id, bob.id+":s", bob.id, call)
	exec(`UPDATE room_recordings SET speech_covered_ms = 3600000 WHERE id = $1`, recID)

	g := dialGW(t)
	g.identify(o.token)
	egressID := lastEgress(t, rid)
	egFake.mu.Lock()
	req := egFake.starts[len(egFake.starts)-1]
	egFake.mu.Unlock()
	local := filepath.Join(recordDir, strings.TrimPrefix(req.GetFileOutputs()[0].GetFilepath(), "/out/"))
	data := make([]byte, 16<<10)
	_, _ = rand.Read(data)
	if err := os.WriteFile(local, data, 0o600); err != nil {
		t.Fatal(err)
	}
	ended := egFake.end(egressID, int64(len(data)))
	if st := webhook(t, &livekit.WebhookEvent{Event: "egress_ended", Id: uniq("EV_eg"), CreatedAt: time.Now().Unix(), EgressInfo: ended}, "secret"); st != 200 {
		t.Fatalf("egress_ended: %d", st)
	}
	g.wait("card with the result", func(e *v1.DispatchEvent) bool {
		c := card(e)
		return c.GetRecordingId() == recID && c.GetStatus() == v1.RecordingStatus_RECORDING_STATUS_DONE && !c.GetResultPending()
	})
	var tr v1.GetRecordingTranscriptResponse
	o.must(200, "GET", "/api/rooms/"+rid+"/recordings/"+recID+"/transcript", nil, &tr)
	sp := tr.GetSpeakers()
	if len(sp) != 3 || sp[0].GetUserId() != o.id || sp[1].GetUserId() != bob.id || sp[2].GetUserId() != "" {
		t.Fatalf("speakers: %v", sp)
	}
	var source string
	if err := testDB.Pool.QueryRow(ctx, `SELECT speech_source FROM room_recordings WHERE id = $1`, recID).Scan(&source); err != nil || source != "recorder" {
		t.Fatalf("source %q %v", source, err)
	}

	bob.must(204, "DELETE", "/api/rooms/"+rid+"/recordings/"+recID, nil, nil)
	var n int
	if err := testDB.Pool.QueryRow(ctx, `SELECT count(*) FROM room_recording_track_speech WHERE recording_id = $1`, recID).Scan(&n); err != nil || n != 0 {
		t.Fatalf("the recorder's timeline after delete: %d %v", n, err)
	}
}

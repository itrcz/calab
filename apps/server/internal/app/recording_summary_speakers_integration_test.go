//go:build integration

package app_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/livekit/protocol/livekit"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/gptunnel/gptunneltest"
)

// TestRecordingSummarySpeakers (ADR-0170): a recording goes to GPTunneL with defer_summary; while
// GPTunneL holds its summary (speakers_wanted) the worker posts the speakers' labels — the same
// match the transcript gets, per-remark labels on GPTunneL's original indexes. Errors of that POST
// never fail the recording: 400/413 → one empty POST, 404/409/5xx → the next poll; 401 → as any
// call (device_revoked). RECORDING_SPEAKER_NAMES=off → an empty POST (and no flag at create); an
// older GPTunneL (no speakers_wanted) → the usual path.
func TestRecordingSummarySpeakers(t *testing.T) {
	liveKitUp(t)
	o, bob, ws, room := setupTeam(t)
	rid := room.GetId()
	pairWorkspace(t, o, ws.GetId())
	inCall(t, o, ws, rid)
	inCall(t, bob, ws, rid)
	carol := register(t, invite(t, o, ws.GetId())) // watches the cards (a user's own sockets replace each other)
	g := dialGW(t)
	g.identify(carol.token)
	ctx := context.Background()
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := testDB.Pool.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	fake := func(f func()) {
		gptFake.Lock()
		defer gptFake.Unlock()
		f()
	}
	defer fake(func() {
		gptFake.Statuses, gptFake.Language, gptFake.Transcript = nil, "", nil
		gptFake.HoldSummary, gptFake.SpeakersErrors, gptFake.SpeakersBodies = false, nil, nil
	})
	zero, one := 0, 1
	fake(func() {
		gptFake.HoldSummary, gptFake.Statuses, gptFake.Language = true, []string{"summarizing", "done"}, "ru"
		gptFake.Transcript = []gptunneltest.Segment{
			{Speaker: &zero, Start: 0.6, End: 9.8, Text: "Начнём."},
			{Speaker: &zero, Start: 10, End: 10.5, Text: "  "}, // empty: dropped by us, still index 1 in GPTunneL
			{Speaker: &one, Start: 12.1, End: 18.9, Text: "Эталоны пересняли."},
			{Speaker: &zero, Start: 20.2, End: 24.8, Text: "Отлично."},
			{Speaker: nil, Start: 30, End: 31, Text: "Угу."}, // bob, by his report
		}
	})
	const empty = `{"labels":[],"speakers":[],"remarks":[]}`
	// start → (reports) → the egress ends with a file; backdate = the minute of late reports is over.
	start := func(reports func(recID string)) string {
		t.Helper()
		fake(func() { gptFake.SpeakersBodies = nil })
		var st v1.StartRecordingResponse
		bob.must(200, "POST", "/api/rooms/"+rid+"/recording/start", nil, &st)
		recID := st.GetRecording().GetRecordingId()
		exec(`UPDATE room_recordings SET started_at = now() - interval '60 seconds' WHERE id = $1`, recID)
		if reports != nil {
			reports(recID)
		}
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
		if code := webhook(t, &livekit.WebhookEvent{Event: "egress_ended", Id: uniq("EV_eg"), CreatedAt: time.Now().Unix(), EgressInfo: ended}, "secret"); code != 200 {
			t.Fatalf("egress_ended: %d", code)
		}
		return recID
	}
	backdate := func(recID string) {
		exec(`UPDATE room_recordings SET stopped_at = now() - interval '2 minutes' WHERE id = $1`, recID)
	}
	done := func(recID string) {
		t.Helper()
		g.wait("card with the result", func(e *v1.DispatchEvent) bool {
			c := card(e)
			return c.GetRecordingId() == recID && c.GetStatus() == v1.RecordingStatus_RECORDING_STATUS_DONE && !c.GetResultPending()
		})
	}
	bodies := func() []string {
		var out []string
		fake(func() { out = append(out, gptFake.SpeakersBodies...) })
		return out
	}

	// Names: the summary gets the same labels as the transcript.
	recID := start(func(recID string) {
		report, sync := speechReporter(t, rid, recID)
		report(o, speechIv(59500, 50000), speechIv(40000, 35000)) // ≈ 0.5–10 s, 20–25 s
		report(bob, speechIv(48000, 41000), speechIv(30500, 28500))
		sync(o, bob)
	})
	backdate(recID)
	done(recID)
	got, _ := gptFake.ByClientID(recID)
	if !got.DeferSummary || got.SpeakerPosts != 1 || got.Speakers == nil {
		t.Fatalf("names: defer %v, posts %d, %v", got.DeferSummary, got.SpeakerPosts, got.Speakers)
	}
	label := func(id string) string {
		var name string
		if err := testDB.Pool.QueryRow(ctx, `SELECT CASE WHEN m.nickname <> '' THEN m.nickname ELSE u.display_name END
			FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.user_id = $2`, ws.GetId(), id).Scan(&name); err != nil {
			t.Fatal(err)
		}
		return name
	}
	want, _ := json.Marshal(gptunneltest.SpeakersBody{Labels: []string{label(o.id), label(bob.id)},
		Speakers: [][2]int{{0, 0}, {1, 1}}, Remarks: [][2]int{{4, 1}}})
	if b, _ := json.Marshal(got.Speakers); string(b) != string(want) {
		t.Fatalf("labels:\n got %s\nwant %s", b, want)
	}
	var tr v1.GetRecordingTranscriptResponse
	o.must(200, "GET", "/api/rooms/"+rid+"/recordings/"+recID+"/transcript", nil, &tr)
	if segs := tr.GetSegments(); len(segs) != 4 || segs[3].GetUserId() != bob.id || segs[0].GetUserId() != o.id {
		t.Fatalf("transcript disagrees with the summary's labels: %v", segs)
	}

	// 400 and 413: one empty POST in the same poll.
	for _, code := range []int{400, 413} {
		fake(func() { gptFake.SpeakersErrors = []int{code} })
		recID := start(nil)
		backdate(recID)
		done(recID)
		if b := bodies(); len(b) != 2 || b[1] != empty {
			t.Fatalf("%d: %q", code, b)
		}
	}

	// 404 (an older pod mid-rollout), 409, 503: nothing — the next poll tries again; never failed.
	fake(func() { gptFake.SpeakersErrors = []int{404, 409, 503} })
	recID = start(nil)
	backdate(recID)
	done(recID)
	if got, _ := gptFake.ByClientID(recID); got.SpeakerPosts != 4 || got.Speakers == nil {
		t.Fatalf("404/409/503: %d posts, %v", got.SpeakerPosts, got.Speakers)
	}

	// Held but within the minute of late reports: no POST yet; the switch goes off → an empty POST.
	recID = start(nil)
	eventually(t, "held summary", func() bool {
		r, ok := gptFake.ByClientID(recID)
		return ok && r.Status == "summarizing"
	})
	time.Sleep(300 * time.Millisecond) // a few polls
	if b := bodies(); len(b) != 0 {
		t.Fatalf("posted within the minute after the stop: %q", b)
	}
	testApp.Recording.SetSpeakerNames(false)
	t.Cleanup(func() { testApp.Recording.SetSpeakerNames(true) })
	done(recID)
	if b := bodies(); len(b) != 1 || b[0] != empty {
		t.Fatalf("off: %q", b)
	}
	// Off from the start: no defer_summary, nothing held.
	recID = start(nil)
	done(recID)
	if got, _ := gptFake.ByClientID(recID); got.DeferSummary || got.SpeakerPosts != 0 {
		t.Fatalf("off at create: defer %v, posts %d", got.DeferSummary, got.SpeakerPosts)
	}
	testApp.Recording.SetSpeakerNames(true)

	// An older GPTunneL: the flag is ignored, no speakers_wanted — as before ADR-0170.
	fake(func() { gptFake.HoldSummary = false })
	recID = start(nil)
	backdate(recID)
	done(recID)
	if got, _ := gptFake.ByClientID(recID); !got.DeferSummary || got.SpeakerPosts != 0 {
		t.Fatalf("older GPTunneL: defer %v, posts %d", got.DeferSummary, got.SpeakerPosts)
	}

	// 401: the device was revoked — as for any call.
	fake(func() { gptFake.HoldSummary, gptFake.SpeakersErrors = true, []int{401} })
	recID = start(nil)
	backdate(recID)
	eventually(t, "device_revoked", func() bool {
		st, code, _, _ := recState(t, recID)
		return st == "failed" && code == "device_revoked"
	})
}

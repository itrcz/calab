//go:build integration

package conversations

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/recorderwire"
)

func postSpeech(t *testing.T, srv *httptest.Server, id uuid.UUID, b recorderwire.SpeechBatch) int {
	t.Helper()
	body, _ := json.Marshal(b)
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, srv.URL+recorderwire.SpeechPath+id.String(), bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer agent-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode
}

func rfc(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func span(identity, kind string, at time.Time, d time.Duration) recorderwire.Span {
	return recorderwire.Span{Identity: identity, Kind: kind, Track: "TR_x", StartedAt: rfc(at), DurationMs: d.Milliseconds()}
}

// TestMeetingSpeech (ADR-0181 addendum 2026-12-08, option (a)): a room outside mode A with a
// recording in progress gets the recorder for speech times only (no_audio; the lease takes no
// phrases); the times land on the recording — persons and, where calls are recorded, the phone
// line by its call — idempotently, with the part of the recording heard; mode A switched on
// mid-recording moves the room to phrases through a new generation; a phrase of the lease's
// generation from a room that left mode A waits (503); after the recording nothing is taken.
func TestMeetingSpeech(t *testing.T) {
	e := newEnv(t, Config{MeetingSpeech: true})
	mux := http.NewServeMux()
	e.s.Routes(mux)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	ctx, cancel := context.WithCancel(e.ctx)
	defer cancel()
	go e.s.hub.run(ctx)
	time.Sleep(200 * time.Millisecond)

	a := dialAgent(t, srv, recorderwire.Event{Op: recorderwire.OpHello, Agent: "a1", Capacity: 5,
		Capabilities: []string{recorderwire.CapNoAudio}})
	time.Sleep(200 * time.Millisecond)
	e.exec(`UPDATE rooms SET continuous_recording = false WHERE id = $1`, e.room)
	alice := e.join(e.alice)
	e.s.Sweep(e.ctx)
	if n := e.count(`SELECT count(*) FROM crr_room_leases WHERE agent_id IS NOT NULL AND room_id = $1`, e.room); n != 0 {
		t.Fatal("a room without mode A and without a recording was assigned")
	}

	recStart := time.Now().Add(-30 * time.Second).UTC().Truncate(time.Millisecond)
	var rec uuid.UUID
	if err := e.d.Pool.QueryRow(e.ctx, `INSERT INTO room_recordings (workspace_id, room_id, status, started_at) VALUES ($1, $2, 'recording', $3) RETURNING id`,
		e.ws, e.room, recStart).Scan(&rec); err != nil {
		t.Fatal(err)
	}
	e.s.Sweep(e.ctx)
	as := a.expect(recorderwire.OpAssign)
	if !as.Speech || !as.NoAudio || as.SIP || len(as.Identities) != 1 || as.Identities[0] != alice || as.Generation != 1 {
		t.Fatalf("assign for a meeting: %+v", as)
	}
	l, err := e.d.Q.CrrLease(e.ctx, e.room)
	if err != nil || l.Audio {
		t.Fatalf("the lease of a meeting takes audio: %+v %v", l, err)
	}
	// The explicit check: no phrase from a meeting, whatever the recorder sends.
	if st := put(t, srv, e.phrase(alice, 1, time.Now().Add(-3*time.Second), time.Second, "встреча"), "agent-token"); st != http.StatusConflict {
		t.Fatalf("a meeting's phrase: %d", st)
	}
	if n := e.count(`SELECT count(*) FROM crr_conversations WHERE room_id = $1`, e.room); n != 0 {
		t.Fatal("a meeting became a conversation")
	}

	// Calls are recorded: the line is heard and named by its call.
	call := uuid.New()
	line := "sip_" + call.String()
	e.exec(`INSERT INTO sip_accounts (workspace_id, record_inbound) VALUES ($1, true)`, e.ws)
	e.exec(`INSERT INTO sip_calls (id, workspace_id, room_id, number, participant_identity, status, started_at, answered_at, origin)
		VALUES ($1, $2, $3, '+79160000001', $4, 'active', now() - interval '1 minute', now() - interval '50 seconds', 'room')`, call, e.ws, e.room, line)
	e.s.Sweep(e.ctx)
	if ids := a.expect(recorderwire.OpIdentities); !ids.SIP || !ids.Speech || !ids.NoAudio {
		t.Fatalf("identities with calls recorded: %+v", ids)
	}

	now := time.Now()
	from, to := now.Add(-10*time.Second), now.Add(-5*time.Second)
	batch := recorderwire.SpeechBatch{Room: e.room.String(), Generation: 1, Window: recorderwire.Window{From: rfc(from), To: rfc(to)},
		Spans: []recorderwire.Span{
			span(alice, "user", now.Add(-9*time.Second), 1500*time.Millisecond),
			span(line, "sip", now.Add(-7*time.Second), 2*time.Second),
			span(e.bot.String()+":"+uuid.NewString(), "user", now.Add(-8*time.Second), time.Second), // a bot: never stored
			span(alice, "user", recStart.Add(-2*time.Second), 3*time.Second),                        // cut at the recording's start
		}}
	id := uuid.Must(uuid.NewV7())
	if st := postSpeech(t, srv, id, batch); st != http.StatusCreated {
		t.Fatalf("batch: %d", st)
	}
	if st := postSpeech(t, srv, id, batch); st != http.StatusOK {
		t.Fatalf("again: %d", st)
	}
	rows, err := e.d.Q.ListRecordingTrackSpeech(e.ctx, rec)
	if err != nil || len(rows) != 3 {
		t.Fatalf("spans: %+v %v", rows, err)
	}
	if rows[0].Kind != "user" || *rows[0].UserID != e.alice || rows[0].StartMs != 0 || rows[0].EndMs != 1000 {
		t.Fatalf("the span cut at the start: %+v", rows[0])
	}
	if r := rows[2]; r.Kind != "sip" || r.Number != "+79160000001" || r.UserID != nil || r.EndMs-r.StartMs != 2000 {
		t.Fatalf("the line: %+v", r)
	}
	if n := e.count(`SELECT speech_covered_ms FROM room_recordings WHERE id = $1`, rec); n != 5000 {
		t.Fatalf("covered: %d", n)
	}
	// A newer generation than the lease: stale.
	batch.Generation = 2
	if st := postSpeech(t, srv, uuid.Must(uuid.NewV7()), batch); st != http.StatusConflict {
		t.Fatalf("a future generation: %d", st)
	}

	// Mode A switched on mid-recording: the meeting's generation is revoked, the next pass gives
	// the room for phrases and speech.
	e.exec(`UPDATE rooms SET continuous_recording = true WHERE id = $1`, e.room)
	e.s.Sweep(e.ctx)
	if rv := a.expect(recorderwire.OpRevoke); rv.Generation != 1 {
		t.Fatalf("revoke: %+v", rv)
	}
	e.s.Sweep(e.ctx)
	as = a.expect(recorderwire.OpAssign)
	if !as.Speech || as.NoAudio || as.Generation != 3 {
		t.Fatalf("assign for mode A with a recording: %+v", as)
	}
	if st := put(t, srv, e.phrase(alice, 3, time.Now().Add(-2*time.Second), time.Second, "раз"), "agent-token"); st != http.StatusCreated {
		t.Fatalf("a mode A phrase: %d", st)
	}
	// The meeting generation's tail (a recorder that ignored no_audio, its spool): never a mode A
	// phrase, though the lease takes audio now.
	if st := put(t, srv, e.phrase(alice, 1, time.Now().Add(-20*time.Second), time.Second, "хвост встречи"), "agent-token"); st != http.StatusConflict {
		t.Fatalf("a meeting generation's tail in mode A: %d", st)
	}
	if n := e.count(`SELECT count(*) FROM crr_phrases WHERE room_id = $1`, e.room); n != 1 {
		t.Fatalf("phrases: %d", n)
	}
	// Mode A off again, the sweeper not there yet: a phrase of the generation waits.
	e.exec(`UPDATE rooms SET continuous_recording = false WHERE id = $1`, e.room)
	if st := put(t, srv, e.phrase(alice, 3, time.Now().Add(-time.Second), time.Second, "два"), "agent-token"); st != http.StatusServiceUnavailable {
		t.Fatalf("a phrase while leaving mode A: %d", st)
	}
	// Nobody holds the lease (the recorder left after its last person): no sweep will revoke the
	// generation, so the phrase is taken as before — «later» would block the spool for good.
	e.exec(`UPDATE crr_room_leases SET agent_id = NULL, lease_until = NULL WHERE room_id = $1`, e.room)
	if st := put(t, srv, e.phrase(alice, 3, time.Now().Add(-time.Second), time.Second, "три"), "agent-token"); st != http.StatusCreated {
		t.Fatalf("a phrase of a released lease after mode A went off: %d", st)
	}
	e.exec(`UPDATE crr_room_leases SET agent_id = 'a1', lease_until = now() + interval '30 seconds' WHERE room_id = $1`, e.room)

	// The recording ends: the lease goes; a batch after it is outside any recording.
	e.exec(`UPDATE room_recordings SET status = 'processing', stopped_at = now() WHERE id = $1`, rec)
	e.s.Sweep(e.ctx)
	if rv := a.expect(recorderwire.OpRevoke); rv.Generation != 3 {
		t.Fatalf("revoke after the recording: %+v", rv)
	}
	l, _ = e.d.Q.CrrLease(e.ctx, e.room)
	late := time.Now().Add(time.Second)
	if st := postSpeech(t, srv, uuid.Must(uuid.NewV7()), recorderwire.SpeechBatch{Room: e.room.String(), Generation: l.Generation,
		Window: recorderwire.Window{From: rfc(late), To: rfc(late.Add(time.Second))}}); st != http.StatusUnprocessableEntity {
		t.Fatalf("after the recording: %d", st)
	}
}

// CRR_MEETING_SPEECH off: a recording brings no recorder, and the API takes no speech times.
func TestMeetingSpeechOff(t *testing.T) {
	e := newEnv(t, Config{})
	mux := http.NewServeMux()
	e.s.Routes(mux)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	ctx, cancel := context.WithCancel(e.ctx)
	defer cancel()
	go e.s.hub.run(ctx)
	time.Sleep(200 * time.Millisecond)
	dialAgent(t, srv, recorderwire.Event{Op: recorderwire.OpHello, Agent: "a1", Capacity: 5,
		Capabilities: []string{recorderwire.CapNoAudio}})
	time.Sleep(200 * time.Millisecond)
	e.exec(`UPDATE rooms SET continuous_recording = false WHERE id = $1`, e.room)
	e.exec(`INSERT INTO room_recordings (workspace_id, room_id, status, started_at) VALUES ($1, $2, 'recording', now())`, e.ws, e.room)
	e.join(e.alice)
	e.s.Sweep(e.ctx)
	if n := e.count(`SELECT count(*) FROM crr_room_leases WHERE agent_id IS NOT NULL AND room_id = $1`, e.room); n != 0 {
		t.Fatal("a recording brought the recorder with CRR_MEETING_SPEECH off")
	}
	e.lease(1, time.Now())
	now := time.Now()
	if st := postSpeech(t, srv, uuid.Must(uuid.NewV7()), recorderwire.SpeechBatch{Room: e.room.String(), Generation: 1,
		Window: recorderwire.Window{From: rfc(now.Add(-time.Second)), To: rfc(now)}}); st != http.StatusUnprocessableEntity {
		t.Fatalf("speech with the switch off: %d", st)
	}
}

// TestMeetingSpeechOlderRecorder: a recorder whose hello lists no capabilities (older than the
// addendum) ignores no_audio — it never gets a meeting room (the room waits, counted and logged,
// names stay on the clients' timeline) but still gets mode A rooms; a recorder with no_audio that
// connects takes the meeting.
func TestMeetingSpeechOlderRecorder(t *testing.T) {
	e := newEnv(t, Config{MeetingSpeech: true})
	mux := http.NewServeMux()
	e.s.Routes(mux)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	ctx, cancel := context.WithCancel(e.ctx)
	defer cancel()
	go e.s.hub.run(ctx)
	time.Sleep(200 * time.Millisecond)
	e.exec(`DELETE FROM crr_agents`) // the recorders of the tests before are still «live»
	old := dialAgent(t, srv, recorderwire.Event{Op: recorderwire.OpHello, Agent: "old", Capacity: 5})
	time.Sleep(200 * time.Millisecond)
	e.exec(`UPDATE rooms SET continuous_recording = false WHERE id = $1`, e.room)
	e.exec(`INSERT INTO room_recordings (workspace_id, room_id, status, started_at) VALUES ($1, $2, 'recording', now())`, e.ws, e.room)
	e.join(e.alice)
	e.s.Sweep(e.ctx)
	if n := e.count(`SELECT count(*) FROM crr_room_leases WHERE agent_id IS NOT NULL AND room_id = $1`, e.room); n != 0 {
		t.Fatal("a meeting went to a recorder without no_audio")
	}
	if n := e.s.incapableRooms(); n != 1 {
		t.Fatalf("meetings without a capable recorder: %d", n)
	}
	// Mode A stays with the older recorder.
	e.exec(`UPDATE rooms SET continuous_recording = true WHERE id = $1`, e.room)
	e.s.Sweep(e.ctx)
	if as := old.expect(recorderwire.OpAssign); as.NoAudio {
		t.Fatalf("mode A to the older recorder: %+v", as)
	}
	if n := e.s.incapableRooms(); n != 0 {
		t.Fatalf("meetings without a capable recorder after mode A: %d", n)
	}
	// Back to a meeting: a new generation, then a recorder with no_audio takes it.
	e.exec(`UPDATE rooms SET continuous_recording = false WHERE id = $1`, e.room)
	e.s.Sweep(e.ctx)
	old.expect(recorderwire.OpRevoke)
	nw := dialAgent(t, srv, recorderwire.Event{Op: recorderwire.OpHello, Agent: "new", Capacity: 5,
		Capabilities: []string{recorderwire.CapNoAudio}})
	time.Sleep(200 * time.Millisecond)
	e.s.Sweep(e.ctx)
	if as := nw.expect(recorderwire.OpAssign); !as.NoAudio || !as.Speech {
		t.Fatalf("a meeting to the recorder with no_audio: %+v", as)
	}
}

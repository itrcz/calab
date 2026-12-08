package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/calaba/calaba/server/internal/recorderwire"
)

// A room's speech window runs while the recorder is in it with speech on; every take sends what
// it heard so far and goes on from there; a closed window is sent once more with the spans that
// came after it closed (the readers' last phrases) and is done.
func TestSpeechBuf(t *testing.T) {
	b := newSpeechBuf()
	k := speechKey{rid: "r", gen: 3}
	t0 := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	b.open(k, "ws_a_room_r", t0)
	b.add(k, "ws_a_room_r", t0, recorderwire.Span{Identity: "u:s", Kind: "user", StartedAt: t0.Format(time.RFC3339Nano), DurationMs: 900})
	got := b.take(t0.Add(5 * time.Second))
	if len(got) != 1 || got[0].Body.Room != "r" || got[0].Body.Generation != 3 || len(got[0].Body.Spans) != 1 ||
		got[0].Body.Window.From != t0.Format(time.RFC3339Nano) || got[0].Body.Window.To != t0.Add(5*time.Second).Format(time.RFC3339Nano) {
		t.Fatalf("first batch: %+v", got)
	}
	// An empty window is sent too: the API learns the recorder heard it.
	if got := b.take(t0.Add(10 * time.Second)); len(got) != 1 || len(got[0].Body.Spans) != 0 ||
		got[0].Body.Window.From != t0.Add(5*time.Second).Format(time.RFC3339Nano) {
		t.Fatalf("empty batch: %+v", got)
	}
	b.close(k, t0.Add(12*time.Second))
	b.add(k, "ws_a_room_r", t0.Add(11*time.Second), recorderwire.Span{Identity: "u:s", Kind: "user", StartedAt: t0.Add(11 * time.Second).Format(time.RFC3339Nano), DurationMs: 1500})
	got = b.take(t0.Add(15 * time.Second))
	if len(got) != 1 || len(got[0].Body.Spans) != 1 || got[0].Body.Window.To != t0.Add(12*time.Second).Format(time.RFC3339Nano) {
		t.Fatalf("closing batch: %+v", got)
	}
	if got := b.take(t0.Add(20 * time.Second)); len(got) != 0 {
		t.Fatalf("a closed window sent again: %+v", got)
	}
}

// no_audio (a meeting outside mode A): the closed phrases become spans only, nothing goes to the
// phrase writer; with audio (mode A and a recording) both.
func TestEmitNoAudio(t *testing.T) {
	sp, _ := newSpool(t.TempDir(), 1<<20)
	m := newManager(config{apiURL: "http://127.0.0.1:1", agentToken: "t", agentID: "rec-1", maxRooms: 10}, sp, newMetrics())
	r := &room{name: "ws_a_room_b", rid: "b", m: m, tracks: map[string]*trackRec{}, speakers: map[string]speaker{}, allow: map[string]bool{},
		speech: true, noAudio: true}
	r.gen.Store(2)
	ph := []phrase{
		{StartedAt: time.Now(), Frames: [][]byte{{0xfc, 1}}, Samples: 48000},
		{StartedAt: time.Now(), Frames: [][]byte{{0xfc, 1}}, Samples: 960, Short: true},
	}
	meta := phraseMeta{Room: r.name, RoomID: "b", Identity: userA + ":" + sessA, Kind: "user", TrackSID: "TR_1"}
	r.emit(ph, meta)
	if len(m.phrases) != 0 {
		t.Fatal("a phrase of a no_audio room went to the writer")
	}
	got := m.speech.take(time.Now())
	if len(got) != 1 || len(got[0].Body.Spans) != 1 || got[0].Body.Spans[0].DurationMs != 1000 || got[0].Body.Generation != 2 ||
		got[0].Body.Spans[0].Kind != recorderwire.KindUser || got[0].Body.Spans[0].Track != "TR_1" {
		t.Fatalf("spans: %+v", got)
	}
	// The room begins giving audio (an assign of a newer generation while the recorder is in
	// it): in one step with the generation, and what was said before stays a span only.
	r.update(3, nil, false, true, false)
	r.emit(ph, meta)
	if got := m.speech.take(time.Now()); len(m.phrases) != 0 || len(got) != 1 || got[0].Body.Generation != 3 {
		t.Fatalf("a meeting's phrase sent once the room gives audio: phrases %d, spans %+v", len(m.phrases), got)
	}
	ph[0].StartedAt, ph[1].StartedAt = time.Now(), time.Now()
	r.emit(ph, meta)
	if len(m.phrases) != 1 || len(m.speech.take(time.Now())) != 1 {
		t.Fatalf("mode A with a recording: phrases %d", len(m.phrases))
	}
	r.setPeople(nil, false, false, false)
	r.emit(ph, meta)
	if len(m.phrases) != 2 || len(m.speech.take(time.Now())) != 0 {
		t.Fatal("mode A without a recording: spans kept")
	}
}

type fakeSpeechAPI struct {
	mu     sync.Mutex
	status int
	got    []recorderwire.SpeechBatch
}

func (f *fakeSpeechAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Method != http.MethodPost || !strings.HasPrefix(r.URL.Path, recorderwire.SpeechPath) || r.Header.Get("Authorization") != "Bearer t" {
		http.NotFound(w, r)
		return
	}
	var b recorderwire.SpeechBatch
	raw, _ := io.ReadAll(r.Body)
	if json.Unmarshal(raw, &b) != nil {
		http.Error(w, "bad", http.StatusBadRequest)
		return
	}
	f.got = append(f.got, b)
	w.WriteHeader(f.status)
}

func (f *fakeSpeechAPI) set(status int) {
	f.mu.Lock()
	f.status = status
	f.mu.Unlock()
}

// A batch the API cannot take now waits in the spool (beside the phrases, never mistaken for
// one) and is sent again; 409 makes the recorder leave the room.
func TestDeliverSpeech(t *testing.T) {
	api := &fakeSpeechAPI{status: http.StatusCreated}
	srv := httptest.NewServer(api)
	defer srv.Close()
	sp, _ := newSpool(t.TempDir(), 1<<20)
	m := newManager(config{apiURL: srv.URL, agentToken: "t", agentID: "rec-1", maxRooms: 10}, sp, newMetrics())
	now := time.Now().UTC()
	batch := speechBatch{ID: "0193b0b0-0000-7000-8000-000000000001", Room: "ws_a_room_b", Body: recorderwire.SpeechBatch{Room: "b", Generation: 4,
		Window: recorderwire.Window{From: now.Format(time.RFC3339Nano), To: now.Add(5 * time.Second).Format(time.RFC3339Nano)}}}
	m.deliverSpeech(t.Context(), batch)
	if len(api.got) != 1 || api.got[0].Generation != 4 || len(sp.waitingSpeech(10)) != 0 {
		t.Fatalf("direct: %+v", api.got)
	}
	api.set(http.StatusServiceUnavailable)
	m.deliverSpeech(t.Context(), batch)
	if len(sp.waitingSpeech(10)) != 1 || len(sp.waiting(10)) != 0 || sp.Size() == 0 {
		t.Fatalf("spooled: %v; as phrases: %v", sp.waitingSpeech(10), sp.waiting(10))
	}
	if !m.resendSpeech(t.Context()) || len(sp.waitingSpeech(10)) != 1 {
		t.Fatal("the API still away: the spool stays")
	}
	api.set(http.StatusOK)
	if m.resendSpeech(t.Context()) || len(sp.waitingSpeech(10)) != 0 || sp.Size() != 0 {
		t.Fatalf("resend: %v, %d bytes", sp.waitingSpeech(10), sp.Size())
	}
	r := &room{name: "ws_a_room_b", rid: "b", m: m, tracks: map[string]*trackRec{}, speakers: map[string]speaker{}}
	r.gen.Store(4)
	m.rooms[r.name] = r
	api.set(http.StatusConflict)
	m.deliverSpeech(t.Context(), batch)
	if m.roomCount() != 0 {
		t.Fatal("a stale room kept")
	}
}

// A window that grew while the sender stalled goes as batches the API takes: windows ≤ 2 min
// (the API: 10 min) covering the window exactly, spans ≤ MaxSpeechSpans each, each span in the
// window it starts in, none lost.
func TestChunkSpeech(t *testing.T) {
	t0 := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	to := t0.Add(11*time.Minute + 30*time.Second)
	var spans []timedSpan
	for i := range 2500 {
		at := t0.Add(time.Duration(i) * 250 * time.Millisecond) // 0 … 10:25
		if i < 1200 {
			at = t0.Add(time.Duration(i) * 50 * time.Millisecond) // 0 … 1:00, 1200 of them in the first window
		}
		spans = append(spans, timedSpan{at: at, Span: recorderwire.Span{Identity: "u:s", StartedAt: at.Format(time.RFC3339Nano)}})
	}
	spans = append(spans, timedSpan{at: t0.Add(-time.Second), Span: recorderwire.Span{Identity: "early"}})
	got := chunkSpeech(t0, to, spans)
	var covered time.Duration
	n := 0
	for _, c := range got {
		if c.to.Before(c.from) || c.to.Sub(c.from) > speechChunk || len(c.spans) > recorderwire.MaxSpeechSpans || c.spans == nil {
			t.Fatalf("batch %v … %v with %d spans", c.from, c.to, len(c.spans))
		}
		covered += c.to.Sub(c.from)
		for _, sp := range c.spans {
			at, _ := time.Parse(time.RFC3339Nano, sp.StartedAt)
			if sp.Identity != "early" && (at.Before(c.from.Add(-speechChunk)) || at.After(c.to)) {
				t.Fatalf("a span at %v in the window %v … %v", at, c.from, c.to)
			}
		}
		n += len(c.spans)
	}
	if covered != to.Sub(t0) || n != len(spans) || len(got) != 7 {
		t.Fatalf("%d batches cover %v of %v, %d of %d spans", len(got), covered, to.Sub(t0), n, len(spans))
	}
	if one := chunkSpeech(t0, t0.Add(5*time.Second), nil); len(one) != 1 || one[0].spans == nil {
		t.Fatalf("a usual window: %+v", one)
	}
}

// A hung API: one batch of a tick waits on it, the rest of the tick goes to the spool without a
// request (the next window does not grow by one timeout per room).
func TestSendSpeechAway(t *testing.T) {
	api := &fakeSpeechAPI{status: http.StatusServiceUnavailable}
	srv := httptest.NewServer(api)
	defer srv.Close()
	sp, _ := newSpool(t.TempDir(), 1<<20)
	m := newManager(config{apiURL: srv.URL, agentToken: "t", agentID: "rec-1", maxRooms: 10}, sp, newMetrics())
	now := time.Now()
	for _, rid := range []string{"a", "b", "c"} {
		m.speech.open(speechKey{rid: rid, gen: 1}, "ws_w_room_"+rid, now.Add(-5*time.Second))
	}
	m.sendSpeech(t.Context(), now)
	if len(api.got) != 1 || len(sp.waitingSpeech(10)) != 3 {
		t.Fatalf("requests %d, spooled %d", len(api.got), len(sp.waitingSpeech(10)))
	}
	api.set(http.StatusCreated)
	m.sendSpeech(t.Context(), now.Add(5*time.Second))
	if len(api.got) != 4 {
		t.Fatalf("the API back: requests %d", len(api.got))
	}
}

// The phrases' resend does not wait behind speech batches the API holds up (nor sends them).
func TestResendPhrasesBesideSpeech(t *testing.T) {
	phrases := &fakeAPI{status: http.StatusCreated}
	speech := &fakeSpeechAPI{status: http.StatusServiceUnavailable}
	mux := http.NewServeMux()
	mux.Handle(recorderwire.PhrasesPath, phrases)
	mux.Handle(recorderwire.SpeechPath, speech)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	sp, _ := newSpool(t.TempDir(), 1<<20)
	m := newManager(config{apiURL: srv.URL, agentToken: "t", agentID: "rec-1", maxRooms: 10}, sp, newMetrics())
	now := time.Now().UTC()
	m.spoolSpeech(speechBatch{ID: "0193b0b0-0000-7000-8000-000000000001", Room: "ws_a_room_b", Body: recorderwire.SpeechBatch{Room: "b", Generation: 1,
		Window: recorderwire.Window{From: now.Format(time.RFC3339Nano), To: now.Format(time.RFC3339Nano)}}})
	m.draining.Store(true)
	m.deliver(job{phrase{StartedAt: now, Frames: [][]byte{{0xfc, 1, 2, 3}}, Samples: 960, Reason: closeGap},
		phraseMeta{Room: "ws_a_room_b", RoomID: "b", Identity: userA + ":" + sessA, Kind: "user", TrackSID: "TR_1", Generation: 1}})
	m.draining.Store(false)
	if m.resendOnce(t.Context()) || len(phrases.got) != 1 || len(speech.got) != 0 || len(sp.waitingSpeech(10)) != 1 {
		t.Fatalf("phrases sent %d, speech tried %d", len(phrases.got), len(speech.got))
	}
	if !m.resendSpeech(t.Context()) || len(speech.got) != 1 {
		t.Fatal("the speech resend")
	}
}

// A phrase cut while the room took no audio has none to send: never a phrase, even once the
// room is in mode A.
func TestEmitBare(t *testing.T) {
	sp, _ := newSpool(t.TempDir(), 1<<20)
	m := newManager(config{apiURL: "http://127.0.0.1:1", agentToken: "t", agentID: "rec-1", maxRooms: 10}, sp, newMetrics())
	r := &room{name: "ws_a_room_b", rid: "b", m: m, tracks: map[string]*trackRec{}, speakers: map[string]speaker{}, allow: map[string]bool{}}
	r.gen.Store(1)
	r.emit([]phrase{{StartedAt: time.Now(), Samples: 48000, Bare: true}, {StartedAt: time.Now(), Frames: [][]byte{{0xfc, 1}}, Samples: 960}},
		phraseMeta{Room: r.name, RoomID: "b", Identity: userA + ":" + sessA, Kind: "user"})
	if len(m.phrases) != 1 {
		t.Fatalf("phrases to the writer: %d", len(m.phrases))
	}
}

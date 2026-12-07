package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/calaba/calaba/server/internal/recorderwire"
)

func TestConfigAPIMode(t *testing.T) {
	c, err := loadConfig(envOf(map[string]string{"LIVEKIT_URL": "ws://lk:7880", "API_URL": "http://api:8080/",
		"RECORDER_AGENT_TOKEN": "t", "RECORDER_AGENT_ID": "rec-1"}))
	if err != nil || c.apiURL != "http://api:8080" || len(c.workspaces) != 0 {
		t.Fatalf("API mode needs no LiveKit key or room lists: %+v %v", c, err)
	}
	for name, e := range map[string]map[string]string{
		"no token":     {"LIVEKIT_URL": "ws://lk", "API_URL": "http://api"},
		"not http":     {"LIVEKIT_URL": "ws://lk", "API_URL": "api:8080", "RECORDER_AGENT_TOKEN": "t"},
		"bad agent id": {"LIVEKIT_URL": "ws://lk", "API_URL": "http://api", "RECORDER_AGENT_TOKEN": "t", "RECORDER_AGENT_ID": "rec 1"},
	} {
		if _, err := loadConfig(envOf(e)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if wsURL("https://x/y") != "wss://x/y" || wsURL("http://x") != "ws://x" {
		t.Error("wsURL")
	}
}

// fakeAPI answers phrase uploads with the status set for the next ones.
type fakeAPI struct {
	mu     sync.Mutex
	status int
	got    []http.Header
}

func (f *fakeAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Method != http.MethodPut || !strings.HasPrefix(r.URL.Path, recorderwire.PhrasesPath) || r.Header.Get("Authorization") != "Bearer t" {
		http.NotFound(w, r)
		return
	}
	b, _ := io.ReadAll(r.Body)
	if !strings.HasPrefix(string(b), "OggS") {
		http.Error(w, "not ogg", http.StatusBadRequest)
		return
	}
	f.got = append(f.got, r.Header.Clone())
	w.WriteHeader(f.status)
}

func (f *fakeAPI) set(status int) {
	f.mu.Lock()
	f.status = status
	f.mu.Unlock()
}

// The API mode's delivery (ADR-0181 §3.6): a phrase goes to the API with its lease generation;
// what the API cannot take now (503, no answer) waits in the spool and is sent again; 409 makes
// the recorder leave the room; a spooled phrase the API refuses for good is dropped.
func TestDeliverAndResend(t *testing.T) {
	api := &fakeAPI{status: http.StatusCreated}
	srv := httptest.NewServer(api)
	defer srv.Close()
	sp, err := newSpool(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config{apiURL: srv.URL, agentToken: "t", agentID: "rec-1", maxRooms: 10}
	m := newManager(cfg, sp, newMetrics())
	ph := phrase{StartedAt: time.Now().Add(-3 * time.Second), Frames: [][]byte{{0xfc, 1, 2, 3}, {0xfc, 4, 5, 6}}, Samples: 1920, Reason: closeGap}
	meta := phraseMeta{Room: "ws_a_room_b", RoomID: "22222222-2222-4222-8222-222222222222", Identity: userA + ":" + sessA, Kind: "user",
		TrackSID: "TR_1", Generation: 7}

	m.deliver(job{ph, meta})
	if len(api.got) != 1 || api.got[0].Get(recorderwire.HeaderGeneration) != "7" || api.got[0].Get(recorderwire.HeaderKind) != "user" ||
		api.got[0].Get(recorderwire.HeaderDuration) != "40" || len(sp.waiting(10)) != 0 {
		t.Fatalf("direct upload: %v, spool %v", api.got, sp.waiting(10))
	}

	api.set(http.StatusServiceUnavailable)
	m.deliver(job{ph, meta})
	m.deliver(job{ph, meta})
	if n := len(sp.waiting(10)); n != 2 || sp.Size() == 0 {
		t.Fatalf("spooled: %d, %d bytes", n, sp.Size())
	}
	if !m.resendOnce(t.Context()) || len(sp.waiting(10)) != 2 {
		t.Fatal("the API still away: the spool stays")
	}
	api.set(http.StatusOK) // already stored on an earlier try
	if m.resendOnce(t.Context()) || len(sp.waiting(10)) != 0 || sp.Size() != 0 {
		t.Fatalf("resend: %v, %d bytes", sp.waiting(10), sp.Size())
	}

	// 409: the room's generation is stale — the recorder leaves the room.
	r := &room{name: meta.Room, rid: meta.RoomID, m: m, tracks: map[string]*trackRec{}, speakers: map[string]speaker{}}
	r.gen.Store(7)
	m.rooms[r.name] = r
	api.set(http.StatusConflict)
	m.deliver(job{ph, meta})
	if m.roomCount() != 0 {
		t.Fatal("a stale room kept")
	}
	// A refusal for good drops the phrase from the spool too.
	api.set(http.StatusServiceUnavailable)
	m.deliver(job{ph, meta})
	api.set(http.StatusUnprocessableEntity)
	if m.resendOnce(t.Context()) || len(sp.waiting(10)) != 0 {
		t.Fatal("a refused phrase stays in the spool")
	}
	// Shutting down: straight to the spool.
	api.set(http.StatusCreated)
	m.draining.Store(true)
	before := len(api.got)
	m.deliver(job{ph, meta})
	if len(api.got) != before || len(sp.waiting(10)) != 1 {
		t.Fatal("a phrase uploaded while draining")
	}
}

// Commands of the API: revoke leaves a room of that generation (not a newer one), identities
// replace who is recorded, assign of a room it records takes the newer generation.
func TestCommands(t *testing.T) {
	sp, _ := newSpool(t.TempDir(), 1<<20)
	m := newManager(config{apiURL: "http://127.0.0.1:1", agentToken: "t", agentID: "rec-1", maxRooms: 10}, sp, newMetrics())
	r := &room{name: "ws_a_room_b", rid: "b", m: m, tracks: map[string]*trackRec{}, speakers: map[string]speaker{}, allow: map[string]bool{}}
	r.gen.Store(5)
	m.rooms[r.name] = r
	if ls := m.leases(); len(ls) != 1 || ls[0].Room != "b" || ls[0].Generation != 5 {
		t.Fatalf("leases %+v", ls)
	}
	m.command(recorderwire.Command{Op: recorderwire.OpIdentities, Room: "b", Generation: 5, Identities: []string{userA + ":" + sessA}, SIP: true})
	if k, ok := r.person(userA+":"+sessA, 0, nil); !ok || k != "user" {
		t.Fatal("identities not applied")
	}
	if _, ok := r.person(userA+":"+roomA, 0, nil); ok {
		t.Fatal("an unlisted identity recorded")
	}
	if _, ok := r.person(userA+":"+sessA, 0, map[string]string{attrBot: "1"}); ok {
		t.Fatal("a bot recorded though listed")
	}
	m.command(recorderwire.Command{Op: recorderwire.OpAssign, Room: "b", Generation: 6, Identities: []string{"x"}})
	if r.gen.Load() != 6 {
		t.Fatal("the newer generation not taken")
	}
	m.command(recorderwire.Command{Op: recorderwire.OpRevoke, Room: "b", Generation: 5})
	if m.roomCount() != 1 {
		t.Fatal("an older generation's revoke left the room")
	}
	m.command(recorderwire.Command{Op: recorderwire.OpRevoke, Room: "b", Generation: 6})
	if m.roomCount() != 0 {
		t.Fatal("revoke ignored")
	}
}

package conversations

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/recorderwire"
	"github.com/calaba/calaba/server/internal/voice"
)

// What a room's agent was last told is one memory for all replicas (the sweeper's lock moves
// between them): a replica that hears another replica's command does not compare with its own
// older send, so a list that changes back to it is sent again; an unchanged list is not resent
// until resendIdentities passes, and a revoke forgets it.
func TestSentIdentitiesAcrossReplicas(t *testing.T) {
	a := New(Config{}, nil, nil, nil, nil, voice.Store{})
	b := New(Config{}, nil, nil, nil, nil, voice.Store{})
	room := uuid.New()
	both, one := identitySet{list: []string{"u1:s1", "u2:s2"}}, identitySet{list: []string{"u1:s1"}, sip: true}
	cmd := func(op string, ids identitySet) recorderwire.Command {
		return recorderwire.Command{Op: op, Agent: "r1", Room: room.String(), Generation: 1, Identities: ids.list, SIP: ids.sip}
	}
	hear := func(c recorderwire.Command) { a.noteCommand(c); b.noteCommand(c) }
	if !a.markSent(room, both.key()) {
		t.Fatal("the first list was not sent")
	}
	hear(cmd(recorderwire.OpAssign, both))
	if a.markSent(room, both.key()) || b.markSent(room, both.key()) {
		t.Fatal("an unchanged list was sent again")
	}
	if !b.markSent(room, one.key()) { // u2 left: the other replica sweeps
		t.Fatal("a changed list was not sent")
	}
	hear(cmd(recorderwire.OpIdentities, one))
	if !a.markSent(room, both.key()) { // u2 is back: the first replica sweeps
		t.Fatal("a list changed back was not sent: the replica compared with its own older send")
	}
	hear(cmd(recorderwire.OpIdentities, both))
	a.mu.Lock()
	a.sent[room] = sentIDs{key: both.key(), at: time.Now().Add(-resendIdentities)}
	a.mu.Unlock()
	if !a.markSent(room, both.key()) {
		t.Fatal("an old send was not repeated")
	}
	hear(cmd(recorderwire.OpRevoke, identitySet{}))
	if !b.markSent(room, both.key()) {
		t.Fatal("a revoked room kept its list")
	}
}

// The suspect guard (ADR-0181 §5.1 (a)): Ukrainian letters or almost no Cyrillic among enough
// letters; English terms inside Russian speech and short Latin answers are fine.
func TestSuspect(t *testing.T) {
	for _, c := range []struct {
		text string
		want bool
	}{
		{"Давайте обсудим релиз на следующей неделе", false},
		{"Надо спросить у Claude через OpenAI API", false},
		{"OK", false},
		{"API", false},
		{"", false},
		{"Ну це вже інша справа", true},
		{"Їжак", true},
		{"so we need to discuss the release next week", true},
		{"Thank you very much for watching", true},
		{"ну да, ok, cool, nice, great, sure, yes", true},
		{"12345 678", false},
	} {
		if got := Suspect(c.text); got != c.want {
			t.Errorf("Suspect(%q) = %v, want %v", c.text, got, c.want)
		}
	}
	if s := cyrillicShare("abc где"); s != 0.5 {
		t.Errorf("cyrillicShare = %v", s)
	}
}

func TestNoise(t *testing.T) {
	s := time.Second
	for _, c := range []struct {
		text    string
		dur     time.Duration
		suspect bool
		want    bool
	}{
		{"Yeah.", 2 * s, false, true},
		{"Yeah.", 18 * s, false, true},
		{"Okay.", 1 * s, false, true},
		{"Great.", 2 * s, false, true},
		{"Hello?", 2 * s, false, true},
		{"Mm-hmm.", 1 * s, false, true},
		{"Thank you.", 5 * s, false, true},
		{"Ha ha ha ha ha.", 2 * s, false, true},
		{"Oh yeah.", 15 * s, false, true},
		{"sedm", 1 * s, false, true},
		{"pět", 1 * s, false, true},
		{"šest", 2 * s, false, true},
		{"to", 1 * s, false, true},
		{"Ya los", 2 * s, false, true},
		{"Que so.", 2 * s, false, true},
		{"Давай поміря", 2 * s, true, true},
		{"Глядіт такого", 2 * s, true, true},
		{"Давай поміря", 5 * s, true, false},
		{"Да.", 1 * s, false, false},
		{"Ага", 1 * s, false, false},
		{"Привет", 2 * s, false, false},
		{"задеплоил в k8s через API", 4 * s, false, false},
		{"задеплоил в k8s", 2 * s, false, false},
		{"123", 1 * s, false, false},
		{"", 1 * s, false, false},
		{"so we need to discuss the release next week", 10 * s, true, false},
		{"Thank you very much for watching", 10 * s, false, false},
	} {
		if got := Noise(c.text, c.dur, c.suspect); got != c.want {
			t.Errorf("Noise(%q, %v, %v) = %v, want %v", c.text, c.dur, c.suspect, got, c.want)
		}
	}
}

func TestAuthorKey(t *testing.T) {
	u1, u2 := uuid.New(), uuid.New()
	key := func(u *uuid.UUID, kind, track string) string {
		return authorKey(sqlc.CrrPhrase{AuthorUserID: u, AuthorKind: kind, TrackSid: track})
	}
	if key(&u1, "user", "TR_a") != key(&u1, "guest", "TR_b") {
		t.Error("one user on two tracks must be one author")
	}
	if key(&u1, "user", "TR_a") == key(&u2, "user", "TR_a") {
		t.Error("two users must be two authors")
	}
	if key(nil, "sip", "TR_a") == key(nil, "sip", "TR_b") {
		t.Error("two phone lines must be two authors")
	}
	if key(nil, "user", "TR_a") == key(nil, "user", "TR_b") {
		t.Error("two deleted accounts must be two authors")
	}
}

func TestASRBackoff(t *testing.T) {
	want := []time.Duration{10 * time.Second, 20 * time.Second, 40 * time.Second, 80 * time.Second, 160 * time.Second,
		320 * time.Second, 10 * time.Minute, 10 * time.Minute}
	for i, w := range want {
		if got := asrBackoff(int16(i + 1)); got != w {
			t.Errorf("attempt %d: %v, want %v", i+1, got, w)
		}
	}
}

// AIMD (ADR-0181 §5.2): starts at the ceiling, halves on overload (never below 1), +1 on success
// up to the ceiling.
func TestAIMD(t *testing.T) {
	a := newAIMD(4, metricASRLimit)
	if a.free() != 4 {
		t.Fatalf("start: %d", a.free())
	}
	a.take(3)
	if a.free() != 1 {
		t.Fatalf("three in flight: %d", a.free())
	}
	a.done(false, true) // overload: 4 → 2, two in flight
	if a.free() != 0 {
		t.Fatalf("after overload: %d", a.free())
	}
	a.done(false, true) // 2 → 1
	a.done(false, true) // 1 stays 1
	if a.limit != 1 || a.free() != 1 {
		t.Fatalf("floor: limit %v free %d", a.limit, a.free())
	}
	a.take(1)
	a.done(true, false)
	a.take(1)
	a.done(true, false)
	a.take(1)
	a.done(true, false)
	a.take(1)
	a.done(true, false)
	if a.limit != 4 {
		t.Fatalf("growth capped at the ceiling: %v", a.limit)
	}
}

func TestPickAgent(t *testing.T) {
	modeA := wanted{audio: true}
	agents := []sqlc.CrrLiveAgentsRow{{AgentID: "a", Capacity: 2, Leased: 2}, {AgentID: "b", Capacity: 0, Leased: 5}, {AgentID: "c", Capacity: 10, Leased: 3}}
	if i := pickAgent(agents, modeA); agents[i].AgentID != "c" {
		t.Fatalf("picked %s", agents[i].AgentID)
	}
	if i := pickAgent(agents[:1], modeA); i != -1 {
		t.Fatal("a full agent was picked")
	}
	if i := pickAgent(agents[1:2], modeA); i != 0 {
		t.Fatal("an unbounded agent was not picked")
	}
	// A meeting room goes only to a recorder that understands no_audio; a mode A room with a
	// recording prefers one, and takes an older one when it is the only one.
	if i := pickAgent(agents, wanted{speech: true}); i != -1 {
		t.Fatal("a meeting room went to a recorder without no_audio")
	}
	mixed := []sqlc.CrrLiveAgentsRow{{AgentID: "old", Leased: 0}, {AgentID: "new", Leased: 4, NoAudio: true}}
	if i := pickAgent(mixed, wanted{speech: true}); i != 1 {
		t.Fatalf("meeting: picked %d", i)
	}
	if i := pickAgent(mixed, wanted{audio: true, speech: true}); i != 1 {
		t.Fatalf("mode A with a recording: picked %d", i)
	}
	if i := pickAgent(mixed, modeA); i != 0 {
		t.Fatalf("mode A: picked %d", i)
	}
	if i := pickAgent(mixed[:1], wanted{audio: true, speech: true}); i != 0 {
		t.Fatal("mode A with a recording was left without the only recorder")
	}
}

func TestTranscript(t *testing.T) {
	msk := time.FixedZone("MSK", 3*3600)
	at := time.Date(2026, 12, 4, 9, 5, 30, 0, time.UTC)
	got := Transcript([]line{{at: at, name: "Анна", text: "Привет"}, {at: at.Add(90 * time.Second), name: phoneLabel, text: "Алло"}}, msk)
	if want := "[12:05] Анна: Привет\n[12:07] Абонент по телефону: Алло"; got != want {
		t.Fatalf("got %q", got)
	}
}

func TestPhraseKey(t *testing.T) {
	ws, conv, ph := uuid.New(), uuid.New(), uuid.New()
	k := PhraseKey(ws, conv, ph, time.Date(2026, 1, 31, 23, 0, 0, 0, time.FixedZone("x", -3*3600)))
	if k != "crr/"+ws.String()+"/2026-02/"+conv.String()+"/"+ph.String()+".ogg" {
		t.Fatalf("key %s", k)
	}
}

func phraseRequest(t *testing.T, id string, mut func(h http.Header)) *http.Request {
	t.Helper()
	r := httptest.NewRequestWithContext(t.Context(), http.MethodPut, recorderwire.PhrasesPath+id, bytes.NewReader([]byte("OggS....")))
	r.SetPathValue("id", id)
	h := r.Header
	h.Set(recorderwire.HeaderGeneration, "3")
	h.Set(recorderwire.HeaderRoom, uuid.NewString())
	h.Set(recorderwire.HeaderIdentity, uuid.NewString()+":"+uuid.NewString())
	h.Set(recorderwire.HeaderKind, "user")
	h.Set(recorderwire.HeaderTrack, "TR_x")
	h.Set(recorderwire.HeaderStartedAt, time.Now().UTC().Format(time.RFC3339Nano))
	h.Set(recorderwire.HeaderDuration, "2500")
	if mut != nil {
		mut(h)
	}
	return r
}

func TestParsePhrase(t *testing.T) {
	v7 := uuid.Must(uuid.NewV7()).String()
	p, _, err := parsePhrase(phraseRequest(t, v7, nil))
	if err != nil || p.Generation != 3 || p.Duration != 2500*time.Millisecond || p.Kind != "user" || string(p.Audio) != "OggS...." {
		t.Fatalf("parse: %+v %v", p, err)
	}
	for name, c := range map[string]struct {
		id  string
		mut func(http.Header)
	}{
		"v4 id":         {uuid.NewString(), nil},
		"no generation": {v7, func(h http.Header) { h.Del(recorderwire.HeaderGeneration) }},
		"zero duration": {v7, func(h http.Header) { h.Set(recorderwire.HeaderDuration, "0") }},
		"hour long":     {v7, func(h http.Header) { h.Set(recorderwire.HeaderDuration, "3600000") }},
		"bad kind":      {v7, func(h http.Header) { h.Set(recorderwire.HeaderKind, "bot") }},
		"bad start":     {v7, func(h http.Header) { h.Set(recorderwire.HeaderStartedAt, "yesterday") }},
	} {
		if _, st, err := parsePhrase(phraseRequest(t, c.id, c.mut)); err == nil || st != http.StatusBadRequest {
			t.Errorf("%s: %d %v", name, st, err)
		}
	}
	r := phraseRequest(t, v7, nil)
	r.Body = io.NopCloser(strings.NewReader("RIFF...."))
	if _, st, err := parsePhrase(r); err == nil || st != http.StatusBadRequest {
		t.Errorf("not Ogg: %d %v", st, err)
	}
}

// The transcription client against a fake Grom: the request is OpenAI-compatible multipart
// (model, language=ru, the prompt only on the second ask, the file), errors are classified for
// the retries and the AIMD.
func TestASRClient(t *testing.T) {
	var status int
	var got map[string]string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/audio/transcriptions" || r.Header.Get("Authorization") != "Bearer k" {
			http.Error(w, "bad", http.StatusNotFound)
			return
		}
		if err := r.ParseMultipartForm(1 << 20); err != nil { //nolint:gosec // G120: a test server
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		got = map[string]string{}
		for k, v := range r.MultipartForm.Value {
			got[k] = v[0]
		}
		f, _, err := r.FormFile("file")
		if err == nil {
			b, _ := io.ReadAll(f)
			got["file"] = string(b)
		}
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"text": "  привет  "})
	}))
	defer srv.Close()
	c := newASRClient(srv.URL+"/", "", "k")
	text, err := c.transcribe(context.Background(), []byte("OggSdata"), "")
	if err != nil || text != "привет" || got["model"] != "parakeet-tdt-0.6b-v3" || got["language"] != "ru" || got["file"] != "OggSdata" {
		t.Fatalf("ok: %q %v %v", text, err, got)
	}
	if _, has := got["prompt"]; has {
		t.Fatal("a prompt on the first ask")
	}
	if _, err := c.transcribe(context.Background(), nil, suspectPrompt); err != nil || got["prompt"] != suspectPrompt {
		t.Fatalf("second ask: %v %v", err, got)
	}
	for _, c2 := range []struct {
		status              int
		permanent, overload bool
	}{
		{http.StatusBadRequest, true, false},
		{http.StatusTooManyRequests, false, true},
		{http.StatusServiceUnavailable, false, true},
		{http.StatusInternalServerError, false, false},
		{http.StatusRequestTimeout, false, false},
	} {
		status = c2.status
		_, err := c.transcribe(context.Background(), []byte("x"), "")
		ae, ok := err.(*asrError)
		if !ok || ae.permanent() != c2.permanent || ae.overload() != c2.overload {
			t.Errorf("%d: %v", c2.status, err)
		}
	}
	srv.Close()
	_, err = c.transcribe(context.Background(), []byte("x"), "")
	if ae, ok := err.(*asrError); !ok || ae.Status != 0 || ae.permanent() || ae.code() != "network" {
		t.Errorf("no server: %v", err)
	}
}

func TestValidAgentID(t *testing.T) {
	for id, ok := range map[string]bool{"rec-1": true, "host.local": true, "": false, "a b": false, "rec:1": false,
		strings.Repeat("a", 65): false} {
		if validAgentID(id) != ok {
			t.Errorf("%q", id)
		}
	}
}

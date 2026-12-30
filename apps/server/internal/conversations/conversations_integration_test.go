//go:build integration

package conversations

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/redis/rueidis"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/blob/blobtest"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/dbtest"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/recorderwire"
	"github.com/calaba/calaba/server/internal/redisx"
	"github.com/calaba/calaba/server/internal/voice"
)

func TestMain(m *testing.M) {
	// Own keys in the shared Valkey DB: the voice state and the command channel of this binary.
	redisx.SetKeyPrefix("crrtest-" + uuid.NewString()[:8] + ":")
	os.Exit(dbtest.Run(m))
}

type allowAll struct{}

func (allowAll) AllowsContinuousRecording(context.Context, uuid.UUID) (bool, error) { return true, nil }

// env is a workspace with a continuously recorded room, its people and the service.
type env struct {
	t       *testing.T
	ctx     context.Context
	d       *db.DB
	rc      rueidis.Client
	store   *blobtest.Store
	policy  *crr.Policy
	s       *Service
	ws      uuid.UUID
	room    uuid.UUID
	alice   uuid.UUID // a member
	bob     uuid.UUID // a guest
	bot     uuid.UUID
	reserve atomic.Int64
}

func (e *env) exec(sql string, args ...any) {
	e.t.Helper()
	if _, err := e.d.Pool.Exec(e.ctx, sql, args...); err != nil {
		e.t.Fatalf("%v\n%s", err, sql)
	}
}

func newEnv(t *testing.T, cfg Config) *env {
	t.Helper()
	ctx := context.Background()
	d := dbtest.Connect(t)
	url := os.Getenv("TEST_REDIS_URL")
	if url == "" {
		t.Fatal("TEST_REDIS_URL required")
	}
	rc, err := redisx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(rc.Close)
	e := &env{t: t, ctx: ctx, d: d, rc: rc, store: blobtest.New(), ws: uuid.New(), room: uuid.New(),
		alice: uuid.New(), bob: uuid.New(), bot: uuid.New()}
	// The outbox of point deletions is one for the database, which the tests of the package share, and
	// only the tests with a Qdrant drain it: each test starts with an empty one.
	e.exec(`DELETE FROM crr_vector_deletes`)
	owner := uuid.New()
	tag := uuid.NewString()[:8]
	e.exec(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'Owner')`, owner, "o-"+tag+"@crr.test")
	e.exec(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'Алиса')`, e.alice, "a-"+tag+"@crr.test")
	e.exec(`INSERT INTO users (id, display_name, is_guest) VALUES ($1, 'Гость Боб', true)`, e.bob)
	e.exec(`INSERT INTO users (id, email, display_name, is_bot) VALUES ($1, $2, 'Bot', true)`, e.bot, "b-"+tag+"@crr.test")
	e.exec(`INSERT INTO workspaces (id, slug, name, owner_id, crr_enabled) VALUES ($1, $2, 'W', $3, true)`, e.ws, "crr-"+tag, owner)
	e.exec(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'guest'), ($1, $5, 'member')`,
		e.ws, owner, e.alice, e.bob, e.bot)
	e.exec(`INSERT INTO rooms (id, workspace_id, name, type, continuous_recording) VALUES ($1, $2, 'Голос', 'voice', true)`, e.room, e.ws)
	e.exec(`UPDATE workspace_members SET nickname = 'Алиса К.' WHERE user_id = $1`, e.alice)
	e.policy = crr.NewPolicy(crr.NewGate(true, nil), allowAll{})
	if cfg.Gap == 0 {
		cfg.Gap = 10 * time.Minute
	}
	cfg.AgentToken = "agent-token"
	e.s = New(cfg, d, rc, e.store, e.policy, voice.Store{C: rc})
	e.s.Token = func(room, agent string) (string, error) { return "tok:" + room + ":" + agent, nil }
	e.s.Reserve = func(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, size int64) error {
		e.reserve.Add(size)
		_, err := q.ReserveQuota(ctx, sqlc.ReserveQuotaParams{ID: ws, Size: size, PlanQuota: math.MaxInt64})
		return err
	}
	e.s.NoRoom = func(err error) bool { return db.IsNotFound(err) }
	t.Cleanup(func() { e.clearVoice() })
	return e
}

// join puts a user's device into the room's voice (connected) and returns its identity.
func (e *env) join(user uuid.UUID) string {
	e.t.Helper()
	sid := uuid.New()
	st, _ := json.Marshal(voice.SessionState{UserID: user, SessionID: sid, RoomID: e.room, JoinedAt: time.Now().UnixMilli()})
	id := voice.Identity(user, sid)
	if err := e.rc.Do(e.ctx, e.rc.B().Hset().Key(redisx.Key("voice:ws:"+e.ws.String())).FieldValue().FieldValue(id, string(st)).Build()).Error(); err != nil {
		e.t.Fatal(err)
	}
	if err := e.rc.Do(e.ctx, e.rc.B().Sadd().Key(redisx.Key("voice:workspaces")).Member(e.ws.String()).Build()).Error(); err != nil {
		e.t.Fatal(err)
	}
	return id
}

func (e *env) leave(identity string) {
	_ = e.rc.Do(e.ctx, e.rc.B().Hdel().Key(redisx.Key("voice:ws:"+e.ws.String())).Field(identity).Build()).Error()
}

func (e *env) clearVoice() {
	_ = e.rc.Do(context.Background(), e.rc.B().Del().Key(redisx.Key("voice:ws:"+e.ws.String())).Build()).Error()
	_ = e.rc.Do(context.Background(), e.rc.B().Srem().Key(redisx.Key("voice:workspaces")).Member(e.ws.String()).Build()).Error()
}

// phrase is an uploaded phrase of identity starting at `at` (generation gen).
func (e *env) phrase(identity string, gen int64, at time.Time, dur time.Duration, body string) Phrase {
	return Phrase{ID: uuid.Must(uuid.NewV7()), Room: e.room, Generation: gen, Identity: identity, Kind: "user", Track: "TR_" + identity[:4],
		StartedAt: at.UTC().Truncate(time.Microsecond), Duration: dur, Audio: []byte("OggS" + body)}
}

func (e *env) lease(gen int64, changed time.Time) {
	e.exec(`INSERT INTO crr_room_leases (room_id, agent_id, generation, lease_until, updated_at) VALUES ($1, 'a1', $2, now() + interval '30 seconds', $3)
		ON CONFLICT (room_id) DO UPDATE SET agent_id = 'a1', generation = $2, lease_until = now() + interval '30 seconds', updated_at = $3, off_at = NULL`,
		e.room, gen, changed)
}

func (e *env) conversations() []sqlc.CrrConversation {
	e.t.Helper()
	rows, err := e.d.Pool.Query(e.ctx, `SELECT id FROM crr_conversations WHERE room_id = $1 ORDER BY started_at`, e.room)
	if err != nil {
		e.t.Fatal(err)
	}
	var ids []uuid.UUID
	for rows.Next() {
		var id uuid.UUID
		_ = rows.Scan(&id)
		ids = append(ids, id)
	}
	rows.Close()
	out := make([]sqlc.CrrConversation, len(ids))
	for i, id := range ids {
		out[i] = e.conversation(id)
	}
	return out
}

func (e *env) conversation(id uuid.UUID) sqlc.CrrConversation {
	e.t.Helper()
	var c sqlc.CrrConversation
	err := e.d.Pool.QueryRow(e.ctx, `SELECT id, status, started_at, last_speech_at, speech_ms, participant_ids, has_external,
		coalesce(transcript_text, ''), coalesce(summary, '') FROM crr_conversations WHERE id = $1`, id).
		Scan(&c.ID, &c.Status, &c.StartedAt, &c.LastSpeechAt, &c.SpeechMs, &c.ParticipantIds, &c.HasExternal, &c.TranscriptText, &c.Summary)
	if err != nil {
		e.t.Fatal(err)
	}
	return c
}

func (e *env) count(sql string, args ...any) int {
	e.t.Helper()
	var n int
	if err := e.d.Pool.QueryRow(e.ctx, sql, args...).Scan(&n); err != nil {
		e.t.Fatalf("%v\n%s", err, sql)
	}
	return n
}

// agent is a fake recorder on the agent socket.
type agent struct {
	t    *testing.T
	c    *websocket.Conn
	cmds chan recorderwire.Command
}

func dialAgent(t *testing.T, srv *httptest.Server, hello recorderwire.Event) *agent {
	t.Helper()
	ctx := context.Background()
	c, resp, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+recorderwire.AgentPath,
		&websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer agent-token"}}})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	a := &agent{t: t, c: c, cmds: make(chan recorderwire.Command, 64)}
	t.Cleanup(func() { _ = c.CloseNow() })
	a.send(hello)
	go func() {
		for {
			_, b, err := c.Read(ctx)
			if err != nil {
				close(a.cmds)
				return
			}
			var cmd recorderwire.Command
			_ = json.Unmarshal(b, &cmd)
			a.cmds <- cmd
		}
	}()
	return a
}

func (a *agent) send(ev recorderwire.Event) {
	b, _ := json.Marshal(ev)
	if err := a.c.Write(context.Background(), websocket.MessageText, b); err != nil {
		a.t.Fatal(err)
	}
}

func (a *agent) expect(op string) recorderwire.Command {
	a.t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case c, ok := <-a.cmds:
			if !ok {
				a.t.Fatalf("socket closed waiting for %s", op)
			}
			if c.Op == op {
				return c
			}
		case <-timeout:
			a.t.Fatalf("no %s command", op)
		}
	}
}

func put(t *testing.T, srv *httptest.Server, p Phrase, token string) int {
	t.Helper()
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodPut, srv.URL+recorderwire.PhrasesPath+p.ID.String(), bytes.NewReader(p.Audio))
	h := req.Header
	h.Set("Authorization", "Bearer "+token)
	h.Set(recorderwire.HeaderGeneration, strconv.FormatInt(p.Generation, 10))
	h.Set(recorderwire.HeaderRoom, p.Room.String())
	h.Set(recorderwire.HeaderIdentity, p.Identity)
	h.Set(recorderwire.HeaderKind, p.Kind)
	h.Set(recorderwire.HeaderTrack, p.Track)
	h.Set(recorderwire.HeaderStartedAt, p.StartedAt.Format(time.RFC3339Nano))
	h.Set(recorderwire.HeaderDuration, strconv.FormatInt(p.Duration.Milliseconds(), 10))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode
}

// TestRecorderLeases (ADR-0181 §4, §6.5, §10): a recorder on the agent socket gets the room once
// a person is in its voice (a LiveKit token, the identities, bots left out); uploads are fenced by
// the generation (a tail of the old one is kept, a newer phrase is stale); switching the room off
// and the kill switch take it back; renewing a lost lease is answered with revoke; leaving
// releases the lease; presence follows the voice.
func TestRecorderLeases(t *testing.T) {
	e := newEnv(t, Config{})
	mux := http.NewServeMux()
	e.s.Routes(mux)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	ctx, cancel := context.WithCancel(e.ctx)
	defer cancel()
	go e.s.hub.run(ctx)
	time.Sleep(200 * time.Millisecond) // the subscription is up

	if put(t, srv, e.phrase(uuid.NewString()+":"+uuid.NewString(), 1, time.Now(), time.Second, "x"), "wrong") != http.StatusNotFound {
		t.Fatal("a wrong token reached the intake")
	}
	a := dialAgent(t, srv, recorderwire.Event{Op: recorderwire.OpHello, Agent: "a1", Capacity: 5})
	time.Sleep(200 * time.Millisecond) // the hello is registered
	e.s.Sweep(e.ctx)
	if n := e.count(`SELECT count(*) FROM crr_room_leases WHERE agent_id IS NOT NULL`); n != 0 {
		t.Fatal("an empty room was assigned")
	}
	alice := e.join(e.alice)
	e.join(e.bot)
	e.s.Sweep(e.ctx)
	as := a.expect(recorderwire.OpAssign)
	if as.Room != e.room.String() || as.Generation != 1 || as.LiveKitRoom != voice.RoomName(e.ws, e.room) ||
		as.Token != "tok:"+as.LiveKitRoom+":a1" || len(as.Identities) != 1 || as.Identities[0] != alice || as.SIP {
		t.Fatalf("assign: %+v", as)
	}

	// Intake: stored, idempotent, fenced; the conversation opens with its people.
	p1 := e.phrase(alice, 1, time.Now().Add(-5*time.Second), 3*time.Second, "один")
	if st := put(t, srv, p1, "agent-token"); st != http.StatusCreated {
		t.Fatalf("first upload: %d", st)
	}
	if st := put(t, srv, p1, "agent-token"); st != http.StatusOK {
		t.Fatalf("again: %d", st)
	}
	if st := put(t, srv, e.phrase(alice, 2, time.Now(), time.Second, "x"), "agent-token"); st != http.StatusConflict {
		t.Fatalf("a future generation: %d", st)
	}
	convs := e.conversations()
	if len(convs) != 1 || convs[0].Status != "open" || convs[0].SpeechMs != 3000 || convs[0].HasExternal ||
		len(convs[0].ParticipantIds) != 1 || convs[0].ParticipantIds[0] != e.alice {
		t.Fatalf("conversation: %+v", convs)
	}
	conv := convs[0].ID
	key := PhraseKey(e.ws, conv, p1.ID, p1.StartedAt)
	if _, _, err := e.store.Get(e.ctx, key); err != nil || e.reserve.Load() != int64(len(p1.Audio)) {
		t.Fatalf("audio %s: %v, reserved %d", key, err, e.reserve.Load())
	}
	if n := e.count(`SELECT count(*) FROM crr_presence WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL`, conv, e.alice); n != 1 {
		t.Fatalf("alice's presence: %d", n)
	}

	// A guest comes: the identities change, the conversation becomes external; presence opens.
	bob := e.join(e.bob)
	e.s.VoiceChanged(e.ctx, e.ws, voiceChange(e.bob, uuid.Nil, e.room))
	e.s.Sweep(e.ctx) // the hook kicked the sweeper loop, not running here
	ids := a.expect(recorderwire.OpIdentities)
	if len(ids.Identities) != 2 || ids.Generation != 1 {
		t.Fatalf("identities: %+v", ids)
	}
	if c := e.conversation(conv); !c.HasExternal || len(c.ParticipantIds) != 2 {
		t.Fatalf("guest in the voice: %+v", c)
	}
	// Bob leaves: the hook closes his presence at once.
	e.leave(bob)
	e.s.VoiceChanged(e.ctx, e.ws, voiceChange(e.bob, e.room, uuid.Nil))
	if n := e.count(`SELECT count(*) FROM crr_presence WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NOT NULL`, conv, e.bob); n != 1 {
		t.Fatalf("bob's presence not closed: %d", n)
	}

	// Switched off: revoke; a tail of generation 1 (started before) is kept, a later one is stale.
	before := time.Now().Add(-time.Second)
	e.exec(`UPDATE rooms SET continuous_recording = false WHERE id = $1`, e.room)
	e.s.Sweep(e.ctx)
	if rv := a.expect(recorderwire.OpRevoke); rv.Generation != 1 || rv.Room != e.room.String() {
		t.Fatalf("revoke: %+v", rv)
	}
	l, err := e.d.Q.CrrLease(e.ctx, e.room)
	if err != nil || l.Generation != 2 || l.AgentID != nil || l.OffAt == nil {
		t.Fatalf("lease after off: %+v %v", l, err)
	}
	if st := put(t, srv, e.phrase(alice, 1, before, 2*time.Second, "хвост"), "agent-token"); st != http.StatusCreated {
		t.Fatalf("the tail: %d", st)
	}
	if st := put(t, srv, e.phrase(alice, 1, time.Now().Add(time.Second), time.Second, "после"), "agent-token"); st != http.StatusConflict {
		t.Fatalf("after off: %d", st)
	}

	// On again: a new generation; a renewal of the old one is answered with revoke.
	e.exec(`UPDATE rooms SET continuous_recording = true WHERE id = $1`, e.room)
	e.s.Sweep(e.ctx)
	if as := a.expect(recorderwire.OpAssign); as.Generation != 3 {
		t.Fatalf("reassign: %+v", as)
	}
	a.send(recorderwire.Event{Op: recorderwire.OpRenew, Agent: "a1", Capacity: 5, Rooms: []recorderwire.Lease{{Room: e.room.String(), Generation: 1}}})
	if rv := a.expect(recorderwire.OpRevoke); rv.Generation != 1 {
		t.Fatalf("stale renewal: %+v", rv)
	}
	// The recorder leaves by itself: the lease is released (the generation stays).
	a.send(recorderwire.Event{Op: recorderwire.OpLeft, Room: e.room.String(), Generation: 3, Why: "empty"})
	waitFor(t, "release", func() bool {
		l, _ := e.d.Q.CrrLease(e.ctx, e.room)
		return l.AgentID == nil && l.Generation == 3
	})

	// The kill switch takes every room back and refuses uploads.
	e.s.Sweep(e.ctx)
	a.expect(recorderwire.OpAssign) // generation 4
	e.policy.SetGate(crr.Gate{})
	e.s.Sweep(e.ctx)
	if rv := a.expect(recorderwire.OpRevoke); rv.Generation != 4 {
		t.Fatalf("kill switch: %+v", rv)
	}
	if st := put(t, srv, e.phrase(alice, 4, time.Now(), time.Second, "x"), "agent-token"); st != http.StatusServiceUnavailable {
		t.Fatalf("upload with CRR_ENABLED=off: %d", st)
	}
	e.policy.SetGate(crr.NewGate(true, nil))

	// Nobody left in the voice: the conversation's presence closes on the sweep.
	e.leave(alice)
	e.s.Sweep(e.ctx)
	if n := e.count(`SELECT count(*) FROM crr_presence WHERE conversation_id = $1 AND left_at IS NULL`, conv); n != 0 {
		t.Fatalf("open presence with an empty voice: %d", n)
	}
}

func voiceChange(user, from, to uuid.UUID) voice.Change {
	st := func(room uuid.UUID) *v1.VoiceState {
		s := &v1.VoiceState{UserId: user.String()}
		if room != uuid.Nil {
			s.RoomId = room.String()
		}
		return s
	}
	return voice.Change{Before: st(from), After: st(to)}
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out: %s", what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// TestConversationSegmentation (ADR-0181 §5.4): speech within the gap joins a conversation, a
// longer pause starts a new one (the old one closes), a late phrase from the spool far before
// gets its own closed conversation, a late phrase near a finished conversation reopens its
// pipeline, and a conversation is cut at 3 h.
func TestConversationSegmentation(t *testing.T) {
	e := newEnv(t, Config{Gap: 10 * time.Minute})
	alice := voice.Identity(e.alice, uuid.New())
	e.lease(1, time.Now().Add(-time.Hour))
	now := time.Now()
	in := func(p Phrase) {
		t.Helper()
		if created, err := e.s.Intake(e.ctx, p); err != nil || !created {
			t.Fatalf("intake %v: %v %v", p.StartedAt, created, err)
		}
	}
	t0 := now.Add(-50 * time.Minute)
	in(e.phrase(alice, 1, t0, 5*time.Second, "a"))
	in(e.phrase(alice, 1, t0.Add(time.Minute), 5*time.Second, "b"))
	if cs := e.conversations(); len(cs) != 1 || cs[0].Status != "closed" || cs[0].SpeechMs != 10000 {
		// 50 min ago is beyond the gap: the conversation is born closed (a late spool upload).
		t.Fatalf("one conversation: %+v", cs)
	}
	if v := e.conversations()[0].ID.Version(); v != 4 {
		// Random: a uuidv7 would tell a partial participant when it began (ADR-0181 §6.4).
		t.Fatalf("a conversation id of version %d", v)
	}
	t1 := now.Add(-2 * time.Minute)
	in(e.phrase(alice, 1, t1, 4*time.Second, "c"))
	cs := e.conversations()
	if len(cs) != 2 || cs[1].Status != "open" {
		t.Fatalf("after a long pause: %+v", cs)
	}
	open := cs[1].ID
	// A late phrase within the gap of the first conversation joins it, even though another is open.
	in(e.phrase(alice, 1, t0.Add(3*time.Minute), 2*time.Second, "d"))
	if c := e.conversation(cs[0].ID); c.SpeechMs != 12000 {
		t.Fatalf("late phrase: %+v", c)
	}
	// A late phrase far before both: its own closed conversation.
	in(e.phrase(alice, 1, now.Add(-3*time.Hour), 2*time.Second, "e"))
	if cs := e.conversations(); len(cs) != 3 || cs[0].Status != "closed" {
		t.Fatalf("far late phrase: %+v", cs)
	}
	// A finished conversation that gets a late phrase goes through the pipeline again.
	e.exec(`UPDATE crr_conversations SET status = 'done' WHERE id = $1`, cs[0].ID)
	in(e.phrase(alice, 1, t0.Add(4*time.Minute), time.Second, "f"))
	if c := e.conversation(cs[0].ID); c.Status != "closed" {
		t.Fatalf("late phrase into a done conversation: %s", c.Status)
	}
	// The open conversation is cut after 3 h: it started long ago (moved back), the next phrase
	// opens a new one.
	e.exec(`UPDATE crr_conversations SET started_at = now() - interval '3 hours 1 minute' WHERE id = $1`, open)
	in(e.phrase(alice, 1, now.Add(-time.Second), time.Second, "g"))
	if c := e.conversation(open); c.Status != "closed" {
		t.Fatalf("3 h cut: %s", c.Status)
	}
	if n := e.count(`SELECT count(*) FROM crr_conversations WHERE room_id = $1 AND status = 'open'`, e.room); n != 1 {
		t.Fatalf("open conversations: %d", n)
	}
	// The sweeper closes an open conversation after the gap.
	e.exec(`UPDATE crr_conversations SET last_speech_at = now() - interval '11 minutes' WHERE room_id = $1 AND status = 'open'`, e.room)
	e.s.Sweep(e.ctx)
	if n := e.count(`SELECT count(*) FROM crr_conversations WHERE room_id = $1 AND status IN ('open', 'closed')`, e.room); n != 0 {
		t.Fatalf("not closed/transcribing after the gap: %d", n)
	}
	// Fencing in Intake itself: an unknown room, an old generation after the change.
	if _, err := e.s.Intake(e.ctx, Phrase{ID: uuid.Must(uuid.NewV7()), Room: uuid.New(), Generation: 1, Identity: alice, Kind: "user",
		StartedAt: now, Duration: time.Second, Audio: []byte("OggS")}); !errors.Is(err, ErrStale) {
		t.Fatalf("unknown room: %v", err)
	}
	// A phrase outside the months crr_phrases has partitions for (or from a clock far ahead) is
	// refused for good, not «later»: it would sit at the head of the recorder's spool forever.
	for _, at := range []time.Time{now.AddDate(0, -3, 0), now.Add(2 * time.Hour)} {
		if _, err := e.s.Intake(e.ctx, e.phrase(alice, 1, at, time.Second, "t")); !errors.Is(err, errBadPhrase) {
			t.Fatalf("phrase at %v: %v", at, err)
		}
	}
	// A phone line where the workspace does not record its calls is refused whatever the recorder
	// was told (ADR-0181 §3.2).
	line := e.phrase(alice, 1, now.Add(-time.Second), time.Second, "s")
	line.Kind, line.Identity = "sip", "sip_79990000000"
	if _, err := e.s.Intake(e.ctx, line); !errors.Is(err, errBadPhrase) {
		t.Fatalf("phone line without call recording: %v", err)
	}
	// A bot's phrase is refused.
	if _, err := e.s.Intake(e.ctx, e.phrase(voice.Identity(e.bot, uuid.New()), 1, now, time.Second, "z")); !errors.Is(err, errBadPhrase) {
		t.Fatalf("bot: %v", err)
	}
}

// fakeASR answers by the phrase's body: "uk…" in Ukrainian on the first ask (Russian with the
// prompt), "fail…" with 500 once, "bad…" with 400, anything else as the text after "OggS".
type fakeASR struct {
	mu    sync.Mutex
	calls map[string]int
}

func (f *fakeASR) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(1 << 20); err != nil { //nolint:gosec // G120: a test server
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	file, _, _ := r.FormFile("file")
	b, _ := io.ReadAll(file)
	body := strings.TrimPrefix(string(b), "OggS")
	f.mu.Lock()
	f.calls[body]++
	n := f.calls[body]
	f.mu.Unlock()
	text := body
	switch {
	case strings.HasPrefix(body, "uk"):
		text = "Ну це вже інша справа"
		if r.FormValue("prompt") != "" {
			text = "Ну это уже другое дело"
		}
	case strings.HasPrefix(body, "cough"):
		text = "Кхе, її" // suspect first; nothing with the prompt
		if r.FormValue("prompt") != "" {
			text = ""
		}
	case strings.HasPrefix(body, "fail") && n == 1:
		http.Error(w, "down", http.StatusInternalServerError)
		return
	case strings.HasPrefix(body, "silence"):
		text = " " // digital silence: nothing recognized
	case strings.HasPrefix(body, "bad"):
		http.Error(w, "bad file", http.StatusBadRequest)
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]string{"text": text})
}

// TestRecognitionAndSummary (ADR-0181 §5): the queue recognizes phrases (a suspect answer is asked
// once more, a 5xx is retried, a 4xx fails), a closed conversation gets its transcript with
// names and its summary; a short one gets none; no AI = done without a summary; audio kept
// outside the quota goes after recognition.
func TestRecognitionAndSummary(t *testing.T) {
	asr := &fakeASR{calls: map[string]int{}}
	srv := httptest.NewServer(asr)
	defer srv.Close()
	e := newEnv(t, Config{ASR: true, ASRURL: srv.URL, ASRModel: "parakeet", ASRConcurrency: 4, Zone: time.UTC})
	var summarized atomic.Int32
	var noAI atomic.Bool
	e.s.Summarize = func(_ context.Context, ws uuid.UUID, system, transcript string) (string, string, error) {
		if noAI.Load() {
			return "", "", ErrNoAI
		}
		if ws != e.ws || !strings.Contains(system, "саммари") || !strings.Contains(transcript, "Алиса К.:") {
			return "", "", fmt.Errorf("unexpected input %q", transcript)
		}
		summarized.Add(1)
		return "Обсудили релиз.", "gpt-test", nil
	}
	e.lease(1, time.Now().Add(-time.Hour))
	alice, bob := voice.Identity(e.alice, uuid.New()), voice.Identity(e.bob, uuid.New())
	start := time.Now().Add(-30 * time.Minute)
	long := "раз два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать"
	phrases := []Phrase{
		e.phrase(alice, 1, start, 20*time.Second, long),
		e.phrase(bob, 1, start.Add(25*time.Second), 15*time.Second, "uk-phrase"),
		e.phrase(alice, 1, start.Add(45*time.Second), 5*time.Second, "fail-once "+long),
		e.phrase(bob, 1, start.Add(55*time.Second), 2*time.Second, "bad-file"),
	}
	for _, p := range phrases {
		if _, err := e.s.Intake(e.ctx, p); err != nil {
			t.Fatal(err)
		}
	}
	// The workspace runs out of space: the last phrase's audio is not counted and goes once
	// recognized.
	e.exec(`UPDATE workspaces SET storage_quota_bytes = storage_used_bytes WHERE id = $1`, e.ws)
	tight := e.phrase(alice, 1, start.Add(60*time.Second), 3*time.Second, "без места")
	if _, err := e.s.Intake(e.ctx, tight); err != nil {
		t.Fatal(err)
	}
	if n := e.count(`SELECT bytes FROM crr_phrases WHERE id = $1`, tight.ID); n != 0 {
		t.Fatalf("an uncounted phrase has %d bytes", n)
	}
	for i := 0; i < 6; i++ {
		if _, err := e.s.RecognizeDue(e.ctx); err != nil {
			t.Fatal(err)
		}
		e.exec(`UPDATE crr_phrases SET asr_next_at = now() WHERE asr_status = 'pending'`) // skip the backoff
	}
	type row struct {
		status, text string
		suspect      bool
		attempts     int16
		hasAudio     bool
	}
	get := func(id uuid.UUID) row {
		var r row
		if err := e.d.Pool.QueryRow(e.ctx, `SELECT asr_status, coalesce(text, ''), asr_suspect, asr_attempts, blob_key IS NOT NULL FROM crr_phrases WHERE id = $1`, id).
			Scan(&r.status, &r.text, &r.suspect, &r.attempts, &r.hasAudio); err != nil {
			t.Fatal(err)
		}
		return r
	}
	if r := get(phrases[0].ID); r.status != "done" || r.text != long || r.suspect || r.attempts != 1 {
		t.Fatalf("plain: %+v", r)
	}
	if r := get(phrases[1].ID); r.status != "done" || r.text != "Ну это уже другое дело" || !r.suspect || r.attempts != 2 {
		t.Fatalf("suspect: %+v", r)
	}
	if r := get(phrases[2].ID); r.status != "done" || r.attempts != 2 {
		t.Fatalf("retried: %+v", r)
	}
	if r := get(phrases[3].ID); r.status != "failed" || r.attempts != 1 {
		t.Fatalf("4xx: %+v", r)
	}
	if r := get(tight.ID); r.status != "done" || r.hasAudio {
		t.Fatalf("uncounted audio kept: %+v", r)
	}

	// The conversation closes: transcript with names, then the summary.
	e.exec(`UPDATE crr_conversations SET last_speech_at = now() - interval '11 minutes' WHERE room_id = $1`, e.room)
	e.s.Sweep(e.ctx)
	e.s.Transcripts(e.ctx) // transcript → summarizing
	e.s.Transcripts(e.ctx) // the summary job
	cs := e.conversations()
	if len(cs) != 1 {
		t.Fatalf("conversations: %d", len(cs))
	}
	c := cs[0]
	if c.Status != "done" || c.Summary == nil || *c.Summary != "Обсудили релиз." || summarized.Load() != 1 {
		t.Fatalf("summary: %s %v", c.Status, c.Summary)
	}
	tr := *c.TranscriptText
	want := fmt.Sprintf("[%s] Алиса К.: %s\n[%s] Гость Боб: Ну это уже другое дело",
		phrases[0].StartedAt.UTC().Format("15:04"), long, phrases[1].StartedAt.UTC().Format("15:04"))
	if !strings.HasPrefix(tr, want) || strings.Contains(tr, "bad-file") {
		t.Fatalf("transcript:\n%s", tr)
	}

	// A short conversation (< 30 s of speech) gets no summary.
	in := e.phrase(alice, 1, time.Now().Add(-50*time.Minute), 3*time.Second, "коротко")
	if _, err := e.s.Intake(e.ctx, in); err != nil {
		t.Fatal(err)
	}
	if _, err := e.s.RecognizeDue(e.ctx); err != nil {
		t.Fatal(err)
	}
	e.s.Sweep(e.ctx)
	e.s.Transcripts(e.ctx)
	var short sqlc.CrrConversation
	for _, c := range e.conversations() {
		if c.ID != cs[0].ID {
			short = c
		}
	}
	if short.Status != "done" || short.Summary != nil && *short.Summary != "" || summarized.Load() != 1 {
		t.Fatalf("short: %+v", short)
	}

	// No AI in the workspace: done without a summary.
	noAI.Store(true)
	e.exec(`UPDATE crr_conversations SET status = 'summarizing', next_at = now(), summary = NULL WHERE id = $1`, cs[0].ID)
	e.s.Transcripts(e.ctx)
	if c := e.conversation(cs[0].ID); c.Status != "done" || c.Summary != nil && *c.Summary != "" {
		t.Fatalf("no AI: %s %v", c.Status, c.Summary)
	}
}

// TestEmptyConversation (ADR-0181, notes of 2026-12-09 and 2026-12-16): a phrase recognized as
// empty (silence the recorder took for speech) is deleted with its audio once its final outcome
// is stored — a suspect first answer asked again is not final; a conversation left without a
// word is dropped whatever its length or authors; the empty phrases beside words do not count
// as its speech; a phrase that failed recognition keeps the conversation.
func TestEmptyConversation(t *testing.T) {
	asr := &fakeASR{calls: map[string]int{}}
	srv := httptest.NewServer(asr)
	defer srv.Close()
	e := newEnv(t, Config{ASR: true, ASRURL: srv.URL, ASRModel: "parakeet", ASRConcurrency: 4, Zone: time.UTC})
	e.lease(1, time.Now().Add(-3*time.Hour))
	// Agent a1's live leases add up across the tests of the binary (capacity 5 in the later ones).
	t.Cleanup(func() { e.exec(`DELETE FROM crr_room_leases WHERE room_id = $1`, e.room) })
	alice := voice.Identity(e.alice, uuid.New())
	bob := voice.Identity(e.bob, uuid.New())
	t0 := time.Now().Add(-2 * time.Hour)
	empty := []Phrase{ // only silence: dropped
		e.phrase(alice, 1, t0, 20*time.Second, "silence-1"),
		e.phrase(alice, 1, t0.Add(21*time.Second), 20*time.Second, "silence-2"),
	}
	mixed := []Phrase{ // words and silence: kept, the silence is gone and not its speech
		e.phrase(alice, 1, t0.Add(40*time.Minute), 20*time.Second, "silence-3"),
		e.phrase(alice, 1, t0.Add(40*time.Minute+21*time.Second), 4*time.Second, "привет всем"),
		e.phrase(bob, 1, t0.Add(40*time.Minute+26*time.Second), 2*time.Second, "cough-1"),
	}
	unknown := []Phrase{ // silence and a phrase the recognizer refused: kept
		e.phrase(alice, 1, t0.Add(80*time.Minute), 20*time.Second, "silence-4"),
		e.phrase(alice, 1, t0.Add(80*time.Minute+21*time.Second), 3*time.Second, "bad-file"),
	}
	long := []Phrase{ // only empty text, two authors, over a minute of audio: dropped too
		e.phrase(alice, 1, t0.Add(-40*time.Minute), 25*time.Second, "silence-5"),
		e.phrase(bob, 1, t0.Add(-40*time.Minute+26*time.Second), 25*time.Second, "silence-6"),
		e.phrase(alice, 1, t0.Add(-40*time.Minute+52*time.Second), 11*time.Second, "silence-7"),
	}
	all := append(append(append(append([]Phrase{}, empty...), mixed...), unknown...), long...)
	for _, p := range all {
		if _, err := e.s.Intake(e.ctx, p); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(e.conversations()); n != 4 {
		t.Fatalf("conversations: %d, want 4", n)
	}
	used := e.count(`SELECT storage_used_bytes FROM workspaces WHERE id = $1`, e.ws)
	emptyBefore := counter(t, "calaba_crr_recognized_phrases_total", e.ws.String(), "empty")
	// The cough's suspect first answer is not final — it stays, audio and all, for the second ask.
	for i := 0; i < 20 && e.count(`SELECT count(*) FROM crr_phrases WHERE id = $1 AND asr_attempts > 0`, mixed[2].ID) == 0; i++ {
		if _, err := e.s.RecognizeDue(e.ctx); err != nil {
			t.Fatal(err)
		}
	}
	if n := e.count(`SELECT count(*) FROM crr_phrases WHERE id = $1 AND asr_status = 'pending' AND asr_suspect AND blob_key IS NOT NULL`, mixed[2].ID); n != 1 {
		t.Fatal("a suspect first answer is not final: the phrase must stay for the second ask")
	}
	for i := 0; i < 20 && e.count(`SELECT count(*) FROM crr_phrases WHERE room_id = $1 AND asr_status IN ('pending', 'leased')`, e.room) > 0; i++ {
		e.exec(`UPDATE crr_phrases SET asr_next_at = now() WHERE asr_status = 'pending'`)
		if _, err := e.s.RecognizeDue(e.ctx); err != nil {
			t.Fatal(err)
		}
	}
	// Recognized as empty: rows and objects gone right after recognition, the quota back.
	var gone []uuid.UUID
	freed := 0
	for _, p := range all {
		if strings.HasPrefix(string(p.Audio), "OggSsilence") || strings.HasPrefix(string(p.Audio), "OggScough") {
			gone = append(gone, p.ID)
			freed += len(p.Audio)
		}
	}
	if n := e.count(`SELECT count(*) FROM crr_phrases WHERE id = ANY($1)`, gone); n != 0 {
		t.Fatalf("phrases recognized as empty stay: %d", n)
	}
	if n := e.store.Len(); n != 2 {
		t.Fatalf("objects in the store: %d, want 2 (the words and the refused phrase)", n)
	}
	if got, want := e.count(`SELECT storage_used_bytes FROM workspaces WHERE id = $1`, e.ws), used-freed; got != want {
		t.Fatalf("storage used %d, want %d (the empty phrases' audio is given back)", got, want)
	}
	if got := counter(t, "calaba_crr_recognized_phrases_total", e.ws.String(), "empty") - emptyBefore; got != float64(len(gone)) {
		t.Fatalf("empty phrases counted: %v, want %d", got, len(gone))
	}

	e.exec(`UPDATE crr_conversations SET last_speech_at = now() - interval '11 minutes' WHERE room_id = $1 AND status = 'open'`, e.room)
	e.s.Sweep(e.ctx)
	e.s.Transcripts(e.ctx)

	cs := e.conversations()
	if len(cs) != 2 {
		t.Fatalf("conversations after recognition: %d, want 2 (the empty ones dropped, short or long)", len(cs))
	}
	if n := e.count(`SELECT count(*) FROM crr_conversations WHERE room_id = $1 AND status <> 'done'`, e.room); n != 0 {
		t.Fatalf("conversations left in the pipeline: %d", n)
	}
	m := cs[0]
	if m.SpeechMs != 4000 || m.TranscriptText == nil || !strings.HasSuffix(*m.TranscriptText, "привет всем") || strings.Count(*m.TranscriptText, "\n") != 0 {
		t.Fatalf("mixed: speech %d ms, transcript %v", m.SpeechMs, m.TranscriptText)
	}
	if u := cs[1]; u.SpeechMs != 3000 || u.TranscriptText == nil || *u.TranscriptText != "" {
		t.Fatalf("unrecognized: speech %d ms, transcript %v", u.SpeechMs, u.TranscriptText)
	}
	// A skipped phrase that kept a suspect first answer (its audio went before the second ask):
	// the drop query keeps such a conversation, so it must be assembled, not left transcribing.
	e.exec(`UPDATE crr_phrases SET asr_status = 'skipped', text = 'hello' WHERE id = $1`, unknown[1].ID)
	e.exec(`UPDATE crr_conversations SET status = 'transcribing' WHERE id = $1`, cs[1].ID)
	e.s.Transcripts(e.ctx)
	if u := e.conversations()[1]; u.ID != cs[1].ID || u.Status != "done" || u.DeletedAt != nil {
		t.Fatalf("a skipped phrase with text: status %s deleted %v", u.Status, u.DeletedAt)
	}
	// An empty phrase whose delete failed after recognition (the store away; stored as its
	// outcome left it) is taken by the assembly: gone with its audio, the transcript as before.
	left := e.phrase(alice, 1, t0.Add(40*time.Minute+30*time.Second), 2*time.Second, "silence-late")
	if _, err := e.s.Intake(e.ctx, left); err != nil {
		t.Fatal(err)
	}
	e.exec(`UPDATE crr_phrases SET asr_status = 'done', text = '' WHERE id = $1`, left.ID)
	if e.store.Len() != 3 {
		t.Fatalf("objects with the late phrase: %d", e.store.Len())
	}
	e.s.Sweep(e.ctx)
	e.s.Transcripts(e.ctx)
	if n := e.count(`SELECT count(*) FROM crr_phrases WHERE id = $1`, left.ID); n != 0 || e.store.Len() != 2 {
		t.Fatalf("a left-over empty phrase after the assembly: %d rows, %d objects", n, e.store.Len())
	}
	if c := e.conversation(cs[0].ID); c.Status != "done" || c.SpeechMs != 4000 || *c.TranscriptText != *m.TranscriptText {
		t.Fatalf("mixed re-assembled: %s %d ms %v", c.Status, c.SpeechMs, c.TranscriptText)
	}
}

// counter is the value of a counter of the default registry with the given workspace and result.
func counter(t *testing.T, name, ws, result string) float64 {
	t.Helper()
	mfs, err := prometheus.DefaultGatherer.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != name {
			continue
		}
		for _, m := range mf.GetMetric() {
			labels := map[string]string{}
			for _, l := range m.GetLabel() {
				labels[l.GetName()] = l.GetValue()
			}
			if labels["workspace"] == ws && labels["result"] == result {
				return m.GetCounter().GetValue()
			}
		}
	}
	return 0
}

// TestEmptyBackfill (00200): empty phrases stored before they were deleted on recognition go with
// their objects in the retention pass; a finished conversation left without a word is dropped,
// one with words keeps them; an object the store cannot delete keeps its row for the next pass.
func TestEmptyBackfill(t *testing.T) {
	e := newEnv(t, Config{Zone: time.UTC})
	e.lease(1, time.Now().Add(-3*time.Hour))
	t.Cleanup(func() { e.exec(`DELETE FROM crr_room_leases WHERE room_id = $1`, e.room) })
	alice := voice.Identity(e.alice, uuid.New())
	t0 := time.Now().Add(-2 * time.Hour)
	quiet := []Phrase{e.phrase(alice, 1, t0, 20*time.Second, "q1"), e.phrase(alice, 1, t0.Add(21*time.Second), 30*time.Second, "q2")}
	words := []Phrase{e.phrase(alice, 1, t0.Add(time.Hour), 5*time.Second, "w1"), e.phrase(alice, 1, t0.Add(time.Hour+6*time.Second), 3*time.Second, "w2")}
	for _, p := range append(append([]Phrase{}, quiet...), words...) {
		if _, err := e.s.Intake(e.ctx, p); err != nil {
			t.Fatal(err)
		}
	}
	// As stored before: done with empty text, a finished conversation (the long empty one kept).
	e.exec(`UPDATE crr_phrases SET asr_status = 'done', text = '' WHERE room_id = $1`, e.room)
	e.exec(`UPDATE crr_phrases SET text = 'есть слова' WHERE id = $1`, words[0].ID)
	e.exec(`UPDATE crr_conversations SET status = 'done', transcript_text = '', speech_ms = 0 WHERE room_id = $1`, e.room)
	e.exec(`UPDATE crr_conversations SET transcript_text = '[10:00] Алиса К.: есть слова', speech_ms = 5000 WHERE id = (SELECT conversation_id FROM crr_phrases WHERE id = $1)`, words[0].ID)
	e.exec(`INSERT INTO crr_empty_backfill SELECT DISTINCT conversation_id FROM crr_phrases WHERE room_id = $1`, e.room)
	cs := e.conversations()
	if len(cs) != 2 || e.store.Len() != 4 {
		t.Fatalf("fixture: %d conversations, %d objects", len(cs), e.store.Len())
	}
	used := e.count(`SELECT storage_used_bytes FROM workspaces WHERE id = $1`, e.ws)

	// The store refuses: nothing goes, the queue waits.
	e.store.Fail(errors.New("the store is away"))
	e.s.Retention(e.ctx)
	e.store.Fail(nil)
	if n := e.count(`SELECT count(*) FROM crr_phrases WHERE room_id = $1`, e.room); n != 4 {
		t.Fatalf("phrases went while their audio could not be deleted: %d left", 4-n)
	}
	if n := e.count(`SELECT count(*) FROM crr_empty_backfill WHERE conversation_id = ANY($1)`, []uuid.UUID{cs[0].ID, cs[1].ID}); n != 2 {
		t.Fatalf("queue after a failed pass: %d", n)
	}

	e.s.Retention(e.ctx)
	if n := e.count(`SELECT count(*) FROM crr_conversations WHERE id = $1`, cs[0].ID); n != 0 {
		t.Fatal("the conversation without a word stays")
	}
	if n := e.count(`SELECT count(*) FROM crr_phrases WHERE room_id = $1`, e.room); n != 1 {
		t.Fatalf("phrases left: %d, want 1 (the words)", n)
	}
	if n := e.store.Len(); n != 1 || !e.store.Has(PhraseKey(e.ws, cs[1].ID, words[0].ID, words[0].StartedAt)) {
		t.Fatalf("objects left: %d, want the words' only", n)
	}
	want := used - len(quiet[0].Audio) - len(quiet[1].Audio) - len(words[1].Audio)
	if got := e.count(`SELECT storage_used_bytes FROM workspaces WHERE id = $1`, e.ws); got != want {
		t.Fatalf("storage used %d, want %d", got, want)
	}
	if c := e.conversation(cs[1].ID); c.Status != "done" || c.SpeechMs != 5000 || c.TranscriptText == nil || !strings.HasSuffix(*c.TranscriptText, "есть слова") {
		t.Fatalf("the conversation with words: %s %d ms %v", c.Status, c.SpeechMs, c.TranscriptText)
	}
	if n := e.count(`SELECT count(*) FROM crr_empty_backfill WHERE conversation_id = ANY($1)`, []uuid.UUID{cs[0].ID, cs[1].ID}); n != 0 {
		t.Fatalf("queue after the pass: %d", n)
	}
}

// TestRecognitionOutage (ADR-0181 §5.2): the recognizer down longer than the attempts' backoff
// keeps the phrase pending — its conversation waits with the summary — until CRR_ASR_MAX_LAG;
// back up in time, the phrase gets its text; past the lag it fails for good.
func TestRecognitionOutage(t *testing.T) {
	var down atomic.Bool
	down.Store(true)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if down.Load() {
			http.Error(w, "down", http.StatusBadGateway)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"text": "вернулся"})
	}))
	defer srv.Close()
	e := newEnv(t, Config{ASR: true, ASRURL: srv.URL, ASRConcurrency: 2, ASRMaxLag: time.Hour, Zone: time.UTC})
	e.lease(1, time.Now().Add(-time.Hour))
	alice := voice.Identity(e.alice, uuid.New())
	start := time.Now().Add(-30 * time.Minute)
	late := e.phrase(alice, 1, start, 5*time.Second, "раз")
	lost := e.phrase(alice, 1, start.Add(10*time.Second), 5*time.Second, "два")
	for _, p := range []Phrase{late, lost} {
		if _, err := e.s.Intake(e.ctx, p); err != nil {
			t.Fatal(err)
		}
	}
	status := func(id uuid.UUID) string {
		var s string
		if err := e.d.Pool.QueryRow(e.ctx, `SELECT asr_status FROM crr_phrases WHERE id = $1`, id).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	recognize := func() {
		t.Helper()
		e.exec(`UPDATE crr_phrases SET asr_next_at = now() WHERE asr_status = 'pending'`) // skip the backoff
		if _, err := e.s.RecognizeDue(e.ctx); err != nil {
			t.Fatal(err)
		}
	}
	// Far more failures than the attempts allow, the phrases younger than the lag: still pending.
	for range asrMaxAttempts + 3 {
		recognize()
	}
	if status(late.ID) != "pending" || status(lost.ID) != "pending" {
		t.Fatalf("an outage shorter than the lag failed the phrases: %s %s", status(late.ID), status(lost.ID))
	}
	var next time.Time
	if err := e.d.Pool.QueryRow(e.ctx, `SELECT asr_next_at FROM crr_phrases WHERE id = $1`, late.ID).Scan(&next); err != nil {
		t.Fatal(err)
	}
	if d := time.Until(next); d < 9*time.Minute || d > 11*time.Minute {
		t.Fatalf("the backoff past the attempts: %v, want 10 min", d)
	}
	// The conversation closes meanwhile: it waits for its phrases, no transcript yet.
	e.exec(`UPDATE crr_conversations SET last_speech_at = now() - interval '11 minutes' WHERE room_id = $1`, e.room)
	e.s.Sweep(e.ctx)
	e.s.Transcripts(e.ctx)
	if c := e.conversations()[0]; c.Status == "done" || c.TranscriptText != nil && *c.TranscriptText != "" {
		t.Fatalf("the conversation did not wait for its phrases: %s", c.Status)
	}
	// One phrase is older than the lag: it fails for good; the other, once the service is back,
	// gets its text, and the conversation goes on.
	e.exec(`UPDATE crr_phrases SET created_at = now() - interval '2 hours' WHERE id = $1`, lost.ID)
	recognize()
	if status(lost.ID) != "failed" || status(late.ID) != "pending" {
		t.Fatalf("past the lag: %s, within it: %s", status(lost.ID), status(late.ID))
	}
	down.Store(false)
	recognize()
	if status(late.ID) != "done" {
		t.Fatalf("back up: %s", status(late.ID))
	}
	e.s.Transcripts(e.ctx)
	if c := e.conversations()[0]; c.TranscriptText == nil || !strings.Contains(*c.TranscriptText, "вернулся") {
		t.Fatalf("the transcript after the outage: %v", c.TranscriptText)
	}
}

// TestRetention (ADR-0181 §7): audio older than the workspace keeps it goes (objects, keys, the
// quota back), then the text — conversations with phrases and presence; an emptied old monthly
// partition is dropped.
func TestRetention(t *testing.T) {
	e := newEnv(t, Config{})
	e.lease(1, time.Now().Add(-72*time.Hour))
	alice := voice.Identity(e.alice, uuid.New())
	old := e.phrase(alice, 1, time.Now().Add(-49*time.Hour), 2*time.Second, "старое")
	fresh := e.phrase(alice, 1, time.Now().Add(-time.Hour), 2*time.Second, "свежее")
	for _, p := range []Phrase{old, fresh} {
		if _, err := e.s.Intake(e.ctx, p); err != nil {
			t.Fatal(err)
		}
	}
	used := func() int64 {
		var n int64
		_ = e.d.Pool.QueryRow(e.ctx, `SELECT storage_used_bytes FROM workspaces WHERE id = $1`, e.ws).Scan(&n)
		return n
	}
	if used() != int64(len(old.Audio)+len(fresh.Audio)) {
		t.Fatalf("used %d", used())
	}
	e.exec(`UPDATE crr_conversations SET status = 'done' WHERE room_id = $1`, e.room)
	e.exec(`UPDATE workspaces SET crr_audio_keep_days = 1, crr_text_keep_days = 3 WHERE id = $1`, e.ws)
	e.exec(`CREATE TABLE crr_phrases_200001 PARTITION OF crr_phrases FOR VALUES FROM ('2000-01-01 00:00:00+00') TO ('2000-02-01 00:00:00+00')`)
	e.s.Retention(e.ctx)
	if _, _, err := e.store.Get(e.ctx, PhraseKey(e.ws, e.conversations()[0].ID, old.ID, old.StartedAt)); err == nil {
		t.Fatal("old audio kept")
	}
	if used() != int64(len(fresh.Audio)) {
		t.Fatalf("quota not released: %d", used())
	}
	if n := e.count(`SELECT count(*) FROM crr_phrases WHERE room_id = $1`, e.room); n != 2 {
		t.Fatalf("text went with the audio: %d", n)
	}
	if n := e.count(`SELECT count(*) FROM pg_class WHERE relname = 'crr_phrases_200001'`); n != 0 {
		t.Fatal("an empty old partition kept")
	}
	// The text term: the old conversation goes whole. While the store refuses to delete its
	// audio, the conversation stays with it (and with the quota it counts in): an object must
	// not outlive the rows that point at it.
	e.exec(`UPDATE workspaces SET crr_text_keep_days = 1 WHERE id = $1`, e.ws)
	oldConv := e.conversations()[0].ID
	e.exec(`UPDATE crr_phrases SET blob_key = 'crr/kept-by-a-failing-store.ogg' WHERE id = $1`, old.ID)
	e.store.Fail(errors.New("the store is away"))
	if err := e.s.DeleteConversations(e.ctx, []uuid.UUID{oldConv}); err != nil {
		t.Fatal(err)
	}
	e.store.Fail(nil)
	if n := e.count(`SELECT count(*) FROM crr_phrases WHERE id = $1 AND blob_key IS NOT NULL`, old.ID); n != 1 {
		t.Fatal("a conversation went while its audio could not be deleted")
	}
	e.s.Retention(e.ctx)
	if n := e.count(`SELECT count(*) FROM crr_conversations WHERE room_id = $1`, e.room); n != 1 {
		t.Fatalf("conversations after the text term: %d", n)
	}
	if n := e.count(`SELECT count(*) FROM crr_phrases WHERE id = $1`, fresh.ID); n != 1 {
		t.Fatal("the fresh phrase went")
	}
}

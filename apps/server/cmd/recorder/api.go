package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/recorderwire"
)

// The API mode (ADR-0181 §3–§4): the agent socket (rooms come and go by the API's commands, the
// leases are renewed every recorderwire.RenewEvery) and the phrase upload with the spool behind
// it.

// capabilities are what this recorder tells the API in its hello (recorderwire.Event): it honours
// speech and no_audio, so the API may give it meeting rooms.
var capabilities = []string{recorderwire.CapNoAudio}

const (
	uploadTimeout = 30 * time.Second
	eventTimeout  = 5 * time.Second
	resendEvery   = 15 * time.Second
	resendBatch   = 500
)

type apiClient struct {
	base, token string
	hc          *http.Client

	mu   sync.Mutex
	conn *websocket.Conn // the agent socket while connected
}

func newAPIClient(base, token string) *apiClient {
	return &apiClient{base: base, token: token, hc: &http.Client{Timeout: uploadTimeout}}
}

type upResult int

const (
	upStored   upResult = iota // the API has it (now or from before)
	upStale                    // 409: the generation lost the room
	upRejected                 // the API will never take it
	upRetry                    // later (the API is away, recording is off, storage failed)
)

// upload sends one phrase: PUT /api/internal/recorder/phrases/{id}.
func (a *apiClient) upload(ctx context.Context, ogg []byte, m phraseMeta) (upResult, error) {
	ctx, cancel := context.WithTimeout(ctx, uploadTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, a.base+recorderwire.PhrasesPath+m.ID, bytes.NewReader(ogg))
	if err != nil {
		return upRejected, err
	}
	kind := m.Kind
	if kind != "sip" {
		kind = "user"
	}
	h := req.Header
	h.Set("Authorization", "Bearer "+a.token)
	h.Set("Content-Type", "audio/ogg")
	h.Set(recorderwire.HeaderGeneration, strconv.FormatInt(m.Generation, 10))
	h.Set(recorderwire.HeaderRoom, m.RoomID)
	h.Set(recorderwire.HeaderIdentity, m.Identity)
	h.Set(recorderwire.HeaderKind, kind)
	h.Set(recorderwire.HeaderTrack, m.TrackSID)
	h.Set(recorderwire.HeaderStartedAt, m.StartedAt)
	h.Set(recorderwire.HeaderDuration, strconv.FormatInt(m.DurationMS, 10))
	resp, err := a.hc.Do(req)
	if err != nil {
		return upRetry, err
	}
	defer func() { _ = resp.Body.Close() }()
	msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
	return uploadResult(resp.StatusCode, msg)
}

func (a *apiClient) setConn(c *websocket.Conn) {
	a.mu.Lock()
	a.conn = c
	a.mu.Unlock()
}

// event writes a frame to the API if connected (dropped otherwise: the lease expires by itself).
func (a *apiClient) event(ev recorderwire.Event) {
	a.mu.Lock()
	c := a.conn
	a.mu.Unlock()
	if c == nil {
		return
	}
	b, err := json.Marshal(ev)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), eventTimeout)
	defer cancel()
	if err := c.Write(ctx, websocket.MessageText, b); err != nil {
		slog.Warn("recorder: event to the API", "op", ev.Op, "err", err)
	}
}

// deliver sends a closed phrase to the API; what the API cannot take now goes to the spool.
func (m *manager) deliver(j job) {
	ogg, meta, err := encode(&j.p, j.meta)
	if err != nil {
		m.met.phrases.WithLabelValues("error").Inc()
		slog.Error("recorder: encode phrase", "room", meta.Room, "err", err)
		return
	}
	id, err := uuid.NewV7()
	if err != nil {
		m.met.phrases.WithLabelValues("error").Inc()
		return
	}
	meta.ID = id.String()
	if !m.draining.Load() {
		res, err := m.api.upload(context.Background(), ogg, meta)
		if m.settle(res, err, ogg, meta) {
			return
		}
	}
	if _, err := m.spool.store(ogg, meta); err != nil {
		if err == errSpoolFull {
			m.met.phrases.WithLabelValues("spool_full").Inc()
			slog.Warn("recorder: spool full, phrase dropped", "room", meta.Room, "max_mb", m.cfg.spoolMaxMB)
		} else {
			m.met.phrases.WithLabelValues("error").Inc()
			slog.Error("recorder: spool phrase", "room", meta.Room, "err", err)
		}
		return
	}
	m.met.phrases.WithLabelValues("spooled").Inc()
	m.met.spoolBytes.Set(float64(m.spool.Size()))
}

// settle counts an upload's outcome; false: it must wait in the spool.
func (m *manager) settle(res upResult, err error, ogg []byte, meta phraseMeta) bool {
	switch res {
	case upStored:
		m.met.stored(time.Duration(meta.DurationMS)*time.Millisecond, int64(len(ogg)))
	case upStale:
		m.met.phrases.WithLabelValues("stale").Inc()
		m.lost(meta.RoomID, meta.Generation)
	case upRejected:
		m.met.phrases.WithLabelValues("rejected").Inc()
		slog.Warn("recorder: the API refused a phrase", "room", meta.Room, "err", err)
	default:
		slog.Debug("recorder: upload later", "room", meta.Room, "err", err)
		return false
	}
	return true
}

// lost: the API answered 409 — the generation lost the room; leave it if it is still that one.
func (m *manager) lost(rid string, gen int64) {
	if r := m.byRoom(rid); r != nil && r.gen.Load() == gen {
		r.leave("stale")
	}
}

func (m *manager) byRoom(rid string) *room {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, r := range m.rooms {
		if r.rid == rid {
			return r
		}
	}
	return nil
}

// resend sends what once returns while the API takes it, backing off while it does not. The
// phrases and the speech batches have a loop each: a batch the API holds up never delays the
// phrases of mode A, nor the other way round.
func (m *manager) resend(ctx context.Context, once func(context.Context) bool) {
	backoff := 5 * time.Second
	for {
		wait := resendEvery
		if once(ctx) {
			wait, backoff = backoff, min(2*backoff, 5*time.Minute)
		} else {
			backoff = 5 * time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// resendOnce sends the phrases waiting in the spool; true when the API did not take something.
func (m *manager) resendOnce(ctx context.Context) bool {
	defer func() { m.met.spoolBytes.Set(float64(m.spool.Size())) }()
	for _, base := range m.spool.waiting(resendBatch) {
		if ctx.Err() != nil {
			return false
		}
		ogg, meta, err := m.spool.load(base)
		if err != nil { // half written (a crash between the two renames): nothing to send
			m.spool.remove(base)
			continue
		}
		res, err := m.api.upload(ctx, ogg, meta)
		if !m.settle(res, err, ogg, meta) {
			return true
		}
		m.spool.remove(base)
	}
	return false
}

// runAgent keeps the agent socket to the API until ctx ends, reconnecting with backoff; the
// rooms keep recording meanwhile (their leases live LeaseTTL).
func (m *manager) runAgent(ctx context.Context) {
	go m.resend(ctx, m.resendOnce)
	go m.resend(ctx, m.resendSpeech)
	go m.runSpeech(ctx)
	backoff := time.Second
	for ctx.Err() == nil {
		start := time.Now()
		err := m.agentSession(ctx)
		if ctx.Err() != nil {
			return
		}
		if time.Since(start) > time.Minute {
			backoff = time.Second
		}
		slog.Warn("recorder: API connection lost", "err", err, "retry_in", backoff.String())
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(2*backoff, 30*time.Second)
	}
}

func wsURL(base string) string {
	if rest, ok := strings.CutPrefix(base, "https://"); ok {
		return "wss://" + rest
	}
	return "ws://" + strings.TrimPrefix(base, "http://")
}

func (m *manager) agentSession(ctx context.Context) error {
	c, resp, err := websocket.Dial(ctx, wsURL(m.cfg.apiURL)+recorderwire.AgentPath, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + m.cfg.agentToken}},
	})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return err
	}
	defer func() { _ = c.CloseNow() }()
	c.SetReadLimit(recorderwire.MaxFrame)
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()
	hello, _ := json.Marshal(recorderwire.Event{Op: recorderwire.OpHello, Agent: m.cfg.agentID, Capacity: m.cfg.maxRooms, Rooms: m.leases(),
		Capabilities: capabilities})
	if err := c.Write(sctx, websocket.MessageText, hello); err != nil {
		return err
	}
	m.api.setConn(c)
	defer m.api.setConn(nil)
	slog.Info("recorder: connected to the API", "agent", m.cfg.agentID)
	go func() {
		t := time.NewTicker(recorderwire.RenewEvery * time.Second)
		defer t.Stop()
		for {
			select {
			case <-sctx.Done():
				return
			case <-t.C:
				m.api.event(recorderwire.Event{Op: recorderwire.OpRenew, Agent: m.cfg.agentID, Capacity: m.cfg.maxRooms, Rooms: m.leases(),
					Capabilities: capabilities})
			}
		}
	}()
	for {
		typ, b, err := c.Read(sctx)
		if err != nil {
			return err
		}
		if typ != websocket.MessageText {
			continue
		}
		var cmd recorderwire.Command
		if err := json.Unmarshal(b, &cmd); err != nil {
			slog.Warn("recorder: bad command", "err", err)
			continue
		}
		m.command(cmd)
	}
}

// leases are the rooms the recorder is in (or joining) with their generations.
func (m *manager) leases() []recorderwire.Lease {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]recorderwire.Lease, 0, len(m.rooms))
	for _, r := range m.rooms {
		out = append(out, recorderwire.Lease{Room: r.rid, Generation: r.gen.Load()})
	}
	return out
}

func (m *manager) command(cmd recorderwire.Command) {
	switch cmd.Op {
	case recorderwire.OpAssign:
		m.assign(cmd)
	case recorderwire.OpRevoke:
		// The generation lost the room (switched off, given to another agent): leave now; the
		// open phrases are cut here and sent (the API keeps what started before).
		if r := m.byRoom(cmd.Room); r != nil && r.gen.Load() <= cmd.Generation {
			r.leave("revoked")
		}
	case recorderwire.OpIdentities:
		if r := m.byRoom(cmd.Room); r != nil && r.gen.Load() == cmd.Generation {
			r.setPeople(cmd.Identities, cmd.SIP, cmd.Speech, cmd.NoAudio)
		}
	}
}

// assign starts recording a room the API gave (or takes its new generation when already in it).
func (m *manager) assign(cmd recorderwire.Command) {
	if r := m.byRoom(cmd.Room); r != nil {
		r.update(cmd.Generation, cmd.Identities, cmd.SIP, cmd.Speech, cmd.NoAudio)
		return
	}
	if cmd.LiveKitRoom == "" || cmd.Token == "" {
		return
	}
	ws, _ := parseRoomName(cmd.LiveKitRoom)
	r := &room{name: cmd.LiveKitRoom, ws: ws, rid: cmd.Room, m: m, token: cmd.Token, tracks: map[string]*trackRec{}, speakers: map[string]speaker{}}
	r.gen.Store(cmd.Generation)
	r.allow = map[string]bool{}
	for _, id := range cmd.Identities {
		r.allow[id] = true
	}
	r.sip, r.speech, r.noAudio = cmd.SIP, cmd.Speech, cmd.NoAudio
	r.bare.Store(cmd.NoAudio)
	m.mu.Lock()
	full := len(m.rooms) >= m.cfg.maxRooms
	if !full {
		m.rooms[r.name] = r
		m.met.roomsRecording.Set(float64(len(m.rooms)))
	}
	m.mu.Unlock()
	if full {
		m.met.joins.WithLabelValues("full").Inc()
		slog.Warn("recorder: RECORDER_MAX_ROOMS reached", "room", r.name, "max", m.cfg.maxRooms)
		m.api.event(recorderwire.Event{Op: recorderwire.OpLeft, Room: cmd.Room, Generation: cmd.Generation, Why: "full"})
		return
	}
	go func() {
		if err := r.join(); err != nil {
			m.met.joins.WithLabelValues("error").Inc()
			slog.Warn("recorder: join", "room", r.name, "err", err)
			m.forget(r, "join failed")
			return
		}
		m.met.joins.WithLabelValues("ok").Inc()
		slog.Info("recorder: joined", "room", r.name, "generation", r.gen.Load(), "speech", cmd.Speech, "no_audio", cmd.NoAudio)
	}()
}

package conversations

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/redis/rueidis"

	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/events"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/recorderwire"
	"github.com/calaba/calaba/server/internal/redisx"
)

const (
	pingEvery     = 10 * time.Second
	writeTimeout  = 5 * time.Second
	commandBuffer = 256
	maxAgentID    = 64
	// agentAlive: an agent seen this recently gets rooms (a missed renewal or two is fine).
	agentAlive = recorderwire.LeaseTTL * time.Second
)

func cmdChannel() string { return redisx.Channel("crr:cmd") }

// hub holds the recorders connected to this replica.
type hub struct {
	s *Service

	mu    sync.Mutex
	conns map[string]*agentConn // by agent id
}

type agentConn struct {
	id  string
	ws  *websocket.Conn
	out chan []byte
	// noAudio: the hello listed recorderwire.CapNoAudio — the agent may get meeting rooms.
	noAudio bool
}

func (h *hub) routes(mux httpx.Router) {
	mux.Handle("GET "+recorderwire.AgentPath, http.HandlerFunc(h.serve))
}

// authorized checks the recorder's bearer token in constant time; no token = no recorders.
func (s *Service) authorized(r *http.Request) bool {
	if s.cfg.AgentToken == "" {
		return false
	}
	got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	return ok && subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.AgentToken)) == 1
}

// validAgentID: the identity suffix rec:<id> and a Redis/SQL key — short and plain.
func validAgentID(id string) bool {
	if id == "" || len(id) > maxAgentID {
		return false
	}
	for _, c := range id {
		if !plainRune(c) {
			return false
		}
	}
	return true
}

func plainRune(c rune) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '.'
}

func (h *hub) serve(w http.ResponseWriter, r *http.Request) {
	if !h.s.authorized(r) {
		http.NotFound(w, r)
		return
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // not a browser: the bearer token authenticates
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		return
	}
	ws.SetReadLimit(recorderwire.MaxFrame)
	ctx, cancel := context.WithCancel(context.WithoutCancel(r.Context()))
	defer cancel()
	// The first frame is the hello: who the agent is and what it still records.
	hctx, hcancel := context.WithTimeout(ctx, 10*time.Second)
	typ, b, err := ws.Read(hctx)
	hcancel()
	var hello recorderwire.Event
	if err != nil || typ != websocket.MessageText || json.Unmarshal(b, &hello) != nil ||
		hello.Op != recorderwire.OpHello || !validAgentID(hello.Agent) {
		_ = ws.Close(websocket.StatusPolicyViolation, "hello expected")
		return
	}
	c := &agentConn{id: hello.Agent, ws: ws, out: make(chan []byte, commandBuffer), noAudio: hello.Has(recorderwire.CapNoAudio)}
	h.mu.Lock()
	old := h.conns[c.id]
	h.conns[c.id] = c
	metricAgents.Set(float64(len(h.conns)))
	h.mu.Unlock()
	if old != nil {
		_ = old.ws.Close(websocket.StatusPolicyViolation, "replaced by a newer connection of the agent")
	}
	slog.InfoContext(ctx, "crr: recorder connected", "agent", c.id, "capacity", hello.Capacity, "rooms", len(hello.Rooms),
		"capabilities", hello.Capabilities)
	go h.writeLoop(ctx, c)
	go h.keepAlive(ctx, c)
	h.s.onEvent(ctx, c, hello)
	h.readLoop(ctx, c)
	cancel()
	h.mu.Lock()
	if h.conns[c.id] == c {
		delete(h.conns, c.id)
	}
	metricAgents.Set(float64(len(h.conns)))
	h.mu.Unlock()
	_ = ws.CloseNow()
	// Its leases expire by themselves (ADR-0181 §4): a reconnect within LeaseTTL keeps the rooms.
	slog.InfoContext(ctx, "crr: recorder disconnected", "agent", c.id)
}

func (h *hub) readLoop(ctx context.Context, c *agentConn) {
	for {
		typ, b, err := c.ws.Read(ctx)
		if err != nil {
			return
		}
		if typ != websocket.MessageText {
			continue
		}
		var ev recorderwire.Event
		if err := json.Unmarshal(b, &ev); err != nil {
			slog.WarnContext(ctx, "crr: bad recorder frame", "agent", c.id, "err", err)
			continue
		}
		h.s.onEvent(ctx, c, ev)
	}
}

func (h *hub) writeLoop(ctx context.Context, c *agentConn) {
	for {
		select {
		case <-ctx.Done():
			return
		case b := <-c.out:
			wctx, cancel := context.WithTimeout(ctx, writeTimeout)
			err := c.ws.Write(wctx, websocket.MessageText, b)
			cancel()
			if err != nil {
				_ = c.ws.CloseNow()
				return
			}
		}
	}
}

func (h *hub) keepAlive(ctx context.Context, c *agentConn) {
	t := time.NewTicker(pingEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		pctx, cancel := context.WithTimeout(ctx, writeTimeout)
		err := c.ws.Ping(pctx)
		cancel()
		if err != nil && ctx.Err() == nil {
			_ = c.ws.CloseNow()
			return
		}
	}
}

// deliver writes a command to the socket of its agent if it is connected here.
func (h *hub) deliver(ctx context.Context, b []byte) {
	var cmd recorderwire.Command
	if json.Unmarshal(b, &cmd) != nil {
		return
	}
	h.s.noteCommand(cmd)
	h.mu.Lock()
	c := h.conns[cmd.Agent]
	h.mu.Unlock()
	if c == nil {
		return
	}
	select {
	case c.out <- b:
	default:
		slog.WarnContext(ctx, "crr: recorder command queue full, dropped", "agent", c.id, "op", cmd.Op)
	}
}

// run delivers published commands to this replica's recorders until ctx ends.
func (h *hub) run(ctx context.Context) {
	for ctx.Err() == nil {
		err := h.s.redis.Receive(ctx, h.s.redis.B().Subscribe().Channel(cmdChannel()).Build(), func(m rueidis.PubSubMessage) {
			h.deliver(ctx, []byte(m.Message))
		})
		if ctx.Err() != nil {
			return
		}
		slog.WarnContext(ctx, "crr: command subscription lost, retrying", "err", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}
}

// send publishes a command for its agent; the replica with the agent's socket delivers it.
func (s *Service) send(ctx context.Context, cmd recorderwire.Command) {
	b, err := json.Marshal(cmd)
	if err != nil {
		return
	}
	ctx, done := events.Detached(ctx, writeTimeout)
	defer done()
	if err := s.redis.Do(ctx, s.redis.B().Publish().Channel(cmdChannel()).Message(string(b)).Build()).Error(); err != nil {
		slog.WarnContext(ctx, "crr: publish recorder command", "agent", cmd.Agent, "op", cmd.Op, "room", cmd.Room, "err", err)
	}
}

// onEvent handles a recorder's frame: hello and renew register the agent and renew the leases
// it reports (a room it lost is revoked at once), left releases a lease.
func (s *Service) onEvent(ctx context.Context, c *agentConn, ev recorderwire.Event) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	switch ev.Op {
	case recorderwire.OpHello, recorderwire.OpRenew:
		s.renew(ctx, c, ev)
		if ev.Op == recorderwire.OpHello {
			s.Kick() // a new agent can take the rooms nobody records
		}
	case recorderwire.OpLeft:
		rid, err := uuid.Parse(ev.Room)
		if err != nil {
			return
		}
		if err := s.write(ctx, func(q *sqlc.Queries) error {
			return q.CrrReleaseLease(ctx, sqlc.CrrReleaseLeaseParams{RoomID: rid, AgentID: c.id, Generation: ev.Generation})
		}); err != nil {
			slog.WarnContext(ctx, "crr: release lease", "agent", c.id, "room", rid, "err", err)
		}
		s.forgetSent(rid)
		slog.InfoContext(ctx, "crr: recorder left a room", "agent", c.id, "room", rid, "why", ev.Why)
	}
}

func (s *Service) renew(ctx context.Context, c *agentConn, ev recorderwire.Event) {
	rooms := make([]uuid.UUID, 0, len(ev.Rooms))
	gens := make([]int64, 0, len(ev.Rooms))
	for _, l := range ev.Rooms {
		if id, err := uuid.Parse(l.Room); err == nil {
			rooms, gens = append(rooms, id), append(gens, l.Generation)
		}
	}
	err := s.write(ctx, func(q *sqlc.Queries) error {
		return q.CrrUpsertAgent(ctx, sqlc.CrrUpsertAgentParams{AgentID: c.id, Rooms: int32(len(rooms)), //nolint:gosec // ≤ MaxFrame entries
			Capacity: int32(max(0, min(ev.Capacity, 1<<20))), //nolint:gosec // clamped
			NoAudio:  c.noAudio})
	})
	if err != nil {
		slog.WarnContext(ctx, "crr: agent heartbeat", "agent", c.id, "err", err)
		return
	}
	if len(rooms) == 0 {
		return
	}
	kept, err := db.GuardValue(ctx, s.db, func(q *sqlc.Queries) ([]uuid.UUID, error) {
		return q.CrrRenewLeases(ctx, sqlc.CrrRenewLeasesParams{TtlSeconds: recorderwire.LeaseTTL, RoomIds: rooms, Generations: gens, AgentID: c.id})
	})
	if err != nil {
		slog.WarnContext(ctx, "crr: renew leases", "agent", c.id, "err", err)
		return
	}
	own := make(map[uuid.UUID]bool, len(kept))
	for _, id := range kept {
		own[id] = true
	}
	for i, id := range rooms {
		if !own[id] { // fenced: another generation holds the room, or recording went off
			s.send(ctx, recorderwire.Command{Op: recorderwire.OpRevoke, Agent: c.id, Room: id.String(), Generation: gens[i]})
		}
	}
}

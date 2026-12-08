// Command recorder is the room recorder of continuous room recording (ADR-0181 §3): a hidden
// LiveKit participant (canSubscribe, no publishing) joins rooms while people are in them, reads
// every person's microphone as Opus RTP without decoding, gates speech by packet size (Opus DTX)
// and LiveKit's ActiveSpeakers and cuts phrases per author (Ogg/Opus).
//
// Two modes:
//
//   - API (API_URL set, stage 3): the recorder holds a WebSocket to the API
//     (GET /api/internal/recorder-agent, RECORDER_AGENT_TOKEN, internal/recorderwire); the API
//     assigns it rooms (leases with a fencing generation, a LiveKit token it mints, the
//     identities to record) and takes them back; every phrase goes to
//     PUT /api/internal/recorder/phrases/{id} (a uuidv7, idempotent). A phrase the API cannot
//     take now waits in RECORDER_SPOOL_DIR and is sent again; 409 (stale) makes the recorder
//     leave the room. The recorder knows no rights or workspaces. In a room with a recording in
//     progress (the command's speech, ADR-0181 addendum 2026-12-08) it also reports who spoke when
//     — POST /api/internal/recorder/speech/{id} every 5 s — and outside mode A (no_audio) only
//     that: no phrase is sent (speech.go).
//   - Prototype (stage 1, no API_URL): rooms by their LiveKit names (ws_<workspace>_room_<room>)
//     from CRR_WORKSPACES / CRR_ROOMS, its own token from the LiveKit key, every phrase to
//     RECORDER_SPOOL_DIR/<room>/<identity>/<ts>.ogg with a .json beside it — to measure the share
//     of speech, phrase lengths, dropped short phrases, packets per second, CPU and RSS.
//
// The LiveKit client (livekit/server-sdk-go, pion) lives only in this binary and cmd/ivr; the
// API stays without it (ADR-0013).
//
// Environment:
//
//	LIVEKIT_URL                   e.g. ws://127.0.0.1:7880 (required)
//	API_URL                       the API (http(s)://…): the API mode; empty = the prototype
//	RECORDER_AGENT_TOKEN          the API's recorder token (required with API_URL)
//	LIVEKIT_API_KEY, LIVEKIT_API_SECRET  prototype only (required there; it signs its own hidden token)
//	CRR_WORKSPACES                prototype only: workspace ids whose rooms are recorded, comma-separated (required)
//	CRR_ROOMS                     prototype only: the room ids to record, comma-separated (required). The prototype
//	                              knows no room types or settings, so the rooms are listed by hand; * = every room of
//	                              CRR_WORKSPACES, private and temporary (guests) ones included
//	RECORDER_AGENT_ID             identity suffix, rec:<id>, [A-Za-z0-9._-] (default: the host name)
//	RECORDER_SPOOL_DIR            phrases (prototype) / phrases waiting for the API (default /spool)
//	RECORDER_SPOOL_MAX_MB         stop writing above this (default 2048)
//	RECORDER_SIZE_GATE_BYTES      a packet is speech above this payload size (default 12)
//	RECORDER_SPEECH_RUN           speech is this many consecutive packets above the gate (default 3 = 60 ms;
//	                              1 = every packet: a muted track's DTX refresh frames would pass)
//	RECORDER_PREROLL_MS           packets kept before the first speech packet (default 400)
//	RECORDER_PHRASE_GAP_MS        a phrase closes after this without speech (default 1000)
//	RECORDER_PHRASE_MAX_SEC       hard cut (default 25; cut on a 300 ms pause after max-5 s)
//	RECORDER_PHRASE_MIN_MS        phrases with less speech are dropped (default 400)
//	RECORDER_ACTIVE_SPEAKER_GATE  auto (phone lines and tracks without DTX) | always | off (default auto)
//	RECORDER_RECORD_SIP           prototype only: 1 = record phone lines too (ADR-0181 §3.2: only with ADR-0131
//	                              on; the API decides it per room)
//	RECORDER_SKIP_USERS           prototype only: user ids never recorded (the API sends who is recorded); bots are
//	                              skipped anyway by their connection's attribute (calab.bot)
//	RECORDER_MAX_ROOMS            default 200
//	RECORDER_POLL_SEC             prototype only: how often LiveKit is asked for rooms (default 5)
//	RECORDER_METRICS_ADDR         /metrics and /debug/pprof (default 127.0.0.1:9467; empty = off); loopback only:
//	                              pprof is unauthenticated
//	RECORDER_METRICS_PUBLIC       1 = allow a non-loopback RECORDER_METRICS_ADDR (a pod scraped by Prometheus;
//	                              the network policy must then keep it private)
//	RECORDER_STATS_SEC            period of the «recorder: stats» log line (default 60)
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/pprof"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/livekit/protocol/livekit"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

type config struct {
	livekitURL, lkKey, lkSecret string
	apiURL, agentToken          string // the API mode (API_URL set)
	workspaces, rooms           map[string]bool
	allRooms                    bool // CRR_ROOMS=*
	skipUsers                   map[string]bool
	agentID                     string
	spoolDir                    string
	spoolMaxMB                  int
	sizeGate                    int
	seg                         segConfig
	asGate                      string
	recordSIP                   bool
	maxRooms                    int
	poll                        time.Duration
	metricsAddr                 string
	statsEvery                  time.Duration
}

func idSet(v string) (map[string]bool, error) {
	out := map[string]bool{}
	for _, s := range strings.Split(v, ",") {
		if s = strings.TrimSpace(s); s == "" {
			continue
		}
		id, err := uuid.Parse(s)
		if err != nil {
			return nil, fmt.Errorf("%q is not a uuid", s)
		}
		out[id.String()] = true
	}
	return out, nil
}

func loadConfig(lookup func(string) (string, bool)) (config, error) {
	env := func(k string) string { v, _ := lookup(k); return v }
	var errs []error
	num := func(name string, def, lo, hi int) int {
		v := strings.TrimSpace(env(name))
		if v == "" {
			return def
		}
		n, err := strconv.Atoi(v)
		if err != nil || n < lo || n > hi {
			errs = append(errs, fmt.Errorf("%s must be an integer in [%d, %d]", name, lo, hi))
			return def
		}
		return n
	}
	c := config{livekitURL: env("LIVEKIT_URL"), lkKey: env("LIVEKIT_API_KEY"), lkSecret: env("LIVEKIT_API_SECRET"),
		apiURL: strings.TrimRight(strings.TrimSpace(env("API_URL")), "/"), agentToken: env("RECORDER_AGENT_TOKEN"),
		agentID: env("RECORDER_AGENT_ID"), spoolDir: env("RECORDER_SPOOL_DIR"), asGate: env("RECORDER_ACTIVE_SPEAKER_GATE"),
		recordSIP: env("RECORDER_RECORD_SIP") == "1", metricsAddr: "127.0.0.1:9467"}
	if v, ok := lookup("RECORDER_METRICS_ADDR"); ok {
		c.metricsAddr = strings.TrimSpace(v)
	}
	if err := checkMetricsAddr(c.metricsAddr, env("RECORDER_METRICS_PUBLIC") == "1"); err != nil {
		errs = append(errs, err)
	}
	var err error
	if c.apiURL != "" { // the API mode: the API gives rooms, tokens and who is recorded
		if c.livekitURL == "" || c.agentToken == "" {
			errs = append(errs, errors.New("LIVEKIT_URL and RECORDER_AGENT_TOKEN are required with API_URL"))
		}
		if !strings.HasPrefix(c.apiURL, "http://") && !strings.HasPrefix(c.apiURL, "https://") {
			errs = append(errs, errors.New("API_URL must be an http(s) URL"))
		}
	} else {
		if c.livekitURL == "" || c.lkKey == "" || c.lkSecret == "" {
			errs = append(errs, errors.New("LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET are required"))
		}
		if c.workspaces, err = idSet(env("CRR_WORKSPACES")); err != nil {
			errs = append(errs, fmt.Errorf("CRR_WORKSPACES: %w", err))
		} else if len(c.workspaces) == 0 {
			errs = append(errs, errors.New("CRR_WORKSPACES is required (the prototype records only listed workspaces)"))
		}
		// No default of «every room»: the prototype cannot tell a private or a temporary room (guests,
		// ADR-0181 §1) from an ordinary one, so recording a whole workspace is an explicit choice.
		if v := strings.TrimSpace(env("CRR_ROOMS")); v == "*" {
			c.allRooms, c.rooms = true, map[string]bool{}
		} else if c.rooms, err = idSet(v); err != nil {
			errs = append(errs, fmt.Errorf("CRR_ROOMS: %w", err))
		} else if len(c.rooms) == 0 {
			errs = append(errs, errors.New("CRR_ROOMS is required: room ids, or * for every room of CRR_WORKSPACES"))
		}
	}
	if c.skipUsers, err = idSet(env("RECORDER_SKIP_USERS")); err != nil {
		errs = append(errs, fmt.Errorf("RECORDER_SKIP_USERS: %w", err))
	}
	if c.agentID == "" {
		c.agentID, _ = os.Hostname()
	}
	if c.agentID == "" {
		c.agentID = "recorder"
	}
	if !validAgentID(c.agentID) {
		errs = append(errs, errors.New("RECORDER_AGENT_ID must be 1..64 of [A-Za-z0-9._-] (set it when the host name is not)"))
	}
	if c.spoolDir == "" {
		c.spoolDir = "/spool"
	}
	switch c.asGate {
	case "":
		c.asGate = "auto"
	case "auto", "always", "off":
	default:
		errs = append(errs, errors.New("RECORDER_ACTIVE_SPEAKER_GATE must be auto, always or off"))
	}
	c.spoolMaxMB = num("RECORDER_SPOOL_MAX_MB", 2048, 1, 1<<20)
	c.sizeGate = num("RECORDER_SIZE_GATE_BYTES", 12, 0, 1000)
	c.seg = defaultSegConfig()
	c.seg.Preroll = time.Duration(num("RECORDER_PREROLL_MS", 400, 0, 5000)) * time.Millisecond
	c.seg.Gap = time.Duration(num("RECORDER_PHRASE_GAP_MS", 1000, 200, 30000)) * time.Millisecond
	c.seg.HardMax = time.Duration(num("RECORDER_PHRASE_MAX_SEC", 25, 6, 600)) * time.Second
	c.seg.SoftMax = c.seg.HardMax - 5*time.Second
	c.seg.MinSpeech = time.Duration(num("RECORDER_PHRASE_MIN_MS", 400, 0, 10000)) * time.Millisecond
	c.seg.MinRun = num("RECORDER_SPEECH_RUN", 3, 1, 50)
	c.maxRooms = num("RECORDER_MAX_ROOMS", 200, 1, 10000)
	c.poll = time.Duration(num("RECORDER_POLL_SEC", 5, 1, 300)) * time.Second
	c.statsEvery = time.Duration(num("RECORDER_STATS_SEC", 60, 1, 3600)) * time.Second
	return c, errors.Join(errs...)
}

// match picks the configured rooms by their LiveKit name, ws_<workspace>_room_<room> (DM calls,
// phone rooms and the rest have other names and never match).
func (c *config) match(name string) (ws, rid string, ok bool) {
	rest, found := strings.CutPrefix(name, "ws_")
	if !found {
		return "", "", false
	}
	ws, rid, found = strings.Cut(rest, "_room_")
	if !found || !c.workspaces[ws] {
		return "", "", false
	}
	if c.allRooms {
		if id, err := uuid.Parse(rid); err != nil || id.String() != rid {
			return "", "", false
		}
	} else if !c.rooms[rid] {
		return "", "", false
	}
	return ws, rid, true
}

// checkMetricsAddr keeps /metrics and the unauthenticated /debug/pprof on loopback unless
// RECORDER_METRICS_PUBLIC=1: an empty host (":9467") or a routable one would publish them.
func checkMetricsAddr(addr string, public bool) error {
	if addr == "" || public {
		return nil
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("RECORDER_METRICS_ADDR: %w", err)
	}
	if host == "localhost" {
		return nil
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return nil
	}
	return errors.New("RECORDER_METRICS_ADDR must be a loopback address (pprof is open); RECORDER_METRICS_PUBLIC=1 allows others")
}

// attrBot is rtc.AttrBot (the recorder does not import the API's packages; a test keeps them equal).
const attrBot = "calab.bot"

// isBot: the participant is a bot's voice connection (its token's attribute, rtc.AttrBot). A bot
// is never recorded (ADR-0181 §3.2) and does not keep the recorder in a room.
func isBot(attrs map[string]string) bool { return attrs[attrBot] == "1" }

// person tells a recorded author: a device "<user>:<session>" (or its companion, which never
// publishes a microphone) of a standard participant that is not a bot, or a phone line with
// RECORDER_RECORD_SIP. Everything else — egress, agents, the IVR, other recorders — is not a person.
func (c *config) person(identity string, kind livekit.ParticipantInfo_Kind, attrs map[string]string) (string, bool) {
	if isBot(attrs) {
		return "", false
	}
	switch kind {
	case livekit.ParticipantInfo_SIP:
		return "sip", c.recordSIP
	case livekit.ParticipantInfo_STANDARD:
	default:
		return "", false
	}
	parts := strings.Split(identity, ":")
	if len(parts) != 2 && (len(parts) != 3 || parts[2] != "web") {
		return "", false
	}
	u, err1 := uuid.Parse(parts[0])
	_, err2 := uuid.Parse(parts[1])
	if err1 != nil || err2 != nil || c.skipUsers[u.String()] {
		return "", false
	}
	return "user", true
}

// anyone tells a person in the room for leaving it (not for recording): a device, its companion
// or a phone line — the API's list of identities may lag behind someone who just came. A bot is
// not a person.
func anyone(identity string, kind livekit.ParticipantInfo_Kind, attrs map[string]string) bool {
	if isBot(attrs) {
		return false
	}
	if kind == livekit.ParticipantInfo_SIP {
		return true
	}
	if kind != livekit.ParticipantInfo_STANDARD {
		return false
	}
	parts := strings.Split(identity, ":")
	if len(parts) != 2 && (len(parts) != 3 || parts[2] != "web") {
		return false
	}
	_, err1 := uuid.Parse(parts[0])
	_, err2 := uuid.Parse(parts[1])
	return err1 == nil && err2 == nil
}

// validAgentID: the identity suffix rec:<id> and the API's agent key — short and plain.
func validAgentID(id string) bool {
	if id == "" || len(id) > 64 {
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

// parseRoomName splits a LiveKit room name ws_<workspace>_room_<room>.
func parseRoomName(name string) (ws, rid string) {
	rest, _ := strings.CutPrefix(name, "ws_")
	ws, rid, _ = strings.Cut(rest, "_room_")
	return ws, rid
}

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	cfg, err := loadConfig(os.LookupEnv)
	if err != nil {
		slog.Error("recorder: config", "err", err)
		os.Exit(2)
	}
	sp, err := newSpool(cfg.spoolDir, int64(cfg.spoolMaxMB)<<20)
	if err != nil {
		slog.Error("recorder: spool", "dir", cfg.spoolDir, "err", err)
		os.Exit(1)
	}
	met := newMetrics()
	met.spoolBytes.Set(float64(sp.Size()))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if cfg.metricsAddr != "" {
		go serveMetrics(ctx, cfg.metricsAddr, met)
	}
	m := newManager(cfg, sp, met)
	written := make(chan struct{})
	go m.writer(written)
	statsDone := make(chan struct{})
	go met.logStats(cfg.statsEvery, statsDone, m.roomCount, func() int { return int(m.tracks.Load()) })
	slog.Info("recorder: started", "identity", m.identity, "api", cfg.apiURL != "", "workspaces", len(cfg.workspaces),
		"rooms", len(cfg.rooms), "spool", cfg.spoolDir, "gate_bytes", cfg.sizeGate, "active_speaker_gate", cfg.asGate)
	if m.api != nil {
		m.runAgent(ctx)
	} else {
		m.run(ctx)
	}
	m.shutdown(written)
	close(statsDone)
}

// shutdown leaves every room and waits (≤ 10 s) for the open phrases to be written (to the
// spool in the API mode: they are sent after the next start).
func (m *manager) shutdown(written <-chan struct{}) {
	m.draining.Store(true)
	m.closeAll()
	readers := make(chan struct{})
	go func() { m.readers.Wait(); close(readers) }()
	select {
	case <-readers:
		if m.api != nil {
			m.flushSpeech() // the readers' last spans are in: to the spool
		}
		m.sendMu.Lock()
		m.stopped = true
		close(m.phrases)
		m.sendMu.Unlock()
		select {
		case <-written:
		case <-time.After(10 * time.Second):
		}
	case <-time.After(10 * time.Second):
		slog.Warn("recorder: track readers did not end, open phrases are lost")
	}
}

func serveMetrics(ctx context.Context, addr string, met *metrics) {
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", promhttp.HandlerFor(met.reg, promhttp.HandlerOpts{}))
	mux.HandleFunc("/debug/pprof/", pprof.Index)
	mux.HandleFunc("/debug/pprof/profile", pprof.Profile)
	mux.HandleFunc("/debug/pprof/trace", pprof.Trace)
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second,
		BaseContext: func(net.Listener) context.Context { return ctx }}
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		slog.Warn("recorder: metrics listener", "addr", addr, "err", err)
	}
}

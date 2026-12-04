// Command recorder is the stage 1 prototype of continuous room recording (ADR-0181 §3, §10
// stage 1): a hidden LiveKit participant (canSubscribe, no publishing) joins the configured
// rooms while people are in them, reads every person's microphone as Opus RTP without decoding,
// gates speech by packet size (Opus DTX) and LiveKit's ActiveSpeakers, cuts phrases per author
// and writes each to RECORDER_SPOOL_DIR/<room>/<identity>/<ts>.ogg with a .json beside it.
// It measures what stage 1 is for: the share of speech in room hours, phrase lengths, dropped
// short phrases, packets per second, CPU and RSS.
//
// Not in the prototype (stage 3): leases in Postgres, the API agent socket, phrase upload,
// recognition, rights. The recorder mints its own token with the LiveKit key instead of getting
// one from the API, and picks rooms by their LiveKit names (ws_<workspace>_room_<room>).
//
// The LiveKit client (livekit/server-sdk-go, pion) lives only in this binary and cmd/ivr; the
// API stays without it (ADR-0013).
//
// Environment:
//
//	LIVEKIT_URL                   e.g. ws://127.0.0.1:7880 (required)
//	LIVEKIT_API_KEY, LIVEKIT_API_SECRET  (required; the prototype signs its own hidden token)
//	CRR_WORKSPACES                workspace ids whose rooms are recorded, comma-separated (required)
//	CRR_ROOMS                     the room ids to record, comma-separated (required). The prototype knows no room
//	                              types or settings, so the rooms are listed by hand; * = every room of
//	                              CRR_WORKSPACES, private and temporary (guests) ones included
//	RECORDER_AGENT_ID             identity suffix, rec:<id> (default: the host name)
//	RECORDER_SPOOL_DIR            phrases (default /spool)
//	RECORDER_SPOOL_MAX_MB         stop writing above this (default 2048)
//	RECORDER_SIZE_GATE_BYTES      a packet is speech above this payload size (default 12)
//	RECORDER_PREROLL_MS           packets kept before the first speech packet (default 400)
//	RECORDER_PHRASE_GAP_MS        a phrase closes after this without speech (default 1000)
//	RECORDER_PHRASE_MAX_SEC       hard cut (default 25; cut on a 300 ms pause after max-5 s)
//	RECORDER_PHRASE_MIN_MS        phrases with less speech are dropped (default 400)
//	RECORDER_ACTIVE_SPEAKER_GATE  auto (phone lines and tracks without DTX) | always | off (default auto)
//	RECORDER_RECORD_SIP           1 = record phone lines too (ADR-0181 §3.2: only with ADR-0131 on)
//	RECORDER_SKIP_USERS           user ids never recorded (bots: their identity looks like a person's)
//	RECORDER_MAX_ROOMS            default 200
//	RECORDER_POLL_SEC             how often LiveKit is asked for rooms (default 5)
//	RECORDER_METRICS_ADDR         /metrics and /debug/pprof (default 127.0.0.1:9467; empty = off)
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
		agentID: env("RECORDER_AGENT_ID"), spoolDir: env("RECORDER_SPOOL_DIR"), asGate: env("RECORDER_ACTIVE_SPEAKER_GATE"),
		recordSIP: env("RECORDER_RECORD_SIP") == "1", metricsAddr: "127.0.0.1:9467"}
	if v, ok := lookup("RECORDER_METRICS_ADDR"); ok {
		c.metricsAddr = v
	}
	if c.livekitURL == "" || c.lkKey == "" || c.lkSecret == "" {
		errs = append(errs, errors.New("LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET are required"))
	}
	var err error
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
	if c.skipUsers, err = idSet(env("RECORDER_SKIP_USERS")); err != nil {
		errs = append(errs, fmt.Errorf("RECORDER_SKIP_USERS: %w", err))
	}
	if c.agentID == "" {
		c.agentID, _ = os.Hostname()
	}
	if c.agentID == "" {
		c.agentID = "recorder"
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

// person tells a recorded author: a device "<user>:<session>" (or its companion, which never
// publishes a microphone) of a standard participant, or a phone line with RECORDER_RECORD_SIP.
// Everything else — egress, agents, the IVR, other recorders — is not a person.
func (c *config) person(identity string, kind livekit.ParticipantInfo_Kind) (string, bool) {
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
	slog.Info("recorder: started", "identity", m.identity, "workspaces", len(cfg.workspaces), "rooms", len(cfg.rooms),
		"spool", cfg.spoolDir, "gate_bytes", cfg.sizeGate, "active_speaker_gate", cfg.asGate)
	m.run(ctx)
	m.shutdown(written)
	close(statsDone)
}

// shutdown leaves every room and waits (≤ 10 s) for the open phrases to be written.
func (m *manager) shutdown(written <-chan struct{}) {
	m.closeAll()
	readers := make(chan struct{})
	go func() { m.readers.Wait(); close(readers) }()
	select {
	case <-readers:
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

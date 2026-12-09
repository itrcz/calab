// Package conversations is the server side of continuous room recording, mode A (ADR-0181 §3–§7):
// the recorders' endpoint and room leases, the phrase intake, conversations and presence, the
// recognition queue, transcripts and summaries, and retention. The rule of which rooms are
// recorded is crr.Mode; this package only runs it.
//
//   - Agents (agents.go): a recorder (cmd/recorder) holds a WebSocket to any API replica,
//     GET /api/internal/recorder-agent with RECORDER_AGENT_TOKEN; commands go through the Redis
//     channel crr:cmd and the replica holding the socket writes them (like the IVR worker).
//   - Leases (sweep.go): crr_room_leases in Postgres are the ownership and the fencing token
//     (generation). One sweeper at a time (an advisory lock) assigns the rooms to record — mode A
//     on and people in the voice — to the least loaded live agent, revokes rooms whose recording
//     went off and keeps presence and conversation statuses.
//   - Intake (intake.go): PUT /api/internal/recorder/phrases/{id}, idempotent by the recorder's
//     uuidv7; the audio goes to the files store (in the workspace's quota, not the Disk). Only
//     rooms in mode A give phrases.
//   - Speech times (speech.go): POST /api/internal/recorder/speech/{batch} — while a recording
//     of ADR-0025 is in progress the recorder reports who spoke when (CRR_MEETING_SPEECH, ADR-0181
//     addendum 2026-12-08); the recording pipeline names the transcript's speakers by them.
//   - Recognition (asr.go): crr_phrases is the queue, an OpenAI-compatible transcription API
//     (CRR_ASR_URL, Parakeet in Grom Voice), AIMD concurrency per replica.
//   - Summaries (summary.go) through the workspace's AI integration (ai.Service), retention
//     (retention.go) by the workspace's terms.
package conversations

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/redis/rueidis"

	"github.com/calaba/calaba/server/internal/blob"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/events"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/voice"
)

// Config is the pipeline's part of the environment (ADR-0181 §11).
type Config struct {
	// AgentToken is RECORDER_AGENT_TOKEN; "" = the recorder endpoints answer 404.
	AgentToken string
	// Gap is CRR_CONVERSATION_GAP: a conversation closes after this long without speech.
	Gap time.Duration
	// ASR is CRR_ASR: false = phrases are kept without recognition.
	ASR bool
	// ASRURL, ASRModel, ASRKey: the OpenAI-compatible transcription API (CRR_ASR_URL, …).
	ASRURL, ASRModel, ASRKey string
	// ASRConcurrency is CRR_ASR_CONCURRENCY: requests at once per replica (the AIMD ceiling).
	ASRConcurrency int
	// ASRMaxLag is CRR_ASR_MAX_LAG: an older pending phrase raises calaba_crr_asr_lagging.
	ASRMaxLag time.Duration
	// SummaryModel is CRR_SUMMARY_MODEL: the summary model on GPTunneL ("" = the workspace's).
	SummaryModel string
	// Zone is the zone of the [hh:mm] of transcripts (workspaces have none of their own).
	Zone *time.Location
	// MeetingSpeech is CRR_MEETING_SPEECH shadow|on (ADR-0181 addendum 2026-12-08): while a
	// recording of ADR-0025 is in progress the recorder is in the room and reports only speech
	// times (no phrases outside mode A); false = the recorder never joins for a recording.
	MeetingSpeech bool
	// EmbedConcurrency is CRR_EMBED_CONCURRENCY: embedding requests at once per replica (the AIMD
	// ceiling).
	EmbedConcurrency int
	// RAGWorkspaces: where RAG over the archive runs (CRR_RAG on: CRR_WORKSPACES; ADR-0186 §8);
	// empty = nowhere — no chunks are cut.
	RAGWorkspaces []uuid.UUID
}

// Summarizer asks the workspace's AI for a summary: the system prompt and the transcript in,
// the answer and the model that gave it out. ErrNoAI: the workspace has no AI to ask.
type Summarizer func(ctx context.Context, ws uuid.UUID, system, transcript string) (text, model string, err error)

// ErrNoAI is a Summarizer's answer for a workspace without a ready AI integration (or a plan
// without AI): the conversation is done without a summary.
var ErrNoAI = errors.New("conversations: the workspace has no AI")

// Service is the pipeline on one API replica.
type Service struct {
	cfg    Config
	db     *db.DB
	redis  rueidis.Client
	store  blob.Store
	policy *crr.Policy
	voice  voice.Store

	// Reserve takes size bytes of the workspace's storage quota inside the caller's transaction
	// (files.Service.ReserveWorkspace); NoRoom tells its refusal for lack of space. nil = no
	// quota.
	Reserve func(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, size int64) error
	NoRoom  func(error) bool
	// Token mints the recorder's LiveKit token for a room (rtc.RecorderToken); nil = no LiveKit:
	// no room is assigned.
	Token func(livekitRoom, agent string) (string, error)
	// Summarize writes summaries; nil = conversations get none.
	Summarize Summarizer
	// Events publishes ROOM_CONVERSATION (notify.go); nil = none.
	Events events.Publisher

	hub  *hub
	asr  *asrClient
	aimd *aimd
	// embedAIMD: the concurrency of embedding requests (CRR_EMBED_CONCURRENCY).
	embedAIMD *aimd
	kick      chan struct{}
	wake      chan struct{} // new phrases: the ASR loop looks at once

	mu      sync.Mutex
	sent    map[uuid.UUID]sentIDs   // room → the identities last sent to its agent (any replica: noteCommand)
	unowned map[uuid.UUID]time.Time // room → since when it should be recorded and is not
	// incapable: meeting rooms waiting for a recorder with no_audio (logged once each).
	incapable map[uuid.UUID]bool
	// rag: SetRAGWorkspaces over cfg.RAGWorkspaces.
	rag atomic.Pointer[[]uuid.UUID]
	// vec: the vector index of the chunks (SetVectors; vectors.go).
	vec atomic.Pointer[Index]
}

// New wires the service; deps the app sets afterwards: Reserve/NoRoom, Token, Summarize.
func New(cfg Config, d *db.DB, r rueidis.Client, store blob.Store, policy *crr.Policy, v voice.Store) *Service {
	if cfg.Gap <= 0 {
		cfg.Gap = 10 * time.Minute
	}
	if cfg.ASRConcurrency <= 0 {
		cfg.ASRConcurrency = 4
	}
	if cfg.EmbedConcurrency <= 0 {
		cfg.EmbedConcurrency = 2
	}
	if cfg.ASRMaxLag <= 0 {
		cfg.ASRMaxLag = 6 * time.Hour
	}
	if cfg.Zone == nil {
		cfg.Zone = time.UTC
	}
	s := &Service{cfg: cfg, db: d, redis: r, store: store, policy: policy, voice: v,
		kick: make(chan struct{}, 1), wake: make(chan struct{}, 1),
		sent: map[uuid.UUID]sentIDs{}, unowned: map[uuid.UUID]time.Time{},
		incapable: map[uuid.UUID]bool{}}
	s.hub = &hub{s: s, conns: map[string]*agentConn{}}
	if cfg.ASR && cfg.ASRURL != "" {
		s.asr = newASRClient(cfg.ASRURL, cfg.ASRModel, cfg.ASRKey)
	}
	s.aimd = newAIMD(cfg.ASRConcurrency, metricASRLimit)
	s.embedAIMD = newAIMD(cfg.EmbedConcurrency, metricEmbedLimit)
	return s
}

// Routes registers the recorder's endpoints (no user authentication: the recorder's token).
func (s *Service) Routes(mux httpx.Router) {
	s.hub.routes(mux)
	s.intakeRoutes(mux)
}

// Kick asks this replica's sweeper for a pass now (a recording setting changed, an agent came).
func (s *Service) Kick() {
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

// write runs one generated mutation behind the database's write boundary (db.GuardValue: a
// classified request's admission; the pipeline's own jobs carry none).
func (s *Service) write(ctx context.Context, fn func(q *sqlc.Queries) error) error {
	_, err := db.GuardValue(ctx, s.db, func(q *sqlc.Queries) (struct{}, error) { return struct{}{}, fn(q) })
	return err
}

func (s *Service) wakeASR() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// Run starts the background work until ctx ends: command delivery, the sweeper, recognition,
// summaries, retention and the queue metrics. The sweeper also runs with CRR_ENABLED=off (it
// takes every room back from the recorders); what was recorded is still recognized, summarized
// and expired.
func (s *Service) Run(ctx context.Context) {
	if s.cfg.AgentToken != "" {
		go s.hub.run(ctx)
	}
	go s.loop(ctx, sweepEvery, s.kick, s.Sweep)
	go s.loop(ctx, summaryEvery, nil, s.Transcripts)
	go s.loop(ctx, retentionEvery, nil, s.Retention)
	go s.loop(ctx, queueMetricsEvery, nil, s.queueMetrics)
	if len(s.cfg.RAGWorkspaces) > 0 {
		go s.loop(ctx, chunkEvery, nil, s.Chunks)
		if s.vectors().Semantic() {
			go s.embedLoop(ctx)
			go s.loop(ctx, reconcileEvery, nil, s.Reconcile)
		}
	}
	if s.vectors() != nil {
		// Deletions go on while Qdrant is configured, whatever CRR_RAG says (ADR-0186 §4).
		go s.loop(ctx, vectorDeleteEvery, nil, s.VectorDeletes)
	}
	if s.asr != nil {
		go s.asrLoop(ctx)
	} else {
		slog.InfoContext(ctx, "crr: recognition off (CRR_ASR=off or no CRR_ASR_URL): phrases are kept unrecognized")
	}
}

func (s *Service) loop(ctx context.Context, every time.Duration, kick <-chan struct{}, fn func(context.Context)) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		fn(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-kick:
		}
	}
}

const (
	sweepEvery        = 5 * time.Second
	summaryEvery      = 5 * time.Second
	retentionEvery    = time.Hour
	queueMetricsEvery = 15 * time.Second
	notifyTimeout     = 3 * time.Second
)

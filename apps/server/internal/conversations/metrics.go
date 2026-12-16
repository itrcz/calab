package conversations

import (
	"context"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// The API's metrics of continuous recording (ADR-0181 §11); the recorder exports its own
// (rooms, tracks, room and speech seconds, phrases by result, spool).
var (
	metricChunkPasses = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_chunk_conversations_total",
		Help: "Conversations cut into RAG chunks (ADR-0186), by result: ok, error."}, []string{"result"})
	metricChunks = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_chunks_total",
		Help: "RAG chunks by result of a cut: new, kept (unchanged on a re-cut), gone (replaced or vanished), short (new, under 200 characters)."},
		[]string{"result"})
	metricLeased = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_leased_rooms",
		Help: "Rooms a recorder holds a live lease of (the sweeping replica's view)."})
	metricUnowned = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_unowned_rooms",
		Help: "Rooms that should be recorded and have had no recorder for over a minute."})
	metricIncapable = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_meetings_without_capable_recorder",
		Help: "Recorded meeting rooms left without a recorder: no live one understands no_audio (older recorders)."})
	metricAgents = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_agents",
		Help: "Recorders connected to this replica."})
	metricReceived = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_phrases_received_total",
		Help: "Phrase uploads by result: stored, duplicate, no_quota (stored, audio kept only until recognized), stale, rejected, later (the room is leaving mode A), error."},
		[]string{"result"})
	metricQueueDepth = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_asr_queue_depth",
		Help: "Phrases waiting for recognition (pending or leased)."})
	metricOldest = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_asr_oldest_pending_seconds",
		Help: "Age of the oldest phrase waiting for recognition."})
	metricLagging = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_asr_lagging",
		Help: "1 when the oldest waiting phrase is older than CRR_ASR_MAX_LAG."})
	metricRTF = promauto.NewHistogram(prometheus.HistogramOpts{Name: "calaba_crr_asr_rtf",
		Help:    "Speed of recognition: seconds of audio per second of the request.",
		Buckets: []float64{1, 2, 5, 10, 20, 40, 80, 160}})
	metricASRRequests = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_asr_requests_total",
		Help: "Recognition requests by HTTP status (network = no answer)."}, []string{"code"})
	metricASRPhrases = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_asr_phrases_total",
		Help: "Recognized phrases by outcome: done, failed, skipped, retry, suspect (the answer looked like another language), noise (non-speech garbage blanked), empty (done without text: deleted with its audio, noise included)."},
		[]string{"result"})
	// The empty share (ADR-0181, note of 2026-12-16): phrases recognized as empty are deleted with
	// their audio, so a recognizer that answers empty text for real speech loses it for good — an
	// alert on a sharp rise of result="empty" against the sum is the guard. Per workspace: the
	// recorded workspaces are few (the key of continuous recording, CRR_WORKSPACES).
	metricRecognized = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_recognized_phrases_total",
		Help: "Phrases recognized for good (done) by workspace and result: text, empty (deleted with its audio)."},
		[]string{"workspace", "result"})
	metricRecognizedAudio = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_recognized_audio_seconds_total",
		Help: "Audio of the phrases recognized for good (done) by workspace and result: text, empty (deleted with its audio)."},
		[]string{"workspace", "result"})
	metricASRLimit = promauto.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_asr_concurrency",
		Help: "The AIMD limit of recognition requests at once on this replica."})
	metricSummaries = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_summaries_total",
		Help: "Conversation summaries by result: ok, short (no summary needed), no_ai, retry, failed."}, []string{"result"})
	metricConversations = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_conversations_total",
		Help: "Conversations opened, closed, and dropped as empty (no phrase recognized as words)."}, []string{"event"})
	metricSpans = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_speech_spans_total",
		Help: "Speech spans of recorded meetings (ADR-0181 addendum 2026-12-08) by result: stored, duplicate, outside (no recording then), unknown (not a person, or a phone line that is not recorded or has no call), stale."},
		[]string{"result"})
)

func init() {
	for _, r := range []string{"stored", "duplicate", "no_quota", "stale", "rejected", "later", "error"} {
		metricReceived.WithLabelValues(r)
	}
	for _, r := range []string{"done", "failed", "skipped", "retry", "suspect", "noise", "empty"} {
		metricASRPhrases.WithLabelValues(r)
	}
	for _, r := range []string{"ok", "short", "no_ai", "retry", "failed"} {
		metricSummaries.WithLabelValues(r)
	}
	for _, r := range []string{"stored", "duplicate", "outside", "unknown", "stale"} {
		metricSpans.WithLabelValues(r)
	}
}

// recognized counts a phrase recognized for good in the empty share.
func recognized(p sqlc.CrrPhrase, empty bool) {
	result := "text"
	if empty {
		result = "empty"
		metricASRPhrases.WithLabelValues("empty").Inc()
	}
	ws := p.WorkspaceID.String()
	metricRecognized.WithLabelValues(ws, result).Inc()
	metricRecognizedAudio.WithLabelValues(ws, result).Add(float64(p.DurationMs) / 1000)
}

// queueMetrics refreshes the recognition queue gauges (every replica: alert on the max).
func (s *Service) queueMetrics(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	q, err := s.db.Q.CrrASRQueue(ctx)
	if err != nil {
		if ctx.Err() == nil {
			slog.WarnContext(ctx, "crr: queue metrics", "err", err)
		}
		return
	}
	metricQueueDepth.Set(float64(q.Depth))
	metricOldest.Set(q.OldestSeconds)
	lag := 0.0
	if q.OldestSeconds > s.cfg.ASRMaxLag.Seconds() {
		lag = 1
		if s.asr != nil {
			slog.WarnContext(ctx, "crr: recognition lags behind CRR_ASR_MAX_LAG", "oldest_seconds", int64(q.OldestSeconds), "depth", q.Depth)
		}
	}
	metricLagging.Set(lag)
	if s.vectors() != nil {
		s.vectorMetrics(ctx)
	}
}

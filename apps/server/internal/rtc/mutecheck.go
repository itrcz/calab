package rtc

// Mute mismatch detection (CBF-330, follow-up of CBF-327): a device that declared mute
// (VoiceState.muted, PATCH /api/voice/self) must not keep a live microphone track in LiveKit.
// Some time after the declaration the server compares the two and counts a mismatch in
// calaba_voice_mute_mismatch_total with one warn log line. Detection only: nothing is muted
// and nobody hears anything different.
//
// What «declared muted» is: the device's SessionState.Muted. The client sets it only for an
// explicit mute (self-mute, deafen) and those also call LiveKit track.mute(); the VAD gate and
// push-to-talk toggle mediaStreamTrack.enabled and never PATCH muted (docs/02), so in normal
// PTT / VAD use the declaration is «not muted» and no check is even scheduled. A moderator
// mute mutes the track server-side, so a server-muted device whose track is muted is fine.
//
// Best effort, per instance (the server is stateless): a timer per device on the instance that
// saw the trigger. Repeated triggers of one device restart its timer (one LiveKit call after a
// mute / unmute storm settles), the pending checks are bounded, the check reads the declared
// state at fire time (unmuted within the delay = not counted), LiveKit errors and a device that
// left are ignored, shutdown stops the timers and waits for checks in flight.

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"

	"github.com/calaba/calaba/server/internal/voice"
)

// Triggers of a check (the metric's label).
const (
	muteTriggerPatch   = "patch"   // PATCH /api/voice/self with muted=true
	muteTriggerWebhook = "webhook" // track_published of a live mic while the device was muted
)

var metricMuteMismatch = promauto.NewCounterVec(prometheus.CounterOpts{
	Namespace: "calaba", Subsystem: "voice", Name: "mute_mismatch_total",
	Help: "Devices that declared mute but kept a live (not muted) LiveKit microphone track at the delayed check (CBF-330), by trigger: patch, webhook.",
}, []string{"trigger"})

func init() {
	// Both series exist from the start: a rate over a missing series is no data, not zero.
	metricMuteMismatch.WithLabelValues(muteTriggerPatch)
	metricMuteMismatch.WithLabelValues(muteTriggerWebhook)
}

// muteMaxPending bounds the scheduled checks of an instance; triggers beyond it are dropped.
const muteMaxPending = 1024

// muteCheckTimeout bounds one check (a Redis read and a LiveKit call).
const muteCheckTimeout = 5 * time.Second

// muteKey is one device in one voice room.
type muteKey struct{ wid, rid, uid, sid uuid.UUID }

// muteDeclared reads a device's current declared state: muted (VoiceState.muted of the device
// in rid, connected), whether a moderator muted the user; ok=false: the device is not in rid
// (left, moved, pending, held for a lost connection, parked for a phone call) or unknown.
type muteDeclared func(ctx context.Context, k muteKey) (muted, serverMuted, ok bool)

// muteTimer is the part of *time.Timer the watch uses (tests drive a fake clock).
type muteTimer interface{ Stop() bool }

type muteCheck struct {
	timer   muteTimer
	trigger string
	client  string
}

type muteWatch struct {
	delay    time.Duration
	lk       LiveKit
	declared muteDeclared
	after    func(d time.Duration, f func()) muteTimer

	mu      sync.Mutex
	ctx     context.Context // set by run; nil = not running: schedule does nothing
	stopped bool
	pending map[muteKey]*muteCheck
	running sync.WaitGroup // checks in flight
}

// newMuteWatch returns the watch; delay 0 turns it off.
func newMuteWatch(delay time.Duration, lk LiveKit, declared muteDeclared) *muteWatch {
	return &muteWatch{
		delay: delay, lk: lk, declared: declared,
		after:   func(d time.Duration, f func()) muteTimer { return time.AfterFunc(d, f) },
		pending: map[muteKey]*muteCheck{},
	}
}

// RunMuteChecks enables the delayed mute-mismatch checks until ctx is done, then stops the
// pending ones and waits for those in flight.
func (s *Service) RunMuteChecks(ctx context.Context) { s.mutes.run(ctx) }

func (w *muteWatch) run(ctx context.Context) {
	if w == nil || w.delay <= 0 {
		return
	}
	w.mu.Lock()
	w.ctx = ctx
	w.mu.Unlock()
	<-ctx.Done()
	w.mu.Lock()
	w.stopped = true
	for k, c := range w.pending {
		c.timer.Stop()
		delete(w.pending, k)
	}
	w.mu.Unlock()
	w.running.Wait()
}

// schedule arms (or restarts) the check of a device. Cheap and non-blocking: the hot path
// only takes the lock and resets a timer. client: the User-Agent of the request, if any.
func (w *muteWatch) schedule(k muteKey, trigger, client string) {
	if w == nil || w.delay <= 0 {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.ctx == nil || w.stopped {
		return
	}
	if old, ok := w.pending[k]; ok {
		old.timer.Stop() // a storm of one device: one check, after it settles
	} else if len(w.pending) >= muteMaxPending {
		return
	}
	if len(client) > 200 {
		client = client[:200]
	}
	c := &muteCheck{trigger: trigger, client: client}
	c.timer = w.after(w.delay, func() { w.fire(k, c) })
	w.pending[k] = c
}

// fire runs one due check, unless it was replaced (a newer trigger) or the watch stopped.
func (w *muteWatch) fire(k muteKey, c *muteCheck) {
	w.mu.Lock()
	if w.stopped || w.pending[k] != c {
		w.mu.Unlock()
		return
	}
	delete(w.pending, k)
	w.running.Add(1)
	ctx := w.ctx
	w.mu.Unlock()
	defer w.running.Done()
	ctx, cancel := context.WithTimeout(ctx, muteCheckTimeout)
	defer cancel()
	w.check(ctx, k, c)
}

// check compares the declared state with LiveKit now and counts a mismatch.
func (w *muteWatch) check(ctx context.Context, k muteKey, c *muteCheck) {
	muted, serverMuted, ok := w.declared(ctx, k)
	if !ok || !muted {
		return // unmuted within the delay, or the device is gone
	}
	p, err := w.lk.GetParticipant(ctx, voice.RoomName(k.wid, k.rid), voice.Identity(k.uid, k.sid))
	if err != nil || p == nil {
		return // left (not_found) or LiveKit unavailable: best effort, no noise
	}
	live := ""
	for _, t := range p.Tracks {
		if t.Source == SourceMicrophone && !t.Muted {
			live = t.Sid
			break
		}
	}
	if live == "" {
		return // muted, or no microphone published (listen-only)
	}
	metricMuteMismatch.WithLabelValues(c.trigger).Inc()
	slog.WarnContext(ctx, "voice mute mismatch: the device declared mute, its LiveKit microphone track is live",
		"user", k.uid, "session", k.sid, "room", k.rid, "workspace", k.wid, "trigger", c.trigger,
		"track", live, "server_muted", serverMuted, "client", c.client)
}

// declaredMute is the muteDeclared of the service: the device's session state (one HGET), and
// the server mute only when the device is muted.
func (s *Service) declaredMute(ctx context.Context, k muteKey) (muted, serverMuted, ok bool) {
	st, err := s.voice.Session(ctx, k.wid, k.uid, k.sid)
	if err != nil || st == nil || st.RoomID != k.rid || st.Pending || st.Lost || st.OnPhone {
		return false, false, false
	}
	if !st.Muted {
		return false, false, true
	}
	sm, err := s.voice.ServerMuted(ctx, k.wid, k.uid)
	return true, sm && err == nil, true
}

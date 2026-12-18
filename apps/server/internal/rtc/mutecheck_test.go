package rtc

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	dto "github.com/prometheus/client_model/go"

	"github.com/calaba/calaba/server/internal/voice"
)

// muteLK answers GetParticipant from a map identity -> participant and counts the calls.
type muteLK struct {
	LiveKit // other methods unused (nil: panic)
	mu      sync.Mutex
	people  map[string]*Participant
	calls   int
	block   chan struct{} // non-nil: GetParticipant waits for it or ctx
}

func (f *muteLK) GetParticipant(ctx context.Context, _, identity string) (*Participant, error) {
	f.mu.Lock()
	f.calls++
	p, block := f.people[identity], f.block
	f.mu.Unlock()
	if block != nil {
		select {
		case <-block:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if p == nil {
		return nil, &Error{Status: 404, Code: "not_found"}
	}
	return p, nil
}

func (f *muteLK) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

// fakeClock collects the armed timers; fireAll runs the live ones.
type fakeClock struct {
	mu     sync.Mutex
	timers []*fakeTimer
}

type fakeTimer struct {
	mu      sync.Mutex
	f       func()
	stopped bool
}

func (t *fakeTimer) Stop() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	was := !t.stopped
	t.stopped = true
	return was
}

func (c *fakeClock) after(_ time.Duration, f func()) muteTimer {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeTimer{f: f}
	c.timers = append(c.timers, t)
	return t
}

func (c *fakeClock) live() []*fakeTimer {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []*fakeTimer
	for _, t := range c.timers {
		t.mu.Lock()
		if !t.stopped {
			out = append(out, t)
		}
		t.mu.Unlock()
	}
	return out
}

func (c *fakeClock) fireAll() {
	for _, t := range c.live() {
		t.mu.Lock()
		t.stopped = true
		t.mu.Unlock()
		t.f()
	}
}

type muteFixture struct {
	w     *muteWatch
	lk    *muteLK
	clock *fakeClock
	k     muteKey
	mu    sync.Mutex
	muted bool // the device's declared state
	in    bool // the device is in the room
}

func newMuteFixture(t *testing.T) (*muteFixture, context.CancelFunc, chan struct{}) {
	t.Helper()
	f := &muteFixture{lk: &muteLK{people: map[string]*Participant{}}, clock: &fakeClock{},
		k: muteKey{wid: uuid.New(), rid: uuid.New(), uid: uuid.New(), sid: uuid.New()}, in: true}
	f.w = newMuteWatch(3*time.Second, f.lk, func(context.Context, muteKey) (bool, bool, bool) {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.muted, false, f.in
	})
	f.w.after = f.clock.after
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { f.w.run(ctx); close(done) }()
	// run sets the context asynchronously: wait until scheduling is live.
	deadline := time.Now().Add(2 * time.Second)
	for {
		f.w.mu.Lock()
		ready := f.w.ctx != nil
		f.w.mu.Unlock()
		if ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("mute watch did not start")
		}
		time.Sleep(time.Millisecond)
	}
	t.Cleanup(func() { cancel(); <-done })
	return f, cancel, done
}

func (f *muteFixture) declare(muted bool) {
	f.mu.Lock()
	f.muted = muted
	f.mu.Unlock()
}

func (f *muteFixture) publish(micMuted bool) {
	f.lk.mu.Lock()
	f.lk.people[voice.Identity(f.k.uid, f.k.sid)] = &Participant{Identity: voice.Identity(f.k.uid, f.k.sid),
		Tracks: []Track{{Sid: "TR_cam", Source: SourceCamera}, {Sid: "TR_mic", Source: SourceMicrophone, Muted: micMuted}}}
	f.lk.mu.Unlock()
}

func mismatches(trigger string) float64 {
	var m dto.Metric
	if err := metricMuteMismatch.WithLabelValues(trigger).Write(&m); err != nil {
		panic(err)
	}
	return m.GetCounter().GetValue()
}

func TestMuteMismatchCountedOnce(t *testing.T) {
	f, _, _ := newMuteFixture(t)
	f.declare(true)
	f.publish(false) // declared muted, live mic: the CBF-327 leak
	before := mismatches(muteTriggerPatch)
	f.w.schedule(f.k, muteTriggerPatch, "Calab/4.47.1")
	f.clock.fireAll()
	f.clock.fireAll() // nothing left to fire
	if got := mismatches(muteTriggerPatch) - before; got != 1 {
		t.Fatalf("mismatches = %v, want 1", got)
	}
	if n := f.lk.callCount(); n != 1 {
		t.Fatalf("LiveKit calls = %d, want 1", n)
	}
}

func TestMuteMatchingTrackNotCounted(t *testing.T) {
	f, _, _ := newMuteFixture(t)
	f.declare(true)
	f.publish(true) // the track followed the mute (also a moderator's server-side mute)
	before := mismatches(muteTriggerPatch)
	f.w.schedule(f.k, muteTriggerPatch, "")
	f.clock.fireAll()
	if got := mismatches(muteTriggerPatch) - before; got != 0 {
		t.Fatalf("a muted track counted: %v", got)
	}
}

// PTT / VAD: the gate only disables the track locally, the declared state stays unmuted and the
// LiveKit track is live — never a mismatch (the server never schedules it either; a check that
// runs anyway, e.g. a PATCH of other flags, must not count).
func TestMutePTTNotCounted(t *testing.T) {
	f, _, _ := newMuteFixture(t)
	f.declare(false)
	f.publish(false)
	before := mismatches(muteTriggerPatch)
	f.w.schedule(f.k, muteTriggerPatch, "")
	f.clock.fireAll()
	if got := mismatches(muteTriggerPatch) - before; got != 0 {
		t.Fatalf("an unmuted (PTT / VAD) device counted: %v", got)
	}
}

func TestMuteUnmutedWithinDelayNotCounted(t *testing.T) {
	f, _, _ := newMuteFixture(t)
	f.declare(true)
	f.publish(false)
	before := mismatches(muteTriggerPatch)
	f.w.schedule(f.k, muteTriggerPatch, "")
	f.declare(false) // unmuted before the check: the state at fire time decides
	f.clock.fireAll()
	if got := mismatches(muteTriggerPatch) - before; got != 0 {
		t.Fatalf("an unmute within the delay counted: %v", got)
	}
	if n := f.lk.callCount(); n != 0 {
		t.Fatalf("LiveKit asked for an unmuted device: %d calls", n)
	}
}

func TestMuteParticipantGoneNotCounted(t *testing.T) {
	f, _, _ := newMuteFixture(t)
	f.declare(true) // no participant in LiveKit: not_found
	before := mismatches(muteTriggerWebhook)
	f.w.schedule(f.k, muteTriggerWebhook, "")
	f.clock.fireAll()
	// The device left voice altogether: no LiveKit call at all.
	f.mu.Lock()
	f.in = false
	f.mu.Unlock()
	f.publish(false)
	f.w.schedule(f.k, muteTriggerWebhook, "")
	f.clock.fireAll()
	if got := mismatches(muteTriggerWebhook) - before; got != 0 {
		t.Fatalf("a device that left counted: %v", got)
	}
	if n := f.lk.callCount(); n != 1 {
		t.Fatalf("LiveKit calls = %d, want 1 (none for a device not in the room)", n)
	}
}

func TestMuteStormCoalesced(t *testing.T) {
	f, _, _ := newMuteFixture(t)
	f.declare(true)
	f.publish(false)
	before := mismatches(muteTriggerPatch)
	for range 50 {
		f.w.schedule(f.k, muteTriggerPatch, "")
	}
	if n := len(f.clock.live()); n != 1 {
		t.Fatalf("armed timers after a storm = %d, want 1", n)
	}
	f.clock.fireAll()
	if got := mismatches(muteTriggerPatch) - before; got != 1 {
		t.Fatalf("mismatches = %v, want 1", got)
	}
	if n := f.lk.callCount(); n != 1 {
		t.Fatalf("LiveKit calls = %d, want 1", n)
	}
	// A replaced timer that fires late (it was already running) does nothing.
	f.w.schedule(f.k, muteTriggerPatch, "")
	stale := f.clock.live()[0]
	f.w.schedule(f.k, muteTriggerPatch, "")
	stale.f()
	if n := f.lk.callCount(); n != 1 {
		t.Fatalf("a replaced check ran: %d calls", n)
	}
}

func TestMutePendingBounded(t *testing.T) {
	f, _, _ := newMuteFixture(t)
	for range muteMaxPending + 10 {
		f.w.schedule(muteKey{wid: f.k.wid, rid: f.k.rid, uid: uuid.New(), sid: uuid.New()}, muteTriggerPatch, "")
	}
	f.w.mu.Lock()
	n := len(f.w.pending)
	f.w.mu.Unlock()
	if n != muteMaxPending {
		t.Fatalf("pending = %d, want %d", n, muteMaxPending)
	}
}

func TestMuteShutdownCancels(t *testing.T) {
	f, cancel, done := newMuteFixture(t)
	f.declare(true)
	f.publish(false)
	// One check in flight (blocked in LiveKit), one pending.
	f.lk.mu.Lock()
	f.lk.block = make(chan struct{})
	f.lk.mu.Unlock()
	f.w.schedule(f.k, muteTriggerPatch, "")
	timer := f.clock.live()[0]
	timer.Stop()
	inflight := make(chan struct{})
	go func() { timer.f(); close(inflight) }()
	for f.lk.callCount() == 0 {
		time.Sleep(time.Millisecond)
	}
	other := muteKey{wid: f.k.wid, rid: f.k.rid, uid: uuid.New(), sid: uuid.New()}
	f.w.schedule(other, muteTriggerPatch, "")
	before := mismatches(muteTriggerPatch)
	cancel()
	select {
	case <-done: // run returned: the in-flight check ended with the context
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown did not finish")
	}
	<-inflight
	if n := len(f.clock.live()); n != 0 {
		t.Fatalf("timers left armed after shutdown: %d", n)
	}
	f.w.schedule(f.k, muteTriggerPatch, "") // after shutdown: ignored
	f.clock.fireAll()
	if got := mismatches(muteTriggerPatch) - before; got != 0 {
		t.Fatalf("counted during shutdown: %v", got)
	}
}

func TestMuteWatchOff(t *testing.T) {
	w := newMuteWatch(0, &muteLK{}, func(context.Context, muteKey) (bool, bool, bool) { return true, false, true })
	w.run(context.Background()) // returns at once when off
	w.schedule(muteKey{}, muteTriggerPatch, "")
	if len(w.pending) != 0 {
		t.Fatal("a check was scheduled with the delay 0")
	}
	var nilWatch *muteWatch
	nilWatch.schedule(muteKey{}, muteTriggerPatch, "") // a Service without the watch
}

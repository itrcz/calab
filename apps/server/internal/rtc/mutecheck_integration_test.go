//go:build integration

package rtc

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/voice"
)

// The mute-mismatch check (CBF-330) against the real voice state: a live mic published by a
// device that had declared mute schedules a check (webhook); the publish itself made the state
// unmuted, so it counts only if the device declares mute again and the track stays live.
func TestMuteMismatchAgainstVoiceState(t *testing.T) {
	lk := presenceLK{&fakeLK{rooms: map[string][]Participant{}}}
	s, _ := testService(t, lk)
	clock := &fakeClock{}
	s.mutes = newMuteWatch(3*time.Second, lk, s.declaredMute)
	s.mutes.after = clock.after
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.RunMuteChecks(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	for {
		s.mutes.mu.Lock()
		ready := s.mutes.ctx != nil
		s.mutes.mu.Unlock()
		if ready {
			break
		}
		time.Sleep(time.Millisecond)
	}

	wid, rid, u, sid := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	identity, lkRoom := voice.Identity(u, sid), voice.RoomName(wid, rid)
	k := muteKey{wid: wid, rid: rid, uid: u, sid: sid}
	setState(t, s, wid, u, sid, rid, 0)
	setMuted := func(on bool) {
		t.Helper()
		if err := s.setFlag(context.Background(), wid, rid, u, sid, func(n *voice.SessionState) { n.Muted = on }); err != nil {
			t.Fatal(err)
		}
	}
	setMuted(true)
	lk.rooms[lkRoom] = []Participant{{Identity: identity, Sid: "PA_1", Tracks: []Track{{Sid: "TR_mic", Source: SourceMicrophone}}}}

	before := mismatches(muteTriggerWebhook) + mismatches(muteTriggerPatch)
	ev := &WebhookEvent{Event: EventTrackPublished, Room: &Room{Name: lkRoom},
		Participant: &Participant{Identity: identity, Sid: "PA_1"},
		Track:       &Track{Sid: "TR_mic", Source: SourceMicrophone}}
	if err := s.HandleEvent(context.Background(), ev); err != nil {
		t.Fatal(err)
	}
	if n := len(clock.live()); n != 1 {
		t.Fatalf("checks armed by a live mic of a muted device = %d, want 1", n)
	}
	clock.fireAll() // the publish made the device unmuted: nothing declared, nothing counted
	if got := mismatches(muteTriggerWebhook) + mismatches(muteTriggerPatch) - before; got != 0 {
		t.Fatalf("counted an unmuted device: %v", got)
	}

	// The device declares mute again (its PATCH), the track stays live: one mismatch.
	setMuted(true)
	s.mutes.schedule(k, muteTriggerPatch, "test")
	clock.fireAll()
	if got := mismatches(muteTriggerPatch) + mismatches(muteTriggerWebhook) - before; got != 1 {
		t.Fatalf("mismatches = %v, want 1", got)
	}

	// Parked for a phone call (ADR-0133) or pending: not a device on air, no check.
	if err := s.setFlag(context.Background(), wid, rid, u, sid, func(n *voice.SessionState) { n.OnPhone = true }); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := s.declaredMute(context.Background(), k); ok {
		t.Fatal("a parked device was checked")
	}
	// Another room, or no state at all.
	if _, _, ok := s.declaredMute(context.Background(), muteKey{wid: wid, rid: uuid.New(), uid: u, sid: sid}); ok {
		t.Fatal("a device in another room was checked")
	}
	if _, _, ok := s.declaredMute(context.Background(), muteKey{wid: wid, rid: rid, uid: u, sid: uuid.New()}); ok {
		t.Fatal("an unknown device was checked")
	}

	// A live mic published by a device that was not muted (PTT / VAD): nothing is scheduled.
	u2, sid2 := uuid.New(), uuid.New()
	setState(t, s, wid, u2, sid2, rid, 0)
	ev.Participant = &Participant{Identity: voice.Identity(u2, sid2), Sid: "PA_2"}
	if err := s.HandleEvent(context.Background(), ev); err != nil {
		t.Fatal(err)
	}
	if n := len(clock.live()); n != 0 {
		t.Fatalf("a publish of an unmuted device armed %d checks", n)
	}
}

package recording

// Meeting autorecord (ADR-0181 §2, mode B): a temporary room with the autorecord on starts the
// recording of ADR-0025 by itself once two people are in its call. The start is the manual one
// (begin) on behalf of the system: started_by is empty, the room gets the same ROOM_RECORDING
// (the «● REC» badge and the toast of the clients) and the same card; the stop follows the
// rules of every recording (the call empty for 2 min, the 4 h limit, allow_recording off, the
// room archived, the restricted plan) and also «Записывать встречу» switched off mid-call.
// room_recordings.auto marks such a recording (started_by is empty then, but an empty
// started_by alone is also a deleted account's manual recording).

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"github.com/redis/rueidis"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/redisx"
)

var metricAutostart = promauto.NewCounterVec(prometheus.CounterOpts{
	Name: "calaba_recording_autostart_total",
	Help: "Meeting autorecord starts (ADR-0181 §2) by result: started, no_slot (RECORDING_MAX_CONCURRENT reached), not_paired (no GPTunneL), gave_up (failures of the call reached the limit).",
}, []string{"result"})

// Results of AutoStart (the metric's label); "" = nothing to do.
const (
	AutoStarted   = "started"
	AutoNoSlot    = "no_slot"
	AutoNotPaired = "not_paired"
	AutoGaveUp    = "gave_up"
)

// autoPeople: a meeting needs two people in the call (one waiting is not a meeting, and the
// egress and Scribe bill the room's hours).
const autoPeople = 2

// autoMaxFailures: after this many egress failures in one call the autorecord gives up until the
// call ends (ADR-0181 §2: no hot loop of retries).
const autoMaxFailures = 5

// autoBackoff is the pause after the n-th failure of a call (n ≥ 1): retry × 2^n, at most 30 min.
func autoBackoff(retry time.Duration, n int32) time.Duration {
	d := retry
	for i := int32(0); i < n && d < 30*time.Minute; i++ {
		d *= 2
	}
	return min(d, 30*time.Minute)
}

// AloneTimeout default: one person alone in the call of an autorecord for this long stops it
// (ADR-0181 §2) — the meeting is over, the egress and Scribe bill the room's hours.
const autoAlone = 10 * time.Minute

func aloneKey(rec uuid.UUID) string { return redisx.Key("rec:alone:" + rec.String()) }

// alone tracks how long one person has been alone in the call of autorecord rec (n: the people
// in the call now) and reports whether it is over AloneTimeout. The start of the stretch lives in
// Valkey (any instance's worker continues it); two or more people end it.
func (s *Service) alone(ctx context.Context, rec uuid.UUID, n int) (bool, error) {
	key := aloneKey(rec)
	if n != 1 {
		return false, s.redis.Do(ctx, s.redis.B().Del().Key(key).Build()).Error()
	}
	now := s.Now()
	// The key must outlive the recording (it ends at MaxDuration at the latest): an expiry in the
	// middle of a stretch whose stop keeps failing would restart the AloneTimeout from scratch.
	set := s.redis.B().Set().Key(key).Value(strconv.FormatInt(now.UnixMilli(), 10)).Nx().Ex(s.MaxDuration + s.AloneTimeout + time.Hour).Build()
	if err := s.redis.Do(ctx, set).Error(); err != nil && !rueidis.IsRedisNil(err) {
		return false, err
	}
	v, err := s.redis.Do(ctx, s.redis.B().Get().Key(key).Build()).ToString()
	if err != nil {
		return false, err
	}
	ms, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return false, err
	}
	return now.Sub(time.UnixMilli(ms)) >= s.AloneTimeout, nil
}

func autoKey(room uuid.UUID) string { return redisx.Key("rec:auto:" + room.String()) }

// autoFailedKey spaces the «автозапись не удалась» events of a room.
func autoFailedKey(room uuid.UUID) string { return redisx.Key("rec:autofail:" + room.String()) }

// autoNoSlotKey marks that the chat line «Запись не началась» of this call (its start time keys
// it, so the next call is a new session) is posted.
func autoNoSlotKey(room uuid.UUID, call time.Time) string {
	return redisx.Key("rec:autonoslot:" + room.String() + ":" + strconv.FormatInt(call.UnixMilli(), 10))
}

// postNoSlot writes the chat line «Запись не началась: все слоты заняты» — once per call: the
// retries a minute later stay silent. The line is best effort: a failure is only logged.
func (s *Service) postNoSlot(ctx context.Context, wsID, rid uuid.UUID, call time.Time) {
	if s.system == nil {
		return
	}
	set := s.redis.B().Set().Key(autoNoSlotKey(rid, call)).Value(s.token).Nx().Ex(24 * time.Hour).Build()
	if err := s.redis.Do(ctx, set).Error(); rueidis.IsRedisNil(err) {
		return
	} else if err != nil {
		slog.WarnContext(ctx, "recording: no-slot line mark", "room", rid, "err", err)
		return
	}
	author, ok := s.roomAuthor(ctx, rid, wsID)
	if !ok {
		return
	}
	card := &v1.SystemMessage{Payload: &v1.SystemMessage_AutorecordSkipped{AutorecordSkipped: &v1.AutorecordSkippedCard{Reason: v1.AutorecordSkipReason_AUTORECORD_SKIP_REASON_NO_SLOT}}}
	if _, err := s.system.Post(ctx, wsID, rid, author, card); err != nil {
		slog.WarnContext(ctx, "recording: post no-slot line", "room", rid, "err", err)
	}
}

// PersonJoined is told that a person entered the call of a room (participant_joined, rtc): a
// room with the meeting autorecord may start recording now. The start (the egress takes a few
// seconds) runs off the webhook.
func (s *Service) PersonJoined(ctx context.Context, room uuid.UUID) {
	if s.eg == nil {
		return
	}
	s.autoStartAsync(ctx, room, "autostart on join")
}

// autoStartAsync runs AutoStart off the caller with its own timeout (the egress HTTP call may
// take 30 s; the webhook and the worker, which holds the cluster-wide lock, must not wait for
// it). One start per room at a time in this process: a request while it runs is not dropped but
// makes it run once more when it is done — the second person's join may come while the first
// one's start is still reading the call (one person: nothing to do), and dropping it would leave
// the meeting unrecorded until the next Maintain tick. WaitAuto waits for the running ones.
func (s *Service) autoStartAsync(ctx context.Context, room uuid.UUID, what string) {
	s.autoMu.Lock()
	if _, busy := s.autoBusy[room]; busy {
		s.autoBusy[room] = true
		s.autoMu.Unlock()
		return
	}
	if s.autoBusy == nil {
		s.autoBusy = map[uuid.UUID]bool{}
	}
	s.autoBusy[room] = false
	s.autoWG.Add(1)
	s.autoMu.Unlock()
	go func() {
		defer s.autoWG.Done()
		for {
			s.autoStartOnce(ctx, room, what)
			s.autoMu.Lock()
			again := s.autoBusy[room]
			if again {
				s.autoBusy[room] = false
			} else {
				delete(s.autoBusy, room)
			}
			s.autoMu.Unlock()
			if !again {
				return
			}
		}
	}()
}

func (s *Service) autoStartOnce(ctx context.Context, room uuid.UUID, what string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), autoStartTimeout)
	defer cancel()
	if _, err := s.AutoStart(ctx, room); err != nil && ctx.Err() == nil {
		slog.WarnContext(ctx, "recording: "+what, "room", room, "err", err)
	}
}

// autoStartTimeout bounds one autostart (the egress HTTP timeout is 30 s).
const autoStartTimeout = time.Minute

// WaitAuto blocks until the autostarts running now have finished (tests, shutdown).
func (s *Service) WaitAuto() { s.autoWG.Wait() }

// autoSwitchedOff reports that the temporary room of a running autorecord no longer has the
// meeting autorecord on: «Записывать встречу» was switched off in the room or (when the room
// follows the workspace) in the workspace, or the deployment switch went off. The recording
// stops then, as mode A does on «выкл» (ADR-0181 §6.5). A room made permanent keeps recording
// until the call ends; anything unreadable keeps recording too.
func (s *Service) autoSwitchedOff(ctx context.Context, rec sqlc.RoomRecording) bool {
	room, err := s.db.Q.GetRoom(ctx, rec.RoomID)
	if err != nil || room.ExpiresAt == nil || room.WorkspaceID == nil {
		return false
	}
	ws, err := s.db.Q.GetWorkspace(ctx, *room.WorkspaceID)
	if err != nil {
		return false
	}
	env := crr.Env{Workspace: crr.WorkspaceOf(ws), Gate: s.CRR.Gate()}
	return crr.RoomMode(room, env) != v1.RecordingMode_RECORDING_MODE_MEETING_AUTO
}

// AutoStart starts the meeting recording of a room when the autorecord applies (ADR-0181 §2):
// the room's effective mode is MEETING_AUTO (crr.Mode: a temporary voice room, allow_recording,
// its own setting or the workspace's, CRR_ENABLED / CRR_WORKSPACES), at least two people are in
// its call, nothing records it, nobody stopped a recording of this call by hand (that switches
// the autorecord off until the call ends) and the workspace plan is active. Attempts of a room
// are spaced by AutoRetry across all API instances (a Valkey key): a start without a free slot
// or without the GPTunneL pairing is retried by the worker (AutoMaintain) no sooner. Two
// instances never start two recordings: begin counts and inserts under the server-wide lock and
// the room has one active recording at most (errAlready). Returns the result of an attempt
// (the metric's label) or "".
func (s *Service) AutoStart(ctx context.Context, rid uuid.UUID) (string, error) {
	if s.eg == nil {
		return "", nil
	}
	room, err := s.db.Q.GetRoom(ctx, rid)
	if db.IsNotFound(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if room.ExpiresAt == nil || room.WorkspaceID == nil || room.Type != "voice" {
		return "", nil // only temporary rooms: cheap exit for every other join
	}
	wsID := *room.WorkspaceID
	ws, err := s.db.Q.GetWorkspace(ctx, wsID)
	if err != nil {
		return "", err
	}
	// Mode B needs neither the workspace key nor the plan of mode A: no plan read here.
	env := crr.Env{Workspace: crr.WorkspaceOf(ws), Gate: s.CRR.Gate()}
	if crr.RoomMode(room, env) != v1.RecordingMode_RECORDING_MODE_MEETING_AUTO {
		return "", nil
	}
	started, err := s.voice.StartedAt(ctx, []uuid.UUID{rid})
	if err != nil {
		return "", err
	}
	since, ok := started[rid]
	if !ok {
		return "", nil // no call
	}
	if n, err := s.people(ctx, wsID, rid); err != nil || n < autoPeople {
		return "", err
	}
	if _, err := s.db.Q.GetActiveRecording(ctx, rid); err == nil {
		return "", nil // recording already (by hand or by an earlier start)
	} else if !db.IsNotFound(err) {
		return "", err
	}
	if off, err := s.db.Q.RecordingStoppedByUserSince(ctx, sqlc.RecordingStoppedByUserSinceParams{RoomID: rid, Since: since}); err != nil || off {
		return "", err
	}
	if s.PlanInactive != nil && s.PlanInactive(ctx, wsID) {
		return "", nil // Maintain would stop it at once
	}
	// Egress failures of this call back the attempts off (no start every minute for the whole
	// call, each leaving a failed row or a «не удалось» card): AutoRetry × 2^n after the last one,
	// and after autoMaxFailures none until the call ends.
	fails, err := s.db.Q.AutoRecordingFailures(ctx, sqlc.AutoRecordingFailuresParams{RoomID: rid, Since: since})
	if err != nil {
		return "", err
	}
	if fails.Failures >= autoMaxFailures {
		// Gave up for this call — but the clients say «записывается автоматически»: tell the
		// people in the call it is not (once an AutoRetry, whichever instance gets here).
		set := s.redis.B().Set().Key(autoFailedKey(rid)).Value(s.token).Nx().Px(s.AutoRetry).Build()
		if err := s.redis.Do(ctx, set).Error(); rueidis.IsRedisNil(err) {
			return "", nil
		} else if err != nil {
			return "", err
		}
		metricAutostart.WithLabelValues(AutoGaveUp).Inc()
		slog.WarnContext(ctx, "recording: autorecord gave up for this call", "room", rid, "failures", fails.Failures)
		s.publish(ctx, &v1.RoomRecording{WorkspaceId: wsID.String(), RoomId: rid.String(), State: v1.RoomRecordingState_ROOM_RECORDING_STATE_AUTO_FAILED})
		return AutoGaveUp, nil
	}
	if fails.Failures > 0 && s.Now().Before(fails.Last.Add(autoBackoff(s.AutoRetry, fails.Failures))) {
		return "", nil
	}
	// One attempt per room per AutoRetry, whichever instance makes it.
	set := s.redis.B().Set().Key(autoKey(rid)).Value(s.token).Nx().Px(s.AutoRetry).Build()
	if err := s.redis.Do(ctx, set).Error(); rueidis.IsRedisNil(err) {
		return "", nil
	} else if err != nil {
		return "", err
	}
	if tok, _, err := s.deviceToken(ctx, wsID); err != nil {
		return "", err
	} else if tok == "" {
		metricAutostart.WithLabelValues(AutoNotPaired).Inc()
		slog.InfoContext(ctx, "recording: autostart skipped, the workspace is not paired with GPTunneL", "room", rid, "workspace", wsID)
		return AutoNotPaired, nil
	}
	_, err = s.begin(ctx, room, wsID, nil)
	switch {
	case errors.Is(err, errAlready):
		return "", nil
	case errors.Is(err, errLimit):
		metricAutostart.WithLabelValues(AutoNoSlot).Inc()
		slog.InfoContext(ctx, "recording: autostart without a free slot, retrying later", "room", rid, "limit", s.cfg.MaxConcurrent)
		// Those in the call must not think they are recorded (ADR-0181 §2): the clients show
		// «нет свободных слотов» where the recording state is, until a recording starts or the
		// attempts stop coming (the next one is a minute away).
		s.publish(ctx, &v1.RoomRecording{WorkspaceId: wsID.String(), RoomId: rid.String(), State: v1.RoomRecordingState_ROOM_RECORDING_STATE_NO_SLOT})
		s.postNoSlot(ctx, wsID, rid, since)
		return AutoNoSlot, nil
	case err != nil:
		return "", err
	}
	metricAutostart.WithLabelValues(AutoStarted).Inc()
	return AutoStarted, nil
}

// people counts the people in the call of a room: connected devices (not pending, not a held
// seat of a lost connection) of distinct users, bots excluded. The egress, phone lines and
// companion connections have no voice state, so they never count.
func (s *Service) people(ctx context.Context, wsID, rid uuid.UUID) (int, error) {
	states, err := s.voice.List(ctx, wsID)
	if err != nil {
		return 0, err
	}
	seen := map[uuid.UUID]bool{}
	var ids []uuid.UUID
	for _, st := range states {
		if st.RoomID != rid || st.Pending || st.Lost || seen[st.UserID] {
			continue
		}
		seen[st.UserID] = true
		ids = append(ids, st.UserID)
	}
	if len(ids) < autoPeople {
		return len(ids), nil
	}
	users, err := s.db.Q.ListUsersByIDs(ctx, ids)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, u := range users {
		if !u.IsBot {
			n++
		}
	}
	return n, nil
}

// AutoMaintain retries the autorecord of rooms that are not recording (the worker, every
// Maintain): no slot or no pairing a minute ago, a participant_joined lost or handled while
// another instance held the attempt, the autorecord switched on during a call (ADR-0181 §2.1).
// The starts run off the worker (autoStartAsync): a hung egress delays neither the other rooms
// nor the worker's lock.
func (s *Service) AutoMaintain(ctx context.Context) {
	if s.eg == nil || !s.CRR.Gate().Enabled {
		return
	}
	rows, err := s.db.Q.ListMeetingAutorecordRooms(ctx)
	if err != nil {
		slog.WarnContext(ctx, "recording: list autorecord rooms", "err", err)
		return
	}
	if len(rows) == 0 {
		return
	}
	ids := make([]uuid.UUID, len(rows))
	for i, r := range rows {
		ids[i] = r.ID
	}
	started, err := s.voice.StartedAt(ctx, ids)
	if err != nil {
		slog.WarnContext(ctx, "recording: read calls for the autorecord", "err", err)
		return
	}
	for _, id := range ids {
		if _, ok := started[id]; !ok || ctx.Err() != nil {
			continue
		}
		s.autoStartAsync(ctx, id, "autostart")
	}
}

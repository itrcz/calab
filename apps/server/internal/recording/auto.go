package recording

// Meeting autorecord (ADR-0181 §2, mode B): a temporary room with the autorecord on starts the
// recording of ADR-0025 by itself once two people are in its call. The start is the manual one
// (begin) on behalf of the system: started_by is empty, the room gets the same ROOM_RECORDING
// (the «● REC» badge and the toast of the clients) and the same card; the stop follows the
// rules of every recording (the call empty for 2 min, the 4 h limit, allow_recording off, the
// room archived, the restricted plan).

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
	Help: "Meeting autorecord starts (ADR-0181 §2) by result: started, no_slot (RECORDING_MAX_CONCURRENT reached), not_paired (no GPTunneL).",
}, []string{"result"})

// Results of AutoStart (the metric's label); "" = nothing to do.
const (
	AutoStarted   = "started"
	AutoNoSlot    = "no_slot"
	AutoNotPaired = "not_paired"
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
	set := s.redis.B().Set().Key(key).Value(strconv.FormatInt(now.UnixMilli(), 10)).Nx().Ex(s.AloneTimeout + time.Hour).Build()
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

// PersonJoined is told that a person entered the call of a room (participant_joined, rtc): a
// room with the meeting autorecord may start recording now. The start (the egress takes a few
// seconds) runs off the webhook.
func (s *Service) PersonJoined(ctx context.Context, room uuid.UUID) {
	if s.eg == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
		defer cancel()
		if _, err := s.AutoStart(ctx, room); err != nil && ctx.Err() == nil {
			slog.WarnContext(ctx, "recording: autostart on join", "room", room, "err", err)
		}
	}()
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
		return "", nil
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
		if _, err := s.AutoStart(ctx, id); err != nil {
			slog.WarnContext(ctx, "recording: autostart", "room", id, "err", err)
		}
	}
}

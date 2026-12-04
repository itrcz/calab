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
	env := crr.Env{Workspace: crr.WorkspaceOf(ws), Gate: crr.CurrentGate()}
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
	if s.eg == nil || !anyGate() {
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

// anyGate: the deployment switches allow automatic recording somewhere (CRR_ENABLED).
func anyGate() bool { return crr.CurrentGate().Enabled }

// Package crr holds the policy of automatic room recording (ADR-0181, «постоянная запись
// комнат»): which rooms are recorded and how (Mode — the one rule), the deployment switches
// (CRR_ENABLED, CRR_WORKSPACES) and the journal of recording settings. Stage 3a: settings only —
// the recorder, the phrase intake, ASR and conversations come later and read the same rule.
package crr

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync/atomic"

	"github.com/google/uuid"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// Room is a room as the rule needs it.
type Room struct {
	Type           string // rooms.type: only "voice" is ever recorded (DM, notes, task rooms never)
	Temp           bool   // expires_at set: mode B (meetings); permanent: mode A (continuous)
	Archived       bool   // an archived temporary room records nothing
	Private        bool   // is_private || restricted: mode A only by the room's own setting
	AllowRecording bool   // Room.allow_recording: false forbids both modes
	Continuous     *bool  // rooms.continuous_recording; nil = the workspace default
	MeetingAuto    *bool  // rooms.meeting_autorecord; nil = the workspace default
}

// RoomOf returns the rule's view of a room row.
func RoomOf(r sqlc.Room) Room {
	return Room{
		Type: r.Type, Temp: r.ExpiresAt != nil, Archived: r.ArchivedAt != nil, Private: r.IsPrivate || r.Restricted,
		AllowRecording: r.AllowRecording, Continuous: r.ContinuousRecording, MeetingAuto: r.MeetingAutorecord,
	}
}

// Workspace are the workspace's recording settings.
type Workspace struct {
	ID              uuid.UUID
	Enabled         bool // crr_enabled: the key of mode A
	DefaultNewRooms bool // crr_default_new_rooms
	MeetingAuto     bool // meeting_autorecord: the default of mode B
}

// WorkspaceOf returns the recording settings of a workspace row.
func WorkspaceOf(w sqlc.Workspace) Workspace {
	return Workspace{ID: w.ID, Enabled: w.CrrEnabled, DefaultNewRooms: w.CrrDefaultNewRooms, MeetingAuto: w.MeetingAutorecord}
}

// Gate are the deployment switches (ADR-0181 §10): Enabled = CRR_ENABLED; Workspaces = the rollout
// allowlist CRR_WORKSPACES (empty = every workspace). The zero Gate allows nothing.
type Gate struct {
	Enabled    bool
	Workspaces map[uuid.UUID]bool
}

// NewGate builds a Gate from the switch and the allowlist.
func NewGate(enabled bool, workspaces []uuid.UUID) Gate {
	g := Gate{Enabled: enabled}
	if len(workspaces) > 0 {
		g.Workspaces = make(map[uuid.UUID]bool, len(workspaces))
		for _, id := range workspaces {
			g.Workspaces[id] = true
		}
	}
	return g
}

// Allows reports whether automatic recording may run in workspace ws at all.
func (g Gate) Allows(ws uuid.UUID) bool {
	return g.Enabled && (len(g.Workspaces) == 0 || g.Workspaces[ws])
}

// Env is everything the rule needs about a room's workspace: its settings, whether its plan
// includes continuous recording (Business, plans.Service.AllowsContinuousRecording) and the
// deployment switches.
type Env struct {
	Workspace  Workspace
	PlanAllows bool
	Gate       Gate
}

// Mode is the one rule of a room's effective recording (ADR-0181 §1, §2, §6.1, §10; the wire
// Room.recording_mode). Nothing is recorded outside the deployment switches (CRR_ENABLED and the
// CRR_WORKSPACES allowlist), outside voice rooms (DM, notes, task rooms, text rooms), in an
// archived room or with allow_recording off. A temporary room is mode B: its own
// meeting_autorecord, else the workspace's. A permanent voice room is mode A, which needs the
// workspace key and a plan with continuous recording (Business): its own continuous_recording,
// else the workspace's crr_default_new_rooms — for a public room only; a private room without its
// own value is not recorded.
func Mode(r Room, env Env) v1.RecordingMode {
	if r.Type != "voice" || r.Archived || !r.AllowRecording || !env.Gate.Allows(env.Workspace.ID) {
		return v1.RecordingMode_RECORDING_MODE_UNSPECIFIED
	}
	if r.Temp {
		on := env.Workspace.MeetingAuto
		if r.MeetingAuto != nil {
			on = *r.MeetingAuto
		}
		if on {
			return v1.RecordingMode_RECORDING_MODE_MEETING_AUTO
		}
		return v1.RecordingMode_RECORDING_MODE_UNSPECIFIED
	}
	if !env.Workspace.Enabled || !env.PlanAllows {
		return v1.RecordingMode_RECORDING_MODE_UNSPECIFIED
	}
	on := !r.Private && env.Workspace.DefaultNewRooms
	if r.Continuous != nil {
		on = *r.Continuous
	}
	if on {
		return v1.RecordingMode_RECORDING_MODE_CONTINUOUS
	}
	return v1.RecordingMode_RECORDING_MODE_UNSPECIFIED
}

// Plans tells whether a workspace's plan includes continuous recording (plans.Service).
type Plans interface {
	AllowsContinuousRecording(ctx context.Context, wsID uuid.UUID) (bool, error)
}

// Policy is the deployment's side of the rule: the switches (CRR_ENABLED, CRR_WORKSPACES) and the
// plan source. The app builds one and hands it to the recording pipeline (internal/conversations)
// as a dependency; Configure also installs it as the process default read by the room views
// (rooms.Load, the gateway's READY, the settings handlers) — free functions called from many
// packages, so they keep reaching it through EnvOf. A nil *Policy records nothing.
type Policy struct {
	gate  atomic.Pointer[Gate]
	plans Plans
}

// NewPolicy builds a Policy; with a nil plans no plan includes continuous recording.
func NewPolicy(g Gate, p Plans) *Policy {
	out := &Policy{plans: p}
	out.gate.Store(&g)
	return out
}

// SetGate replaces the switches (integration tests flip them on a running app).
func (p *Policy) SetGate(g Gate) { p.gate.Store(&g) }

// Gate returns the deployment switches.
func (p *Policy) Gate() Gate {
	if p == nil {
		return Gate{}
	}
	if g := p.gate.Load(); g != nil {
		return *g
	}
	return Gate{}
}

// PlanAllows reports whether the workspace's plan includes continuous recording; false without
// a plan source.
func (p *Policy) PlanAllows(ctx context.Context, ws uuid.UUID) (bool, error) {
	if p == nil || p.plans == nil {
		return false, nil
	}
	return p.plans.AllowsContinuousRecording(ctx, ws)
}

// EnvOf resolves the Env of a workspace row. The plan is read only when it can matter (the
// switches allow the workspace and its key is on); a failed read counts as «not included»
// (logged): a room is shown as recorded only when it surely is.
func (p *Policy) EnvOf(ctx context.Context, w sqlc.Workspace) Env {
	env := Env{Workspace: WorkspaceOf(w), Gate: p.Gate()}
	if env.Gate.Allows(w.ID) && w.CrrEnabled {
		ok, err := p.PlanAllows(ctx, w.ID)
		if err != nil {
			slog.WarnContext(ctx, "crr: plan lookup failed", "workspace", w.ID, "err", err)
		}
		env.PlanAllows = ok && err == nil
	}
	return env
}

var current atomic.Pointer[Policy]

// Configure installs p as the process default (app wiring). Until it is called nothing is
// recorded.
func Configure(p *Policy) { current.Store(p) }

// Default is the installed Policy (nil before Configure).
func Default() *Policy { return current.Load() }

// CurrentGate returns the switches of the process default.
func CurrentGate() Gate { return Default().Gate() }

// PlanAllows is Policy.PlanAllows of the process default.
func PlanAllows(ctx context.Context, ws uuid.UUID) (bool, error) {
	return Default().PlanAllows(ctx, ws)
}

// EnvOf is Policy.EnvOf of the process default.
func EnvOf(ctx context.Context, w sqlc.Workspace) Env { return Default().EnvOf(ctx, w) }

// RoomMode is Mode of a room row in its workspace's Env.
func RoomMode(r sqlc.Room, env Env) v1.RecordingMode {
	if r.WorkspaceID == nil {
		return v1.RecordingMode_RECORDING_MODE_UNSPECIFIED
	}
	return Mode(RoomOf(r), env)
}

// Journal kinds (room_recording_policy_log.kind, ADR-0181 §6.6).
const (
	KindWorkspaceKey          = "workspace_key"
	KindDefaultNewRooms       = "default_new_rooms"
	KindRetention             = "retention"
	KindMeetingAutorecord     = "meeting_autorecord"
	KindRoom                  = "room"
	KindRoomMeetingAutorecord = "room_meeting_autorecord"
	KindGrant                 = "grant"
)

// Log writes one journal entry; before / after are marshalled to JSON (nil = none).
func Log(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, room *uuid.UUID, actor uuid.UUID, kind string, before, after any) error {
	b, err := jsonOrNil(before)
	if err != nil {
		return err
	}
	a, err := jsonOrNil(after)
	if err != nil {
		return err
	}
	var act *uuid.UUID
	if actor != uuid.Nil {
		act = &actor
	}
	return q.InsertRecordingPolicyLog(ctx, sqlc.InsertRecordingPolicyLogParams{
		WorkspaceID: ws, RoomID: room, ActorID: act, Kind: kind, Before: b, After: a,
	})
}

func jsonOrNil(v any) ([]byte, error) {
	if v == nil {
		return nil, nil
	}
	return json.Marshal(v)
}

// LogProto converts a journal row to the wire entry.
func LogProto(r sqlc.RoomRecordingPolicyLog) *v1.RecordingPolicyLogEntry {
	e := &v1.RecordingPolicyLogEntry{Id: r.ID.String(), Kind: r.Kind, Before: string(r.Before), After: string(r.After)}
	if r.RoomID != nil {
		e.RoomId = r.RoomID.String()
	}
	if r.ActorID != nil {
		e.ActorId = r.ActorID.String()
	}
	e.At = timestamppb.New(r.At)
	return e
}

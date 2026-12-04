package crr

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

const (
	none = v1.RecordingMode_RECORDING_MODE_UNSPECIFIED
	cont = v1.RecordingMode_RECORDING_MODE_CONTINUOUS
	meet = v1.RecordingMode_RECORDING_MODE_MEETING_AUTO
)

func ptr(b bool) *bool { return &b }

// TestMode: the effective recording of a room (ADR-0181 §1, §2, §6.1, §10) over every input.
func TestMode(t *testing.T) {
	ws := uuid.New()
	other := uuid.New()
	on := Gate{Enabled: true}
	keyOn := Env{Workspace: Workspace{ID: ws, Enabled: true}, PlanAllows: true, Gate: on}
	withDefault := keyOn
	withDefault.Workspace.DefaultNewRooms = true
	voice := Room{Type: "voice", AllowRecording: true}
	with := func(f func(*Room)) Room { r := voice; f(&r); return r }
	env := func(f func(*Env)) Env { e := withDefault; f(&e); return e }

	cases := []struct {
		name string
		room Room
		env  Env
		want v1.RecordingMode
	}{
		// Mode A: permanent voice rooms.
		{"public room follows the default (on)", voice, withDefault, cont},
		{"public room follows the default (off)", voice, keyOn, none},
		{"room on overrides a default off", with(func(r *Room) { r.Continuous = ptr(true) }), keyOn, cont},
		{"room off overrides a default on", with(func(r *Room) { r.Continuous = ptr(false) }), withDefault, none},
		{"private room ignores the default", with(func(r *Room) { r.Private = true }), withDefault, none},
		{"private room on by its own setting", with(func(r *Room) { r.Private = true; r.Continuous = ptr(true) }), keyOn, cont},
		{"key off", with(func(r *Room) { r.Continuous = ptr(true) }), env(func(e *Env) { e.Workspace.Enabled = false }), none},
		{"plan without it (not Business)", with(func(r *Room) { r.Continuous = ptr(true) }), env(func(e *Env) { e.PlanAllows = false }), none},
		{"kill switch off", with(func(r *Room) { r.Continuous = ptr(true) }), env(func(e *Env) { e.Gate = Gate{} }), none},
		{"allowlist without the workspace", voice, env(func(e *Env) { e.Gate = NewGate(true, []uuid.UUID{other}) }), none},
		{"allowlist with the workspace", voice, env(func(e *Env) { e.Gate = NewGate(true, []uuid.UUID{other, ws}) }), cont},
		{"allow_recording off forbids it", with(func(r *Room) { r.AllowRecording = false; r.Continuous = ptr(true) }), withDefault, none},
		{"text room never", with(func(r *Room) { r.Type = "text"; r.Continuous = ptr(true) }), withDefault, none},
		{"dm never", with(func(r *Room) { r.Type = "dm" }), withDefault, none},
		{"notes never", with(func(r *Room) { r.Type = "notes" }), withDefault, none},
		{"task room never", with(func(r *Room) { r.Type = "task" }), withDefault, none},
		// Mode B: temporary rooms.
		{"temp room: no continuous recording", with(func(r *Room) { r.Temp = true; r.Continuous = ptr(true) }), withDefault, none},
		{"temp room follows the workspace autorecord", with(func(r *Room) { r.Temp = true }), env(func(e *Env) { e.Workspace.MeetingAuto = true }), meet},
		{"temp room autorecord on by itself", with(func(r *Room) { r.Temp = true; r.MeetingAuto = ptr(true) }), withDefault, meet},
		{"temp room autorecord off by itself", with(func(r *Room) { r.Temp = true; r.MeetingAuto = ptr(false) }), env(func(e *Env) { e.Workspace.MeetingAuto = true }), none},
		{"private temp room follows the workspace too", with(func(r *Room) { r.Temp = true; r.Private = true }), env(func(e *Env) { e.Workspace.MeetingAuto = true }), meet},
		{"mode B needs no key and no Business", with(func(r *Room) { r.Temp = true; r.MeetingAuto = ptr(true) }), Env{Workspace: Workspace{ID: ws}, Gate: on}, meet},
		{"mode B behind the kill switch", with(func(r *Room) { r.Temp = true; r.MeetingAuto = ptr(true) }), env(func(e *Env) { e.Gate = Gate{} }), none},
		{"mode B needs allow_recording", with(func(r *Room) { r.Temp = true; r.MeetingAuto = ptr(true); r.AllowRecording = false }), withDefault, none},
		{"archived temp room", with(func(r *Room) { r.Temp = true; r.Archived = true; r.MeetingAuto = ptr(true) }), withDefault, none},
	}
	for _, c := range cases {
		if got := Mode(c.room, c.env); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

type fakePlans struct {
	ok    bool
	err   error
	calls int
}

func (f *fakePlans) AllowsContinuousRecording(context.Context, uuid.UUID) (bool, error) {
	f.calls++
	return f.ok, f.err
}

// TestEnvOf: the plan is read only when it can matter, a failed read and a missing source mean
// «not included», and RoomMode of a room row follows Mode.
func TestEnvOf(t *testing.T) {
	ctx := context.Background()
	t.Cleanup(func() { current.Store(nil) })
	w := sqlc.Workspace{ID: uuid.New(), CrrEnabled: true, CrrDefaultNewRooms: true}
	room := sqlc.Room{ID: uuid.New(), WorkspaceID: &w.ID, Type: "voice", AllowRecording: true}

	if env := EnvOf(ctx, w); env.PlanAllows || RoomMode(room, env) != none {
		t.Fatal("unconfigured process records")
	}
	p := &fakePlans{ok: true}
	Configure(NewPolicy(Gate{Enabled: true}, p))
	if env := EnvOf(ctx, w); !env.PlanAllows || RoomMode(room, env) != cont || p.calls != 1 {
		t.Fatalf("configured: %+v, %d plan reads", env, p.calls)
	}
	off := w
	off.CrrEnabled = false
	if env := EnvOf(ctx, off); env.PlanAllows || p.calls != 1 {
		t.Fatal("the plan was read for a workspace with the key off")
	}
	Configure(NewPolicy(Gate{}, p))
	if env := EnvOf(ctx, w); env.PlanAllows || p.calls != 1 {
		t.Fatal("the plan was read with the kill switch off")
	}
	Configure(NewPolicy(Gate{Enabled: true}, &fakePlans{ok: true, err: errors.New("down")}))
	if env := EnvOf(ctx, w); env.PlanAllows {
		t.Fatal("a failed plan read counts as included")
	}
	Configure(NewPolicy(Gate{Enabled: true}, nil))
	if ok, err := PlanAllows(ctx, w.ID); ok || err != nil {
		t.Fatal("a nil plan source allows")
	}
	now := time.Now()
	dm := sqlc.Room{Type: "voice", AllowRecording: true}
	archived := room
	archived.ExpiresAt, archived.ArchivedAt = &now, &now
	if RoomMode(dm, keyEnv(w)) != none || RoomMode(archived, keyEnv(w)) != none {
		t.Fatal("a room without a workspace or an archived one records")
	}
}

func keyEnv(w sqlc.Workspace) Env {
	return Env{Workspace: WorkspaceOf(w), PlanAllows: true, Gate: Gate{Enabled: true}}
}

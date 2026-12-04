package plans

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// ADR-0181: continuous room recording is Business only — a positive flag like AI: Free, Team, an
// older custom row and an expired plan have none, a Team / Business override cannot move it, a
// nil service refuses it.
func TestContinuousRecordingPlanFlag(t *testing.T) {
	if DefaultFree.ContinuousRecording || DefaultTeam.ContinuousRecording || !DefaultBusiness.ContinuousRecording ||
		CustomBase.ContinuousRecording || (Limits{}).ContinuousRecording {
		t.Fatal("built-in continuous recording flags")
	}
	ctx := context.Background()
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	past := now.Add(-time.Hour)
	f := &fakeRows{rows: map[uuid.UUID]*sqlc.WorkspacePlan{}}
	s := testService(f, &now)
	for _, c := range []struct {
		name string
		row  *sqlc.WorkspacePlan
		want bool
	}{
		{"no row (free)", nil, false},
		{"team", &sqlc.WorkspacePlan{Plan: "team"}, false},
		{"business", &sqlc.WorkspacePlan{Plan: "enterprise"}, true},
		{"expired business", &sqlc.WorkspacePlan{Plan: "enterprise", ValidUntil: &past}, false},
		{"older custom row", &sqlc.WorkspacePlan{Plan: "custom", Limits: []byte(`{"members":7}`)}, false},
		{"custom with it", &sqlc.WorkspacePlan{Plan: "custom", Limits: []byte(`{"continuous_recording":true}`)}, true},
		{"team with a stored key", &sqlc.WorkspacePlan{Plan: "team", Limits: []byte(`{"continuous_recording":true,"members":7}`)}, false},
		{"business with a stored key", &sqlc.WorkspacePlan{Plan: "enterprise", Limits: []byte(`{"continuous_recording":false}`)}, true},
	} {
		id := uuid.New()
		if c.row != nil {
			c.row.WorkspaceID = id
			f.rows[id] = c.row
		}
		if ok, err := s.AllowsContinuousRecording(ctx, id); err != nil || ok != c.want {
			t.Errorf("%s: %v %v, want %v", c.name, ok, err, c.want)
		}
		if l, _ := s.Effective(ctx, id); l.Proto().GetContinuousRecording() != c.want {
			t.Errorf("%s: PlanLimits.continuous_recording %v", c.name, l.Proto().GetContinuousRecording())
		}
	}
	if ok, err := (*Service)(nil).AllowsContinuousRecording(ctx, uuid.New()); err != nil || ok {
		t.Fatalf("nil service: %v %v", ok, err)
	}
}

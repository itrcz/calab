package plans

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// CBF-270: live tasks per board are a plan limit — 10 000 on every built-in plan and for an older
// custom row without the key (it was held at the fixed 5000, not unlimited); a superadmin moves it
// per workspace (custom plan or a Team / Business override); 0 = no plan limit still stops at
// MaxBoardTasks; more than the bound is refused.
func TestBoardTasksLimit(t *testing.T) {
	for name, l := range map[string]Limits{"free": DefaultFree, "team": DefaultTeam, "business": DefaultBusiness, "custom base": CustomBase} {
		if l.BoardTasks != 10_000 || l.BoardTaskCap() != 10_000 {
			t.Errorf("%s: board_tasks %d, cap %d", name, l.BoardTasks, l.BoardTaskCap())
		}
	}
	if c := (Limits{}).BoardTaskCap(); c != MaxBoardTasks {
		t.Fatalf("0 = no plan limit must stop at the hard bound, got %d", c)
	}
	if c := (Limits{BoardTasks: MaxBoardTasks + 1}).BoardTaskCap(); c != MaxBoardTasks {
		t.Fatalf("over the bound: cap %d", c)
	}

	if _, err := ParseLimits(`{"board_tasks":50001}`, DefaultTeam); err == nil {
		t.Fatal("board_tasks over the hard bound accepted")
	}
	if l, err := ParseLimits(`{"board_tasks":50000}`, DefaultTeam); err != nil || l.BoardTasks != MaxBoardTasks {
		t.Fatalf("board_tasks at the bound: %+v %v", l, err)
	}
	if _, _, b, err := Defaults("", "", `{"board_tasks":20000}`); err != nil || b.BoardTasks != 20_000 {
		t.Fatalf("PLAN_BUSINESS_LIMITS board_tasks: %d %v", b.BoardTasks, err)
	}
	// A superadmin override of Team stores only the changed key.
	team := DefaultTeam
	team.BoardTasks = 25_000
	if b, err := Overrides(team, DefaultTeam); err != nil || string(b) != `{"board_tasks":25000}` {
		t.Fatalf("override: %s %v", b, err)
	}

	ctx := context.Background()
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	past := now.Add(-time.Hour)
	f := &fakeRows{rows: map[uuid.UUID]*sqlc.WorkspacePlan{}}
	s := testService(f, &now)
	for _, c := range []struct {
		name string
		row  *sqlc.WorkspacePlan
		want uint32
	}{
		{"no row (free)", nil, 10_000},
		{"team", &sqlc.WorkspacePlan{Plan: "team"}, 10_000},
		{"team override", &sqlc.WorkspacePlan{Plan: "team", Limits: []byte(`{"board_tasks":25000}`)}, 25_000},
		{"business override", &sqlc.WorkspacePlan{Plan: "enterprise", Limits: []byte(`{"board_tasks":40000}`)}, 40_000},
		{"expired business override", &sqlc.WorkspacePlan{Plan: "enterprise", Limits: []byte(`{"board_tasks":40000}`), ValidUntil: &past}, 10_000},
		{"older custom row", &sqlc.WorkspacePlan{Plan: "custom", Limits: []byte(`{"members":7}`)}, 10_000},
		{"custom with it", &sqlc.WorkspacePlan{Plan: "custom", Limits: []byte(`{"board_tasks":30000}`)}, 30_000},
		{"custom without a plan limit", &sqlc.WorkspacePlan{Plan: "custom", Limits: []byte(`{"board_tasks":0}`)}, MaxBoardTasks},
	} {
		id := uuid.New()
		if c.row != nil {
			c.row.WorkspaceID = id
			f.rows[id] = c.row
		}
		if n, err := s.BoardTaskLimit(ctx, id); err != nil || n != c.want {
			t.Errorf("%s: %d %v, want %d", c.name, n, err, c.want)
		}
	}
	if n, err := (*Service)(nil).BoardTaskLimit(ctx, uuid.New()); err != nil || n != DefaultBoardTasks {
		t.Fatalf("nil service: %d %v", n, err)
	}
}

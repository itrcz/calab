package boards

import (
	"context"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
)

// ReasonPlanRequired marks the refusal of a top-level task entering a STARTED status without an
// estimate or a due date on a board with «Оценка и срок до начала работы» (ADR-0171).
const ReasonPlanRequired = "PLAN_REQUIRED"

// humansOnly refuses an agent's write of a top-level task (parent nil) on a board of people
// (ADR-0171): 403 HUMANS_ONLY. People, the server's own work (rules, Git events) and every write
// of a subtask pass.
func humansOnly(ctx context.Context, on bool, parent *uuid.UUID) error {
	if on && parent == nil && auth.Agent(ctx) {
		return auth.ErrHumansOnly
	}
	return nil
}

// planGate holds a top-level task entering a STARTED status from another type without an
// estimate or a due date on a board with plan_required (ADR-0171): 409 PLAN_REQUIRED with the
// missing field. A move within STARTED statuses (В работе → Ревью) is not held.
func planGate(on bool, parent *uuid.UUID, from, to string, estimate *int16, due bool) error {
	if !on || parent != nil || to != "started" || from == "started" {
		return nil
	}
	field := ""
	switch {
	case estimate == nil || *estimate == 0:
		field = "estimate"
	case !due:
		field = "dueOn"
	default:
		return nil
	}
	e := httpx.Conflict("this board needs an estimate and a due date before a task is started").
		WithDetails(ReasonPlanRequired, 0, 0)
	e.Field = field
	return e
}

// boardPlan is planGate on a board row (create).
func boardPlan(b sqlc.Board, parent *uuid.UUID, to string, estimate *int16, due bool) error {
	return planGate(b.PlanRequired, parent, "", to, estimate, due)
}

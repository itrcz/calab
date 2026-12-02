package workspaces

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/wsaudit"
)

// setRequireTwoFactor switches Workspace.require_two_factor in q (ADR-0178 §9; the caller checked
// MANAGE_WORKSPACE and the fresh password confirmation). Turning it on needs the caller's own
// confirmed factor presented in this very session: otherwise the caller would be the first one
// locked out, unable to turn it back off. A change is journaled and every session of the
// workspace is re-evaluated at once (identity notice, gateway leases and the RTC sweep).
func setRequireTwoFactor(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, id auth.Identity, on bool) (bool, error) {
	if on {
		ok, err := auth.SessionHasSecondFactor(ctx, q, id)
		if err != nil {
			return false, err
		}
		if !ok {
			return false, auth.ErrTwoFactorNotEnabled
		}
	}
	n, err := q.SetWorkspaceRequireTwoFactor(ctx, sqlc.SetWorkspaceRequireTwoFactorParams{ID: ws, On: on})
	if err != nil || n == 0 {
		return false, err
	}
	if err := wsaudit.TwoFactorToggle(ctx, q, ws, id.UserID, on); err != nil {
		return false, err
	}
	return true, auth.ReevaluateWorkspaceTwoFactor(ctx, q, ws)
}

// twoFactorSummary: GET /api/workspaces/{id}/two-factor/summary (MANAGE_WORKSPACE): the people
// without a confirmed factor, for the warning before the switch and the member list.
func (h *Handlers) twoFactorSummary(w http.ResponseWriter, r *http.Request) error {
	wsID, _, err := requireManage(r)
	if err != nil {
		return err
	}
	rows, err := h.db.Q.WorkspaceTwoFactorSummary(r.Context(), wsID)
	if err != nil {
		return err
	}
	out := &v1.WorkspaceTwoFactorSummary{UserIdsWithout: []string{}}
	for _, row := range rows {
		out.MembersTotal++
		if !row.Enabled {
			out.MembersWithout++
			out.UserIdsWithout = append(out.UserIdsWithout, row.UserID.String())
		}
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

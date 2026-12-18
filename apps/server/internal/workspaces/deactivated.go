package workspaces

import (
	"context"
	"log/slog"
	"net/http"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/moderation"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/perm"
)

// OwnedBots takes away what the bots of a user can do in a workspace once the user's access to
// it is disabled (ADR-0197): no token the person holds may act there. Inside the caller's
// transaction; after announces the change once it has committed (nil = nothing to announce).
// Implemented by internal/bots (it imports this package).
type OwnedBots interface {
	OwnerDeactivated(ctx context.Context, q *sqlc.Queries, wsID, owner uuid.UUID) (after func(context.Context), err error)
}

// WithOwnedBots wires the bots side of disabling an access (ADR-0197).
func (h *Handlers) WithOwnedBots(b OwnedBots) *Handlers { h.bots = b; return h }

func (h *Handlers) deactivatedRoutes(handle func(string, httpx.HandlerFunc)) {
	handle("GET /api/workspaces/{id}/deactivated", h.listDeactivated)
	handle("POST /api/workspaces/{id}/deactivated/{userId}", h.deactivate)
	handle("DELETE /api/workspaces/{id}/deactivated/{userId}", h.reactivate)
}

// deactivate: POST /api/workspaces/{id}/deactivated/{userId} (ADR-0197) disables the access of
// a dismissed employee — not a ban. The rights are those of excluding and banning
// (MANAGE_MEMBERS, ADR-0048; the owner cannot be disabled, an admin only by the owner, nobody
// themself, the role hierarchy). In one transaction: the membership goes with a former-member
// row of reason `deactivated` (a former member keeps theirs, re-reasoned), pending email
// invitations of the address are revoked, the workspace's sessions / OAuth grants / assurances
// of the account are invalidated, the bots the person owns there lose their tokens (or leave,
// when added from elsewhere), and the blocking row is written: from then on every way back
// under this account is 403 MEMBER_DEACTIVATED (moderation.CheckBan). Already disabled → 200
// with the existing row; banned → 409 (a ban is stronger; lift it first).
func (h *Handlers) deactivate(w http.ResponseWriter, r *http.Request) error {
	wsID, actorRole, err := requireMembers(r)
	if err != nil {
		return err
	}
	target, err := httpx.PathUUID(r, "userId", "user")
	if err != nil {
		return err
	}
	actor := uid(r)
	if target == actor {
		return httpx.Forbidden("cannot disable your own access")
	}
	if err := outranks(r, wsID, target); err != nil {
		return err
	}
	u, err := h.db.Q.GetUser(r.Context(), target)
	if db.IsNotFound(err) {
		return httpx.NotFound("user")
	}
	if err != nil {
		return err
	}
	if u.IsBot {
		return httpx.Validation("userId", "a bot has no access to disable; remove the bot or revoke its token")
	}
	var (
		row     sqlc.WorkspaceBan
		former  sqlc.WorkspaceFormerMember
		removed bool
		existed bool
		after   func(context.Context)
	)
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if _, err := q.LockOAuthWorkspace(r.Context(), wsID); err != nil {
			return err
		}
		cur, err := q.GetBlock(r.Context(), sqlc.GetBlockParams{WorkspaceID: wsID, UserID: target})
		switch {
		case err == nil && cur.Kind == moderation.KindBan:
			return httpx.Conflict("the user is banned; lift the ban first")
		case err == nil:
			row, existed = cur, true
			return nil
		case !db.IsNotFound(err):
			return err
		}
		m, err := q.GetMember(r.Context(), sqlc.GetMemberParams{WorkspaceID: wsID, UserID: target})
		switch {
		case err == nil:
			switch role := perm.Role(m.Role); {
			case role == perm.RoleOwner:
				return httpx.Forbidden("the owner's access cannot be disabled")
			case role == perm.RoleAdmin && actorRole != perm.RoleOwner:
				return httpx.Forbidden("only the owner can disable an admin")
			}
			if former, removed, err = RemoveMembership(r.Context(), q, h.limits.Plans, wsID, target, ReasonDeactivated, &actor); err != nil {
				return err
			}
		case db.IsNotFound(err):
			// A former member (excluded earlier, left, …): the list of former members says
			// «отключён» from now on.
			if err := q.MarkFormerDeactivated(r.Context(), sqlc.MarkFormerDeactivatedParams{WorkspaceID: wsID, UserID: target, RemovedBy: &actor}); err != nil {
				return err
			}
		default:
			return err
		}
		if u.Email != nil {
			if err := q.DeletePendingEmailInvitesFor(r.Context(), sqlc.DeletePendingEmailInvitesForParams{WorkspaceID: wsID, Email: *u.Email}); err != nil {
				return err
			}
		}
		if err := auth.InvalidateIdentity(r.Context(), q, wsID, &target, &actor, "member_deactivated"); err != nil {
			return err
		}
		if h.bots != nil {
			if after, err = h.bots.OwnerDeactivated(r.Context(), q, wsID, target); err != nil {
				return err
			}
		}
		row, err = q.CreateDeactivation(r.Context(), sqlc.CreateDeactivationParams{
			WorkspaceID: wsID, UserID: target, Email: u.Email, BannedBy: &actor,
		})
		return err
	})
	if err != nil {
		return err
	}
	pb := pbconv.Deactivation(row, u)
	if existed {
		httpx.Write(w, http.StatusOK, &v1.DeactivateMemberResponse{Deactivation: pb})
		return nil
	}
	perm.FromContext(r.Context()).Invalidate()
	slog.InfoContext(r.Context(), "member access disabled", "workspace", wsID, "user", target, "by", actor, "was_member", removed)
	if removed {
		PublishRemoved(r.Context(), h.events, former)
	}
	if after != nil {
		after(r.Context())
	}
	h.events.Workspace(r.Context(), wsID, &v1.DispatchEvent{Event: &v1.DispatchEvent_WorkspaceDeactivationAdd{
		WorkspaceDeactivationAdd: &v1.WorkspaceDeactivationAdd{Deactivation: pb},
	}})
	httpx.Write(w, http.StatusCreated, &v1.DeactivateMemberResponse{Deactivation: pb})
	return nil
}

// listDeactivated: GET /api/workspaces/{id}/deactivated (MANAGE_MEMBERS) — newest first, with
// the date and who disabled the access.
func (h *Handlers) listDeactivated(w http.ResponseWriter, r *http.Request) error {
	wsID, _, err := requireMembers(r)
	if err != nil {
		return err
	}
	rows, err := h.db.Q.ListDeactivations(r.Context(), wsID)
	if err != nil {
		return err
	}
	out := &v1.ListDeactivatedMembersResponse{Deactivated: make([]*v1.WorkspaceDeactivation, len(rows))}
	for i, row := range rows {
		out.Deactivated[i] = pbconv.Deactivation(row.WorkspaceBan, row.User)
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// reactivate: DELETE /api/workspaces/{id}/deactivated/{userId} (MANAGE_MEMBERS) — «Включить
// обратно». The blocking row goes, nothing of a ban is left; like lifting a ban it does not
// restore the membership: the person can be invited or added again. The bots that lost their
// tokens keep them lost (a manager reissues one).
func (h *Handlers) reactivate(w http.ResponseWriter, r *http.Request) error {
	wsID, _, err := requireMembers(r)
	if err != nil {
		return err
	}
	target, err := httpx.PathUUID(r, "userId", "user")
	if err != nil {
		return err
	}
	n, err := db.GuardValue(r.Context(), h.db, func(guarded *sqlc.Queries) (int64, error) {
		return guarded.DeleteDeactivation(r.Context(), sqlc.DeleteDeactivationParams{WorkspaceID: wsID, UserID: target})
	})
	if err != nil {
		return err
	}
	if n == 0 {
		return httpx.NotFound("deactivated user")
	}
	slog.InfoContext(r.Context(), "member access re-enabled", "workspace", wsID, "user", target, "by", uid(r))
	h.events.Workspace(r.Context(), wsID, &v1.DispatchEvent{Event: &v1.DispatchEvent_WorkspaceDeactivationRemove{
		WorkspaceDeactivationRemove: &v1.WorkspaceDeactivationRemove{WorkspaceId: wsID.String(), UserId: target.String()},
	}})
	httpx.NoContent(w)
	return nil
}

package workspaces

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/rooms"
)

// Custom workspace roles (ADR-0026, docs/04 «Роли»).

// MaxRoles caps the roles of a workspace, built-ins included.
const MaxRoles = 50

func (h *Handlers) roleRoutes(handle func(string, httpx.HandlerFunc)) {
	handle("GET /api/workspaces/{id}/roles", h.listRoles)
	handle("POST /api/workspaces/{id}/roles", h.createRole)
	handle("PUT /api/workspaces/{id}/roles/order", h.orderRoles)
	handle("PATCH /api/workspaces/{id}/roles/{roleId}", h.updateRole)
	handle("DELETE /api/workspaces/{id}/roles/{roleId}", h.deleteRole)
	handle("PUT /api/workspaces/{id}/members/{userId}/roles", h.setMemberRoles)
}

// roleActor resolves the caller's roles in the workspace {id} (404 for non-members).
func roleActor(r *http.Request) (uuid.UUID, perm.Member, error) {
	wsID, err := httpx.PathUUID(r, "id", "workspace")
	if err != nil {
		return uuid.Nil, perm.Member{}, err
	}
	m, err := perm.FromContext(r.Context()).Member(r.Context(), wsID, uid(r))
	if errors.Is(err, perm.ErrNotMember) {
		return uuid.Nil, perm.Member{}, httpx.NotFound("workspace")
	}
	return wsID, m, err
}

// roleManager is roleActor + MANAGE_ROLES.
func roleManager(r *http.Request) (uuid.UUID, perm.Member, error) {
	wsID, m, err := roleActor(r)
	if err != nil {
		return uuid.Nil, perm.Member{}, err
	}
	if !m.Workspace().Has(perm.ManageRoles) {
		return uuid.Nil, perm.Member{}, httpx.Forbidden("MANAGE_ROLES required")
	}
	return wsID, m, nil
}

// above reports whether the actor may act on a role at position pos: it must be below the
// actor's highest role; the owner may act on any role.
func above(actor perm.Member, pos int32) bool {
	return actor.Role == perm.RoleOwner || pos < actor.Top()
}

// outranks checks that the caller may moderate member target (remove, ban, change the
// built-in role): the owner always; anyone else only members whose highest role is below
// their own (ADR-0026 hierarchy: MANAGE_MEMBERS on a custom role does not reach up).
// A target that is not a member passes (nothing to protect).
func outranks(r *http.Request, wsID, target uuid.UUID) error {
	res := perm.FromContext(r.Context())
	actor, err := res.Member(r.Context(), wsID, uid(r))
	if err != nil {
		return err
	}
	t, err := res.Member(r.Context(), wsID, target)
	if errors.Is(err, perm.ErrNotMember) {
		return nil
	}
	if err != nil {
		return err
	}
	if !above(actor, t.Top()) {
		return httpx.Forbidden("cannot act on a member at or above your highest role")
	}
	return nil
}

func validateRoleName(s string) (string, error) {
	s = strings.TrimSpace(s)
	if n := utf8.RuneCountInString(s); n < 1 || n > 32 {
		return "", httpx.Validation("name", "name must be 1..32 characters")
	}
	if strings.IndexFunc(s, unicode.IsControl) >= 0 {
		return "", httpx.Validation("name", "name must not contain control characters")
	}
	return s, nil
}

func validateColor(c uint32) (int32, error) {
	if c > 0xFFFFFF {
		return 0, httpx.Validation("color", "color must be 0..0xFFFFFF")
	}
	return int32(c), nil //nolint:gosec // ≤ 0xFFFFFF
}

// checkGrant validates a role's permissions going from old to next, set by actor (ADR-0026 §3):
// ADMINISTRATOR is never grantable; a non-admin cannot change MANAGE_ROLES / MANAGE_WORKSPACE
// nor any permission they do not hold themselves. The billing bits (ADR-0087) are the owner's
// alone to grant or revoke: ADMINISTRATOR does not include them.
func checkGrant(actor perm.Member, old, next perm.Bits) error {
	if next&^perm.Known != 0 {
		return httpx.Validation("permissions", "unknown permission bits")
	}
	if next&perm.Administrator != 0 {
		return httpx.Validation("permissions", "ADMINISTRATOR cannot be given to a role")
	}
	if (old^next)&perm.Billing != 0 && actor.Role != perm.RoleOwner {
		return httpx.Forbidden("only the owner can grant or revoke billing permissions")
	}
	if (old^next)&perm.ViewConversations != 0 && actor.Role != perm.RoleOwner {
		// ADR-0181 §6.4: reading every conversation is the owner's to give, ADMINISTRATOR has none.
		return httpx.Forbidden("only the owner can grant or revoke VIEW_CONVERSATIONS").WithDetails(rooms.ReasonOwnerOnly, 0, 0)
	}
	own := actor.Workspace()
	if own.Has(perm.Administrator) {
		return nil
	}
	changed := old ^ next
	if changed&(perm.ManageRoles|perm.ManageWorkspace) != 0 {
		return httpx.Forbidden("only admins can grant or revoke MANAGE_ROLES and MANAGE_WORKSPACE")
	}
	if changed&^own != 0 {
		return httpx.Forbidden("cannot grant or revoke permissions you do not have")
	}
	return nil
}

func (h *Handlers) listRoles(w http.ResponseWriter, r *http.Request) error {
	wsID, _, err := roleActor(r)
	if err != nil {
		return err
	}
	rows, err := h.db.Q.ListWorkspaceRoles(r.Context(), wsID)
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.ListRolesResponse{Roles: pbconv.Roles(rows)})
	return nil
}

func roleEvent(r sqlc.WorkspaceRole, created bool) *v1.DispatchEvent {
	if created {
		return &v1.DispatchEvent{Event: &v1.DispatchEvent_RoleCreate{RoleCreate: &v1.RoleCreate{Role: pbconv.Role(r)}}}
	}
	return &v1.DispatchEvent{Event: &v1.DispatchEvent_RoleUpdate{RoleUpdate: &v1.RoleUpdate{Role: pbconv.Role(r)}}}
}

func (h *Handlers) createRole(w http.ResponseWriter, r *http.Request) error {
	wsID, actor, err := roleManager(r)
	if err != nil {
		return err
	}
	var req v1.CreateRoleRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	name, err := validateRoleName(req.GetName())
	if err != nil {
		return err
	}
	color, err := validateColor(req.GetColor())
	if err != nil {
		return err
	}
	bits := perm.Bits(req.GetPermissions())
	if err := checkGrant(actor, 0, bits); err != nil {
		return err
	}
	if !above(actor, perm.PosCustom) {
		return httpx.Forbidden("cannot create a role above your highest role")
	}
	var (
		created sqlc.WorkspaceRole
		shifted []sqlc.WorkspaceRole
	)
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockWorkspaceRoles(r.Context(), wsID.String()); err != nil {
			return err
		}
		n, err := q.CountWorkspaceRoles(r.Context(), wsID)
		if err != nil {
			return err
		}
		if n >= MaxRoles {
			return httpx.Conflict("a workspace has at most " + strconv.Itoa(MaxRoles) + " roles")
		}
		if shifted, err = q.ShiftCustomRolesUp(r.Context(), wsID); err != nil {
			return err
		}
		created, err = q.CreateRole(r.Context(), sqlc.CreateRoleParams{
			WorkspaceID: wsID, Name: name, Color: color, Position: perm.PosCustom,
			Permissions: int64(bits), Mentionable: req.GetMentionable(), //nolint:gosec // validated bits
		})
		if err != nil {
			return err
		}
		return logRoleGrant(r.Context(), q, wsID, uid(r), created.ID, 0, bits)
	})
	if err != nil {
		return err
	}
	evs := []*v1.DispatchEvent{roleEvent(created, true)}
	for _, s := range shifted {
		evs = append(evs, roleEvent(s, false))
	}
	h.events.WorkspaceEvents(r.Context(), wsID, evs)
	httpx.Write(w, http.StatusCreated, &v1.CreateRoleResponse{Role: pbconv.Role(created)})
	return nil
}

// loadRole returns the role {roleId} of workspace wsID (404 otherwise).
func loadRole(r *http.Request, q *sqlc.Queries, wsID uuid.UUID) (sqlc.WorkspaceRole, error) {
	id, err := httpx.PathUUID(r, "roleId", "role")
	if err != nil {
		return sqlc.WorkspaceRole{}, err
	}
	role, err := q.GetWorkspaceRole(r.Context(), sqlc.GetWorkspaceRoleParams{ID: id, WorkspaceID: wsID})
	if db.IsNotFound(err) {
		return sqlc.WorkspaceRole{}, httpx.NotFound("role")
	}
	return role, err
}

func builtin(r sqlc.WorkspaceRole) perm.Role {
	if r.Builtin == nil {
		return ""
	}
	return perm.Role(*r.Builtin)
}

func (h *Handlers) updateRole(w http.ResponseWriter, r *http.Request) error {
	wsID, actor, err := roleManager(r)
	if err != nil {
		return err
	}
	var req v1.UpdateRoleRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	var updated sqlc.WorkspaceRole
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockWorkspaceRoles(r.Context(), wsID.String()); err != nil {
			return err
		}
		cur, err := loadRole(r, q, wsID)
		if err != nil {
			return err
		}
		if !above(actor, cur.Position) {
			return httpx.Forbidden("cannot edit a role at or above your highest role")
		}
		b := builtin(cur)
		p := sqlc.UpdateRoleParams{ID: cur.ID, WorkspaceID: wsID, Mentionable: req.Mentionable}
		if req.Name != nil {
			if b != "" {
				return httpx.Validation("name", "built-in roles cannot be renamed")
			}
			n, err := validateRoleName(req.GetName())
			if err != nil {
				return err
			}
			p.Name = &n
		}
		if req.Color != nil {
			c, err := validateColor(req.GetColor())
			if err != nil {
				return err
			}
			p.Color = &c
		}
		if req.Permissions != nil {
			next := perm.Bits(req.GetPermissions())
			old := perm.Bits(uint64(cur.Permissions)) //nolint:gosec // bit mask round-trip
			switch {
			case b == perm.RoleOwner || b == perm.RoleAdmin:
				if next != old {
					return httpx.Validation("permissions", "owner and admin permissions are fixed")
				}
			case b == perm.RoleGuest && next&^perm.GuestMax != 0:
				return httpx.Validation("permissions", "the guest role is limited to viewing, messages, files, voice, streams and cameras")
			}
			if err := checkGrant(actor, old, next); err != nil {
				return err
			}
			v := int64(next) //nolint:gosec // validated bits
			p.Permissions = &v
			if err := logRoleGrant(r.Context(), q, wsID, uid(r), cur.ID, old, next); err != nil {
				return err
			}
		}
		updated, err = q.UpdateRole(r.Context(), p)
		return err
	})
	if err != nil {
		return err
	}
	perm.FromContext(r.Context()).Invalidate()
	h.events.Workspace(r.Context(), wsID, roleEvent(updated, false))
	httpx.Write(w, http.StatusOK, &v1.UpdateRoleResponse{Role: pbconv.Role(updated)})
	return nil
}

func (h *Handlers) deleteRole(w http.ResponseWriter, r *http.Request) error {
	wsID, actor, err := roleManager(r)
	if err != nil {
		return err
	}
	var (
		roleID uuid.UUID
		rooms  []uuid.UUID
		// The workspace when its «employee role» was the deleted one (the FK empties it, ADR-0199).
		reset *sqlc.Workspace
	)
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		reset = nil // a retried closure starts clean
		if err := q.LockWorkspaceRoles(r.Context(), wsID.String()); err != nil {
			return err
		}
		guard, err := newRestrictedGuard(r.Context(), q, wsID, actor, uid(r))
		if err != nil {
			return err
		}
		cur, err := loadRole(r, q, wsID)
		if err != nil {
			return err
		}
		if cur.Builtin != nil {
			return httpx.Validation("roleId", "built-in roles cannot be deleted")
		}
		if !above(actor, cur.Position) {
			return httpx.Forbidden("cannot delete a role at or above your highest role")
		}
		if perm.Bits(uint64(cur.Permissions))&perm.Billing != 0 && actor.Role != perm.RoleOwner { //nolint:gosec // bit mask
			return httpx.Forbidden("only the owner can delete a role with billing permissions") // ADR-0087
		}
		if err := checkGrant(actor, perm.Bits(uint64(cur.Permissions))&perm.ViewConversations, 0); err != nil { //nolint:gosec // bit mask
			return err // ADR-0181: deleting the role revokes VIEW_CONVERSATIONS
		}
		if err := logRoleGrant(r.Context(), q, wsID, uid(r), cur.ID, perm.Bits(uint64(cur.Permissions)), 0); err != nil { //nolint:gosec // bit mask
			return err
		}
		roleID = cur.ID
		before, err := q.GetWorkspace(r.Context(), wsID)
		if err != nil {
			return err
		}
		// Holders keep their other roles (MEMBER / GUEST at least): member_roles cascade.
		if _, err := q.DeleteRole(r.Context(), sqlc.DeleteRoleParams{ID: cur.ID, WorkspaceID: wsID}); err != nil {
			return err
		}
		if before.EmployeeRoleID != nil && *before.EmployeeRoleID == cur.ID {
			before.EmployeeRoleID = nil
			reset = &before
		}
		if rooms, err = q.DeleteRoleOverrides(r.Context(), cur.ID.String()); err != nil {
			return err
		}
		return guard.check(r.Context(), q, wsID)
	})
	if err != nil {
		return err
	}
	perm.FromContext(r.Context()).Invalidate()
	evs := []*v1.DispatchEvent{{Event: &v1.DispatchEvent_RoleDelete{RoleDelete: &v1.RoleDelete{
		WorkspaceId: wsID.String(), RoleId: roleID.String(),
	}}}}
	if reset != nil {
		pb := pbconv.Workspace(*reset)
		if err := h.limits.Plans.Fill(r.Context(), pb); err != nil {
			return err
		}
		evs = append(evs, &v1.DispatchEvent{Event: &v1.DispatchEvent_WorkspaceUpdate{WorkspaceUpdate: &v1.WorkspaceUpdate{Workspace: pb}}})
	}
	slices.SortFunc(rooms, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	for _, rid := range slices.Compact(rooms) {
		ovs, err := h.db.Q.ListRoomOverrides(r.Context(), rid)
		if err != nil {
			return err
		}
		pbs := make([]*v1.RoomPermissionOverride, len(ovs))
		for i, o := range ovs {
			pbs[i] = pbconv.Override(o)
		}
		evs = append(evs, &v1.DispatchEvent{Event: &v1.DispatchEvent_RoomPermissionsUpdate{RoomPermissionsUpdate: &v1.RoomPermissionsUpdate{
			WorkspaceId: wsID.String(), RoomId: rid.String(), Permissions: pbs,
		}}})
	}
	h.events.WorkspaceEvents(r.Context(), wsID, evs)
	httpx.NoContent(w)
	return nil
}

func (h *Handlers) orderRoles(w http.ResponseWriter, r *http.Request) error {
	wsID, actor, err := roleManager(r)
	if err != nil {
		return err
	}
	var req v1.SetRoleOrderRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	var (
		all   []sqlc.WorkspaceRole
		moved []sqlc.WorkspaceRole
	)
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockWorkspaceRoles(r.Context(), wsID.String()); err != nil {
			return err
		}
		guard, err := newRestrictedGuard(r.Context(), q, wsID, actor, uid(r))
		if err != nil {
			return err
		}
		rows, err := q.ListWorkspaceRoles(r.Context(), wsID)
		if err != nil {
			return err
		}
		custom := map[string]sqlc.WorkspaceRole{}
		for _, rr := range rows {
			if rr.Builtin == nil {
				custom[rr.ID.String()] = rr
			}
		}
		ids := req.GetRoleIds()
		if len(ids) != len(custom) {
			return httpx.Validation("roleIds", "list every custom role exactly once")
		}
		seen := map[string]bool{}
		for i, s := range ids {
			id, err := uuid.Parse(s)
			if err != nil {
				return httpx.Validation("roleIds", "invalid role id")
			}
			cur, ok := custom[id.String()]
			if !ok || seen[id.String()] {
				return httpx.Validation("roleIds", "list every custom role exactly once")
			}
			seen[id.String()] = true
			pos := perm.PosCustom + int32(len(ids)-1-i) //nolint:gosec // ≤ MaxRoles
			if pos == cur.Position {
				continue
			}
			if !above(actor, cur.Position) || !above(actor, pos) {
				return httpx.Forbidden("cannot move roles at or above your highest role")
			}
			nr, err := q.SetRolePosition(r.Context(), sqlc.SetRolePositionParams{ID: cur.ID, WorkspaceID: wsID, Position: pos})
			if err != nil {
				return err
			}
			moved = append(moved, nr)
		}
		if all, err = q.ListWorkspaceRoles(r.Context(), wsID); err != nil {
			return err
		}
		return guard.check(r.Context(), q, wsID)
	})
	if err != nil {
		return err
	}
	if len(moved) > 0 {
		perm.FromContext(r.Context()).Invalidate()
		evs := make([]*v1.DispatchEvent, len(moved))
		for i, m := range moved {
			evs[i] = roleEvent(m, false)
		}
		h.events.WorkspaceEvents(r.Context(), wsID, evs)
	}
	httpx.Write(w, http.StatusOK, &v1.SetRoleOrderResponse{Roles: pbconv.Roles(all)})
	return nil
}

// legacyRole is workspace_members.role for a set of built-in roles: the highest one.
func legacyRole(has func(perm.Role) bool, base perm.Role) perm.Role {
	switch {
	case has(perm.RoleOwner):
		return perm.RoleOwner
	case has(perm.RoleAdmin):
		return perm.RoleAdmin
	}
	return base
}

// mayAssignRoles: the right to give and take roles — MANAGE_MEMBERS (ADR-0048) or MANAGE_ROLES
// (ADR-0026: role managers kept assigning); never a guest.
func mayAssignRoles(actor perm.Member) bool {
	own := actor.Workspace()
	return actor.Role != perm.RoleGuest && (own.Has(perm.ManageMembers) || own.Has(perm.ManageRoles))
}

// checkAssignable: may actor give or take role rr (ADR-0026 hierarchy)? Roles with billing bits
// are the owner's (ADR-0087), and so are the roles carrying VIEW_CONVERSATIONS — in their own
// bits or through a room override (conv, ADR-0181 §6.4: otherwise an administrator would take
// the role a room lets read its conversations); the others only below the actor's highest role
// and, for a non-admin, with no bits beyond the actor's own. The built-in rules are the caller's.
func checkAssignable(actor perm.Member, rr sqlc.WorkspaceRole, conv conversationRoles) error {
	bits := perm.Bits(uint64(rr.Permissions)) //nolint:gosec // bit mask round-trip
	own := actor.Workspace()
	switch {
	case bits&perm.Billing != 0 && actor.Role != perm.RoleOwner:
		return httpx.Forbidden("only the owner can assign or remove roles with billing permissions")
	case conv.carries(rr) && actor.Role != perm.RoleOwner:
		return httpx.Forbidden("only the owner can assign or remove roles with VIEW_CONVERSATIONS").WithDetails(rooms.ReasonOwnerOnly, 0, 0)
	case !above(actor, rr.Position):
		return httpx.Forbidden("cannot assign roles at or above your highest role")
	case !own.Has(perm.Administrator) && bits&^own != 0:
		return httpx.Forbidden("cannot assign a role with permissions you do not have")
	}
	return nil
}

// inviteRoles validates the custom roles an invitation (a link, an email invitation) or an
// added account carries (ADR-0026 addendum 2026-11-10, CBF-174): giving them to the newcomer
// follows the rules of setMemberRoles. Built-in roles are not given this way (the email
// invitation's admin is its own field). Returns them deduplicated, never nil.
func inviteRoles(r *http.Request, q *sqlc.Queries, wsID uuid.UUID, ids []string) ([]uuid.UUID, error) {
	out := []uuid.UUID{}
	if len(ids) == 0 {
		return out, nil
	}
	if len(ids) > MaxRoles {
		return nil, httpx.Validation("roleIds", "too many roles")
	}
	actor, err := perm.FromContext(r.Context()).Member(r.Context(), wsID, uid(r))
	if err != nil {
		return nil, err
	}
	if !mayAssignRoles(actor) {
		return nil, httpx.Forbidden("MANAGE_MEMBERS or MANAGE_ROLES required to give roles")
	}
	rows, err := q.ListWorkspaceRoles(r.Context(), wsID)
	if err != nil {
		return nil, err
	}
	conv, err := loadConversationRoles(r.Context(), q, wsID)
	if err != nil {
		return nil, err
	}
	for _, s := range ids {
		id, err := uuid.Parse(s)
		if err != nil {
			return nil, httpx.Validation("roleIds", "invalid role id")
		}
		if slices.Contains(out, id) {
			continue
		}
		i := slices.IndexFunc(rows, func(rr sqlc.WorkspaceRole) bool { return rr.ID == id })
		if i < 0 {
			return nil, httpx.Validation("roleIds", "unknown role")
		}
		if rows[i].Builtin != nil {
			return nil, httpx.Validation("roleIds", "built-in roles are not given by an invitation")
		}
		if err := checkAssignable(actor, rows[i], conv); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, nil
}

// setMemberRoles: PUT …/members/{userId}/roles — MANAGE_MEMBERS (ADR-0048) or MANAGE_ROLES
// (ADR-0026: role managers kept assigning), only roles below the caller's highest.
func (h *Handlers) setMemberRoles(w http.ResponseWriter, r *http.Request) error {
	wsID, actor, err := roleActor(r)
	if err != nil {
		return err
	}
	if !mayAssignRoles(actor) {
		return httpx.Forbidden("MANAGE_MEMBERS or MANAGE_ROLES required")
	}
	target, err := targetUser(r)
	if err != nil {
		return err
	}
	var req v1.SetMemberRolesRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	want := map[uuid.UUID]bool{}
	for _, s := range req.GetRoleIds() {
		id, err := uuid.Parse(s)
		if err != nil {
			return httpx.Validation("roleIds", "invalid role id")
		}
		want[id] = true
	}
	var m sqlc.WorkspaceMember
	changed := false
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if err := q.LockWorkspaceRoles(r.Context(), wsID.String()); err != nil {
			return err
		}
		var err error
		m, err = q.GetMember(r.Context(), sqlc.GetMemberParams{WorkspaceID: wsID, UserID: target})
		if db.IsNotFound(err) {
			return httpx.NotFound("member")
		}
		if err != nil {
			return err
		}
		rows, err := q.ListWorkspaceRoles(r.Context(), wsID)
		if err != nil {
			return err
		}
		byID := make(map[uuid.UUID]sqlc.WorkspaceRole, len(rows))
		for _, rr := range rows {
			byID[rr.ID] = rr
		}
		conv, err := loadConversationRoles(r.Context(), q, wsID)
		if err != nil {
			return err
		}
		for id := range want {
			if _, ok := byID[id]; !ok {
				return httpx.Validation("roleIds", "unknown role")
			}
		}
		curIDs, err := q.ListMemberRoleIDs(r.Context(), sqlc.ListMemberRoleIDsParams{WorkspaceID: wsID, UserID: target})
		if err != nil {
			return err
		}
		cur := map[uuid.UUID]bool{}
		top := int32(-1)
		for _, id := range curIDs {
			cur[id] = true
			top = max(top, byID[id].Position)
		}
		if target != uid(r) && !above(actor, top) {
			return httpx.Forbidden("cannot change the roles of a member at or above your highest role")
		}
		base := perm.RoleMember
		if perm.Role(m.Role) == perm.RoleGuest {
			base = perm.RoleGuest
		}
		tu, err := q.GetUser(r.Context(), target)
		if err != nil {
			return err
		}
		guard, err := memberRolesGuard(r.Context(), q, wsID, actor, uid(r), tu)
		if err != nil {
			return err
		}
		// The base role (MEMBER / GUEST) is kept whether listed or not; the other one cannot
		// be added here (guest → member is POST …/promote).
		for id, rr := range byID {
			switch builtin(rr) {
			case base:
				want[id] = true
			case perm.RoleMember, perm.RoleGuest:
				if want[id] {
					return httpx.Validation("roleIds", "use POST …/members/{userId}/promote to make a guest a member")
				}
			}
		}
		var add, remove []uuid.UUID
		for id, rr := range byID {
			if want[id] == cur[id] {
				continue
			}
			switch b := builtin(rr); {
			case b == perm.RoleOwner:
				return httpx.Forbidden("ownership cannot be changed here")
			case b == perm.RoleAdmin && actor.Role != perm.RoleOwner:
				return httpx.Forbidden("only the owner can grant or revoke admin")
			case b == perm.RoleAdmin && perm.Role(m.Role) == perm.RoleOwner:
				return httpx.Validation("roleIds", "the owner has full access already")
			case b == perm.RoleAdmin && base == perm.RoleGuest:
				return httpx.Validation("roleIds", "promote the guest to a member first")
			case b == perm.RoleAdmin && want[id] && tu.IsBot:
				return errBotAdmin
			}
			if err := checkAssignable(actor, rr, conv); err != nil {
				return err
			}
			if perm.Bits(uint64(rr.Permissions))&perm.Billing != 0 && want[id] && tu.IsBot { //nolint:gosec // bit mask
				return httpx.Validation("roleIds", "bots cannot hold billing permissions")
			}
			if want[id] {
				add = append(add, id)
			} else {
				remove = append(remove, id)
			}
		}
		if len(add)+len(remove) == 0 {
			return nil
		}
		changed = true
		// Built-in roles follow workspace_members.role (trigger, migration 00021).
		hasBuiltin := func(b perm.Role) bool {
			for id, rr := range byID {
				if builtin(rr) == b {
					return want[id]
				}
			}
			return false
		}
		if next := legacyRole(hasBuiltin, base); next != perm.Role(m.Role) {
			s, before := string(next), m.Role
			if m, err = q.UpdateMember(r.Context(), sqlc.UpdateMemberParams{WorkspaceID: wsID, UserID: target, Role: &s}); err != nil {
				return err
			}
			// The base role is kept here (guest ↔ member is …/promote / PATCH): this is a
			// no-op unless that rule ever changes, then the paid seat follows (ADR-0080).
			if err := h.limits.Plans.SeatRoleChanged(r.Context(), q, wsID, target, uid(r), before, m.Role); err != nil {
				return err
			}
		}
		for _, id := range add {
			if builtin(byID[id]) == "" {
				if err := q.AddMemberRole(r.Context(), sqlc.AddMemberRoleParams{WorkspaceID: wsID, UserID: target, RoleID: id}); err != nil {
					return err
				}
				if err := logMemberGrant(r.Context(), q, wsID, uid(r), target, byID[id], conv, true); err != nil {
					return err
				}
			}
		}
		for _, id := range remove {
			if builtin(byID[id]) == "" {
				if err := q.RemoveMemberRole(r.Context(), sqlc.RemoveMemberRoleParams{WorkspaceID: wsID, UserID: target, RoleID: id}); err != nil {
					return err
				}
				if err := logMemberGrant(r.Context(), q, wsID, uid(r), target, byID[id], conv, false); err != nil {
					return err
				}
			}
		}
		// A guest is outside the two-factor requirement only while its roles stay within the
		// guest set (identitypolicy.TwoFactorExempt, ADR-0178 §8): decide its sessions again.
		if base == perm.RoleGuest {
			if err := auth.ReevaluateMemberTwoFactor(r.Context(), q, wsID, target); err != nil {
				return err
			}
		}
		return guard.check(r.Context(), q, wsID)
	})
	if err != nil {
		return err
	}
	pb, err := h.memberPB(r.Context(), m)
	if err != nil {
		return err
	}
	if changed {
		perm.FromContext(r.Context()).Invalidate()
		h.events.Workspace(r.Context(), wsID, &v1.DispatchEvent{Event: &v1.DispatchEvent_WorkspaceMemberUpdate{
			WorkspaceMemberUpdate: &v1.WorkspaceMemberUpdate{Member: pb},
		}})
	}
	httpx.Write(w, http.StatusOK, &v1.SetMemberRolesResponse{Member: pb})
	return nil
}

// restrictedViews is who sees each restricted room (ADR-0029) and closed board (ADR-0048) of
// the workspace, archived temporary rooms and archived boards included (their history stays
// readable to whoever sees them), read through q (inside a transaction: including its own writes).
// true: sees it; false (boards only): create-only (ADR-0115) — sees it partly.
func restrictedViews(ctx context.Context, q *sqlc.Queries, wsID uuid.UUID) (map[uuid.UUID]map[uuid.UUID]bool, error) {
	out := map[uuid.UUID]map[uuid.UUID]bool{}
	var members map[uuid.UUID]perm.Member
	loadMembers := func() error {
		if members != nil {
			return nil
		}
		var err error
		members, err = perm.LoadMembers(ctx, q, wsID)
		return err
	}
	rs, err := q.ListRooms(ctx, wsID)
	if err != nil {
		return nil, err
	}
	archived, err := q.ListArchivedTempRooms(ctx, wsID)
	if err != nil {
		return nil, err
	}
	var closed []uuid.UUID
	flags := map[uuid.UUID]perm.RoomFlags{}
	for _, room := range rs {
		if perm.FlagsOf(room).Private {
			closed = append(closed, room.ID)
			flags[room.ID] = perm.FlagsOf(room)
		}
	}
	for _, a := range archived {
		if perm.FlagsOf(a.Room).Private {
			closed = append(closed, a.Room.ID)
			flags[a.Room.ID] = perm.FlagsOf(a.Room)
		}
	}
	if len(closed) > 0 {
		ovRows, err := q.ListRoomOverridesIn(ctx, closed)
		if err != nil {
			return nil, err
		}
		if err := loadMembers(); err != nil {
			return nil, err
		}
		for _, rid := range closed {
			var ovs []perm.OverrideTarget
			for _, o := range ovRows {
				if o.RoomID == rid {
					ovs = append(ovs, pbconv.OverrideTargets([]sqlc.RoomPermission{o})...)
				}
			}
			seen := map[uuid.UUID]bool{}
			for id, m := range members {
				if perm.ComputeIn(m, flags[rid], ovs).Has(perm.ViewRoom) {
					seen[id] = true
				}
			}
			out[rid] = seen
		}
	}
	// Closed boards (ADR-0048) the same way, live and archived: role overrides decide who sees them.
	var bs []sqlc.Board
	for _, arch := range []bool{false, true} {
		part, err := q.ListBoards(ctx, sqlc.ListBoardsParams{WorkspaceID: wsID, Archived: arch})
		if err != nil {
			return nil, err
		}
		bs = append(bs, part...)
	}
	var bovs []sqlc.BoardPermission
	for _, b := range bs {
		if !perm.BoardFlagsOf(b.IsPrivate, b.Restricted, b.CreatedBy).Private {
			continue
		}
		if err := loadMembers(); err != nil {
			return nil, err
		}
		if bovs == nil {
			if bovs, err = q.ListWorkspaceBoardOverrides(ctx, wsID); err != nil {
				return nil, err
			}
		}
		var ovs []perm.OverrideTarget
		for _, o := range bovs {
			if o.BoardID == b.ID {
				ovs = append(ovs, perm.OverrideTarget{TargetType: o.TargetType, TargetID: o.TargetID,
					Override: perm.Override{Allow: perm.Bits(uint64(o.Allow)), Deny: perm.Bits(uint64(o.Deny))}}) //nolint:gosec // bit mask round-trip
			}
		}
		seen := map[uuid.UUID]bool{}
		for id, m := range members {
			// Create-only (ADR-0115) opens the board partly (listed, own cards, creating): present
			// with false; VIEW_BOARD — true.
			switch bits := perm.ComputeBoardIn(m, perm.BoardFlagsOf(b.IsPrivate, b.Restricted, b.CreatedBy), ovs); {
			case bits.Has(perm.ViewBoard):
				seen[id] = true
			case perm.CreateOnly(bits):
				seen[id] = false
			}
		}
		out[b.ID] = seen
	}
	return out, nil
}

// restrictedGuard stops a role change by a non-owner (role order, role deletion; member roles
// only one's own and a bot's — memberRolesGuard) that would let someone see a restricted room the actor cannot see themselves
// (ADR-0029): access to such a room is the owner's list, and an admin must not reach it by
// handing out a role with an allow, taking away or deleting a role with a deny, or reordering
// roles so that an allow wins. Take it before the change and check it after, in the same
// transaction.
type restrictedGuard struct {
	actor  uuid.UUID
	before map[uuid.UUID]map[uuid.UUID]bool // nil: the owner who sees private acts, nothing to check
}

// memberRolesGuard is the guard of giving / taking roles of member target (ADR-0026 addendum
// 2026-11-10, CBF-173). A private room or board that invited a role lets in whoever holds it:
// who holds it is role management, by the hierarchy, like in Discord — so giving the role to
// someone else is not guarded (since ADR-0078 every private room is closed to admins, and the
// guard made every role invited anywhere unassignable for them). Guarded stays what would let
// the actor in: their own roles, and a bot's (a bot is driven by whoever manages it).
func memberRolesGuard(ctx context.Context, q *sqlc.Queries, wsID uuid.UUID, actor perm.Member, actorID uuid.UUID, target sqlc.User) (restrictedGuard, error) {
	if target.ID != actorID && !target.IsBot {
		return restrictedGuard{}, nil
	}
	return newRestrictedGuard(ctx, q, wsID, actor, actorID)
}

func newRestrictedGuard(ctx context.Context, q *sqlc.Queries, wsID uuid.UUID, actor perm.Member, actorID uuid.UUID) (restrictedGuard, error) {
	if actor.SeesPrivate() { // ADR-0078 addendum: the owner is guarded too unless «Владелец видит приватное»
		return restrictedGuard{}, nil
	}
	before, err := restrictedViews(ctx, q, wsID)
	return restrictedGuard{actor: actorID, before: before}, err
}

func (g restrictedGuard) check(ctx context.Context, q *sqlc.Queries, wsID uuid.UUID) error {
	if len(g.before) == 0 {
		return nil
	}
	after, err := restrictedViews(ctx, q, wsID)
	if err != nil {
		return err
	}
	for rid, seen := range after {
		was := g.before[rid]
		if was[g.actor] { // true only with full access: a create-only actor opens nothing
			continue
		}
		for id, full := range seen {
			if prev, had := was[id]; !had || (full && !prev) {
				return httpx.Forbidden("the change would open a closed room or board you cannot see").WithDetails(rooms.ReasonOwnerOnly, 0, 0)
			}
		}
	}
	return nil
}

func (h *Handlers) memberPB(ctx context.Context, m sqlc.WorkspaceMember) (*v1.WorkspaceMember, error) {
	u, err := h.db.Q.GetUser(ctx, m.UserID)
	if err != nil {
		return nil, err
	}
	return MemberPB(ctx, h.db.Q, m, u)
}

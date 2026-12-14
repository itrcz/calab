package disk

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/diskacl"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/perm"
)

// MaxOverrides bounds the overrides of one item.
const MaxOverrides = 100

var (
	errNotSharer = httpx.Forbidden("only the owner or DISK_MANAGE may share the item")
	errOwnerRow  = httpx.Forbidden("only the owner changes the owner's own row")
)

// shareEntry is one validated override of a PUT /permissions.
type shareEntry struct {
	tt, id      string
	allow, deny perm.Bits
}

// ownerRowKept reports whether entries leave the override of the item's owner (if any) as it
// was: a manager (DISK_MANAGE, «Управление» — ADR-0161) neither removes nor changes it.
func ownerRowKept(it sqlc.DiskItem, old []perm.OverrideTarget, entries []shareEntry) bool {
	if it.OwnerID == nil {
		return true
	}
	owner := it.OwnerID.String()
	var was, now perm.Override
	for _, o := range old {
		if o.TargetType == "user" && o.TargetID == owner {
			was = o.Override
		}
	}
	for _, e := range entries {
		if e.tt == "user" && e.id == owner {
			now = perm.Override{Allow: e.allow, Deny: e.deny}
		}
	}
	return was == now
}

// getPermissions: GET /api/disk/items/{id}/permissions — everyone who sees the item reads its
// access (CBF-309); can_manage is the right to change it (the owner or DISK_MANAGE — a
// workspace role outside restricted items, or «Управление» on the item or above it, ADR-0161).
// A guest without it gets no overrides: roles and people they cannot otherwise see stay hidden.
func (s *Service) getPermissions(w http.ResponseWriter, r *http.Request) error {
	a, err := s.pathItem(r)
	if err != nil {
		return err
	}
	out := &v1.DiskPermissionsResponse{
		Restricted:   a.item.Restricted,
		CanManage:    a.mayChange(),
		Inherited:    a.item.ParentID != nil && !a.item.Restricted,
		PrivateChain: perm.RestrictedIn(a.nodes()),
	}
	if out.CanManage || a.c.m.Role != perm.RoleGuest {
		for _, o := range a.chain.Overrides(a.item.ID) {
			out.Entries = append(out.Entries, diskacl.Entry(o))
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// setPermissions: PUT /api/disk/items/{id}/permissions — replaces the item's overrides (VIEW /
// WRITE; roles of the workspace except the guest role, members as users — guests only this way;
// a person who is not a guest may also be given MANAGE, «Управление», ADR-0161) and optionally
// the restricted switch. The owner or DISK_MANAGE; a manager who is not the owner keeps the
// owner's own row as it is.
func (s *Service) setPermissions(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id", "item")
	if err != nil {
		return err
	}
	var req v1.UpdateDiskPermissionsRequest
	if err := httpx.DecodeStrict(w, r, &req); err != nil {
		return err
	}
	if len(req.GetEntries()) > MaxOverrides {
		return httpx.Validation("entries", "at most 100")
	}
	entries := make([]shareEntry, 0, len(req.GetEntries()))
	seen := map[string]bool{}
	for _, e := range req.GetEntries() {
		tt, ok := pbconv.TargetTypeToDB(e.GetTargetType())
		if !ok {
			return httpx.Validation("entries.target_type", "must be ROLE or USER")
		}
		tid, err := uuid.Parse(e.GetTargetId())
		if err != nil {
			return httpx.Validation("entries.target_id", "must be an id")
		}
		allow, deny := perm.Bits(e.GetAllow()), perm.Bits(e.GetDeny())
		switch {
		case tt == "role" && !perm.ValidDiskOverride(allow, deny):
			return httpx.Validation("entries.allow", "a role: only DISK_VIEW and DISK_WRITE, not both allowed and denied")
		case tt == "user" && !perm.ValidDiskPersonalOverride(allow, deny):
			return httpx.Validation("entries.allow", "a person: DISK_VIEW, DISK_WRITE, DISK_MANAGE only with both, not both allowed and denied")
		}
		k := tt + ":" + tid.String()
		if seen[k] {
			return httpx.Validation("entries", "one entry per target")
		}
		seen[k] = true
		if allow == 0 && deny == 0 {
			continue
		}
		entries = append(entries, shareEntry{tt, tid.String(), allow, deny})
	}
	ctx := r.Context()
	var it sqlc.DiskItem
	var before, after []perm.DiskNode
	var a access
	var out *v1.DiskPermissionsResponse
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		if a, err = resolve(r, q, id); err != nil {
			return err
		}
		ws := a.item.WorkspaceID
		if err := writable(ctx, q, ws); err != nil {
			return err
		}
		if !a.mayChange() {
			return errNotSharer
		}
		if a.item.TrashedAt != nil {
			return errTrashed
		}
		if _, err := q.GetDiskItemForUpdate(ctx, id); err != nil {
			return err
		}
		var roles map[string]sqlc.WorkspaceRole
		for _, e := range entries {
			switch e.tt {
			case "role":
				if roles == nil {
					rs, err := q.ListWorkspaceRoles(ctx, ws)
					if err != nil {
						return err
					}
					roles = map[string]sqlc.WorkspaceRole{}
					for _, r := range rs {
						roles[r.ID.String()] = r
					}
				}
				role, ok := roles[e.id]
				if !ok {
					return httpx.Validation("entries.target_id", "not a role of the workspace")
				}
				if role.Builtin != nil && *role.Builtin == string(perm.RoleGuest) {
					return httpx.Validation("entries.target_id", "guests get access only as people")
				}
			case "user":
				m, err := q.GetMember(ctx, sqlc.GetMemberParams{WorkspaceID: ws, UserID: uuid.MustParse(e.id)})
				if err != nil {
					if db.IsNotFound(err) {
						return httpx.Validation("entries.target_id", "not a member of the workspace")
					}
					return err
				}
				if e.allow.Has(perm.DiskManage) && m.Role == string(perm.RoleGuest) {
					return httpx.Validation("entries.allow", "a guest cannot manage an item")
				}
			}
		}
		before = a.nodes()
		oldOvs := a.chain.Overrides(id)
		if !a.c.owns(a.item) && !ownerRowKept(a.item, oldOvs, entries) {
			return errOwnerRow
		}
		if err := q.DeleteDiskPermissions(ctx, id); err != nil {
			return err
		}
		for _, e := range entries {
			if err := q.InsertDiskPermission(ctx, sqlc.InsertDiskPermissionParams{ItemID: id, TargetType: e.tt, TargetID: e.id,
				Allow: int64(e.allow), Deny: int64(e.deny)}); err != nil { //nolint:gosec // bit masks ≤ 1 << 37
				return err
			}
		}
		it = a.item
		if req.Restricted != nil && req.GetRestricted() != it.Restricted {
			if it, err = q.UpdateDiskItem(ctx, sqlc.UpdateDiskItemParams{ID: id, Restricted: req.Restricted}); err != nil {
				return err
			}
		} else if err := q.TouchDiskItem(ctx, id); err != nil {
			return err
		}
		ch, err := diskacl.Load(ctx, q, []uuid.UUID{id})
		if err != nil {
			return err
		}
		it, after = ch.Item(id), ch.Nodes(id)
		b, err := sharing(ctx, q, ws, a.item.Restricted, oldOvs)
		if err != nil {
			return err
		}
		af, err := sharing(ctx, q, ws, it.Restricted, ch.Overrides(id))
		if err != nil {
			return err
		}
		if err := s.journal(ctx, q, it, &a.c.uid, "share", b, af); err != nil {
			return err
		}
		out = &v1.DiskPermissionsResponse{Restricted: it.Restricted, CanManage: true}
		for _, o := range ch.Overrides(id) {
			out.Entries = append(out.Entries, diskacl.Entry(o))
		}
		return nil
	})
	if err != nil {
		return err
	}
	var was []perm.DiskNode
	if !sameChain(before, after) {
		was = before
	}
	s.publish(ctx, it.WorkspaceID, []*v1.DispatchEvent{upsertEvent(it, after, was)})
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// newCode is a public link code: 32 random bytes, base64url without padding (43 characters).
func newCode() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// hashLinkPassword and verifyLinkPassword are auth.HashPassword / auth.VerifyPassword; variables
// so that a test can count the argon2 runs and act between the pre-check and the tx.
var (
	hashLinkPassword   = auth.HashPassword
	verifyLinkPassword = auth.VerifyPassword
)

// errLinkMoved: the live link whose password the request repeated was switched off or got another
// password between the check outside the tx and the tx; createLink hashes the password and retries.
var errLinkMoved = errors.New("disk: link changed since the password check")

// linkPassword validates a requested link password and hashes it (argon2id) only after a cheap
// rights pre-check outside the tx, so a member without the right to change the link cannot spend
// argon2 slots on any item id (review CBF-168); the tx checks the rights again. reuse (POST on a
// live link): a password the live link already has is not hashed again and changes nothing,
// so a repeated POST keeps the visitors' unlocks — then same is the stored hash it matched, and
// the tx must find the live link still holding exactly that hash (errLinkMoved otherwise: a link
// switched off meanwhile would be turned on again without the password asked for). An empty
// password returns nil, nil.
func (s *Service) linkPassword(r *http.Request, id uuid.UUID, pw string, reuse bool) (hash, same *string, err error) {
	if pw == "" {
		return nil, nil, nil
	}
	if err := validPassword(pw); err != nil {
		return nil, nil, err
	}
	ctx := r.Context()
	a, err := resolve(r, s.db.Q, id)
	if err != nil {
		return nil, nil, err
	}
	if !a.mayChange() {
		return nil, nil, errNotSharer
	}
	if reuse {
		l, err := s.db.Q.GetDiskLinkByItem(ctx, id)
		if err != nil && !db.IsNotFound(err) {
			return nil, nil, err
		}
		if err == nil && l.PasswordHash != nil {
			ok, err := verifyLinkPassword(ctx, pw, *l.PasswordHash)
			if err != nil {
				return nil, nil, err
			}
			if ok {
				return nil, l.PasswordHash, nil
			}
		}
	}
	h, err := hashLinkPassword(ctx, pw)
	if err != nil {
		return nil, nil, err
	}
	return &h, nil, nil
}

// protection is a change of a live link's password and «Без скачивания» (ADR-0167).
type protection struct {
	setPassword bool    // set hash as the password (nil removes it)
	hash        *string // the new password's hash
	viewOnly    *bool   // nil leaves view_only as it is
}

// protect applies p to the live link inside the caller's tx: a password set, changed or removed
// bumps password_version (every unlock ends) and is journaled (link_password_on, after.changed
// for a replaced one / link_password_off), so is a switch of view_only (link_view_only_on /
// _off). Removing a password the link does not have changes nothing.
func (s *Service) protect(ctx context.Context, q *sqlc.Queries, a access, link sqlc.DiskLink, p protection) (sqlc.DiskLink, bool, error) {
	changed := false
	var err error
	if p.setPassword && (p.hash != nil || link.PasswordHash != nil) {
		had := link.PasswordHash != nil
		if link, err = q.SetDiskLinkPassword(ctx, sqlc.SetDiskLinkPasswordParams{ID: link.ID, PasswordHash: p.hash}); err != nil {
			return link, false, err
		}
		changed = true
		kind, after := "link_password_off", snap(nil)
		if p.hash != nil {
			kind = "link_password_on"
			if had {
				after = snap{"changed": true}
			}
		}
		if err := s.journal(ctx, q, a.item, &a.c.uid, kind, nil, after); err != nil {
			return link, false, err
		}
	}
	if p.viewOnly != nil && *p.viewOnly != link.ViewOnly {
		if link, err = q.SetDiskLinkViewOnly(ctx, sqlc.SetDiskLinkViewOnlyParams{ID: link.ID, ViewOnly: *p.viewOnly}); err != nil {
			return link, false, err
		}
		changed = true
		kind := "link_view_only_off"
		if link.ViewOnly {
			kind = "link_view_only_on"
		}
		if err := s.journal(ctx, q, a.item, &a.c.uid, kind, nil, nil); err != nil {
			return link, false, err
		}
	}
	return link, changed, nil
}

// createLink: POST /api/disk/items/{id}/link — turns the public link of a file or a folder
// (ADR-0165) on (the owner or MANAGE on the item), with an optional password and «Без
// скачивания» (ADR-0167); a new link answers 201. A live link answers 200 with the request's
// password and view_only applied like PATCH would: a non-empty password sets or replaces it (the
// same password changes nothing), view_only=true switches it on; an empty password and
// view_only=false leave the link as it is. Calling it twice is the same as calling it once.
func (s *Service) createLink(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id", "item")
	if err != nil {
		return err
	}
	var req v1.CreateDiskLinkRequest
	if err := httpx.DecodeStrict(w, r, &req); err != nil {
		return err
	}
	var expires *time.Time
	if req.ExpiresAt != nil {
		t := req.GetExpiresAt().AsTime()
		if !t.After(s.Now()) {
			return httpx.Validation("expires_at", "must be in the future")
		}
		expires = &t
	}
	hash, same, err := s.linkPassword(r, id, req.GetPassword(), true)
	if err != nil {
		return err
	}
	code, err := newCode()
	if err != nil {
		return err
	}
	ctx := r.Context()
	var link sqlc.DiskLink
	var a access
	fresh, changed := false, false
	apply := func(q *sqlc.Queries) error {
		if a, err = resolve(r, q, id); err != nil {
			return err
		}
		if err := writable(ctx, q, a.item.WorkspaceID); err != nil {
			return err
		}
		if !a.mayChange() {
			return errNotSharer
		}
		if _, err := q.GetDiskItemForUpdate(ctx, id); err != nil {
			return err
		}
		link, err = q.GetDiskLinkByItem(ctx, id)
		if same != nil && (err != nil || link.PasswordHash == nil || *link.PasswordHash != *same) {
			if err != nil && !db.IsNotFound(err) {
				return err
			}
			return errLinkMoved
		}
		if err == nil {
			p := protection{setPassword: hash != nil, hash: hash}
			if req.GetViewOnly() {
				on := true
				p.viewOnly = &on
			}
			link, changed, err = s.protect(ctx, q, a, link, p)
			return err
		}
		if !db.IsNotFound(err) {
			return err
		}
		if link, err = q.UpsertDiskLink(ctx, sqlc.UpsertDiskLinkParams{ItemID: id, Code: code, CreatedBy: &a.c.uid, ExpiresAt: expires,
			PasswordHash: hash, ViewOnly: req.GetViewOnly()}); err != nil {
			return err
		}
		fresh = true
		after := snap{}
		if expires != nil {
			after["expires_at"] = expires.UTC().Format(time.RFC3339)
		}
		if hash != nil {
			after["password"] = true
		}
		if link.ViewOnly {
			after["view_only"] = true
		}
		return s.journal(ctx, q, a.item, &a.c.uid, "link_on", nil, after)
	}
	err = s.db.Tx(ctx, apply)
	if errors.Is(err, errLinkMoved) {
		// The link the password was compared with is gone or has another one: hash it and apply.
		if hash, same, err = s.linkPassword(r, id, req.GetPassword(), false); err != nil {
			return err
		}
		err = s.db.Tx(ctx, apply)
	}
	if err != nil {
		return err
	}
	status := http.StatusOK
	if fresh {
		status = http.StatusCreated
	}
	if fresh || changed {
		s.publish(ctx, a.item.WorkspaceID, []*v1.DispatchEvent{upsertEvent(a.item, a.nodes(), nil)})
	}
	httpx.Write(w, status, &v1.DiskLinkResponse{Link: linkProto(link), Url: s.publicURL(link.Code)})
	return nil
}

// updateLink: PATCH /api/disk/items/{id}/link — the password and «Без скачивания» of the live
// link (ADR-0167, see protect): the same rights as createLink; 404 without a live link.
func (s *Service) updateLink(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id", "item")
	if err != nil {
		return err
	}
	var req v1.UpdateDiskLinkRequest
	if err := httpx.DecodeStrict(w, r, &req); err != nil {
		return err
	}
	hash, _, err := s.linkPassword(r, id, req.GetPassword(), false)
	if err != nil {
		return err
	}
	ctx := r.Context()
	var link sqlc.DiskLink
	var a access
	changed := false
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		if a, err = resolve(r, q, id); err != nil {
			return err
		}
		if err := writable(ctx, q, a.item.WorkspaceID); err != nil {
			return err
		}
		if !a.mayChange() {
			return errNotSharer
		}
		if _, err := q.GetDiskItemForUpdate(ctx, id); err != nil {
			return err
		}
		link, err = q.GetDiskLinkByItem(ctx, id)
		if db.IsNotFound(err) {
			return httpx.NotFound("link")
		}
		if err != nil {
			return err
		}
		link, changed, err = s.protect(ctx, q, a, link, protection{setPassword: req.Password != nil, hash: hash, viewOnly: req.ViewOnly})
		return err
	})
	if err != nil {
		return err
	}
	if changed {
		s.publish(ctx, a.item.WorkspaceID, []*v1.DispatchEvent{upsertEvent(a.item, a.nodes(), nil)})
	}
	httpx.Write(w, http.StatusOK, &v1.DiskLinkResponse{Link: linkProto(link), Url: s.publicURL(link.Code)})
	return nil
}

// deleteLink: DELETE /api/disk/items/{id}/link — revokes the public link (the owner or
// DISK_MANAGE); 404 without a live one.
func (s *Service) deleteLink(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id", "item")
	if err != nil {
		return err
	}
	ctx := r.Context()
	var a access
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		if a, err = resolve(r, q, id); err != nil {
			return err
		}
		if err := writable(ctx, q, a.item.WorkspaceID); err != nil {
			return err
		}
		if !a.mayChange() {
			return errNotSharer
		}
		n, err := q.RevokeDiskLink(ctx, id)
		if err != nil {
			return err
		}
		if n == 0 {
			return httpx.NotFound("link")
		}
		return s.journal(ctx, q, a.item, &a.c.uid, "link_off", nil, nil)
	})
	if err != nil {
		return err
	}
	s.publish(ctx, a.item.WorkspaceID, []*v1.DispatchEvent{upsertEvent(a.item, a.nodes(), nil)})
	w.WriteHeader(http.StatusNoContent)
	return nil
}

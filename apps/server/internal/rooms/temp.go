package rooms

import (
	"context"
	"crypto/rand"
	"errors"
	"log/slog"
	"math"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/redis/rueidis"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/events"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/redisx"
)

// Temporary rooms (ADR-0044): voice rooms with rooms.expires_at, created with CREATE_TEMP_ROOMS
// together with a room link, archived by the sweeper when they expire.

// Fixed limits of temporary rooms: the shortest lifetime, people of a private one; TempSweep is
// how often expired rooms are archived.
const (
	MinTempTTL     = 15 * time.Minute
	MaxTempMembers = 50
	TempSweep      = 30 * time.Second
)

// Defaults of TempLimits (CBF-38): a lifetime up to 30 days, 50 live temporary rooms per workspace.
const (
	DefaultMaxTempTTL          = 30 * 24 * time.Hour
	DefaultMaxTempPerWorkspace = 50
)

// TempLimits are the configurable limits of temporary rooms (env TEMP_ROOM_MAX_TTL_DAYS,
// TEMP_ROOMS_PER_WORKSPACE): the longest lifetime at creation and at extension and live rooms
// per workspace. A zero field means the default. Rooms per creator come from the plan
// (plans.Limits.TempRooms), see userCap.
type TempLimits struct {
	MaxTTL       time.Duration
	PerWorkspace int
}

// norm replaces zero fields with the defaults.
func (l TempLimits) norm() TempLimits {
	if l.MaxTTL <= 0 {
		l.MaxTTL = DefaultMaxTempTTL
	}
	if l.PerWorkspace <= 0 {
		l.PerWorkspace = DefaultMaxTempPerWorkspace
	}
	return l
}

// ttlText is the longest lifetime for an error message.
func (l TempLimits) ttlText() string {
	return "15 minutes .. " + strconv.Itoa(int(l.norm().MaxTTL/(24*time.Hour))) + " days"
}

// checkCount refuses a creation or a restore when the workspace or the creator is at the cap;
// userCap 0 = the plan sets none.
func (l TempLimits) checkCount(n sqlc.CountLiveTempRoomsRow, userCap uint32) error {
	l = l.norm()
	if n.Total >= int32(min(l.PerWorkspace, math.MaxInt32)) { //nolint:gosec // bounded
		return errTempLimit.WithDetails("", uint64(n.Total), uint64(l.PerWorkspace)) //nolint:gosec // count ≥ 0
	}
	if userCap > 0 && n.Mine >= int32(min(userCap, math.MaxInt32)) { //nolint:gosec // bounded
		return errTempLimit.WithDetails(ReasonPerUser, uint64(n.Mine), uint64(userCap)) //nolint:gosec // count ≥ 0
	}
	return nil
}

const (
	tempPurgeEvery = time.Hour // the retention purge of the archive
	tempBatch      = 200
)

// TempAllow are the personal allow bits of a private temporary room (creator, chosen people,
// members arriving by the link) and the bits of its link — bounded by what the creator holds.
const TempAllow = perm.ViewRoom | perm.Connect | perm.Speak | perm.Video | perm.Stream | perm.SendMessages | perm.AttachFiles

// userCap is the plan's cap of live temporary rooms per creator in wsID (0: none).
func (h *Handlers) userCap(ctx context.Context, wsID uuid.UUID) (uint32, error) {
	if h.plans == nil {
		return 0, nil
	}
	lim, err := h.plans.Effective(ctx, wsID)
	return lim.TempRooms, err
}

// ReasonPerUser (ApiError.reason of TEMP_ROOM_LIMIT): the creator's own cap, not the workspace's.
const ReasonPerUser = "PER_USER"

// ErrRoomArchived is 410 ROOM_ARCHIVED: an archived temporary room serves its history only (ADR-0044).
var ErrRoomArchived = httpx.Coded(http.StatusGone, v1.ErrorCode_ERROR_CODE_ROOM_ARCHIVED, "the room is archived")

// Meetings is what temporary rooms need from the calendar (ADR-0038); calendar.Service
// implements it. Both run inside the caller's transaction and return what to publish after
// the commit.
type Meetings interface {
	CreateRoomMeeting(ctx context.Context, q *sqlc.Queries, wsID, organizer, roomID uuid.UUID, title string, start, end time.Time) (*v1.CalendarEvent, func(context.Context), error)
	CloseRoomMeetings(ctx context.Context, q *sqlc.Queries, roomID uuid.UUID) (func(context.Context), error)
	FollowRoomExpiry(ctx context.Context, q *sqlc.Queries, roomID uuid.UUID, oldEnd, newEnd time.Time) (func(context.Context), error)
}

// MayManage is the one MANAGE_ROOM check of a room (ADR-0044): the bit in the room, or — on a
// temporary room only — being its creator (not a guest). It never widens rights on a
// permanent room.
func MayManage(acc perm.RoomAccess, userID uuid.UUID) bool {
	return acc.Bits.Has(perm.ManageRoom) || acc.Creator(userID)
}

const linkAlphabet = "23456789abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ"

// NewLinkCode returns a random room link code (12 characters ≈ 70 bits: the code is the
// capability, ADR-0016).
func NewLinkCode() (string, error) {
	b := make([]byte, 12)
	n := big.NewInt(int64(len(linkAlphabet)))
	for i := range b {
		k, err := rand.Int(rand.Reader, n)
		if err != nil {
			return "", err
		}
		b[i] = linkAlphabet[k.Int64()]
	}
	return string(b), nil
}

// LinkURL is the shareable address of a room link.
func LinkURL(publicURL, code string) string {
	return strings.TrimRight(publicURL, "/") + "/r/" + code
}

// ceil5 rounds t up to 5 minutes (the meeting of a temporary room).
func ceil5(t time.Time) time.Time {
	s := t.Truncate(5 * time.Minute)
	if s.Before(t) {
		s = s.Add(5 * time.Minute)
	}
	return s
}

// tempMembers validates member_ids: workspace members that are not guests, ≤ 50, without the
// creator and duplicates.
func tempMembers(ctx context.Context, q *sqlc.Queries, wsID, me uuid.UUID, ids []string) ([]uuid.UUID, error) {
	if len(ids) > MaxTempMembers {
		return nil, httpx.Validation("memberIds", "at most 50 people")
	}
	seen := map[uuid.UUID]bool{me: true}
	out := make([]uuid.UUID, 0, len(ids))
	for i, s := range ids {
		field := "memberIds[" + strconv.Itoa(i) + "]"
		id, err := uuid.Parse(s)
		if err != nil {
			return nil, httpx.Validation(field, "invalid user id")
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		m, err := q.GetMember(ctx, sqlc.GetMemberParams{WorkspaceID: wsID, UserID: id})
		if db.IsNotFound(err) {
			return nil, httpx.Validation(field, "user is not a member of the workspace")
		}
		if err != nil {
			return nil, err
		}
		if m.Role == string(perm.RoleGuest) {
			return nil, httpx.Validation(field, "guests join a temporary room by its link")
		}
		out = append(out, id)
	}
	return out, nil
}

// createTemp: POST /api/workspaces/{id}/rooms/temp.
func (h *Handlers) createTemp(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	wsID, err := httpx.PathUUID(r, "id", "workspace")
	if err != nil {
		return err
	}
	m, err := WorkspaceMember(r, wsID)
	if err != nil {
		return err
	}
	bits := m.Workspace()
	if m.Role == perm.RoleGuest || !bits.Has(perm.CreateTempRooms) {
		return httpx.Forbidden("CREATE_TEMP_ROOMS required")
	}
	var req v1.CreateTempRoomRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	name, err := validName(req.GetName())
	if err != nil {
		return err
	}
	ttl := time.Duration(req.GetTtlSeconds()) * time.Second
	lim := h.Temp.norm()
	if ttl < MinTempTTL || ttl > lim.MaxTTL {
		return httpx.Validation("ttlSeconds", "lifetime must be "+lim.ttlText())
	}
	guests := req.Guests == nil || req.GetGuests()
	if auth.IsBotRequest(r) && (guests || req.GetWithEvent()) {
		return auth.ErrBotNotAllowed // ADR-0031: bots neither invite guests nor book meetings
	}
	if !req.GetPrivate() && len(req.GetMemberIds()) > 0 {
		return httpx.Validation("memberIds", "people are chosen for a private room only")
	}
	me := auth.MustFromContext(ctx).UserID
	if guests {
		if !bits.Has(perm.InviteGuests) {
			return httpx.Forbidden("INVITE_GUESTS required for a link that admits guests (guests=false: members only)")
		}
		if _, err := h.EmailGate.User(ctx, h.db.Q, me); err != nil { // invitations need a verified email (ADR-0023, ADR-0065)
			return err
		}
	}
	userCap, err := h.userCap(ctx, wsID)
	if err != nil {
		return err
	}
	now := time.Now()
	spec := tempSpec{
		wsID: wsID, creator: me, name: name, expires: now.Add(ttl).Truncate(time.Second),
		lim: lim, userCap: userCap, private: req.GetPrivate(), memberIDs: req.GetMemberIds(), guests: guests,
		// The creator cannot hand out more than they hold (as with links and overrides).
		allow: perm.ViewRoom | TempAllow&bits,
	}
	var (
		made    tempMade
		event   *v1.CalendarEvent
		publish func(context.Context)
	)
	err = h.db.Tx(ctx, func(q *sqlc.Queries) error {
		var err error
		if made, err = insertTemp(ctx, q, spec); err != nil {
			return err
		}
		if req.GetWithEvent() && h.Meetings != nil {
			if event, publish, err = h.Meetings.CreateRoomMeeting(ctx, q, wsID, me, made.room.ID, name, ceil5(now), spec.expires); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	pb := h.publishTemp(ctx, made)
	if publish != nil {
		publish(ctx)
	}
	httpx.Write(w, http.StatusCreated, &v1.TempRoomResponse{Room: pb, InviteUrl: LinkURL(h.PublicURL, made.code), InviteCode: made.code, Event: event})
	return nil
}

// tempSpec is one new temporary room: of POST …/rooms/temp, or a meeting's own (ADR-0112).
type tempSpec struct {
	wsID, creator uuid.UUID
	name          string
	expires       time.Time
	lim           TempLimits
	userCap       uint32 // the plan's cap per creator; 0 = none
	private       bool
	memberIDs     []string    // a private room's people (validated by tempMembers)
	people        []uuid.UUID // a private room's people validated by the caller (a meeting's attendees)
	guests        bool        // the link admits guests (else members only)
	allow         perm.Bits
}

// tempMade is what insertTemp wrote.
type tempMade struct {
	room sqlc.Room
	ws   sqlc.Workspace
	ovs  []sqlc.RoomPermission
	code string // the room link
}

// insertTemp creates a temporary room inside q (ADR-0044 §API 1–2): the limits (per
// workspace and per creator, TempLimits), the room after the last one, a private room's personal allows,
// and the room link ending with it. The caller has checked the creator's rights.
func insertTemp(ctx context.Context, q *sqlc.Queries, sp tempSpec) (tempMade, error) {
	var out tempMade
	code, err := NewLinkCode()
	if err != nil {
		return out, err
	}
	out.code = code
	members, err := tempMembers(ctx, q, sp.wsID, sp.creator, sp.memberIDs)
	if err != nil {
		return out, err
	}
	if err := q.LockTempRooms(ctx, sp.wsID); err != nil {
		return out, err
	}
	n, err := q.CountLiveTempRooms(ctx, sqlc.CountLiveTempRoomsParams{WorkspaceID: sp.wsID, UserID: sp.creator})
	if err != nil {
		return out, err
	}
	if err := sp.lim.checkCount(n, sp.userCap); err != nil {
		return out, err
	}
	if out.ws, err = q.GetWorkspace(ctx, sp.wsID); err != nil {
		return out, err
	}
	creator := sp.creator
	out.room, err = q.CreateRoom(ctx, sqlc.CreateRoomParams{
		WorkspaceID: sp.wsID, Type: "voice", Name: sp.name, IsPrivate: sp.private,
		ExpiresAt: &sp.expires, CreatedBy: &creator,
	})
	if err != nil {
		return out, err
	}
	if out.room.IsPrivate {
		if err := setPrivate(ctx, q, sp.wsID, out.room.ID, true); err != nil {
			return out, err
		}
		for _, u := range append(append([]uuid.UUID{creator}, members...), sp.people...) {
			if err := q.GrantUserOverride(ctx, sqlc.GrantUserOverrideParams{RoomID: out.room.ID, UserID: u.String(), Allow: int64(sp.allow)}); err != nil { //nolint:gosec // bit mask
				return out, err
			}
		}
	}
	if _, err := q.CreateRoomInvite(ctx, sqlc.CreateRoomInviteParams{
		RoomID: out.room.ID, Code: code, CreatedBy: creator, ExpiresAt: &sp.expires,
		AllowGuests: sp.guests, AllowBits: int64(sp.allow), MembersOnly: !sp.guests, //nolint:gosec // bit mask
	}); err != nil {
		return out, err
	}
	out.ovs, err = q.ListRoomOverrides(ctx, out.room.ID)
	return out, err
}

// publishTemp announces a new temporary room after the commit (ROOM_CREATE) and returns it.
func (h *Handlers) publishTemp(ctx context.Context, made tempMade) *v1.Room {
	pb := pbconv.Room(made.room, pbconv.WorkspaceDefaults(made.ws), made.ovs, crr.EnvOf(ctx, made.ws))
	h.events.Workspace(ctx, made.ws.ID, &v1.DispatchEvent{Event: &v1.DispatchEvent_RoomCreate{RoomCreate: &v1.RoomCreate{Room: pb}}})
	return pb
}

var errTempLimit = httpx.Coded(http.StatusConflict, v1.ErrorCode_ERROR_CODE_TEMP_ROOM_LIMIT, "too many temporary rooms")

// setPrivate hides a room from the built-in member role (docs/04: a private room is the member
// role's deny VIEW_ROOM; guests never had it) or lifts that deny. Personal overrides stay.
func setPrivate(ctx context.Context, q *sqlc.Queries, wsID, roomID uuid.UUID, private bool) error {
	member, err := q.GetBuiltinRole(ctx, sqlc.GetBuiltinRoleParams{WorkspaceID: wsID, Builtin: ptr(string(perm.RoleMember))})
	if err != nil {
		return err
	}
	if private {
		return q.AddRoleDeny(ctx, sqlc.AddRoleDenyParams{RoomID: roomID, TargetID: member.ID.String(), Deny: int64(perm.ViewRoom)})
	}
	if err := q.RemoveRoleDeny(ctx, sqlc.RemoveRoleDenyParams{RoomID: roomID, TargetID: member.ID.String(), Bits: int64(perm.ViewRoom)}); err != nil {
		return err
	}
	return q.DropEmptyRoleOverride(ctx, sqlc.DropEmptyRoleOverrideParams{RoomID: roomID, TargetID: member.ID.String()})
}

// archiveTemp archives a live temporary room in one transaction — archived_at, every link
// revoked (the usable ones marked to come back on restore, ADR-0107), its meetings closed —
// then announces ROOM_DELETE (rtc.SyncPublisher closes the LiveKit room: participants leave).
// onlyExpired: the sweeper's re-check (an extension that raced it wins). Reports whether the
// room was archived.
func (h *Handlers) archiveTemp(ctx context.Context, roomID uuid.UUID, onlyExpired bool) (bool, error) {
	var (
		room    sqlc.Room
		publish func(context.Context)
	)
	err := h.db.Tx(ctx, func(q *sqlc.Queries) error {
		var err error
		if room, err = q.ArchiveTempRoom(ctx, sqlc.ArchiveTempRoomParams{ID: roomID, OnlyExpired: onlyExpired}); err != nil {
			return err
		}
		if err := q.ArchiveRoomInvites(ctx, roomID); err != nil {
			return err
		}
		if h.Meetings != nil {
			publish, err = h.Meetings.CloseRoomMeetings(ctx, q, roomID)
		}
		return err
	})
	if db.IsNotFound(err) {
		return false, nil
	}
	if err != nil || room.WorkspaceID == nil {
		return false, err
	}
	wsID := *room.WorkspaceID
	h.events.Workspace(ctx, wsID, &v1.DispatchEvent{Event: &v1.DispatchEvent_RoomDelete{
		RoomDelete: &v1.RoomDelete{WorkspaceId: wsID.String(), RoomId: roomID.String()},
	}})
	if publish != nil {
		publish(ctx)
	}
	return true, nil
}

// listArchived: GET /api/workspaces/{id}/rooms?archived=1 — the archive of temporary rooms
// (rooms the caller sees and may manage: MANAGE_ROOM there, or being the creator; ADR-0044
// addendum 14.10 — the creator sees their own archive). Guests get none.
func (h *Handlers) listArchived(w http.ResponseWriter, r *http.Request, wsID uuid.UUID, m perm.Member) error {
	if m.Role == perm.RoleGuest {
		return httpx.Forbidden("guests have no archive")
	}
	ctx := r.Context()
	me := auth.MustFromContext(ctx).UserID
	rows, err := h.db.Q.ListArchivedTempRooms(ctx, wsID)
	if err != nil {
		return err
	}
	ws, err := h.db.Q.GetWorkspace(ctx, wsID)
	if err != nil {
		return err
	}
	ids := make([]uuid.UUID, len(rows))
	for i, row := range rows {
		ids[i] = row.Room.ID
	}
	ovRows, err := h.db.Q.ListRoomOverridesIn(ctx, ids)
	if err != nil {
		return err
	}
	byRoom := make(map[uuid.UUID][]sqlc.RoomPermission)
	for _, o := range ovRows {
		byRoom[o.RoomID] = append(byRoom[o.RoomID], o)
	}
	defaults, env := pbconv.WorkspaceDefaults(ws), crr.EnvOf(r.Context(), ws)
	out := &v1.ListRoomsResponse{Rooms: make([]*v1.Room, 0, len(rows))}
	for _, row := range rows {
		ovs := byRoom[row.Room.ID]
		bits := perm.ComputeIn(m, perm.FlagsOf(row.Room), pbconv.OverrideTargets(ovs))
		creator := row.Room.CreatedBy != nil && *row.Room.CreatedBy == me
		if !bits.Has(perm.ViewRoom) || (!bits.Has(perm.ManageRoom) && !creator) {
			continue
		}
		pb := pbconv.Room(row.Room, defaults, ovs, env)
		pb.MessageCount = uint32(max(row.MessageCount, 0))
		out.Rooms = append(out.Rooms, pb)
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// ---- sweeper ----

// RunTempRooms archives expired temporary rooms every TempSweep and purges the archive past
// each workspace's retention hourly, until ctx is done. With Redis only one instance does each per period.
func (h *Handlers) RunTempRooms(ctx context.Context, r rueidis.Client) {
	t := time.NewTicker(TempSweep)
	defer t.Stop()
	lock := func(name string, ttl time.Duration) bool {
		return r == nil || r.Do(ctx, r.B().Set().Key(redisx.Key(name)).Value("1").Nx().Ex(ttl).Build()).Error() == nil
	}
	for {
		if lock("rooms:temp-sweep", TempSweep-5*time.Second) {
			if n, err := h.SweepTempRooms(ctx); err != nil && ctx.Err() == nil {
				slog.WarnContext(ctx, "temporary rooms: expiry", "err", err)
			} else if n > 0 {
				slog.InfoContext(ctx, "temporary rooms archived", "count", n)
			}
		}
		if lock("rooms:temp-purge", tempPurgeEvery-time.Minute) {
			if n, err := h.PurgeTempRooms(ctx); err != nil && ctx.Err() == nil {
				slog.WarnContext(ctx, "temporary rooms: retention", "err", err)
			} else if n > 0 {
				slog.InfoContext(ctx, "archived temporary rooms deleted", "count", n)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// SweepTempRooms archives the temporary rooms whose expires_at has passed and returns how many.
func (h *Handlers) SweepTempRooms(ctx context.Context) (int, error) {
	ctx = events.WithBudget(ctx, events.RequestBudget) // publishes of the whole pass
	ids, err := h.db.Q.DueTempRooms(ctx, tempBatch)
	if err != nil {
		return 0, err
	}
	n := 0
	var errs []error
	for _, id := range ids {
		ok, err := h.archiveTemp(ctx, id, true)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if ok {
			n++
		}
	}
	return n, errors.Join(errs...)
}

// PurgeTempRooms deletes archived temporary rooms past their workspace's temp_archive_days with their history
// (messages, reactions, pins by cascade; uploads become orphans for the file cleanup) and
// returns how many. Nobody sees them any more: no event.
func (h *Handlers) PurgeTempRooms(ctx context.Context) (int, error) {
	ids, err := h.db.Q.PurgeableTempRooms(ctx, tempBatch)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, id := range ids {
		k, err := db.GuardValue(ctx, h.db, func(guarded *sqlc.Queries) (int64, error) {
			// room_id of its meetings goes NULL with the room: none of them may ask for a new
			// own room then (ADR-0112).
			if err := guarded.ClearRoomEventsTempRoom(ctx, &id); err != nil {
				return 0, err
			}
			return guarded.DeleteArchivedTempRoom(ctx, id)
		})
		if err != nil {
			return n, err
		}
		n += int(k)
	}
	return n, nil
}

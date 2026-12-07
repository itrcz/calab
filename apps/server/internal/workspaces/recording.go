package workspaces

import (
	"context"
	"net/http"
	"slices"
	"strconv"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/rooms"
)

// ReasonCRRNotAvailable (ApiError.reason, 409): the workspace key of continuous recording cannot
// be switched on — the plan lacks it (Business only) or the deployment has it off (CRR_ENABLED,
// CRR_WORKSPACES).
const ReasonCRRNotAvailable = "CRR_NOT_AVAILABLE"

// maxKeepDays bounds the recording retention (the DB CHECK).
const maxKeepDays = 3650

// recordingFields reports whether the request sets any recording setting, and whether it sets
// nothing else (then MANAGE_WORKSPACE is not needed: ADR-0181 §6.3 gives them to
// MANAGE_RECORDINGS and the owner).
func recordingFields(req *v1.UpdateWorkspaceRequest) (some, only bool) {
	some = req.CrrEnabled != nil || req.CrrDefaultNewRooms != nil || req.CrrAudioKeepDays != nil ||
		req.CrrTextKeepDays != nil || req.MeetingAutorecord != nil
	rest := proto.Clone(req).(*v1.UpdateWorkspaceRequest)
	rest.CrrEnabled, rest.CrrDefaultNewRooms, rest.CrrAudioKeepDays, rest.CrrTextKeepDays, rest.MeetingAutorecord = nil, nil, nil, nil, nil
	return some, some && proto.Size(rest) == 0
}

// checkRecording validates the recording settings of a request against the caller (bits: the
// workspace-level bits, role: the highest built-in role) and fills p. The workspace key is the
// owner's alone (403 OWNER_ONLY); the rest needs MANAGE_RECORDINGS; guests never.
func checkRecording(req *v1.UpdateWorkspaceRequest, bits perm.Bits, role perm.Role, p *sqlc.UpdateWorkspaceParams) error {
	if req.CrrEnabled != nil && role != perm.RoleOwner {
		return httpx.Forbidden("only the workspace owner switches continuous recording").WithDetails(rooms.ReasonOwnerOnly, 0, 0)
	}
	rest := req.CrrDefaultNewRooms != nil || req.CrrAudioKeepDays != nil || req.CrrTextKeepDays != nil || req.MeetingAutorecord != nil
	if rest && (!bits.Has(perm.ManageRecordings) || role == perm.RoleGuest) {
		return httpx.Forbidden("MANAGE_RECORDINGS required")
	}
	p.CrrEnabled, p.CrrDefaultNewRooms, p.MeetingAutorecord = req.CrrEnabled, req.CrrDefaultNewRooms, req.MeetingAutorecord
	if req.CrrAudioKeepDays != nil {
		d := req.GetCrrAudioKeepDays()
		if d < 1 || d > maxKeepDays {
			return httpx.Validation("crrAudioKeepDays", "audio retention must be 1..3650 days")
		}
		v := int32(d) //nolint:gosec // ≤ 3650
		p.CrrAudioKeepDays = &v
	}
	if req.CrrTextKeepDays != nil {
		d := req.GetCrrTextKeepDays()
		if d > maxKeepDays {
			return httpx.Validation("crrTextKeepDays", "text retention must be 0 (forever) or 1..3650 days")
		}
		p.SetCrrTextKeepDays = true
		if d > 0 {
			v := int32(d) //nolint:gosec // ≤ 3650
			p.CrrTextKeepDays = &v
		}
	}
	return nil
}

// applyRecording runs inside the update's transaction, before UpdateWorkspace: it locks the
// workspace, checks the key's availability, refuses audio kept longer than text, freezes the
// rooms that follow the workspace when the key goes on and journals every change. It returns
// the workspace as it was; frozen receives the rooms the key fixed to «off» (their
// continuous_recording changed: ROOM_UPDATE).
func applyRecording(ctx context.Context, q *sqlc.Queries, pol *crr.Policy, wsID, actor uuid.UUID, p sqlc.UpdateWorkspaceParams, frozen *[]uuid.UUID) (sqlc.Workspace, error) {
	cur, err := q.GetWorkspaceForUpdate(ctx, wsID)
	if err != nil {
		return sqlc.Workspace{}, err
	}
	turnOn := p.CrrEnabled != nil && *p.CrrEnabled && !cur.CrrEnabled
	if turnOn {
		ok, err := pol.PlanAllows(ctx, wsID)
		if err != nil {
			return sqlc.Workspace{}, err
		}
		if !ok || !pol.Gate().Allows(wsID) {
			return sqlc.Workspace{}, httpx.Conflict("continuous recording is not available: the Business plan is required").
				WithDetails(ReasonCRRNotAvailable, 0, 0)
		}
		// Rooms that existed before the key keep recording off unless set (ADR-0181 §6.2) — on
		// the first switch-on only: a room created while the key was on (or off again later)
		// follows the workspace's default by the owner's choice, and switching the key off and
		// on must not take that back.
		wasOn, err := q.CrrKeyWasOn(ctx, wsID)
		if err != nil {
			return sqlc.Workspace{}, err
		}
		if !wasOn {
			if *frozen, err = q.FreezeInheritedRecording(ctx, &wsID); err != nil {
				return sqlc.Workspace{}, err
			}
		}
	}
	audio, text := cur.CrrAudioKeepDays, cur.CrrTextKeepDays
	if p.CrrAudioKeepDays != nil {
		audio = *p.CrrAudioKeepDays
	}
	if p.SetCrrTextKeepDays {
		text = p.CrrTextKeepDays
	}
	if text != nil && audio > *text {
		return sqlc.Workspace{}, httpx.Validation("crrAudioKeepDays", "audio cannot be kept longer than text")
	}
	type flag struct {
		Enabled bool `json:"enabled"`
	}
	logFlag := func(kind string, next *bool, was bool) error {
		if next == nil || *next == was {
			return nil
		}
		return crr.Log(ctx, q, wsID, nil, actor, kind, flag{was}, flag{*next})
	}
	if err := logFlag(crr.KindWorkspaceKey, p.CrrEnabled, cur.CrrEnabled); err != nil {
		return sqlc.Workspace{}, err
	}
	if err := logFlag(crr.KindDefaultNewRooms, p.CrrDefaultNewRooms, cur.CrrDefaultNewRooms); err != nil {
		return sqlc.Workspace{}, err
	}
	if err := logFlag(crr.KindMeetingAutorecord, p.MeetingAutorecord, cur.MeetingAutorecord); err != nil {
		return sqlc.Workspace{}, err
	}
	if audio != cur.CrrAudioKeepDays || !sameDays(text, cur.CrrTextKeepDays) {
		type keep struct {
			AudioDays int32  `json:"audio_days"`
			TextDays  *int32 `json:"text_days"` // null = forever
		}
		if err := crr.Log(ctx, q, wsID, nil, actor, crr.KindRetention, keep{cur.CrrAudioKeepDays, cur.CrrTextKeepDays}, keep{audio, text}); err != nil {
			return sqlc.Workspace{}, err
		}
	}
	return cur, nil
}

func sameDays(a, b *int32) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// recordingRoomUpdates returns ROOM_UPDATE for every voice room of the workspace whose effective
// recording changed between the workspace rows was and now (Room.recording_mode), and for the
// rooms the key fixed to «off» (frozen: Room.continuous_recording).
func recordingRoomUpdates(ctx context.Context, q *sqlc.Queries, pol *crr.Policy, was, now sqlc.Workspace, frozen []uuid.UUID) ([]*v1.DispatchEvent, error) {
	before, after := pol.EnvOf(ctx, was), pol.EnvOf(ctx, now)
	rs, err := q.ListRooms(ctx, now.ID)
	if err != nil {
		return nil, err
	}
	var changed []sqlc.Room
	for _, r := range rs {
		if r.Type == "voice" && (crr.RoomMode(r, before) != crr.RoomMode(r, after) || slices.Contains(frozen, r.ID)) {
			changed = append(changed, r)
		}
	}
	if len(changed) == 0 {
		return nil, nil
	}
	ovs, err := q.ListWorkspaceRoomOverrides(ctx, now.ID)
	if err != nil {
		return nil, err
	}
	byRoom := map[uuid.UUID][]sqlc.RoomPermission{}
	for _, o := range ovs {
		byRoom[o.RoomID] = append(byRoom[o.RoomID], o)
	}
	defaults := pbconv.WorkspaceDefaults(now)
	evs := make([]*v1.DispatchEvent, 0, len(changed))
	for _, r := range changed {
		evs = append(evs, &v1.DispatchEvent{Event: &v1.DispatchEvent_RoomUpdate{
			RoomUpdate: &v1.RoomUpdate{Room: pbconv.Room(r, defaults, byRoom[r.ID], after)},
		}})
	}
	return evs, nil
}

// recordingLog: GET /api/workspaces/{id}/recording-log?before=<id>&limit=<1..100> — the journal of
// recording settings and VIEW_CONVERSATIONS grants (ADR-0181 §6.6), newest first. The workspace
// owner or VIEW_JOURNALS, never guests.
func (h *Handlers) recordingLog(w http.ResponseWriter, r *http.Request) error {
	wsID, bits, role, err := access(r)
	if err != nil {
		return err
	}
	if role != perm.RoleOwner && (role == perm.RoleGuest || !bits.Has(perm.ViewJournals)) {
		return httpx.Forbidden("VIEW_JOURNALS required")
	}
	p := sqlc.ListRecordingPolicyLogParams{WorkspaceID: wsID, Lim: 50}
	if s := r.URL.Query().Get("before"); s != "" {
		id, err := uuid.Parse(s)
		if err != nil {
			return httpx.Validation("before", "invalid id")
		}
		p.Before = &id
	}
	if s := r.URL.Query().Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > 100 {
			return httpx.Validation("limit", "limit must be 1..100")
		}
		p.Lim = int32(n) //nolint:gosec // 1..100
	}
	rows, err := h.db.Q.ListRecordingPolicyLog(r.Context(), p)
	if err != nil {
		return err
	}
	out := &v1.ListRecordingPolicyLogResponse{Entries: make([]*v1.RecordingPolicyLogEntry, len(rows))}
	for i, row := range rows {
		out.Entries[i] = crr.LogProto(row)
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// roleGrant is a role's VIEW_CONVERSATIONS in the journal (ADR-0181 §6.4).
type roleGrant struct {
	RoleID            string `json:"role_id"`
	ViewConversations bool   `json:"view_conversations"`
}

// logRoleGrant journals a role gaining or losing VIEW_CONVERSATIONS (created, edited, deleted).
func logRoleGrant(ctx context.Context, q *sqlc.Queries, wsID, actor, role uuid.UUID, old, next perm.Bits) error {
	had, has := old.Has(perm.ViewConversations), next.Has(perm.ViewConversations)
	if had == has {
		return nil
	}
	return crr.Log(ctx, q, wsID, nil, actor, crr.KindGrant, roleGrant{role.String(), had}, roleGrant{role.String(), has})
}

type memberGrant struct {
	UserID   string `json:"user_id"`
	RoleID   string `json:"role_id"`
	Assigned bool   `json:"assigned"`
}

// conversationRoles are the roles that carry VIEW_CONVERSATIONS not in their own bits but through
// a room override (an allow or a deny of the bit for the role, ADR-0181 §6.4): whoever holds such
// a role reads (or stops reading) that room's conversations, so giving and taking the role is the
// owner's alone, like a role with the bit (checkAssignable), and is journaled the same way.
type conversationRoles map[uuid.UUID]bool

func loadConversationRoles(ctx context.Context, q *sqlc.Queries, wsID uuid.UUID) (conversationRoles, error) {
	ids, err := q.ListConversationOverrideRoles(ctx, wsID)
	if err != nil {
		return nil, err
	}
	out := make(conversationRoles, len(ids))
	for _, s := range ids {
		if id, err := uuid.Parse(s); err == nil {
			out[id] = true
		}
	}
	return out, nil
}

// carries reports whether holding role rr changes who has VIEW_CONVERSATIONS: the role's own bit
// or a room override of it.
func (c conversationRoles) carries(rr sqlc.WorkspaceRole) bool {
	return perm.Bits(uint64(rr.Permissions)).Has(perm.ViewConversations) || c[rr.ID] //nolint:gosec // bit mask round-trip
}

// logMemberGrant journals a role carrying VIEW_CONVERSATIONS (conv) given to or taken from a member.
func logMemberGrant(ctx context.Context, q *sqlc.Queries, wsID, actor, user uuid.UUID, rr sqlc.WorkspaceRole, conv conversationRoles, assigned bool) error {
	if !conv.carries(rr) {
		return nil
	}
	return crr.Log(ctx, q, wsID, nil, actor, crr.KindGrant,
		memberGrant{user.String(), rr.ID.String(), !assigned}, memberGrant{user.String(), rr.ID.String(), assigned})
}

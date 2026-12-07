package rooms

import (
	"context"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
)

// MayManageRecordings reports whether the caller may manage a room's recordings: they are the workspace's call (ADR-0025,
// ADR-0181 §6.3): MANAGE_RECORDINGS (ADR-0048), never guests. In a private room ADMINISTRATOR does
// not reach in (ADR-0078 addendum): the roles' own bit — and the caller sees the room (acc).
// The rule is perm.ManagesRecordings, the gateway's too.
func MayManageRecordings(acc perm.RoomAccess) bool {
	return acc.Role != perm.RoleGuest && perm.ManagesRecordings(acc.Member, perm.RoomFlags{Private: acc.Private})
}

// onlyContinuous reports whether the request changes continuous recording and nothing else.
func onlyContinuous(req *v1.UpdateRoomRequest) bool {
	if req.GetContinuousRecording() == v1.RecordingSetting_RECORDING_SETTING_UNSPECIFIED {
		return false
	}
	rest := proto.Clone(req).(*v1.UpdateRoomRequest)
	rest.ContinuousRecording = v1.RecordingSetting_RECORDING_SETTING_UNSPECIFIED
	return proto.Size(rest) == 0
}

// setting converts a RecordingSetting to the stored value (nil = inherit); ok=false for an unknown
// value.
func setting(s v1.RecordingSetting) (v *bool, ok bool) {
	switch s {
	case v1.RecordingSetting_RECORDING_SETTING_INHERIT:
		return nil, true
	case v1.RecordingSetting_RECORDING_SETTING_ON:
		return proto.Bool(true), true
	case v1.RecordingSetting_RECORDING_SETTING_OFF:
		return proto.Bool(false), true
	}
	return nil, false
}

// recPatch is the recording part of PATCH /api/rooms/{id} (ADR-0181).
type recPatch struct {
	continuous, meeting     bool // set by the request
	continuousTo, meetingTo *bool
	workspaceID             uuid.UUID
}

func (p recPatch) any() bool { return p.continuous || p.meeting }

// recordingPatch checks the caller's right to the recording settings of the request and fills p:
// continuous_recording needs MANAGE_RECORDINGS (MayManageRecordings), meeting_autorecord the right
// to manage the room, already checked by update (MANAGE_ROOM or the creator of a temporary room).
func recordingPatch(req *v1.UpdateRoomRequest, acc perm.RoomAccess, p *sqlc.UpdateRoomParams) (recPatch, error) {
	out := recPatch{workspaceID: acc.WorkspaceID}
	if s := req.GetContinuousRecording(); s != v1.RecordingSetting_RECORDING_SETTING_UNSPECIFIED {
		if !MayManageRecordings(acc) {
			return recPatch{}, httpx.Forbidden("MANAGE_RECORDINGS required to change continuous_recording")
		}
		v, ok := setting(s)
		if !ok {
			return recPatch{}, httpx.Validation("continuousRecording", "continuous_recording must be INHERIT, ON or OFF")
		}
		out.continuous, out.continuousTo = true, v
		p.SetContinuousRecording, p.ContinuousRecording = true, v
	}
	if s := req.GetMeetingAutorecord(); s != v1.RecordingSetting_RECORDING_SETTING_UNSPECIFIED {
		if acc.Role == perm.RoleGuest {
			return recPatch{}, httpx.Forbidden("guests cannot change meeting_autorecord")
		}
		v, ok := setting(s)
		if !ok {
			return recPatch{}, httpx.Validation("meetingAutorecord", "meeting_autorecord must be INHERIT, ON or OFF")
		}
		out.meeting, out.meetingTo = true, v
		p.SetMeetingAutorecord, p.MeetingAutorecord = true, v
	}
	return out, nil
}

// roomSetting is a room's recording setting in the journal: null = as the workspace.
type roomSetting struct {
	On *bool `json:"on"`
}

// apply checks the settings against the room (locked) and journals the changes: continuous
// recording on permanent voice rooms only, meeting autorecord on temporary voice rooms only.
func (p recPatch) apply(ctx context.Context, q *sqlc.Queries, cur sqlc.Room, actor uuid.UUID) error {
	voice := cur.Type == "voice" && cur.WorkspaceID != nil
	if p.continuous {
		if !voice || cur.ExpiresAt != nil {
			return httpx.Validation("continuousRecording", "continuous recording applies to permanent voice rooms only")
		}
		if !sameSetting(cur.ContinuousRecording, p.continuousTo) {
			if err := crr.Log(ctx, q, p.workspaceID, &cur.ID, actor, crr.KindRoom, roomSetting{cur.ContinuousRecording}, roomSetting{p.continuousTo}); err != nil {
				return err
			}
		}
	}
	if p.meeting {
		if !voice || cur.ExpiresAt == nil {
			return httpx.Validation("meetingAutorecord", "meeting autorecord applies to temporary voice rooms only")
		}
		if !sameSetting(cur.MeetingAutorecord, p.meetingTo) {
			if err := crr.Log(ctx, q, p.workspaceID, &cur.ID, actor, crr.KindRoomMeetingAutorecord, roomSetting{cur.MeetingAutorecord}, roomSetting{p.meetingTo}); err != nil {
				return err
			}
		}
	}
	return nil
}

func sameSetting(a, b *bool) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// overrideGrant is a target's VIEW_CONVERSATIONS in a room's overrides: "allow", "deny" or "".
type overrideGrant struct {
	TargetType        string `json:"target_type"`
	TargetID          string `json:"target_id"`
	ViewConversations string `json:"view_conversations"`
}

func grantState(allow, deny int64) string {
	switch {
	case perm.Bits(uint64(allow)).Has(perm.ViewConversations): //nolint:gosec // bit mask round-trip
		return "allow"
	case perm.Bits(uint64(deny)).Has(perm.ViewConversations): //nolint:gosec // bit mask round-trip
		return "deny"
	}
	return ""
}

// conversationGrants compares VIEW_CONVERSATIONS in the room's overrides before (existing) and
// after (next): only the workspace owner changes it (ADR-0181 §6.4; 403 OWNER_ONLY), and every
// change is journaled (kind grant).
func conversationGrants(ctx context.Context, q *sqlc.Queries, acc perm.RoomAccess, roomID, actor uuid.UUID,
	existing []sqlc.RoomPermission, next []sqlc.InsertRoomOverrideParams) error {
	type key struct{ t, id string }
	was := map[key]string{}
	var order []key
	for _, e := range existing {
		k := key{e.TargetType, e.TargetID}
		if st := grantState(e.Allow, e.Deny); st != "" {
			was[k] = st
			order = append(order, k)
		}
	}
	now := map[key]string{}
	for _, n := range next {
		k := key{n.TargetType, n.TargetID}
		now[k] = grantState(n.Allow, n.Deny)
		if _, ok := was[k]; !ok && now[k] != "" {
			order = append(order, k)
		}
	}
	for _, k := range order {
		if was[k] == now[k] {
			continue
		}
		if acc.Role != perm.RoleOwner {
			return httpx.Forbidden("only the workspace owner grants or revokes VIEW_CONVERSATIONS").WithDetails(ReasonOwnerOnly, 0, 0)
		}
		if err := crr.Log(ctx, q, acc.WorkspaceID, &roomID, actor, crr.KindGrant,
			overrideGrant{k.t, k.id, was[k]}, overrideGrant{k.t, k.id, now[k]}); err != nil {
			return err
		}
	}
	return nil
}

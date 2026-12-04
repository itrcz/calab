package perm

// ViewConversations (ADR-0181 §6.4): read every recorded conversation of a room — transcript,
// summary, search, audio. Participants read the conversations they heard without it (a predicate
// of the archive's visibility function, not a bit). Bits from 1 << 32 on cannot be proto enum
// values (int32): listed in the comment of enum Permission and in docs/04; TS CONVERSATION_BITS.
//
// It is the first room bit from 1 << 32 on, and it stands apart from the others:
//   - ADMINISTRATOR does not include it (All stops at bit 31) and no role has it by default: it
//     is given explicitly — a role carrying it («Аудитор записей», an ordinary role) or a room
//     override of a role or a person (RoomOverride), which works for administrators too;
//   - the workspace owner has it in every public room, in a private one only with
//     OwnerSeesPrivate (as everything private);
//   - in a private room the roles' bit counts for nothing: only an allow override of the room;
//   - guests and bots never have it, whatever the overrides say;
//   - only the workspace owner grants or revokes it (roles, role assignment, room overrides).
const ViewConversations Bits = 1 << 44

// RoomOverride are the bits a room override may carry: RoomOnly and ViewConversations.
const RoomOverride = RoomOnly | ViewConversations

// conversationsIn is the ViewConversations part of the room rule (ComputeOrdered): raw is the
// plain OR of the member's roles, roleOvs their overrides in the room lowest position first,
// userOv the member's own (nil = none).
func conversationsIn(raw Bits, sc Scope, roleOvs []Override, userOv *Override) Bits {
	if sc.Guest || sc.Bot {
		return 0
	}
	private := sc.Private || sc.PrivateTemp
	if sc.Owner && (!private || sc.OwnerSeesPrivate) {
		return ViewConversations
	}
	v := raw & ViewConversations
	if private {
		v = 0
	}
	for _, o := range roleOvs {
		v &^= o.Deny & ViewConversations
		v |= o.Allow & ViewConversations
	}
	if userOv != nil {
		v &^= userOv.Deny & ViewConversations
		v |= userOv.Allow & ViewConversations
	}
	return v
}

// mentionsConversations reports whether any override of a room touches ViewConversations.
func mentionsConversations(overrides []OverrideTarget) bool {
	for i := range overrides {
		if (overrides[i].Allow|overrides[i].Deny)&ViewConversations != 0 {
			return true
		}
	}
	return false
}

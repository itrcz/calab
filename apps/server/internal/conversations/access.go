package conversations

import (
	"strconv"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// Viewer is a reader of the archive as the visibility rule needs them (ADR-0181 §6.4, §12.3):
// rooms grouped by what the reader has in them. Built only from computed room bits
// (perm.ComputeOrdered: VIEW_CONVERSATIONS is already the owner's in public rooms, taken from
// guests and bots, the roles' bit dropped in private rooms) — the rule adds no bits of its own.
type Viewer struct {
	// User is matched against crr_presence; uuid.Nil = no presence-based access (guests, bots).
	User uuid.UUID
	// Full: rooms with VIEW_ROOM and VIEW_CONVERSATIONS — every conversation, all of it.
	Full []uuid.UUID
	// Heard: the other rooms with VIEW_ROOM (people only) — what the reader heard there.
	Heard []uuid.UUID
	// Times: rooms where the reader has MANAGE_RECORDINGS — the times of every conversation
	// (terms, deletion), nothing of their people or text. Lists of one room only.
	Times []uuid.UUID
}

// Room is how a reader stands in one room: the room's computed bits, whether they are a guest or
// a bot (a bot on behalf of its owner too: ADR-0181 §12.6), and whether they may manage the
// room's recordings (rooms.MayManageRecordings).
func (v *Viewer) Room(id uuid.UUID, bits perm.Bits, guestOrBot, manage bool) {
	if !bits.Has(perm.ViewRoom) {
		return
	}
	switch {
	case guestOrBot:
		return // never, whatever the bits say (they never carry VIEW_CONVERSATIONS anyway)
	case bits&perm.ViewConversations != 0:
		v.Full = append(v.Full, id)
	default:
		v.Heard = append(v.Heard, id)
	}
	if manage {
		v.Times = append(v.Times, id)
	}
}

// Empty reports a reader who can see nothing of the archive.
func (v Viewer) Empty() bool { return len(v.Full) == 0 && len(v.Heard) == 0 && len(v.Times) == 0 }

// Arg adds a statement argument and returns its placeholder ($n).
type Arg func(any) string

// Bound is the visibility rule of one reader inside one statement: the reader's rooms and id as
// placeholders. Every read of the archive — the lists, a conversation, a remark's audio, search
// and (stage 6) RAG — takes its filter from here, in the same WHERE as the rest of the query:
// nothing is filtered after the fact (ADR-0181 §12.3).
type Bound struct{ full, heardIn, times, user string }

// Bind binds the reader's rooms as arguments of a statement.
func (v Viewer) Bind(a Arg) Bound {
	user := v.User
	heard := v.Heard
	if user == uuid.Nil {
		heard = nil
	}
	if heard == nil {
		heard = []uuid.UUID{}
	}
	full, times := v.Full, v.Times
	if full == nil {
		full = []uuid.UUID{}
	}
	if times == nil {
		times = []uuid.UUID{}
	}
	return Bound{full: a(full) + "::uuid[]", heardIn: a(heard) + "::uuid[]", times: a(times) + "::uuid[]", user: a(user) + "::uuid"}
}

// heard: the reader was in the voice while remark p (crr_phrases) sounded — one of their presence
// intervals in its conversation overlaps it. «Вышел и вернулся»: two intervals, the gap between
// them is not heard.
func (b Bound) heard(p string) string {
	return "EXISTS (SELECT 1 FROM crr_presence hp WHERE hp.conversation_id = " + p + ".conversation_id AND hp.user_id = " + b.user +
		" AND hp.joined_at < " + p + ".started_at + " + p + ".duration_ms * interval '1 millisecond'" +
		" AND (hp.left_at IS NULL OR hp.left_at > " + p + ".started_at))"
}

// Remark: the reader may read remark p (crr_phrases): VIEW_CONVERSATIONS in its room, or they
// heard it in a room they see.
func (b Bound) Remark(p string) string {
	return "(" + p + ".room_id = ANY(" + b.full + ") OR (" + p + ".room_id = ANY(" + b.heardIn + ") AND " + b.heard(p) + "))"
}

// someHeard: the reader heard at least one remark of conversation c.
func (b Bound) someHeard(c string) string {
	return "EXISTS (SELECT 1 FROM crr_phrases sp WHERE sp.conversation_id = " + c + ".id AND " + b.heard("sp") + ")"
}

// allHeard: the reader heard every remark of conversation c (and there is one) — present from
// the first remark to the last: the summary and the whole audio are then no more than they heard.
func (b Bound) allHeard(c string) string {
	return "(" + b.someHeard(c) + " AND NOT EXISTS (SELECT 1 FROM crr_phrases ap WHERE ap.conversation_id = " + c + ".id AND NOT " + b.heard("ap") + "))"
}

// Readable: the reader may read something of conversation c (crr_conversations) — all of it, or
// the remarks they heard. Deleted conversations never.
func (b Bound) Readable(c string) string {
	return "(" + c + ".deleted_at IS NULL AND (" + c + ".room_id = ANY(" + b.full + ") OR (" + c + ".room_id = ANY(" + b.heardIn + ") AND " + b.someHeard(c) + ")))"
}

// Listed: conversation c shows up for the reader — readable, or its times for MANAGE_RECORDINGS.
func (b Bound) Listed(c string) string {
	return "(" + c + ".deleted_at IS NULL AND (" + c + ".room_id = ANY(" + b.full + ") OR " + c + ".room_id = ANY(" + b.times + ") OR (" +
		c + ".room_id = ANY(" + b.heardIn + ") AND " + b.someHeard(c) + ")))"
}

// Access is the reader's ConversationAccess of conversation c as an integer expression (0 = none).
func (b Bound) Access(c string) string {
	return "(CASE WHEN " + c + ".deleted_at IS NOT NULL THEN 0" +
		" WHEN " + c + ".room_id = ANY(" + b.full + ") THEN " + itoa(v1.ConversationAccess_CONVERSATION_ACCESS_FULL) +
		" WHEN " + c + ".room_id = ANY(" + b.heardIn + ") AND " + b.allHeard(c) + " THEN " + itoa(v1.ConversationAccess_CONVERSATION_ACCESS_FULL) +
		" WHEN " + c + ".room_id = ANY(" + b.heardIn + ") AND " + b.someHeard(c) + " THEN " + itoa(v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL) +
		" WHEN " + c + ".room_id = ANY(" + b.times + ") THEN " + itoa(v1.ConversationAccess_CONVERSATION_ACCESS_TIMES) +
		" ELSE 0 END)"
}

func itoa(a v1.ConversationAccess) string { return strconv.Itoa(int(a)) }

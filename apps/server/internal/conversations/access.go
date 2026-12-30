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
type Bound struct {
	a                          Arg
	v                          Viewer
	full, heardIn, times, user string // placeholders, added on first use (an unused one has no type)
}

// Bind binds the reader's rooms as arguments of a statement.
func (v Viewer) Bind(a Arg) *Bound {
	if v.User == uuid.Nil {
		v.Heard = nil
	}
	return &Bound{a: a, v: v}
}

func orEmpty(ids []uuid.UUID) []uuid.UUID {
	if ids == nil {
		return []uuid.UUID{}
	}
	return ids
}

// F is the placeholder of the reader's Full rooms (H: Heard, T: Times, U: the reader's id).
func (b *Bound) F() string {
	if b.full == "" {
		b.full = b.a(orEmpty(b.v.Full)) + "::uuid[]"
	}
	return b.full
}

// H is the placeholder of the reader's Heard rooms.
func (b *Bound) H() string {
	if b.heardIn == "" {
		b.heardIn = b.a(orEmpty(b.v.Heard)) + "::uuid[]"
	}
	return b.heardIn
}

// T is the placeholder of the reader's Times rooms.
func (b *Bound) T() string {
	if b.times == "" {
		b.times = b.a(orEmpty(b.v.Times)) + "::uuid[]"
	}
	return b.times
}

// U is the placeholder of the reader's id.
func (b *Bound) U() string {
	if b.user == "" {
		b.user = b.a(b.v.User) + "::uuid"
	}
	return b.user
}

// heard: the reader was in the voice while remark p (crr_phrases) sounded — one of their presence
// intervals in its conversation overlaps it. «Вышел и вернулся»: two intervals, the gap between
// them is not heard.
func (b *Bound) heard(p string) string {
	return "EXISTS (SELECT 1 FROM crr_presence hp WHERE hp.conversation_id = " + p + ".conversation_id AND hp.user_id = " + b.U() +
		" AND hp.joined_at < " + p + ".started_at + " + p + ".duration_ms * interval '1 millisecond'" +
		" AND (hp.left_at IS NULL OR hp.left_at > " + p + ".started_at))"
}

// Remark is the condition that the reader may read remark p (crr_phrases): VIEW_CONVERSATIONS in its room, or they
// heard it in a room they see.
func (b *Bound) Remark(p string) string {
	return "(" + p + ".room_id = ANY(" + b.F() + ") OR (" + p + ".room_id = ANY(" + b.H() + ") AND " + b.heard(p) + "))"
}

// Shown is the condition that the text of remark p (crr_phrases) may be read at all (ADR-0200 §7):
// the remark is not hidden. It says nothing of the reader — it goes next to Remark or Chunk, next
// to Spoken — and holds for everyone, the workspace owner included: a hidden text leaves the
// server by GET …/remarks/{rid}/hidden alone (hidden.go). Every statement that reads, matches or
// sends the text or the audio of remarks takes it from here (ShownText for the column itself).
func Shown(p string) string { return p + ".hidden_at IS NULL" }

// ShownText is the text of remark p as the archive gives it: NULL while the remark is hidden.
func ShownText(p string) string { return "CASE WHEN " + Shown(p) + " THEN " + p + ".text END" }

// Chunk is the condition that the reader may find chunk k (crr_chunks; ADR-0186 §4): VIEW_CONVERSATIONS
// in its room, or they heard every remark of it in a room they see — not one remark of the range
// was spoken while they were out (the chunk is cut so that it is all or nothing, but the rule
// checks the remarks themselves: a wrong cut or a late phrase makes the chunk unfindable, never
// leaks it). Times (MANAGE_RECORDINGS without the bit) finds no chunks. The first EXISTS is
// implied by the NOT EXISTS (save an empty range) and makes a stranger's chunk one probe of the
// presence key. Goes in the same WHERE as the match: nothing is ranked before it. Always with
// ChunkShown.
func (b *Bound) Chunk(k string) string {
	return "(" + k + ".room_id = ANY(" + b.F() + ") OR (" + k + ".room_id = ANY(" + b.H() + ")" +
		" AND EXISTS (SELECT 1 FROM crr_presence kp WHERE kp.conversation_id = " + k + ".conversation_id AND kp.user_id = " + b.U() + ")" +
		" AND NOT EXISTS (SELECT 1 FROM crr_phrases kr WHERE " + ChunkRemarks(k, "kr") + " AND NOT " + b.heard("kr") + ")))"
}

// ChunkShown is the condition that no remark in the range of chunk k is hidden (ADR-0200 §7): such
// a chunk is nobody's. Hiding deletes the chunks over the remark and the cut makes none (hidden.go,
// cut); the search does not rely on it (a wrong cut, an older pod's). Apart from Chunk because of
// its cost: a probe of the remarks for each chunk, so the ranked search asks it in the order of
// the rank, until the page is full, and not of every match.
func ChunkShown(k string) string {
	return "NOT EXISTS (SELECT 1 FROM crr_phrases kh WHERE " + ChunkRemarks(k, "kh") + " AND NOT " + Shown("kh") + ")"
}

// ChunkPeople is the people filter of chunk k (ADR-0186 §4), the rule of PeopleSQL at the level of
// a chunk: one of people is an author of a remark of the chunk; with VIEW_CONVERSATIONS in the
// room also one who was in the voice while a remark of it sounded. A reader by presence gets
// the authors only: who else was listening is not theirs to ask (they learn nobody else's
// presence, ADR-0181 §6.4). Goes next to Chunk: the remarks it looks at are the reader's.
func (b *Bound) ChunkPeople(k, people string) string {
	return "EXISTS (SELECT 1 FROM crr_phrases kf WHERE " + ChunkRemarks(k, "kf") + " AND (kf.author_user_id = ANY(" + people + "::uuid[])" +
		" OR (" + k + ".room_id = ANY(" + b.F() + ") AND EXISTS (SELECT 1 FROM crr_presence kpp WHERE kpp.conversation_id = kf.conversation_id" +
		" AND kpp.user_id = ANY(" + people + "::uuid[]) AND kpp.joined_at < kf.started_at + kf.duration_ms * interval '1 millisecond'" +
		" AND (kpp.left_at IS NULL OR kpp.left_at > kf.started_at)))))"
}

// someHeard: the reader heard at least one remark of conversation c. The first condition is implied
// by the second and only makes it cheap: one probe of the presence key says the reader was never
// in the conversation — without it every remark of every conversation of a room is probed
// against the presence (a member listing a 24/7 room they rarely entered would read the room's
// whole archive).
func (b *Bound) someHeard(c string) string {
	return "(EXISTS (SELECT 1 FROM crr_presence mp WHERE mp.conversation_id = " + c + ".id AND mp.user_id = " + b.U() + ")" +
		" AND EXISTS (SELECT 1 FROM crr_phrases sp WHERE sp.conversation_id = " + c + ".id AND " + b.heard("sp") + "))"
}

// allHeard: the reader heard every remark of conversation c (and there is one) — present from
// the first remark to the last: the summary and the whole audio are then no more than they heard.
func (b *Bound) allHeard(c string) string {
	return "(" + b.someHeard(c) + " AND NOT EXISTS (SELECT 1 FROM crr_phrases ap WHERE ap.conversation_id = " + c + ".id AND NOT " + b.heard("ap") + "))"
}

// HeardSpan is a LATERAL join (alias hspan) of what a reader who reads only what they heard
// knows of conversation c (ADR-0181 §6.4): hspan.started — the start of the first remark they
// heard, hspan.ended — the end of the last, hspan.speech_ms — their duration. The bounds of the
// whole conversation are not theirs: a partial participant must not learn how long it went on
// without them. NULL in a room the reader reads in full or whose times they manage (Full,
// Times) — and for a reader who heard nothing; the caller falls back to the conversation's own
// columns there (SeenStart, SeenSpeech).
func (b *Bound) HeardSpan(c string) string {
	return " LEFT JOIN LATERAL (SELECT min(hs.started_at) AS started, max(hs.started_at + hs.duration_ms * interval '1 millisecond') AS ended," +
		" sum(hs.duration_ms)::bigint AS speech_ms FROM crr_phrases hs WHERE NOT (" + c + ".room_id = ANY(" + b.F() + ") OR " + c + ".room_id = ANY(" + b.T() + "))" +
		" AND hs.conversation_id = " + c + ".id AND hs.room_id = ANY(" + b.H() + ") AND " + b.heard("hs") + ") hspan ON true"
}

// SeenStart is the start of conversation c as the reader may know it (needs HeardSpan).
func SeenStart(c string) string { return "coalesce(hspan.started, " + c + ".started_at)" }

// SeenSpeech is the speech of conversation c as the reader may know it (needs HeardSpan).
func SeenSpeech(c string) string { return "coalesce(hspan.speech_ms, " + c + ".speech_ms)" }

// Readable is the condition that the reader may read something of conversation c (crr_conversations) — all of it, or
// the remarks they heard. Deleted conversations never.
func (b *Bound) Readable(c string) string {
	return "(" + c + ".deleted_at IS NULL AND (" + c + ".room_id = ANY(" + b.F() + ") OR (" + c + ".room_id = ANY(" + b.H() + ") AND " + b.someHeard(c) + ")))"
}

// Listed is the condition that conversation c shows up for the reader — readable, or its times for MANAGE_RECORDINGS.
func (b *Bound) Listed(c string) string {
	return "(" + c + ".deleted_at IS NULL AND (" + c + ".room_id = ANY(" + b.F() + ") OR " + c + ".room_id = ANY(" + b.T() + ") OR (" +
		c + ".room_id = ANY(" + b.H() + ") AND " + b.someHeard(c) + ")))"
}

// Access is the reader's ConversationAccess of conversation c as an integer expression (0 = none).
func (b *Bound) Access(c string) string {
	return "(CASE WHEN " + c + ".deleted_at IS NOT NULL THEN 0" +
		" WHEN " + c + ".room_id = ANY(" + b.F() + ") THEN " + itoa(v1.ConversationAccess_CONVERSATION_ACCESS_FULL) +
		" WHEN " + c + ".room_id = ANY(" + b.H() + ") AND " + b.allHeard(c) + " THEN " + itoa(v1.ConversationAccess_CONVERSATION_ACCESS_FULL) +
		" WHEN " + c + ".room_id = ANY(" + b.H() + ") AND " + b.someHeard(c) + " THEN " + itoa(v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL) +
		" WHEN " + c + ".room_id = ANY(" + b.T() + ") THEN " + itoa(v1.ConversationAccess_CONVERSATION_ACCESS_TIMES) +
		" ELSE 0 END)"
}

func itoa(a v1.ConversationAccess) string { return strconv.Itoa(int(a)) }

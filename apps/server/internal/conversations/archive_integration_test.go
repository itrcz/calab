//go:build integration

package conversations

import (
	"context"
	"errors"
	"slices"
	"sort"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/events"
	"github.com/calaba/calaba/server/internal/perm"
)

// archiveFixture is one hour-long conversation of e.room with four remarks and the presence of
// the people who heard parts of it (ADR-0181 §6.4):
//
//	p1 00:01 Алиса   p2 00:10 Карина   p3 00:30 Карина   p4 00:50 Алиса
//	alice  00:01 → (open)          — present from the first remark to the last
//	carol  00:09–00:12, 00:29–00:32 — went out and came back: p2, p3
//	dave   00:20–00:25             — five minutes of silence: nothing
//	erin   00:48–00:53             — five minutes out of the hour: p4
//	frank  00:00–00:10             — left exactly when p2 began: p1 only
//	bob    the guest, there the whole hour
type archiveFixture struct {
	conv                         uuid.UUID
	p                            [4]uuid.UUID
	carol, dave, erin, frank     uuid.UUID
	alice, bob, auditor, manager uuid.UUID
}

func (e *env) archiveFixture() archiveFixture {
	e.t.Helper()
	f := archiveFixture{conv: uuid.New(), alice: e.alice, bob: e.bob,
		carol: uuid.New(), dave: uuid.New(), erin: uuid.New(), frank: uuid.New(), auditor: uuid.New(), manager: uuid.New()}
	for _, u := range []uuid.UUID{f.carol, f.dave, f.erin, f.frank, f.auditor, f.manager} {
		e.exec(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'U')`, u, u.String()+"@crr.test")
		e.exec(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'member')`, e.ws, u)
	}
	t0 := time.Now().Add(-2 * time.Hour).Truncate(time.Minute)
	at := func(m float64) time.Time { return t0.Add(time.Duration(m * float64(time.Minute))) }
	e.exec(`INSERT INTO crr_conversations (id, workspace_id, room_id, started_at, ended_at, last_speech_at, speech_ms, participant_ids, has_external, status, summary, transcript_text)
		VALUES ($1, $2, $3, $4, $5, $5, 20000, $6, true, 'done', 'Итог: решили выпустить релиз', 'текст')`,
		f.conv, e.ws, e.room, at(1), at(50.1), []uuid.UUID{e.alice, f.carol, f.dave, f.erin, f.frank, e.bob})
	authors := []uuid.UUID{e.alice, f.carol, f.carol, e.alice}
	starts := []float64{1, 10, 30, 50}
	texts := []string{"начинаем планёрку по релизу", "у меня готов дизайн", "по релизу всё понятно", "тогда выпускаем в пятницу"}
	for i := range f.p {
		f.p[i] = uuid.Must(uuid.NewV7())
		e.exec(`INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind, track_sid, started_at, duration_ms, blob_key, bytes, asr_status, text)
			VALUES ($1, $2, $3, $4, $5, 'user', 'TR', $6, 5000, $7, 10, 'done', $8)`,
			f.p[i], f.conv, e.ws, e.room, authors[i], at(starts[i]), "crr/test/"+f.p[i].String()+".ogg", texts[i])
	}
	presence := []struct {
		u        uuid.UUID
		from, to float64 // to < 0: still there
	}{
		{e.alice, 1, -1}, {f.carol, 9, 12}, {f.carol, 29, 32}, {f.dave, 20, 25}, {f.erin, 48, 53}, {f.frank, 0, 10}, {e.bob, 0, -1},
	}
	for _, p := range presence {
		var left *time.Time
		if p.to >= 0 {
			l := at(p.to)
			left = &l
		}
		e.exec(`INSERT INTO crr_presence (conversation_id, user_id, joined_at, left_at) VALUES ($1, $2, $3, $4)`, f.conv, p.u, at(p.from), left)
	}
	return f
}

// readAs runs the visibility rule as v: the conversation's access and the remarks v may read.
func (e *env) readAs(v Viewer, conv uuid.UUID) (v1.ConversationAccess, []uuid.UUID) {
	e.t.Helper()
	var access int32
	var remarks []uuid.UUID
	err := e.d.ReadTx(e.ctx, func(tx pgx.Tx) error {
		var a args
		b := v.Bind(a.add)
		if err := tx.QueryRow(e.ctx, "SELECT coalesce((SELECT "+b.Access("c")+" FROM crr_conversations c WHERE c.id = "+a.add(conv)+" AND "+b.Listed("c")+"), 0)", a.vals...).Scan(&access); err != nil {
			return err
		}
		var ra args
		rb := v.Bind(ra.add)
		rows, err := tx.Query(e.ctx, "SELECT p.id FROM crr_phrases p WHERE p.conversation_id = "+ra.add(conv)+" AND "+rb.Remark("p")+" ORDER BY p.started_at", ra.vals...)
		if err != nil {
			return err
		}
		remarks, err = pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
		return err
	})
	if err != nil {
		e.t.Fatal(err)
	}
	return v1.ConversationAccess(access), remarks
}

func member(room, user uuid.UUID, bits perm.Bits, guestOrBot, manage bool) Viewer {
	v := Viewer{User: user}
	if guestOrBot {
		v.User = uuid.Nil
	}
	v.Room(room, bits, guestOrBot, manage)
	return v
}

// TestArchiveVisibility (ADR-0181 §6.4): every branch of the one visibility rule.
func TestArchiveVisibility(t *testing.T) {
	e := newEnv(t, Config{})
	f := e.archiveFixture()
	view, all := perm.ViewRoom, perm.ViewRoom|perm.ViewConversations
	none := []uuid.UUID(nil)
	cases := []struct {
		name    string
		v       Viewer
		access  v1.ConversationAccess
		remarks []uuid.UUID
	}{
		{"present from the first remark to the last: everything", member(e.room, f.alice, view, false, false), v1.ConversationAccess_CONVERSATION_ACCESS_FULL, f.p[:]},
		{"went out and came back: the two remarks heard, no summary", member(e.room, f.carol, view, false, false), v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL, []uuid.UUID{f.p[1], f.p[2]}},
		{"five minutes of silence: nothing", member(e.room, f.dave, view, false, false), 0, none},
		{"five minutes out of the hour: their remark only", member(e.room, f.erin, view, false, false), v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL, []uuid.UUID{f.p[3]}},
		{"left exactly when a remark began: not heard", member(e.room, f.frank, view, false, false), v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL, []uuid.UUID{f.p[0]}},
		{"VIEW_CONVERSATIONS without presence: everything", member(e.room, f.auditor, all, false, false), v1.ConversationAccess_CONVERSATION_ACCESS_FULL, f.p[:]},
		{"MANAGE_RECORDINGS alone: the times", member(e.room, f.manager, view, false, true), v1.ConversationAccess_CONVERSATION_ACCESS_TIMES, none},
		{"MANAGE_RECORDINGS and a part heard: the part wins over the times", member(e.room, f.carol, view, false, true), v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL, []uuid.UUID{f.p[1], f.p[2]}},
		{"a guest present the whole hour: nothing", member(e.room, f.bob, view, true, false), 0, none},
		{"a guest with the bit (never computed, still nothing)", member(e.room, f.bob, all, true, true), 0, none},
		{"present but without VIEW_ROOM: nothing", member(e.room, f.alice, perm.Bits(0), false, true), 0, none},
		{"the bit in another room: nothing here", member(uuid.New(), f.auditor, all, false, true), 0, none},
		{"no presence and no bit: nothing", member(e.room, f.manager, view, false, false), 0, none},
	}
	for _, c := range cases {
		access, remarks := e.readAs(c.v, f.conv)
		if access != c.access || !slices.Equal(remarks, c.remarks) {
			t.Errorf("%s: access %v remarks %v, want %v %v", c.name, access, remarks, c.access, c.remarks)
		}
	}

	// What a partial reader is shown (ADR-0181 §6.4): the bounds of what they heard and no status;
	// one who also manages the room's recordings keeps the times and the status of the whole.
	shown := func(v Viewer) *v1.Conversation {
		var a args
		b := v.Bind(a.add)
		rows, err := e.d.Pool.Query(e.ctx, "SELECT "+Columns(b)+" FROM crr_conversations c"+b.HeardSpan("c")+" WHERE c.id = "+a.add(f.conv), a.vals...)
		if err != nil {
			t.Fatal(err)
		}
		list, err := pgx.CollectRows(rows, ScanRow)
		if err != nil || len(list) != 1 {
			t.Fatalf("rows %d: %v", len(list), err)
		}
		return list[0].Proto(v.User)
	}
	var started, ended time.Time
	if err := e.d.Pool.QueryRow(e.ctx, `SELECT started_at, ended_at FROM crr_conversations WHERE id = $1`, f.conv).Scan(&started, &ended); err != nil {
		t.Fatal(err)
	}
	if c := shown(member(e.room, f.carol, view, false, false)); c.GetStatus() != v1.ConversationStatus_CONVERSATION_STATUS_UNSPECIFIED ||
		!c.GetStartedAt().AsTime().Equal(started.Add(9*time.Minute)) || !c.GetEndedAt().AsTime().Equal(started.Add(29*time.Minute+5*time.Second)) || c.GetSpeechMs() != 10000 {
		t.Errorf("a partial reader: %v", c)
	}
	if c := shown(member(e.room, f.carol, view, false, true)); c.GetAccess() != v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL ||
		c.GetStatus() != v1.ConversationStatus_CONVERSATION_STATUS_DONE || !c.GetStartedAt().AsTime().Equal(started) || !c.GetEndedAt().AsTime().Equal(ended) || c.GetSpeechMs() != 20000 {
		t.Errorf("a partial reader who manages the recordings: %v", c)
	}

	// A deleted conversation is nobody's, the bit's neither (its remarks are gone with it in
	// practice: DeleteConversations; the rule does not rely on that).
	e.exec(`UPDATE crr_conversations SET deleted_at = now() WHERE id = $1`, f.conv)
	if access, _ := e.readAs(member(e.room, f.auditor, all, false, true), f.conv); access != 0 {
		t.Fatalf("deleted: %v", access)
	}
}

// TestArchivePeopleFilter (ADR-0181 §5.5): «люди» — any person of the conversation for a reader
// of everything; for a partial reader only the authors of what they heard (they learn nobody
// else's presence); never for the times only.
func TestArchivePeopleFilter(t *testing.T) {
	e := newEnv(t, Config{})
	f := e.archiveFixture()
	view, all := perm.ViewRoom, perm.ViewRoom|perm.ViewConversations
	match := func(v Viewer, people ...uuid.UUID) bool {
		t.Helper()
		var ok bool
		err := e.d.ReadTx(e.ctx, func(tx pgx.Tx) error {
			var a args
			b := v.Bind(a.add)
			return tx.QueryRow(e.ctx, "SELECT EXISTS (SELECT 1 FROM crr_conversations c WHERE c.id = "+a.add(f.conv)+" AND "+b.Listed("c")+" AND "+b.PeopleSQL("c", a.add(people))+")", a.vals...).Scan(&ok)
		})
		if err != nil {
			t.Fatal(err)
		}
		return ok
	}
	auditor := member(e.room, f.auditor, all, false, false)
	carol := member(e.room, f.carol, view, false, false)
	manager := member(e.room, f.manager, view, false, true)
	for _, c := range []struct {
		name string
		got  bool
		want bool
	}{
		{"auditor: a silent participant", match(auditor, f.dave), true},
		{"auditor: an author", match(auditor, f.alice), true},
		{"auditor: a stranger", match(auditor, f.manager), false},
		{"partial: the author of a heard remark", match(carol, f.carol), true},
		{"partial: an author they did not hear", match(carol, f.alice), false},
		{"partial: a silent participant", match(carol, f.dave), false},
		{"times only: nobody", match(manager, f.alice), false},
	} {
		if c.got != c.want {
			t.Errorf("%s: %v, want %v", c.name, c.got, c.want)
		}
	}
}

// TestArchiveNotify (ADR-0181 §11): ROOM_CONVERSATION carries the times and the status only and
// names the conversation's people as its audience.
func TestArchiveNotify(t *testing.T) {
	e := newEnv(t, Config{})
	f := e.archiveFixture()
	rec := &recordingPublisher{}
	e.s.Events = rec
	e.s.Notify(e.ctx, f.conv)
	if len(rec.evs) != 1 {
		t.Fatalf("events: %d", len(rec.evs))
	}
	rc := rec.evs[0].GetRoomConversation()
	c := rc.GetConversation()
	if rc.GetRoomId() != e.room.String() || c.GetId() != f.conv.String() || c.GetStatus() != v1.ConversationStatus_CONVERSATION_STATUS_DONE ||
		c.GetAccess() != v1.ConversationAccess_CONVERSATION_ACCESS_TIMES || c.GetSummary() != "" || len(c.GetParticipantIds()) != 0 || c.GetEndedAt() == nil {
		t.Fatalf("event: %v", rc)
	}
	sorted := func(ids []string) []string {
		out := append([]string(nil), ids...)
		sort.Strings(out)
		return out
	}
	strs := func(us ...uuid.UUID) []string {
		out := make([]string, len(us))
		for i, u := range us {
			out[i] = u.String()
		}
		return sorted(out)
	}
	// The pipeline's change (opened, closed, summarized): only those who heard every remark —
	// the partial participants must not learn when it went on without them (ADR-0181 §6.4);
	// dave heard nothing. bob is the guest: the gateway drops him by role.
	full := strs(e.alice, e.bob)
	if got := sorted(rc.GetAudience()); !slices.Equal(got, full) || len(rc.GetPartialAudience()) != 0 {
		t.Fatalf("audience %v partial %v, want %v and none", got, rc.GetPartialAudience(), full)
	}
	// A person's deletion of the audio reaches the partial participants too.
	e.s.NotifyByPerson(e.ctx, f.conv)
	rc = rec.evs[1].GetRoomConversation()
	if got, gotP, wantP := sorted(rc.GetAudience()), sorted(rc.GetPartialAudience()), strs(f.carol, f.erin, f.frank); !slices.Equal(got, full) || !slices.Equal(gotP, wantP) {
		t.Fatalf("by a person: audience %v partial %v, want %v %v", got, gotP, full, wantP)
	}
	// A deletion: those who heard any of it, all as partial (no status needed); dave, in the voice
	// and in participant_ids, heard nothing and learns nothing.
	row, err := e.s.db.Q.CrrGetConversation(e.ctx, f.conv)
	if err != nil {
		t.Fatal(err)
	}
	hf, hp, err := e.s.hearers(e.ctx, f.conv)
	if err != nil {
		t.Fatal(err)
	}
	e.s.NotifyDeleted(e.ctx, row, append(hf, hp...))
	rc = rec.evs[2].GetRoomConversation()
	if gotP, wantP := sorted(rc.GetPartialAudience()), strs(e.alice, f.carol, f.erin, f.frank, e.bob); len(rc.GetAudience()) != 0 || !slices.Equal(gotP, wantP) || !rc.GetConversation().GetDeleted() {
		t.Fatalf("deleted: audience %v partial %v, want none %v", rc.GetAudience(), gotP, wantP)
	}
}

// recordingPublisher keeps the workspace events it is given.
type recordingPublisher struct {
	events.Nop
	evs []*v1.DispatchEvent
}

func (p *recordingPublisher) Workspace(_ context.Context, _ uuid.UUID, ev *v1.DispatchEvent) {
	p.evs = append(p.evs, ev)
}

// TestArchiveDeleteWithFailingStore (ADR-0181 §6.3): a conversation a person deleted is nobody's
// at once and journaled, even while the store refuses to delete its audio; the retention pass
// finishes it.
func TestArchiveDeleteWithFailingStore(t *testing.T) {
	e := newEnv(t, Config{})
	f := e.archiveFixture()
	auditor := member(e.room, f.auditor, perm.ViewRoom|perm.ViewConversations, false, true)
	c, err := e.d.Q.CrrGetConversation(e.ctx, f.conv)
	if err != nil {
		t.Fatal(err)
	}
	e.store.Fail(errors.New("the store is away"))
	if gone, err := e.s.deleteByPerson(e.ctx, c, f.manager, map[string]any{"conversation_id": c.ID}); err != nil || !gone {
		t.Fatalf("delete: %v %v", gone, err)
	}
	count := func(q string, args ...any) (n int) {
		t.Helper()
		if err := e.d.Pool.QueryRow(e.ctx, q, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if access, remarks := e.readAs(auditor, f.conv); access != 0 || count(`SELECT count(*) FROM crr_conversations WHERE id = $1 AND deleted_by = $2 AND status = 'done'`, f.conv, f.manager) != 1 {
		t.Fatalf("while the store is away: access %v remarks %v, the row must stay marked", access, remarks)
	}
	if _, err := e.d.Q.CrrGetConversation(e.ctx, f.conv); err == nil {
		t.Fatal("a deleted conversation is still found")
	}
	if count(`SELECT count(*) FROM room_recording_policy_log WHERE kind = $1 AND actor_id = $2`, KindConversationDelete, f.manager) != 1 {
		t.Fatal("the deletion is not journaled")
	}
	if gone, err := e.s.deleteByPerson(e.ctx, c, f.manager, nil); err != nil || gone {
		t.Fatalf("a second delete: %v %v", gone, err)
	}
	e.store.Fail(nil)
	if err := e.s.purgeDeleted(e.ctx); err != nil {
		t.Fatal(err)
	}
	if count(`SELECT count(*) FROM crr_conversations WHERE id = $1`, f.conv)+count(`SELECT count(*) FROM crr_phrases WHERE conversation_id = $1`, f.conv) != 0 {
		t.Fatal("the retention pass left the deleted conversation")
	}
}

// TestArchiveQuotaReleasedOnce: two passes over the same phrases (a deleted room's purge and the
// retention pass, in parallel) give their bytes back to the quota once.
func TestArchiveQuotaReleasedOnce(t *testing.T) {
	e := newEnv(t, Config{})
	f := e.archiveFixture()
	e.exec(`UPDATE workspaces SET storage_used_bytes = 1000 WHERE id = $1`, e.ws)
	rows, err := e.d.Q.CrrConversationAudio(e.ctx, []uuid.UUID{f.conv})
	if err != nil || len(rows) != 4 {
		t.Fatalf("audio rows: %d %v", len(rows), err)
	}
	batch := make([]audioRow, len(rows))
	for i, r := range rows {
		batch[i] = audioRow{id: r.ID, conv: r.ConversationID, started: r.StartedAt, key: r.BlobKey}
	}
	for range 2 { // both read the rows before either forgot them
		if err := e.s.deleteAudio(e.ctx, batch); err != nil {
			t.Fatal(err)
		}
	}
	var used int64
	if err := e.d.Pool.QueryRow(e.ctx, `SELECT storage_used_bytes FROM workspaces WHERE id = $1`, e.ws).Scan(&used); err != nil {
		t.Fatal(err)
	}
	if used != 1000-40 {
		t.Fatalf("quota after two passes: %d, want %d", used, 1000-40)
	}
}

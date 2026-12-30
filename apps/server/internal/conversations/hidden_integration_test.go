//go:build integration

package conversations

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/perm"
)

// hiddenWord is a word only the remark being hidden has.
const hiddenWord = "увольнение"

// as calls an archive route as user, without the app's gates before it (bots, agents: app tests).
func (e *env) as(user uuid.UUID, method, path string) *httptest.ResponseRecorder {
	e.t.Helper()
	mux := http.NewServeMux()
	e.s.ArchiveRoutes(mux, func(h http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := auth.WithIdentity(r.Context(), auth.Identity{UserID: user, SessionID: uuid.New()})
			h.ServeHTTP(w, r.WithContext(perm.WithResolver(ctx, e.d.Q)))
		})
	})
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequestWithContext(e.ctx, method, path, http.NoBody))
	return w
}

func (e *env) want(status int, user uuid.UUID, method, path string) *httptest.ResponseRecorder {
	e.t.Helper()
	w := e.as(user, method, path)
	if w.Code != status {
		e.t.Fatalf("%s %s: %d %s, want %d", method, path, w.Code, w.Body, status)
	}
	return w
}

func (e *env) owner() uuid.UUID {
	e.t.Helper()
	var id uuid.UUID
	if err := e.d.Pool.QueryRow(e.ctx, `SELECT owner_id FROM workspaces WHERE id = $1`, e.ws).Scan(&id); err != nil {
		e.t.Fatal(err)
	}
	return id
}

func remarkPath(conv, remark uuid.UUID, what string) string {
	return "/api/conversations/" + conv.String() + "/remarks/" + remark.String() + "/" + what
}

// hiddenFixture is a finished conversation of five remarks (the third has the hidden word) with a
// summary that retells it, cut into one chunk with a point in the index; Alice, the author of all
// but the first, heard everything.
func (e *env) hiddenFixture() (conv uuid.UUID, p []uuid.UUID) {
	e.t.Helper()
	type rm = struct {
		author uuid.UUID
		at     int
		text   string
	}
	type pr = struct {
		user     uuid.UUID
		from, to int
	}
	long := " и ещё несколько слов для объёма этой реплики"
	conv, p = e.seedChunked([]rm{{e.owner(), 0, "начинаем планёрку" + long}, {e.alice, 10, "бюджет согласован" + long},
		{e.alice, 20, "готовим " + hiddenWord + " Петрова"}, {e.alice, 30, "дизайн готов" + long}, {e.alice, 40, "релиз в пятницу" + long}},
		[]pr{{e.alice, 0, -1}})
	e.exec(`UPDATE crr_phrases SET duration_ms = 11000 WHERE conversation_id = $1`, conv)
	e.exec(`UPDATE crr_conversations SET summary = $2, summary_model = 'm', transcript_text = $2 WHERE id = $1`, conv, "Обсудили "+hiddenWord)
	e.s.SetRAGWorkspaces([]uuid.UUID{e.ws})
	e.s.Chunks(e.ctx)
	if n := len(e.chunkIDs(conv)); n != 1 {
		e.t.Fatalf("chunks of the fixture: %d", n)
	}
	e.embedded(conv)
	return conv, p
}

// embedded marks the conversation's chunks as having their points.
func (e *env) embedded(conv uuid.UUID) {
	e.exec(`UPDATE crr_chunks SET embed_status = 'done', embed_attempts = 1 WHERE conversation_id = $1`, conv)
}

// queued reports how many point deletions of the given chunks wait in the outbox.
func (e *env) queued(chunks []uuid.UUID) int {
	return e.count(`SELECT count(*) FROM crr_vector_deletes WHERE chunk_id = ANY($1::uuid[])`, chunks)
}

// ranges are the conversation's chunks as [first remark, last remark], in order.
func (e *env) ranges(conv uuid.UUID) [][2]uuid.UUID {
	e.t.Helper()
	return e.found(Viewer{User: e.alice, Full: []uuid.UUID{e.room}}, conv, "начинаем|бюджет|"+hiddenWord+"|дизайн|релиз")
}

// summaryJob is what the conversation's row says of its summary: queued in whole minutes from now.
func (e *env) summaryJob(conv uuid.UUID) (status string, minutes int, summary *string) {
	e.t.Helper()
	var next *time.Time
	if err := e.d.Pool.QueryRow(e.ctx, `SELECT status, next_at, summary FROM crr_conversations WHERE id = $1`, conv).Scan(&status, &next, &summary); err != nil {
		e.t.Fatal(err)
	}
	if next != nil {
		minutes = int(time.Until(*next).Round(time.Minute) / time.Minute)
	}
	return status, minutes, summary
}

func (e *env) dueNow(conv uuid.UUID) {
	e.exec(`UPDATE crr_conversations SET next_at = now() - interval '1 second' WHERE id = $1`, conv)
}

// captureLogs collects everything the process logs, debug included, until the test ends.
func captureLogs(t *testing.T) *bytes.Buffer {
	t.Helper()
	var b bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&lockedWriter{w: &b}, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(old) })
	return &b
}

// TestHiddenRemarkRebuild (ADR-0200 §7): hiding a remark of a finished conversation rebuilds in the
// same commit what was made of its text — no chunk has the remark (their points wait in
// crr_vector_deletes), the transcript is without it, the summary is gone and queued again, one for
// the changes of ten minutes —, and bringing it back does the same the other way round. The journal
// has the three kinds without the text; the logs of all of it have no text.
func TestHiddenRemarkRebuild(t *testing.T) {
	logs := captureLogs(t)
	e := newEnv(t, Config{})
	var sent []string
	fail := errors.New("the model is away")
	var answer error
	e.s.Summarize = func(_ context.Context, _ uuid.UUID, _, transcript string) (string, string, error) {
		sent = append(sent, transcript)
		return "Новое саммари", "m2", answer
	}
	conv, p := e.hiddenFixture()
	before := e.chunkIDs(conv)
	owner := e.owner()

	e.want(204, e.alice, "POST", remarkPath(conv, p[2], "hide"))
	// At once, before any pass of the pipeline.
	if n := len(e.chunkIDs(conv)); n != 0 || e.queued(before) != 1 {
		t.Fatalf("after hiding: %d chunks, %d points to delete", n, e.queued(before))
	}
	c := e.conversation(conv)
	if strings.Contains(*c.TranscriptText, hiddenWord) || !strings.Contains(*c.TranscriptText, "дизайн готов") {
		t.Fatalf("transcript_text: %q", *c.TranscriptText)
	}
	if st, in, sum := e.summaryJob(conv); st != "summarizing" || in != 10 || sum != nil {
		t.Fatalf("summary: %s in %d min, %v", st, in, sum)
	}
	// Cut again: the chunks end before the remark and start after it.
	e.s.Chunks(e.ctx)
	if got := e.ranges(conv); !slices.Equal(got, [][2]uuid.UUID{{p[0], p[1]}, {p[3], p[4]}}) {
		t.Fatalf("chunks after hiding: %v of %v", got, p)
	}
	if n := e.count(`SELECT count(*) FROM crr_chunks WHERE conversation_id = $1 AND tsv @@ to_tsquery('russian', $2)`, conv, hiddenWord); n != 0 {
		t.Fatalf("%d chunks have the hidden word", n)
	}
	// Not due yet; a second change inside the ten minutes waits for the same job.
	e.s.Transcripts(e.ctx)
	if len(sent) != 0 {
		t.Fatal("the summary did not wait")
	}
	e.exec(`UPDATE crr_conversations SET next_at = now() + interval '4 minutes' WHERE id = $1`, conv)
	e.want(204, e.alice, "POST", remarkPath(conv, p[1], "hide"))
	if _, in, _ := e.summaryJob(conv); in != 4 {
		t.Fatalf("the second change moved the summary to %d min", in)
	}
	e.want(204, e.alice, "DELETE", remarkPath(conv, p[1], "hide"))
	e.dueNow(conv)
	e.s.Transcripts(e.ctx)
	if len(sent) != 1 || strings.Contains(sent[0], hiddenWord) || !strings.Contains(sent[0], "бюджет") {
		t.Fatalf("sent to the model: %q", sent)
	}
	if st, _, sum := e.summaryJob(conv); st != "done" || sum == nil || *sum != "Новое саммари" {
		t.Fatalf("summarized: %s %v", st, sum)
	}

	// Again: nothing to do, nothing journaled, the summary stays.
	entries := func(kind string) int {
		return e.count(`SELECT count(*) FROM room_recording_policy_log WHERE workspace_id = $1 AND kind = $2`, e.ws, kind)
	}
	n := entries(KindRemarkHide)
	e.want(204, e.alice, "POST", remarkPath(conv, p[2], "hide"))
	if st, _, sum := e.summaryJob(conv); st != "done" || sum == nil || entries(KindRemarkHide) != n {
		t.Fatalf("hiding a hidden remark: %s %v, %d entries (were %d)", st, sum, entries(KindRemarkHide), n)
	}

	// The owner opens the text; every time is journaled.
	for range 2 {
		w := e.want(200, owner, "GET", remarkPath(conv, p[2], "hidden"))
		var r v1.GetHiddenRemarkResponse
		if err := protojson.Unmarshal(w.Body.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		rm := r.GetRemark()
		if w.Header().Get("Cache-Control") != "no-store" || rm.GetText() != "готовим "+hiddenWord+" Петрова" || !rm.GetHidden() || rm.GetHasAudio() ||
			rm.GetHiddenBy() != e.alice.String() || rm.GetHiddenByName() != "Алиса К." || rm.GetHiddenAt() == nil {
			t.Fatalf("revealed: %v %v", w.Header(), rm)
		}
	}
	if entries(KindRemarkReveal) != 2 {
		t.Fatalf("reveals journaled: %d", entries(KindRemarkReveal))
	}

	// Brought back: the same the other way round.
	e.s.Chunks(e.ctx)
	split := e.chunkIDs(conv)
	e.embedded(conv)
	e.want(204, owner, "DELETE", remarkPath(conv, p[2], "hide"))
	c = e.conversation(conv)
	if st, in, sum := e.summaryJob(conv); st != "summarizing" || in != 10 || sum != nil || !strings.Contains(*c.TranscriptText, hiddenWord) {
		t.Fatalf("brought back: %s in %d min, %v, %q", st, in, sum, *c.TranscriptText)
	}
	e.s.Chunks(e.ctx)
	if got := e.ranges(conv); !slices.Equal(got, [][2]uuid.UUID{{p[0], p[4]}}) || len(split) != 2 || e.queued(split) != 2 {
		t.Fatalf("chunks after bringing back: %v, %d of %d points to delete", got, e.queued(split), len(split))
	}
	e.dueNow(conv)
	answer = fail // the failure is logged: without what was sent
	e.exec(`UPDATE crr_conversations SET attempts = 100 WHERE id = $1`, conv)
	e.s.Transcripts(e.ctx)
	if len(sent) != 2 || !strings.Contains(sent[1], hiddenWord) {
		t.Fatalf("sent to the model after bringing back: %q", sent)
	}
	if st, _, _ := e.summaryJob(conv); st != "failed" {
		t.Fatalf("a summary that failed for good: %s", st)
	}
	e.want(404, owner, "GET", remarkPath(conv, p[2], "hidden")) // not hidden any more

	// The journal: ids and nothing else.
	rows, err := e.d.Pool.Query(e.ctx, `SELECT kind, actor_id, before, after FROM room_recording_policy_log WHERE workspace_id = $1 AND room_id = $2`, e.ws, e.room)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	kinds := map[string]int{}
	for rows.Next() {
		var kind string
		var actor uuid.UUID
		var was, now []byte
		if err := rows.Scan(&kind, &actor, &was, &now); err != nil {
			t.Fatal(err)
		}
		kinds[kind]++
		var got map[string]string
		if err := json.Unmarshal(now, &got); err != nil || len(got) != 2 || got["conversation_id"] != conv.String() || got["remark_id"] == "" || was != nil {
			t.Fatalf("journal %s: before %s after %s (%v)", kind, was, now, err)
		}
	}
	if kinds[KindRemarkHide] != 2 || kinds[KindRemarkUnhide] != 2 || kinds[KindRemarkReveal] != 2 || len(kinds) != 3 {
		t.Fatalf("journal: %v", kinds)
	}
	out := logs.String()
	if !strings.Contains(out, "summary failed for good") {
		t.Fatalf("the logs were not captured: %s", out)
	}
	for _, word := range []string{hiddenWord, "Петрова", "дизайн", "Обсудили"} {
		if strings.Contains(out, word) {
			t.Fatalf("the logs have the text of a remark (%s): %s", word, out)
		}
	}
}

// TestHiddenRemarkShortConversation: what is left of a conversation after hiding may be too short
// for a summary — then it is done without one, and gets it back with the remark. Without anything
// that writes summaries nothing waits.
func TestHiddenRemarkShortConversation(t *testing.T) {
	e := newEnv(t, Config{})
	conv, p := e.hiddenFixture()
	e.want(204, e.alice, "POST", remarkPath(conv, p[2], "hide")) // Summarize is nil
	if st, _, sum := e.summaryJob(conv); st != "done" || sum != nil {
		t.Fatalf("nothing writes summaries: %s %v", st, sum)
	}
	e.s.Summarize = func(context.Context, uuid.UUID, string, string) (string, string, error) { return "x", "m", nil }
	for _, r := range p[3:] {
		e.want(204, e.alice, "POST", remarkPath(conv, r, "hide"))
	}
	if st, _, sum := e.summaryJob(conv); st != "done" || sum != nil { // 22 s of speech left
		t.Fatalf("too little left: %s %v", st, sum)
	}
	for _, r := range p[2:] {
		e.want(204, e.alice, "DELETE", remarkPath(conv, r, "hide"))
	}
	if st, in, _ := e.summaryJob(conv); st != "summarizing" || in != 10 {
		t.Fatalf("all back: %s in %d min", st, in)
	}
}

// TestHiddenRemarkRaces: a remark hidden while the pipeline works on the conversation does not come
// back through it — a summary written from the older transcript is dropped, a conversation in
// recognition is assembled without the remark, and its older transcript and summary go at once.
func TestHiddenRemarkRaces(t *testing.T) {
	e := newEnv(t, Config{})
	conv, p := e.hiddenFixture()
	calls := 0
	e.s.Summarize = func(_ context.Context, _ uuid.UUID, _, transcript string) (string, string, error) {
		calls++
		if calls == 1 { // the model is reading the remark when it is hidden
			e.want(204, e.alice, "POST", remarkPath(conv, p[2], "hide"))
		}
		return "Саммари: " + transcript, "m", nil
	}
	e.exec(`UPDATE crr_phrases SET hidden_at = NULL WHERE conversation_id = $1`, conv)
	e.exec(`UPDATE crr_conversations SET status = 'summarizing', attempts = 0, next_at = now() - interval '1 second' WHERE id = $1`, conv)
	e.s.Transcripts(e.ctx)
	if st, in, sum := e.summaryJob(conv); calls != 1 || st != "summarizing" || in != 10 || sum != nil {
		t.Fatalf("a summary of the older text: %d calls, %s in %d min, %v", calls, st, in, sum)
	}
	e.dueNow(conv)
	e.s.Transcripts(e.ctx)
	if st, _, sum := e.summaryJob(conv); st != "done" || sum == nil || strings.Contains(*sum, hiddenWord) {
		t.Fatalf("the new summary: %s %v", st, sum)
	}

	// A late phrase put the conversation back into recognition, with its older texts still there.
	e.want(204, e.alice, "DELETE", remarkPath(conv, p[2], "hide"))
	e.exec(`UPDATE crr_conversations SET status = 'transcribing', next_at = NULL, summary = $2 WHERE id = $1`, conv, "Обсудили "+hiddenWord)
	e.want(204, e.alice, "POST", remarkPath(conv, p[2], "hide"))
	c := e.conversation(conv)
	if st, _, sum := e.summaryJob(conv); st != "transcribing" || sum != nil || strings.Contains(*c.TranscriptText, hiddenWord) {
		t.Fatalf("in recognition: %s %v %q", st, sum, *c.TranscriptText)
	}
	e.s.Transcripts(e.ctx)
	c = e.conversation(conv)
	if c.Status == "transcribing" || strings.Contains(*c.TranscriptText, hiddenWord) || c.SpeechMs != 55000 {
		t.Fatalf("assembled: %s %q, %d ms (a hidden remark is still speech)", c.Status, *c.TranscriptText, c.SpeechMs)
	}

	// A chunk being embedded reads its remarks under the same predicate: the hash does not match.
	e.exec(`DELETE FROM crr_chunks WHERE conversation_id = $1`, conv)
	var id uuid.UUID
	if err := e.d.Pool.QueryRow(e.ctx, `INSERT INTO crr_chunks (conversation_id, workspace_id, room_id, first_phrase_id, last_phrase_id, started_at, last_started_at, ended_at, remarks, chars, text_hash, tsv)
		SELECT $1, $2, $3, f.id, l.id, f.started_at, l.started_at, l.started_at, 3, 10, '\x00', to_tsvector('russian', $6)
		FROM crr_phrases f, crr_phrases l WHERE f.id = $4 AND l.id = $5 RETURNING id`, conv, e.ws, e.room, p[1], p[3], hiddenWord).Scan(&id); err != nil {
		t.Fatal(err)
	}
	texts, _, err := e.s.chunkTexts(e.ctx, []uuid.UUID{id})
	if err != nil || strings.Contains(texts[id], hiddenWord) || !strings.Contains(texts[id], "дизайн") {
		t.Fatalf("text to embed: %q %v", texts[id], err)
	}
	// And such a chunk (a wrong cut, an older pod's) is found by nobody, the bit's holder included.
	for name, v := range map[string]Viewer{"full": {User: e.alice, Full: []uuid.UUID{e.room}}, "heard": {User: e.alice, Heard: []uuid.UUID{e.room}}} {
		if got := e.found(v, conv, hiddenWord); len(got) != 0 {
			t.Fatalf("%s: finds a chunk over a hidden remark: %v", name, got)
		}
	}
}

// TestHiddenRemarkWho (ADR-0200 §7): who hides, brings back and opens a remark in a public room, and
// what the readers of the conversation get of a hidden one.
func TestHiddenRemarkWho(t *testing.T) {
	e := newEnv(t, Config{})
	f := e.archiveFixture() // p1 alice, p2 p3 carol, p4 alice
	owner := e.owner()
	role := func(u uuid.UUID, pos int, bits perm.Bits) {
		id := uuid.New()
		e.exec(`INSERT INTO workspace_roles (id, workspace_id, name, position, permissions) VALUES ($1, $2, $3, $4, $5)`, id, e.ws, "r"+id.String()[:8], pos, int64(bits)) //nolint:gosec // the defined bits
		e.exec(`INSERT INTO member_roles (workspace_id, user_id, role_id) VALUES ($1, $2, $3)`, e.ws, u, id)
	}
	role(f.manager, 501, perm.ManageRecordings)
	role(f.auditor, 502, perm.ViewConversations)
	other := uuid.New() // a member of nothing here
	e.exec(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'X')`, other, other.String()+"@crr.test")

	hide, hidden := func(i int) string { return remarkPath(f.conv, f.p[i], "hide") }, func(i int) string { return remarkPath(f.conv, f.p[i], "hidden") }
	reset := func(on bool) {
		if on {
			e.exec(`UPDATE crr_phrases SET hidden_at = now(), hidden_by = $2 WHERE conversation_id = $1`, f.conv, f.manager)
		} else {
			e.exec(`UPDATE crr_phrases SET hidden_at = NULL, hidden_by = NULL WHERE conversation_id = $1`, f.conv)
		}
	}
	for _, c := range []struct {
		name                 string
		u                    uuid.UUID
		i                    int
		hide, unhide, reveal int
	}{
		{"the author, their own", f.carol, 1, 204, 204, 404},
		{"a participant, another's they did not hear", f.carol, 0, 404, 404, 404},
		{"a participant who heard all, another's", f.alice, 1, 403, 403, 404},
		{"MANAGE_RECORDINGS, any", f.manager, 1, 204, 204, 404},
		{"the workspace owner", owner, 1, 204, 204, 200},
		{"VIEW_CONVERSATIONS", f.auditor, 1, 403, 403, 404},
		{"in the voice, heard nothing", f.dave, 1, 404, 404, 404},
		{"a guest who was there", f.bob, 0, 404, 404, 404},
		{"not of the workspace", other, 1, 404, 404, 404},
	} {
		reset(false)
		if w := e.as(c.u, "POST", hide(c.i)); w.Code != c.hide {
			t.Errorf("%s: hide %d %s, want %d", c.name, w.Code, w.Body, c.hide)
		}
		if n := e.count(`SELECT count(*) FROM crr_phrases WHERE conversation_id = $1 AND hidden_at IS NOT NULL AND hidden_by = $2`, f.conv, c.u); (n == 1) != (c.hide == 204) {
			t.Errorf("%s: %d remarks hidden by them", c.name, n)
		}
		reset(true)
		if w := e.as(c.u, "GET", hidden(c.i)); w.Code != c.reveal || (c.reveal != 200 && strings.Contains(w.Body.String(), "дизайн")) {
			t.Errorf("%s: open %d %s, want %d", c.name, w.Code, w.Body, c.reveal)
		}
		if w := e.as(c.u, "DELETE", hide(c.i)); w.Code != c.unhide {
			t.Errorf("%s: bring back %d %s, want %d", c.name, w.Code, w.Body, c.unhide)
		}
	}
	reset(false)
	e.want(404, owner, "GET", hidden(1)) // not hidden
	e.want(404, owner, "POST", remarkPath(f.conv, uuid.New(), "hide"))
	e.want(404, owner, "POST", remarkPath(uuid.New(), f.p[1], "hide"))

	// The audio: with the remark hidden nobody's, the owner's neither.
	e.exec(`UPDATE workspace_members SET nickname = 'Менеджер' WHERE user_id = $1`, f.manager)
	e.want(204, f.manager, "POST", hide(1))
	for _, u := range []uuid.UUID{f.carol, f.alice, f.auditor, f.manager, owner} {
		e.want(404, u, "GET", remarkPath(f.conv, f.p[1], "audio"))
	}
	// The placeholder: its place, author and times, who hid it; counted; no text, no audio.
	for _, u := range []uuid.UUID{f.carol, f.alice, f.auditor, owner} {
		w := e.want(200, u, "GET", "/api/conversations/"+f.conv.String())
		var g v1.GetConversationResponse
		if err := protojson.Unmarshal(w.Body.Bytes(), &g); err != nil {
			t.Fatal(err)
		}
		i := slices.IndexFunc(g.GetRemarks(), func(r *v1.ConversationRemark) bool { return r.GetId() == f.p[1].String() })
		if i < 0 || strings.Contains(w.Body.String(), "готов дизайн") || int(g.GetConversation().GetRemarkCount()) != len(g.GetRemarks()) || g.GetConversation().GetSummary() != "" {
			t.Fatalf("read: %s", w.Body)
		}
		r := g.GetRemarks()[i]
		if !r.GetHidden() || r.GetText() != "" || r.GetHasAudio() || r.GetUserId() != f.carol.String() || r.GetDurationMs() != 5000 || r.GetStartedAt() == nil ||
			r.GetHiddenBy() != f.manager.String() || r.GetHiddenByName() != "Менеджер" || r.GetHiddenAt() == nil || r.GetStatus() != v1.RemarkStatus_REMARK_STATUS_DONE {
			t.Fatalf("placeholder: %v", r)
		}
		for j, x := range g.GetRemarks() {
			if j != i && (x.GetHidden() || x.GetText() == "" || !x.GetHasAudio() || x.GetHiddenByName() != "") {
				t.Fatalf("another remark: %v", x)
			}
		}
	}
	// Who hid it is gone: still hidden, by a deleted account.
	e.exec(`UPDATE crr_phrases SET hidden_by = NULL WHERE id = $1`, f.p[1])
	var g v1.GetConversationResponse
	if err := protojson.Unmarshal(e.want(200, f.carol, "GET", "/api/conversations/"+f.conv.String()).Body.Bytes(), &g); err != nil {
		t.Fatal(err)
	}
	if r := g.GetRemarks()[0]; !r.GetHidden() || r.GetText() != "" || r.GetHiddenBy() != "" || r.GetHiddenByName() != deletedLabel {
		t.Fatalf("the account that hid it is gone: %v", r)
	}
}

// TestHiddenRemarkEvent (ADR-0200 §7): ROOM_CONVERSATION {remarks_changed} names no remark and has no
// text, and goes to the people a deletion goes to; nothing when nothing changed.
func TestHiddenRemarkEvent(t *testing.T) {
	e := newEnv(t, Config{})
	f := e.archiveFixture()
	rec := &recordingPublisher{}
	e.s.Events = rec
	path := remarkPath(f.conv, f.p[1], "hide")
	e.want(204, f.carol, "POST", path)
	e.want(204, f.carol, "POST", path)
	e.want(204, f.carol, "DELETE", path)
	e.want(204, f.carol, "DELETE", path)
	if len(rec.evs) != 2 {
		t.Fatalf("events: %d, want one a change", len(rec.evs))
	}
	row, err := e.d.Q.CrrGetConversation(e.ctx, f.conv)
	if err != nil {
		t.Fatal(err)
	}
	hf, hp, err := e.s.hearers(e.ctx, f.conv)
	if err != nil {
		t.Fatal(err)
	}
	e.s.NotifyDeleted(e.ctx, row, append(hf, hp...))
	people := func(ev *v1.RoomConversation) []string {
		out := slices.Concat(ev.GetAudience(), ev.GetPartialAudience())
		slices.Sort(out)
		return out
	}
	deleted := rec.evs[2].GetRoomConversation()
	for _, x := range rec.evs[:2] {
		ev := x.GetRoomConversation()
		b, err := protojson.Marshal(ev)
		if err != nil {
			t.Fatal(err)
		}
		if !ev.GetRemarksChanged() || ev.GetConversation().GetId() != f.conv.String() || ev.GetConversation().GetDeleted() || strings.Contains(string(b), f.p[1].String()) ||
			strings.Contains(string(b), "дизайн") || ev.GetConversation().GetSummary() != "" {
			t.Fatalf("event: %s", b)
		}
		if got, want := people(ev), people(deleted); !slices.Equal(got, want) || len(got) == 0 {
			t.Fatalf("audience %v, want a deletion's %v", got, want)
		}
	}
	if deleted.GetRemarksChanged() {
		t.Fatal("a deletion says remarks_changed")
	}
}

// lockedWriter: the pipeline's goroutines and the test log through one buffer.
type lockedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lockedWriter) Write(b []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(b)
}

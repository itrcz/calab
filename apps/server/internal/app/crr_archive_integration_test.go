//go:build integration

package app_test

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/conversations"
	"github.com/calaba/calaba/server/internal/perm"
)

// crrSeed writes one conversation of a room directly (the pipeline is tested in its package):
// remarks [author, minute, text] and presence [user, from, to] (to < 0: still there), minutes
// from an hour ago. Returns the conversation and the remarks' ids.
func crrSeed(t *testing.T, ws, room string, remarks []crrRemark, presence []crrPresence) (uuid.UUID, []uuid.UUID) {
	t.Helper()
	return crrSeedID(t, uuid.New(), ws, room, remarks, presence)
}

// crrSeedID is crrSeed with the conversation's id given.
func crrSeedID(t *testing.T, conv uuid.UUID, ws, room string, remarks []crrRemark, presence []crrPresence) (uuid.UUID, []uuid.UUID) {
	t.Helper()
	ctx := context.Background()
	t0 := time.Now().Add(-time.Hour).Truncate(time.Minute)
	at := func(m float64) time.Time { return t0.Add(time.Duration(m * float64(time.Minute))) }
	var people []uuid.UUID
	for _, p := range presence {
		people = append(people, uuid.MustParse(p.user))
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := testDB.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%v\n%s", err, sql)
		}
	}
	exec(`INSERT INTO crr_conversations (id, workspace_id, room_id, started_at, ended_at, last_speech_at, speech_ms, participant_ids, status, summary, transcript_text)
		VALUES ($1, $2, $3, $4, $5, $5, 10000, $6, 'done', 'Итог: релиз в пятницу', 'x')`, conv, ws, room, at(remarks[0].at), at(remarks[len(remarks)-1].at+0.1), people)
	ids := make([]uuid.UUID, len(remarks))
	for i, r := range remarks {
		ids[i] = uuid.Must(uuid.NewV7())
		key := conversations.PhraseKey(uuid.MustParse(ws), conv, ids[i], at(r.at))
		body := []byte("OggS-" + r.text)
		if err := testStore.Put(ctx, key, bytes.NewReader(body), int64(len(body)), "audio/ogg"); err != nil {
			t.Fatal(err)
		}
		exec(`INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind, track_sid, started_at, duration_ms, blob_key, bytes, asr_status, text)
			VALUES ($1, $2, $3, $4, $5, 'user', 'TR', $6, 5000, $7, $8, 'done', $9)`, ids[i], conv, ws, room, r.author, at(r.at), key, len(body), r.text)
	}
	for _, p := range presence {
		var left *time.Time
		if p.to >= 0 {
			l := at(p.to)
			left = &l
		}
		exec(`INSERT INTO crr_presence (conversation_id, user_id, joined_at, left_at) VALUES ($1, $2, $3, $4)`, conv, p.user, at(p.from), left)
	}
	return conv, ids
}

type crrRemark struct {
	author string
	at     float64
	text   string
}

type crrPresence struct {
	user     string
	from, to float64
}

func crrList(t *testing.T, u *user, room string, query string) *v1.ListConversationsResponse {
	t.Helper()
	var r v1.ListConversationsResponse
	u.must(200, "GET", "/api/rooms/"+room+"/conversations"+query, nil, &r)
	return &r
}

func crrSearch(t *testing.T, u *user, ws string, params url.Values) *v1.SearchSection {
	t.Helper()
	params.Set("scope", ws)
	params.Set("type", "conversations")
	var r v1.SearchResponse
	u.must(200, "GET", "/api/search?"+params.Encode(), nil, &r)
	return r.GetSections()[0]
}

func crrAudio(t *testing.T, u *user, conv, remark uuid.UUID) (int, string) {
	t.Helper()
	req, _ := http.NewRequestWithContext(context.Background(), "GET", srv.URL+"/api/conversations/"+conv.String()+"/remarks/"+remark.String()+"/audio", http.NoBody)
	req.Header.Set("Authorization", "Bearer "+u.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if cc := resp.Header.Get("Cache-Control"); resp.StatusCode == 200 && cc != "private, no-store" {
		t.Fatalf("remark audio Cache-Control: %q", cc) // never played from a cache after deletion or lost access
	}
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

// TestConversationArchive (ADR-0181 stage 3c): the room's conversations, one conversation, a
// remark's audio, search and deletion through the one visibility rule — the owner of a public
// room, a participant who heard everything, a partial one, an auditor role, a member who was not
// there, MANAGE_RECORDINGS alone, a guest and a bot; ROOM_CONVERSATION; crr_available in READY.
func TestConversationArchive(t *testing.T) {
	crrOn(t)
	o, bob, ws, room := setupTeam(t)
	wid, rid := ws.GetId(), room.GetId()
	code := invite(t, o, wid)
	carol, dave, mgr, aud, gus := register(t, code), register(t, code), register(t, code), register(t, code), register(t, code)
	guest := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+gus.id, &v1.UpdateMemberRequest{Role: &guest}, nil)
	if st, _ := setMemberRoles(o, wid, mgr.id, newRole(t, o, wid, "Записи", perm.ManageRecordings).GetId()); st != 200 {
		t.Fatalf("manager role: %d", st)
	}
	if st, _ := setMemberRoles(o, wid, aud.id, newRole(t, o, wid, "Аудитор записей", perm.ViewConversations).GetId()); st != 200 {
		t.Fatalf("auditor role: %d", st)
	}
	// Bob is there all along; Карина comes in for her remark only; the guest hears it all.
	conv, p := crrSeed(t, wid, rid,
		[]crrRemark{{bob.id, 1, "начинаем планёрку"}, {carol.id, 30, "дизайн готов к релизу"}, {bob.id, 50, "релиз в пятницу"}},
		[]crrPresence{{bob.id, 0, -1}, {carol.id, 29, 31}, {gus.id, 0, -1}})

	// Lists: what each reader sees of the room.
	for _, c := range []struct {
		name    string
		u       *user
		access  v1.ConversationAccess
		remarks uint32
		summary string
		people  []string
	}{
		{"owner (public room)", o, v1.ConversationAccess_CONVERSATION_ACCESS_FULL, 3, "Итог: релиз в пятницу", []string{bob.id, carol.id, gus.id}},
		{"bob heard everything", bob, v1.ConversationAccess_CONVERSATION_ACCESS_FULL, 3, "Итог: релиз в пятницу", []string{bob.id, carol.id, gus.id}},
		{"carol heard her remark", carol, v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL, 1, "", []string{carol.id}},
		{"the auditor role", aud, v1.ConversationAccess_CONVERSATION_ACCESS_FULL, 3, "Итог: релиз в пятницу", []string{bob.id, carol.id, gus.id}},
		{"MANAGE_RECORDINGS alone", mgr, v1.ConversationAccess_CONVERSATION_ACCESS_TIMES, 0, "", nil},
	} {
		r := crrList(t, c.u, rid, "")
		if len(r.GetConversations()) != 1 {
			t.Fatalf("%s: %d conversations", c.name, len(r.GetConversations()))
		}
		got := r.GetConversations()[0]
		people := slices.Clone(got.GetParticipantIds())
		slices.Sort(people)
		want := slices.Clone(c.people)
		slices.Sort(want)
		// A partial participant gets no status: whether it goes on is beyond what they heard (§6.4).
		status := v1.ConversationStatus_CONVERSATION_STATUS_DONE
		if c.access == v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL {
			status = v1.ConversationStatus_CONVERSATION_STATUS_UNSPECIFIED
		}
		if got.GetId() != conv.String() || got.GetAccess() != c.access || got.GetRemarkCount() != c.remarks || got.GetSummary() != c.summary ||
			!slices.Equal(people, want) || got.GetStatus() != status || got.GetEndedAt() == nil {
			t.Fatalf("%s: %v", c.name, got)
		}
	}
	// Carol learns only the bounds of what she heard (ADR-0181 §6.4): her remark (5 s at minute
	// 30), not the whole conversation (minutes 1…50, 10 s of speech).
	whole := crrList(t, bob, rid, "").GetConversations()[0]
	part := crrList(t, carol, rid, "").GetConversations()[0]
	heardAt := whole.GetStartedAt().AsTime().Add(29 * time.Minute)
	if !part.GetStartedAt().AsTime().Equal(heardAt) || !part.GetEndedAt().AsTime().Equal(heardAt.Add(5*time.Second)) || part.GetSpeechMs() != 5000 ||
		whole.GetSpeechMs() != 10000 {
		t.Fatalf("a partial participant's bounds: %v (the whole: %v)", part, whole)
	}
	if r := crrList(t, carol, rid, "?to="+url.QueryEscape(heardAt.Format(time.RFC3339))); len(r.GetConversations()) != 0 {
		t.Fatalf("the date filter places carol's conversation by its whole start: %v", r)
	}
	if r := crrList(t, dave, rid, ""); len(r.GetConversations()) != 0 {
		t.Fatalf("a member who was not there: %v", r)
	}
	gus.must(404, "GET", "/api/rooms/"+rid+"/conversations", nil, nil) // a guest without VIEW_ROOM
	b := createBot(t, o, wid, "Archivist")
	if st, e := b.apiErrBody("GET", "/api/rooms/"+rid+"/conversations", nil); st != 403 || e.GetReason() != "BOT_NOT_ALLOWED" {
		t.Fatalf("bot: %d %v", st, e)
	}

	// One conversation: the remarks each may read.
	var g v1.GetConversationResponse
	carol.must(200, "GET", "/api/conversations/"+conv.String(), nil, &g)
	if len(g.GetRemarks()) != 1 || g.GetRemarks()[0].GetId() != p[1].String() || g.GetRemarks()[0].GetText() != "дизайн готов к релизу" ||
		g.GetRemarks()[0].GetUserId() != carol.id || !g.GetRemarks()[0].GetHasAudio() || g.GetConversation().GetSummary() != "" {
		t.Fatalf("carol: %v", &g)
	}
	bob.must(200, "GET", "/api/conversations/"+conv.String(), nil, &g)
	if len(g.GetRemarks()) != 3 || g.GetRemarks()[0].GetName() == "" || g.GetRemarks()[2].GetStatus() != v1.RemarkStatus_REMARK_STATUS_DONE {
		t.Fatalf("bob: %v", &g)
	}
	mgr.must(200, "GET", "/api/conversations/"+conv.String(), nil, &g)
	if len(g.GetRemarks()) != 0 || g.GetConversation().GetAccess() != v1.ConversationAccess_CONVERSATION_ACCESS_TIMES {
		t.Fatalf("manager: %v", &g)
	}
	dave.must(404, "GET", "/api/conversations/"+conv.String(), nil, nil)
	gus.must(404, "GET", "/api/conversations/"+conv.String(), nil, nil)
	dave.must(404, "GET", "/api/conversations/"+uuid.NewString(), nil, nil)

	// Audio: only of a readable remark.
	if st, body := crrAudio(t, carol, conv, p[1]); st != 200 || body != "OggS-дизайн готов к релизу" {
		t.Fatalf("carol's remark audio: %d %q", st, body)
	}
	if st, _ := crrAudio(t, carol, conv, p[0]); st != 404 {
		t.Fatalf("an unheard remark's audio: %d", st)
	}
	if st, _ := crrAudio(t, mgr, conv, p[0]); st != 404 {
		t.Fatalf("the manager's audio: %d", st)
	}

	// Search: the remarks each may read; without q, the conversations by the filters.
	if s := crrSearch(t, carol, wid, url.Values{"q": {"релиз"}}); len(s.GetItems()) != 1 || s.GetItems()[0].GetConversation().GetRemarkId() != p[1].String() ||
		s.GetItems()[0].GetConversation().GetSpeechMs() != 5000 {
		t.Fatalf("carol searches: %v", s)
	}
	if s := crrSearch(t, bob, wid, url.Values{"q": {"релиз"}}); len(s.GetItems()) != 2 || s.GetTotalEstimate() != 2 {
		t.Fatalf("bob searches: %v", s)
	}
	if s := crrSearch(t, carol, wid, url.Values{"q": {"планёрку"}}); len(s.GetItems()) != 0 {
		t.Fatalf("carol finds an unheard remark: %v", s)
	}
	if s := crrSearch(t, mgr, wid, url.Values{"q": {"релиз"}}); len(s.GetItems()) != 0 {
		t.Fatalf("the manager finds text: %v", s)
	}
	if s := crrSearch(t, bob, wid, url.Values{"q": {"релиз"}, "people": {carol.id}}); len(s.GetItems()) != 2 {
		t.Fatalf("bob by a person of the conversation: %v", s)
	}
	if s := crrSearch(t, bob, wid, url.Values{"q": {"релиз"}, "from": {time.Now().Format(time.RFC3339)}}); len(s.GetItems()) != 0 {
		t.Fatalf("bob after now: %v", s)
	}
	if s := crrSearch(t, bob, wid, url.Values{"room": {rid}}); len(s.GetItems()) != 1 || s.GetItems()[0].GetSnippet() != "Итог: релиз в пятницу" {
		t.Fatalf("bob lists by the room: %v", s)
	}
	if s := crrSearch(t, carol, wid, url.Values{"room": {rid}}); len(s.GetItems()) != 1 || s.GetItems()[0].GetSnippet() != "" ||
		!s.GetItems()[0].GetAt().AsTime().Equal(heardAt) || s.GetItems()[0].GetConversation().GetSpeechMs() != 5000 {
		t.Fatalf("carol lists by the room: %v", s)
	}
	if s := crrSearch(t, dave, wid, url.Values{"room": {rid}}); len(s.GetItems()) != 0 {
		t.Fatalf("dave lists by the room: %v", s)
	}
	bob.must(422, "GET", "/api/search?scope="+wid+"&type=messages&room="+rid, nil, nil) // no q outside conversations

	// crr_available: the deployment and the plan; never for guests.
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	gw := dialGW(t)
	ready := gw.identify(bob.token)
	cgw := dialGW(t)
	cgw.identify(carol.token)
	for _, s := range ready.GetWorkspaces() {
		if s.GetWorkspace().GetId() == wid && !s.GetCrrAvailable() {
			t.Fatal("crr_available for a member on Business")
		}
	}

	// Deletion: MANAGE_RECORDINGS; the audio first, then the conversation; both journaled and
	// announced (ROOM_CONVERSATION: to bob, who was there, with the times only).
	carol.must(403, "DELETE", "/api/conversations/"+conv.String(), nil, nil)
	aud.must(403, "DELETE", "/api/conversations/"+conv.String(), nil, nil)
	mgr.must(204, "DELETE", "/api/conversations/"+conv.String()+"?audio_only=1", nil, nil)
	ev := gw.wait("ROOM_CONVERSATION audio deleted", func(e *v1.DispatchEvent) bool {
		return e.GetRoomConversation().GetConversation().GetAudioDeleted()
	}).GetRoomConversation()
	if ev.GetConversation().GetSummary() != "" || len(ev.GetAudience()) != 0 || len(ev.GetConversation().GetParticipantIds()) != 0 ||
		ev.GetConversation().GetStartedAt() != nil || ev.GetConversation().GetSpeechMs() != 0 { // bob gets it as one of its people: no times either
		t.Fatalf("a participant's event carries more than the status: %v", ev)
	}
	if ev.GetConversation().GetStatus() != v1.ConversationStatus_CONVERSATION_STATUS_DONE {
		t.Fatalf("bob heard every remark: the status, %v", ev)
	}
	// Carol heard a part: a person's deletion reaches her, without the status (ADR-0181 §6.4).
	cev := cgw.wait("ROOM_CONVERSATION audio deleted (carol)", func(e *v1.DispatchEvent) bool {
		return e.GetRoomConversation().GetConversation().GetAudioDeleted()
	}).GetRoomConversation().GetConversation()
	if cev.GetId() != conv.String() || cev.GetStatus() != v1.ConversationStatus_CONVERSATION_STATUS_UNSPECIFIED || cev.GetStartedAt() != nil || cev.GetEndedAt() != nil {
		t.Fatalf("a partial participant's event: %v", cev)
	}
	if st, _ := crrAudio(t, bob, conv, p[0]); st != 404 {
		t.Fatalf("audio after its deletion: %d", st)
	}
	bob.must(200, "GET", "/api/conversations/"+conv.String(), nil, &g)
	if !g.GetConversation().GetAudioDeleted() || len(g.GetRemarks()) != 3 || g.GetRemarks()[0].GetHasAudio() {
		t.Fatalf("after the audio: %v", &g)
	}
	mgr.must(204, "DELETE", "/api/conversations/"+conv.String(), nil, nil)
	gw.wait("ROOM_CONVERSATION deleted", func(e *v1.DispatchEvent) bool { return e.GetRoomConversation().GetConversation().GetDeleted() })
	cgw.wait("ROOM_CONVERSATION deleted (carol)", func(e *v1.DispatchEvent) bool { return e.GetRoomConversation().GetConversation().GetDeleted() })
	bob.must(404, "GET", "/api/conversations/"+conv.String(), nil, nil)
	if kinds := crrKinds(crrLog(t, o, wid)); !slices.Contains(kinds, conversations.KindConversationDelete) || !slices.Contains(kinds, conversations.KindConversationAudioDelete) {
		t.Fatalf("journal: %v", kinds)
	}
}

// TestConversationArchivePrivate (ADR-0181 §6.4): in a private room the workspace's auditor role
// reads nothing, the owner only with «Владелец видит приватное», a participant what they heard.
func TestConversationArchivePrivate(t *testing.T) {
	crrOn(t)
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	code := invite(t, o, wid)
	aud, adm, mgr := register(t, code), register(t, code), register(t, code)
	for _, r := range []struct {
		u    *user
		name string
		bits perm.Bits
	}{{aud, "Аудитор записей", perm.ViewConversations}, {mgr, "Записи", perm.ManageRecordings}} {
		if st, _ := setMemberRoles(o, wid, r.u.id, newRole(t, o, wid, r.name, r.bits).GetId()); st != 200 {
			t.Fatalf("role %s: %d", r.name, st)
		}
	}
	admin := v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+adm.id, &v1.UpdateMemberRequest{Role: &admin}, nil)
	var cr v1.CreateRoomResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_VOICE, Name: "secret", IsPrivate: true,
		MemberIds: []string{bob.id, aud.id, adm.id, mgr.id}}, &cr)
	rid := cr.GetRoom().GetId()
	conv, _ := crrSeed(t, wid, rid, []crrRemark{{bob.id, 1, "секретное"}}, []crrPresence{{bob.id, 0, -1}})
	if r := crrList(t, bob, rid, ""); len(r.GetConversations()) != 1 || r.GetConversations()[0].GetAccess() != v1.ConversationAccess_CONVERSATION_ACCESS_FULL {
		t.Fatalf("participant: %v", r)
	}
	if r := crrList(t, aud, rid, ""); len(r.GetConversations()) != 0 {
		t.Fatalf("the workspace's auditor in a private room: %v", r)
	}
	if st := o.do("GET", "/api/conversations/"+conv.String(), nil, nil); st != 404 {
		t.Fatalf("the owner without «Владелец видит приватное»: %d", st)
	}

	// MANAGE_RECORDINGS in a private room the reader sees (ADR-0181 §6.3, docs/04): the roles' own
	// bit, ADMINISTRATOR does not reach in — the same for REST and the gateway's ROOM_CONVERSATION.
	if r := crrList(t, adm, rid, ""); len(r.GetConversations()) != 0 {
		t.Fatalf("an admin in a private room: %v", r)
	}
	adm.must(403, "DELETE", "/api/conversations/"+conv.String()+"?audio_only=1", nil, nil)
	if r := crrList(t, mgr, rid, ""); len(r.GetConversations()) != 1 || r.GetConversations()[0].GetAccess() != v1.ConversationAccess_CONVERSATION_ACCESS_TIMES {
		t.Fatalf("MANAGE_RECORDINGS of a role in a private room: %v", r)
	}
	gwAdm, gwMgr := dialGW(t), dialGW(t)
	gwAdm.identify(adm.token)
	gwMgr.identify(mgr.token)
	mgr.must(204, "DELETE", "/api/conversations/"+conv.String()+"?audio_only=1", nil, nil)
	isConv := func(e *v1.DispatchEvent) bool {
		return e.GetRoomConversation().GetConversation().GetId() == conv.String()
	}
	if ev := gwMgr.wait("ROOM_CONVERSATION to the manager", isConv); ev.GetRoomConversation().GetConversation().GetStartedAt() == nil {
		t.Fatalf("MANAGE_RECORDINGS gets the times: %v", ev)
	}
	gwAdm.quiet("ROOM_CONVERSATION to an admin of a private room", 500*time.Millisecond, isConv)
}

// TestConversationCascade (ADR-0181 §7, §12.1): deleting a room deletes its conversations — the
// audio leaves the store and the workspace's quota, the rows go —, deleting a workspace removes
// the audio objects its cascade drops; another room's conversations stay.
func TestConversationCascade(t *testing.T) {
	crrOn(t)
	ctx := context.Background()
	o, bob, ws, room := setupTeam(t)
	wid, rid := ws.GetId(), room.GetId()
	var cr v1.CreateRoomResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_VOICE, Name: "other"}, &cr)
	other := cr.GetRoom().GetId()
	conv, _ := crrSeed(t, wid, rid, []crrRemark{{bob.id, 1, "раз"}, {bob.id, 2, "два"}}, []crrPresence{{bob.id, 0, -1}})
	kept, _ := crrSeed(t, wid, other, []crrRemark{{bob.id, 1, "остаётся"}}, []crrPresence{{bob.id, 0, -1}})
	keys := func(convs ...uuid.UUID) (out []string, bytes int64) {
		t.Helper()
		rows, err := testDB.Q.CrrConversationAudio(ctx, convs)
		if err != nil {
			t.Fatal(err)
		}
		for _, r := range rows {
			out, bytes = append(out, r.BlobKey), bytes+int64(r.Bytes)
		}
		return out, bytes
	}
	inStore := func(key string) bool {
		body, _, err := testStore.Get(ctx, key)
		if err == nil {
			_ = body.Close()
		}
		return err == nil
	}
	used := func() int64 {
		t.Helper()
		var n int64
		if err := testDB.Pool.QueryRow(ctx, `SELECT storage_used_bytes FROM workspaces WHERE id = $1`, wid).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	roomKeys, roomBytes := keys(conv)
	otherKeys, otherBytes := keys(kept)
	if len(roomKeys) != 2 || len(otherKeys) != 1 {
		t.Fatalf("seeded audio: %v %v", roomKeys, otherKeys)
	}
	// crrSeed writes rows directly: count their bytes in the quota as the intake does.
	if _, err := testDB.Pool.Exec(ctx, `UPDATE workspaces SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, wid, roomBytes+otherBytes); err != nil {
		t.Fatal(err)
	}
	before := used()

	// The room: gone at once for every reader, its audio and quota right after.
	o.must(204, "DELETE", "/api/rooms/"+rid, nil, nil)
	if _, err := testDB.Q.CrrGetConversation(ctx, conv); err == nil {
		t.Fatal("a deleted room's conversation is still readable")
	}
	waitFor(t, "the deleted room's conversation rows", func() bool {
		var n int
		_ = testDB.Pool.QueryRow(ctx, `SELECT count(*) FROM crr_conversations WHERE id = $1`, conv).Scan(&n)
		return n == 0
	})
	for _, k := range roomKeys {
		if inStore(k) {
			t.Fatalf("the deleted room's audio %s is still in the store", k)
		}
	}
	if got := used(); got != before-roomBytes {
		t.Fatalf("quota after the room: %d, want %d", got, before-roomBytes)
	}
	if !inStore(otherKeys[0]) {
		t.Fatal("another room's audio went with it")
	}
	var g v1.GetConversationResponse
	bob.must(200, "GET", "/api/conversations/"+kept.String(), nil, &g)

	// The workspace: its cascade drops the rows, the objects leave the store.
	o.must(204, "DELETE", "/api/workspaces/"+wid, nil, nil)
	waitFor(t, "the deleted workspace's audio", func() bool { return !inStore(otherKeys[0]) })
}

// TestConversationArchivePages (ADR-0181 §6.4): conversation ids are random, so the lists page by
// the start, then the id — the room's list by the conversation's start, search by the start the
// reader knows (a partial participant's: the first remark they heard).
func TestConversationArchivePages(t *testing.T) {
	crrOn(t)
	o, bob, ws, room := setupTeam(t)
	wid, ra := ws.GetId(), room.GetId()
	carol := register(t, invite(t, o, wid))
	var cr v1.CreateRoomResponse
	o.must(201, "POST", "/api/workspaces/"+wid+"/rooms", &v1.CreateRoomRequest{Type: v1.RoomType_ROOM_TYPE_VOICE, Name: "other"}, &cr)
	rb := cr.GetRoom().GetId()
	// An id with its first byte set: the order of the ids is the opposite of the order in time.
	id := func(first byte) uuid.UUID {
		u := uuid.New()
		u[0] = first
		return u
	}
	// Room A: a (minutes 1…25; carol heard only minute 25), then a2 (minute 40, carol absent).
	// Room B: b (minute 20; carol heard it all). Ids: a2 < a < b.
	a, _ := crrSeedID(t, id(0x40), wid, ra, []crrRemark{{bob.id, 1, "альфа"}, {bob.id, 25, "бета"}},
		[]crrPresence{{bob.id, 0, -1}, {carol.id, 24, 26}})
	a2, _ := crrSeedID(t, id(0x00), wid, ra, []crrRemark{{bob.id, 40, "дельта"}}, []crrPresence{{bob.id, 39, -1}})
	b, _ := crrSeedID(t, id(0xff), wid, rb, []crrRemark{{bob.id, 20, "гамма"}}, []crrPresence{{bob.id, 0, -1}, {carol.id, 19, -1}})

	// The room's list, one per page: a2 (the later start), then a.
	p1 := crrList(t, bob, ra, "?limit=1")
	if len(p1.GetConversations()) != 1 || p1.GetConversations()[0].GetId() != a2.String() || p1.GetNextBefore() != a2.String() {
		t.Fatalf("room page 1: %v", p1)
	}
	p2 := crrList(t, bob, ra, "?limit=1&before="+p1.GetNextBefore())
	if len(p2.GetConversations()) != 1 || p2.GetConversations()[0].GetId() != a.String() || p2.GetNextBefore() != "" {
		t.Fatalf("room page 2: %v", p2)
	}

	// Search without q, as carol: a by the start she knows (minute 25) before b (minute 20) —
	// though a began first and b has the greater id.
	from := time.Now().Add(-3 * time.Hour).Format(time.RFC3339)
	s1 := crrSearch(t, carol, wid, url.Values{"from": {from}, "limit": {"1"}})
	if len(s1.GetItems()) != 1 || s1.GetItems()[0].GetConversation().GetConversationId() != a.String() || s1.GetNextCursor() == "" {
		t.Fatalf("search page 1: %v", s1)
	}
	if c := s1.GetItems()[0].GetConversation().GetConversation(); c.GetStatus() != v1.ConversationStatus_CONVERSATION_STATUS_UNSPECIFIED ||
		c.GetAccess() != v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL || c.GetEndedAt() == nil {
		t.Fatalf("a partial participant's conversation in search: %v", c)
	}
	s2 := crrSearch(t, carol, wid, url.Values{"from": {from}, "limit": {"1"}, "cursor": {s1.GetNextCursor()}})
	if len(s2.GetItems()) != 1 || s2.GetItems()[0].GetConversation().GetConversationId() != b.String() {
		t.Fatalf("search page 2: %v", s2)
	}
	if c := s2.GetItems()[0].GetConversation().GetConversation(); c.GetStatus() != v1.ConversationStatus_CONVERSATION_STATUS_DONE ||
		c.GetAccess() != v1.ConversationAccess_CONVERSATION_ACCESS_FULL {
		t.Fatalf("a full participant's conversation in search: %v", c)
	}
	if s2.GetNextCursor() != "" {
		if s3 := crrSearch(t, carol, wid, url.Values{"from": {from}, "limit": {"1"}, "cursor": {s2.GetNextCursor()}}); len(s3.GetItems()) != 0 {
			t.Fatalf("search page 3: %v", s3)
		}
	}
}

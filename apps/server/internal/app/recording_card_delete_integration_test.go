//go:build integration

package app_test

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// TestRecordingCardMessageDelete (CBF-353): DELETE /api/messages/{id} on the card of a meeting
// recording in its own room never leaves the recording behind — who may delete the recording
// deletes it the regular way (the result gone, the copies «Запись удалена», no search hit), who
// may delete only the message gets 409 RECORDING_DELETE_REQUIRED; a forwarded copy stays an
// ordinary message; a deleted card keeps no summary in its row.
func TestRecordingCardMessageDelete(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carol := register(t, invite(t, o, wid)) // a member: sees the rooms, deletes nothing of others
	ctx := context.Background()
	w := tag()
	home := textRoom(t, o, wid, "встреча", false)
	other := textRoom(t, o, wid, "общая", false)
	// A done recording of bob with its card, as the pipeline leaves them.
	seed := func(by, author string, deleted bool) (rec uuid.UUID, msg string) {
		t.Helper()
		segs := `[{"speaker":0,"start":1,"end":3,"text":"обсудим релиз ` + w + `"}]`
		if err := testDB.Pool.QueryRow(ctx, `INSERT INTO room_recordings (workspace_id, room_id, started_by, status, result_state, summary, transcript_json, transcript_text, deleted_at)
			VALUES ($1, $2, $3, 'done', 'ready', $4, $5::jsonb, $6, CASE WHEN $7 THEN now() END) RETURNING id`,
			wid, home, by, "итоги "+w, segs, "обсудим релиз "+w, deleted).Scan(&rec); err != nil {
			t.Fatal(err)
		}
		c := &v1.RecordingCard{RecordingId: rec.String(), StartedBy: by, Status: v1.RecordingStatus_RECORDING_STATUS_DONE}
		if !deleted {
			c.Summary, c.HasTranscript = "итоги "+w, true
		}
		raw, err := protojson.Marshal(&v1.SystemMessage{Payload: &v1.SystemMessage_Recording{Recording: c}})
		if err != nil {
			t.Fatal(err)
		}
		if err := testDB.Pool.QueryRow(ctx, `INSERT INTO messages (room_id, author_id, content, kind, payload) VALUES ($1, $2, '', 'system', $3::jsonb) RETURNING id::text`,
			home, author, string(raw)).Scan(&msg); err != nil {
			t.Fatal(err)
		}
		if _, err := testDB.Pool.Exec(ctx, `UPDATE room_recordings SET message_id = $2 WHERE id = $1`, rec, msg); err != nil {
			t.Fatal(err)
		}
		return rec, msg
	}
	payload := func(msg string) (text string, gone bool) {
		t.Helper()
		if err := testDB.Pool.QueryRow(ctx, `SELECT coalesce(payload::text, ''), deleted_at IS NOT NULL FROM messages WHERE id = $1`, msg).Scan(&text, &gone); err != nil {
			t.Fatal(err)
		}
		return text, gone
	}
	alive := func(rec uuid.UUID) (ok bool, summary string) {
		t.Helper()
		var text *string
		if err := testDB.Pool.QueryRow(ctx, `SELECT deleted_at IS NULL, summary, transcript_text FROM room_recordings WHERE id = $1`, rec).Scan(&ok, &summary, &text); err != nil {
			t.Fatal(err)
		}
		if text != nil {
			summary += *text
		}
		return ok, summary
	}
	rec, card := seed(bob.id, bob.id, false)
	tpath := "/api/rooms/" + home + "/recordings/" + rec.String() + "/transcript"
	scope := "&scope=" + wid

	// Not the author, no MANAGE_MESSAGES: 403 as for any message.
	carol.must(403, "DELETE", "/api/messages/"+card, nil, nil)

	// A forwarded copy is an ordinary message: it goes, the recording stays; its row keeps the
	// recording's id and nothing of the summary.
	cp := forwardMsg(t, bob, home, card, other, 201)
	bob.must(204, "DELETE", "/api/messages/"+cp.GetId(), nil, nil)
	if ok, _ := alive(rec); !ok {
		t.Fatal("deleting a forwarded copy deleted the recording")
	}
	carol.must(200, "GET", tpath, nil, nil)
	if p, gone := payload(cp.GetId()); !gone || strings.Contains(p, w) || !strings.Contains(p, rec.String()) {
		t.Fatalf("deleted copy keeps: %s", p)
	}

	// The message's author who may not delete the recording (the card of an automatic recording is
	// its room creator's): 409 with a stable reason, nothing changes.
	if _, err := testDB.Pool.Exec(ctx, `UPDATE room_recordings SET started_by = NULL WHERE id = $1`, rec); err != nil {
		t.Fatal(err)
	}
	bob.must(409, "DELETE", "/api/messages/"+card, nil, nil)
	var apiErr v1.ApiError
	if err := protojson.Unmarshal(bob.lastBody, &apiErr); err != nil || apiErr.GetReason() != "RECORDING_DELETE_REQUIRED" {
		t.Fatalf("reason: %v %s", err, bob.lastBody)
	}
	if _, gone := payload(card); gone {
		t.Fatal("the card went with a 409")
	}
	if ok, _ := alive(rec); !ok {
		t.Fatal("the recording went with a 409")
	}
	if _, err := testDB.Pool.Exec(ctx, `UPDATE room_recordings SET started_by = $2 WHERE id = $1`, rec, bob.id); err != nil {
		t.Fatal(err)
	}

	// A bot on behalf of bob: the recording-delete route is closed to it (ADR-0109), and the card's
	// message is no way around that.
	admin, member := v1.WorkspaceRole_WORKSPACE_ROLE_ADMIN, v1.WorkspaceRole_WORKSPACE_ROLE_MEMBER
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+bob.id, &v1.UpdateMemberRequest{Role: &admin}, nil)
	bt := createBot(t, bob, wid, "assistant")
	if st, _ := setActsAsOwner(bob, wid, bt.id, true); st != 200 {
		t.Fatalf("acts as owner: %d", st)
	}
	ob := asOwner(bt)
	wantReason(t, ob, ob.do("DELETE", "/api/rooms/"+home+"/recordings/"+rec.String(), nil, nil), 403, "ON_BEHALF_ROUTE")
	wantReason(t, ob, ob.do("DELETE", "/api/messages/"+card, nil, nil), 409, "RECORDING_DELETE_REQUIRED")
	if _, gone := payload(card); gone {
		t.Fatal("the card went on behalf of its author")
	}
	if ok, _ := alive(rec); !ok {
		t.Fatal("the recording went on behalf of its starter")
	}
	o.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+bob.id, &v1.UpdateMemberRequest{Role: &member}, nil)

	// Who may delete the recording: it is deleted the regular way, then the message goes.
	cp = forwardMsg(t, bob, home, card, other, 201)
	wantHits(t, "before", hits(t, carol, q(w)+scope, stTranscripts), rec.String())
	bob.must(204, "DELETE", "/api/messages/"+card, nil, nil)
	if ok, left := alive(rec); ok || left != "" {
		t.Fatalf("the recording outlived its card: alive=%v %q", ok, left)
	}
	carol.must(404, "GET", tpath, nil, nil)
	carol.must(404, "GET", "/api/rooms/"+other+"/recordings/"+rec.String()+"/transcript", nil, nil)
	wantHits(t, "after", hits(t, carol, q(w)+scope, stTranscripts))
	if p, gone := payload(card); !gone || strings.Contains(p, w) {
		t.Fatalf("deleted card keeps: %s", p)
	}
	if p, gone := payload(cp.GetId()); gone || strings.Contains(p, w) || !strings.Contains(p, "deletedAt") {
		t.Fatalf("the live copy did not follow: %s", p)
	}

	// The card of a recording already deleted: an ordinary message of its author.
	_, old := seed(o.id, carol.id, true)
	carol.must(204, "DELETE", "/api/messages/"+old, nil, nil)
}

//go:build integration

package app_test

import (
	"context"
	"crypto/rand"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/livekit/protocol/livekit"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/gptunnel/gptunneltest"
	"github.com/calaba/calaba/server/internal/perm"
)

// download fetches a file as a client would and returns its Content-Disposition and bytes.
func download(t *testing.T, u *user, fileID string) (string, []byte) {
	t.Helper()
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL+"/api/files/"+fileID, nil)
	req.Header.Set("Authorization", "Bearer "+u.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("download %s: %d", fileID, resp.StatusCode)
	}
	return resp.Header.Get("Content-Disposition"), body
}

// TestRecordingRetranscribe (CBF-280): «Перезапустить транскрибацию и саммари» — the audio of a
// finished recording is sent to GPTunneL again as a new recording there; the new result replaces
// the stored one only when it arrives, the superseded GPTunneL recording is deleted there after
// that; «Скачать аудиозапись» is the kept attachment (audio/mp4, Content-Disposition: attachment,
// «<room> <date>.m4a»), readable by whoever sees the room.
func TestRecordingRetranscribe(t *testing.T) {
	liveKitUp(t)
	o, bob, ws, room := setupTeam(t)
	rid := room.GetId()
	carol := register(t, invite(t, o, ws.GetId())) // a member: sees the room, no bits to restart
	dave := register(t, invite(t, o, ws.GetId()))  // a member denied VIEW_ROOM here
	stranger := register(t, invite(t, owner(t), createWorkspace(t, owner(t), v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()))
	o.must(200, "PUT", "/api/rooms/"+rid+"/permissions", &v1.SetRoomPermissionsRequest{Overrides: append(
		slices.Clone(room.GetPermissionOverrides()), userOv(dave.id, 0, perm.ViewRoom))}, nil)
	pairWorkspace(t, o, ws.GetId())
	inCall(t, bob, ws, rid)
	g := dialGW(t)
	g.identify(o.token)
	ctx := context.Background()
	fake := func(f func()) {
		gptFake.Lock()
		defer gptFake.Unlock()
		f()
	}
	defer fake(func() { gptFake.Statuses, gptFake.Summary, gptFake.Language, gptFake.Transcript = nil, "", "", nil })
	one := 1
	doneWith := func(summary, remark string) {
		gptFake.Statuses = []string{"done"}
		gptFake.Summary, gptFake.Language = summary, "ru"
		gptFake.Transcript = []gptunneltest.Segment{{Speaker: &one, Start: 0.5, End: 4, Text: remark}}
	}
	doneWith("## Старое саммари", "Старая реплика")

	// record starts a recording, writes its file and ends the egress (webhook).
	record := func() (recID string, data []byte) {
		t.Helper()
		var start v1.StartRecordingResponse
		bob.must(200, "POST", "/api/rooms/"+rid+"/recording/start", nil, &start)
		recID = start.GetRecording().GetRecordingId()
		egressID := lastEgress(t, rid)
		egFake.mu.Lock()
		req := egFake.starts[len(egFake.starts)-1]
		egFake.mu.Unlock()
		local := filepath.Join(recordDir, strings.TrimPrefix(req.GetFileOutputs()[0].GetFilepath(), "/out/"))
		data = make([]byte, 40<<10)
		_, _ = rand.Read(data)
		if err := os.WriteFile(local, data, 0o600); err != nil {
			t.Fatal(err)
		}
		ended := egFake.end(egressID, int64(len(data)))
		if st := webhook(t, &livekit.WebhookEvent{Event: "egress_ended", Id: uniq("EV_eg"), CreatedAt: time.Now().Unix(), EgressInfo: ended}, "secret"); st != 200 {
			t.Fatalf("egress_ended: %d", st)
		}
		return recID, data
	}
	waitCard := func(what, recID string, ok func(*v1.RecordingCard) bool) *v1.RecordingCard {
		t.Helper()
		return card(g.wait(what, func(e *v1.DispatchEvent) bool {
			c := card(e)
			return c.GetRecordingId() == recID && ok(c)
		}))
	}
	waitDone := func(what, recID string) *v1.RecordingCard {
		t.Helper()
		c := waitCard(what, recID, func(c *v1.RecordingCard) bool {
			return c.GetStatus() == v1.RecordingStatus_RECORDING_STATUS_DONE && !c.GetResultPending()
		})
		if c.GetSummary() == "" {
			t.Fatalf("%s: no summary", what)
		}
		return c
	}
	fileOfCard := func(recID string) string {
		t.Helper()
		var id, name string
		if err := testDB.Pool.QueryRow(ctx,
			`SELECT f.id, f.name FROM room_recordings r JOIN files f ON f.id = r.file_id WHERE r.id = $1`, recID).Scan(&id, &name); err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(name, room.GetName()+" ") || !strings.HasSuffix(name, ".m4a") {
			t.Fatalf("audio file name: %q (room %q)", name, room.GetName())
		}
		return id
	}

	recID, data := record()
	waitDone("done card", recID)
	fileID := fileOfCard(recID)

	// «Скачать аудиозапись»: whoever sees the room gets the audio as an attachment download;
	// others get 404. The name is the room and the date; the disposition is a download.
	disp, body := download(t, carol, fileID)
	if disp == "" || !strings.Contains(disp, "attachment") || !strings.Contains(disp, ".m4a") {
		t.Fatalf("Content-Disposition of the audio: %q", disp)
	}
	if len(body) != len(data) {
		t.Fatalf("audio bytes: %d of %d", len(body), len(data))
	}
	dave.must(404, "GET", "/api/files/"+fileID, nil, nil)
	stranger.must(404, "GET", "/api/files/"+fileID, nil, nil)

	// Rights of the re-run (as «Удалить запись»): a plain member cannot, a non-viewer and a
	// stranger do not even see the recording; the starter can.
	path := "/api/rooms/" + rid + "/recordings/" + recID + "/retranscribe"
	carol.must(403, "POST", path, nil, nil)
	dave.must(404, "POST", path, nil, nil)
	stranger.must(404, "POST", path, nil, nil)

	// The re-run: the same audio (the kept attachment — the egress file is long gone) goes to
	// GPTunneL as a new recording; the old one is deleted there only once the new result is in.
	doneWith("## Новое саммари", "Новая реплика")
	var deletes int
	fake(func() { deletes = gptFake.DeleteCalled })
	var rr v1.RetryRecordingResponse
	bob.must(200, "POST", path, nil, &rr)
	if rr.GetRecording().GetStatus() != v1.RecordingStatus_RECORDING_STATUS_UPLOADING {
		t.Fatalf("retranscribe answer: %v", rr.GetRecording())
	}
	waitCard("uploading again", recID, func(c *v1.RecordingCard) bool {
		return c.GetStatus() == v1.RecordingStatus_RECORDING_STATUS_UPLOADING
	})
	if st, e := bob.apiErr("POST", path); st != 409 || e.GetCode() != v1.ErrorCode_ERROR_CODE_CONFLICT {
		t.Fatalf("retranscribe while uploading: %d %v", st, e)
	}
	fake(func() {
		if gptFake.DeleteCalled != deletes {
			t.Fatal("the old recording was deleted in GPTunneL before the new result")
		}
	})
	waitCard("processing again", recID, func(c *v1.RecordingCard) bool {
		return c.GetStatus() == v1.RecordingStatus_RECORDING_STATUS_PROCESSING
	})
	// ByClientID takes the fake's lock itself: not under fake().
	if r, ok := gptFake.ByClientID(recID + "#1"); !ok || !r.Completed || len(r.Data) != len(data) {
		t.Fatalf("re-run upload: %+v ok=%v", r, ok) // the kept attachment, all of it
	}
	newCard := waitCard("new result", recID, func(c *v1.RecordingCard) bool {
		return c.GetStatus() == v1.RecordingStatus_RECORDING_STATUS_DONE && !c.GetResultPending() && c.GetSummary() == "## Новое саммари"
	})
	if newCard.GetAudioUntil() == nil || time.Until(newCard.GetAudioUntil().AsTime()) < 29*24*time.Hour {
		t.Fatalf("audio expiry of the re-run: %v", newCard.GetAudioUntil())
	}
	// The transcript was replaced (the stored one, and the search text with it); the superseded
	// GPTunneL recording is gone there.
	var tr v1.GetRecordingTranscriptResponse
	carol.must(200, "GET", "/api/rooms/"+rid+"/recordings/"+recID+"/transcript", nil, &tr)
	if len(tr.GetSegments()) != 1 || tr.GetSegments()[0].GetText() != "Новая реплика" {
		t.Fatalf("transcript after the re-run: %v", &tr)
	}
	var searchText string
	if err := testDB.Pool.QueryRow(ctx, `SELECT transcript_text FROM room_recordings WHERE id = $1`, recID).Scan(&searchText); err != nil {
		t.Fatal(err)
	}
	if searchText != "Новая реплика" {
		t.Fatalf("transcript_text after the re-run: %q", searchText)
	}
	if old, ok := gptFake.ByClientID(recID); !ok || !old.Deleted {
		t.Fatalf("the superseded recording was not deleted in GPTunneL: %+v ok=%v", old, ok)
	}
	// The audio is still the same download after the re-run.
	if _, body = download(t, carol, fileID); len(body) != len(data) {
		t.Fatalf("audio after the re-run: %d bytes", len(body))
	}

	// The audio is gone (expired): nothing left to send — FILE_GONE.
	rec2, _ := record()
	waitDone("done card 2", rec2)
	if _, err := testDB.Pool.Exec(ctx, `UPDATE room_recordings SET done_at = now() - interval '31 days' WHERE id = $1`, rec2); err != nil {
		t.Fatal(err)
	}
	testApp.Recording.Janitor(ctx)
	waitCard("audio expired", rec2, func(c *v1.RecordingCard) bool { return c.GetAudioUntil() == nil })
	if st, e := bob.apiErr("POST", "/api/rooms/"+rid+"/recordings/"+rec2+"/retranscribe"); st != 409 || e.GetCode() != v1.ErrorCode_ERROR_CODE_FILE_GONE {
		t.Fatalf("retranscribe without audio: %d %v", st, e)
	}

	// A failed run that reached GPTunneL restarts too: the same file, a new recording there.
	fake(func() { gptFake.Statuses, gptFake.FailError = []string{"failed"}, "summary_failed" })
	rec3, _ := record()
	waitCard("failed card", rec3, func(c *v1.RecordingCard) bool {
		return c.GetStatus() == v1.RecordingStatus_RECORDING_STATUS_FAILED && c.GetError() == "summary_failed"
	})
	doneWith("## Саммари после повтора", "Реплика после повтора")
	bob.must(200, "POST", "/api/rooms/"+rid+"/recordings/"+rec3+"/retranscribe", nil, &rr)
	waitCard("done after a restart of a failed run", rec3, func(c *v1.RecordingCard) bool {
		return c.GetStatus() == v1.RecordingStatus_RECORDING_STATUS_DONE && c.GetSummary() == "## Саммари после повтора"
	})
}

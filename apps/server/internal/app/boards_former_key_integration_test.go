//go:build integration

package app_test

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// TestTaskFormerKeys (CBF-349): a key a task had before it moved to another board opens it under
// the key it has now, in GET /api/t/{key} and in link previews, by the rights on the board where
// the task is now.
func TestTaskFormerKeys(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	board := func(key string, private bool) *v1.Board {
		return createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Former " + key, Key: key, IsPrivate: private}, 201)
	}
	a, b, priv := board("FKA", false), board("FKB", false), board("FKP", true)
	move := func(task *v1.Task, to *v1.Board, key string) {
		t.Helper()
		id := to.GetId()
		if got := patchTask(t, o, task.GetId(), &v1.UpdateTaskRequest{BoardId: &id}, 200); got.GetKey() != key {
			t.Fatalf("moved to %s, want %s", got.GetKey(), key)
		}
	}
	opens := func(c *user, key string, task *v1.Task, now string) {
		t.Helper()
		var r v1.TaskResponse
		for _, q := range []string{"", "?workspace_id=" + wid} {
			c.must(200, "GET", "/api/t/"+key+q, nil, &r)
			if r.GetTask().GetId() != task.GetId() || r.GetTask().GetKey() != now || r.GetBoard().GetId() != r.GetTask().GetBoardId() {
				t.Fatalf("%s%s opened %s (%s), want %s", key, q, r.GetTask().GetKey(), r.GetTask().GetId(), now)
			}
		}
		var u v1.UnfurlResponse
		c.must(200, "GET", "/api/unfurl?url="+url.QueryEscape("https://app.example.com/t/"+key), nil, &u)
		if u.GetTask().GetId() != task.GetId() || !strings.HasPrefix(u.GetTitle(), now+" · ") {
			t.Fatalf("preview of %s: %q", key, u.GetTitle())
		}
	}
	// The answer to a key is the same, byte for byte, as to one that never existed.
	body := func(c *user, path string) string {
		t.Helper()
		req, _ := http.NewRequestWithContext(context.Background(), "GET", srv.URL+path, http.NoBody)
		req.Header.Set("Authorization", "Bearer "+c.token)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = res.Body.Close() }()
		raw, _ := io.ReadAll(res.Body)
		if res.StatusCode != 404 {
			t.Fatalf("%s: %d %s", path, res.StatusCode, raw)
		}
		return string(raw)
	}
	absent := func(c *user, key string) {
		t.Helper()
		for _, p := range []string{"/api/t/", "/api/unfurl?url=" + url.QueryEscape("https://app.example.com/t/")} {
			if got, want := body(c, p+key), body(c, p+"FKA-999"); got != want {
				t.Fatalf("%s%s answers %s, an unknown key %s", p, key, got, want)
			}
		}
	}

	// A chain of moves, then back to the first board: a new number, every old key still opens it.
	task := createTask(t, o, a.GetId(), &v1.CreateTaskRequest{Title: "Кочевник"}, 201) // FKA-1
	move(task, b, "FKB-1")
	opens(bob, "FKA-1", task, "FKB-1")
	opens(bob, "fka-1", task, "FKB-1")
	move(task, a, "FKA-2")
	for _, k := range []string{"FKA-1", "FKB-1", "FKA-2"} {
		opens(bob, k, task, "FKA-2")
	}
	// A left number is never given out again.
	next := createTask(t, o, a.GetId(), &v1.CreateTaskRequest{Title: "Новая"}, 201)
	if next.GetKey() != "FKA-3" {
		t.Fatalf("the next task is %s", next.GetKey())
	}
	opens(bob, "FKA-3", next, "FKA-3")

	// An archived task opens by its old key as by its own.
	o.must(200, "POST", "/api/tasks/"+task.GetId()+"/archive", nil, nil)
	opens(bob, "FKA-1", task, "FKA-2")
	o.must(200, "POST", "/api/tasks/"+task.GetId()+"/restore", nil, nil)

	// No access where the task is now: the old key is an unknown key, the new one is not told.
	move(task, priv, "FKP-1")
	for _, k := range []string{"FKA-1", "FKB-1", "FKA-2", "FKP-1"} {
		absent(bob, k)
		opens(o, k, task, "FKP-1")
	}
	wid2 := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE).GetId()
	stranger := register(t, invite(t, o, wid2))
	absent(stranger, "FKA-1")
	stranger.must(404, "GET", "/api/t/FKA-1?workspace_id="+wid, nil, nil)
	// The same board key in another workspace: its former keys are its own.
	a2 := createBoard(t, o, wid2, &v1.CreateBoardRequest{Name: "Former 2", Key: "FKA"}, 201)
	c2 := createBoard(t, o, wid2, &v1.CreateBoardRequest{Name: "Former 3", Key: "FKC"}, 201)
	other := createTask(t, o, a2.GetId(), &v1.CreateTaskRequest{Title: "Чужая"}, 201)
	move(other, c2, "FKC-1")
	for _, x := range []struct {
		c    *user
		ws   string
		want *v1.Task
	}{{stranger, wid2, other}, {o, wid2, other}, {o, wid, task}} {
		var r v1.TaskResponse
		x.c.must(200, "GET", "/api/t/FKA-1?workspace_id="+x.ws, nil, &r)
		if r.GetTask().GetId() != x.want.GetId() {
			t.Fatalf("FKA-1 in %s opened %s", x.ws, r.GetTask().GetKey())
		}
	}
	stranger.must(404, "GET", "/api/t/FKA-1?workspace_id="+wid, nil, nil)
	absent(bob, "FKA-1")
	move(task, b, "FKB-2")

	// The source board archived, then purged: the task lives elsewhere, its links too.
	o.must(204, "DELETE", "/api/boards/"+a.GetId(), nil, nil)
	opens(bob, "FKA-1", task, "FKB-2")
	absent(bob, "FKA-3") // a task still on the archived board
	o.must(204, "DELETE", "/api/boards/"+a.GetId()+"?purge=1", nil, nil)
	opens(bob, "FKA-1", task, "FKB-2")

	// The purge frees the board key: a task that has the key now wins over the former one, also for
	// someone who does not see it.
	again := board("FKA", true)
	fresh := createTask(t, o, again.GetId(), &v1.CreateTaskRequest{Title: "Тёзка"}, 201)
	opens(o, "FKA-1", fresh, "FKA-1")
	absent(bob, "FKA-1")
	opens(bob, "FKA-2", task, "FKB-2")

	// The board where the task is now archived, then purged with the task: 404 by every key.
	o.must(204, "DELETE", "/api/boards/"+b.GetId(), nil, nil)
	absent(bob, "FKA-2")
	o.must(204, "DELETE", "/api/boards/"+b.GetId()+"?purge=1", nil, nil)
	for _, k := range []string{"FKA-2", "FKB-1", "FKB-2", "FKP-1"} {
		absent(o, k)
	}
}

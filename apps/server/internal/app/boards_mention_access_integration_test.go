//go:build integration

package app_test

import (
	"net/url"
	"slices"
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/perm"
)

// TestTaskMentionAccess (ADR-0076 §5): the commenters' @-list learns who sees the board and who
// would only get the card — without MANAGE_BOARD, through overrides, for task-scoped viewers too.
func TestTaskMentionAccess(t *testing.T) {
	o, bob, ws, room := setupTeam(t)
	wid := ws.GetId()
	carol := register(t, invite(t, o, wid))
	dave := register(t, invite(t, o, wid))
	priv := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Доступ", Key: "MAC", IsPrivate: true}, 201)
	setBoardPerms(o, priv.GetId(), 200, creatorOv(o), userOv(carol.id, perm.ViewBoard|perm.CreateTasks, 0))
	task := createTask(t, o, priv.GetId(), &v1.CreateTaskRequest{Title: "карточка"}, 201)

	var link v1.CreateRoomInviteResponse
	o.must(201, "POST", "/api/rooms/"+room.GetId()+"/invites", &v1.CreateRoomInviteRequest{}, &link)
	anon := &client{t: t, ip: "10.65.9.7"}
	var gj v1.JoinRoomInviteResponse
	anon.must(201, "POST", "/api/room-invites/"+link.GetInvite().GetCode()+"/join", &v1.JoinRoomInviteRequest{Nickname: "Гость"}, &gj)
	guest := gj.GetMe().GetUser().GetId()

	path := "/api/tasks/" + task.GetId() + "/mention-access?user_ids=" + url.QueryEscape(strings.Join([]string{o.id, bob.id, carol.id, dave.id, guest}, ","))
	check := func(who musty, wantSee, wantCard []string) {
		t.Helper()
		var r v1.TaskMentionAccessResponse
		who.must(200, "GET", path, nil, &r)
		see, card := slices.Clone(r.GetSeeIds()), slices.Clone(r.GetCardIds())
		slices.Sort(see)
		slices.Sort(card)
		slices.Sort(wantSee)
		slices.Sort(wantCard)
		if !slices.Equal(see, wantSee) || !slices.Equal(card, wantCard) {
			t.Fatalf("see %v card %v, want %v / %v", see, card, wantSee, wantCard)
		}
	}
	// carol sees the private board through her override (and has no MANAGE_BOARD): bob and dave
	// would get the card only; the guest cannot be called.
	check(carol, []string{o.id, carol.id}, []string{bob.id, dave.id})
	// Outsiders cannot ask; a watcher (task-scoped) can — and is among those who see the card.
	bob.must(404, "GET", path, nil, nil)
	o.must(200, "PUT", "/api/tasks/"+task.GetId()+"/watchers", &v1.SetTaskWatcherRequest{UserId: bob.id}, nil)
	check(bob, []string{o.id, carol.id, bob.id}, []string{dave.id})
	// A bad id is a validation error.
	o.must(422, "GET", "/api/tasks/"+task.GetId()+"/mention-access?user_ids=nope", nil, nil)
}

// TestTaskMentionAccessMatchesTaskOpen (CBF-273): «see» in the commenters' @-list is exactly
// «may open the task» (GET /api/tasks/{id}) — the card's own author who lost the board but
// watches the card, an assignee and a watcher without VIEW_BOARD see it; an outsider and the
// author with no role on the card would only get it by an @mention.
func TestTaskMentionAccessMatchesTaskOpen(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	author := register(t, invite(t, o, wid))
	watcher := register(t, invite(t, o, wid))
	outsider := register(t, invite(t, o, wid))
	b := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Закрытая", Key: "CLS", IsPrivate: true}, 201)
	setBoardPerms(o, b.GetId(), 200, creatorOv(o), userOv(author.id, perm.ViewBoard|perm.CreateTasks, 0))
	task := createTask(t, author, b.GetId(), &v1.CreateTaskRequest{Title: "своя карточка"}, 201)
	setBoardPerms(o, b.GetId(), 200, creatorOv(o)) // the author loses the board
	o.must(200, "PUT", "/api/tasks/"+task.GetId()+"/assignees", &v1.SetAssigneesRequest{Assignees: []*v1.TaskAssigneeInput{{UserId: bob.id}}}, nil)
	o.must(200, "PUT", "/api/tasks/"+task.GetId()+"/watchers", &v1.SetTaskWatcherRequest{UserId: watcher.id}, nil)

	people := []*user{o, author, bob, watcher, outsider}
	ids := make([]string, len(people))
	for i, u := range people {
		ids[i] = u.id
	}
	path := "/api/tasks/" + task.GetId() + "/mention-access?user_ids=" + url.QueryEscape(strings.Join(ids, ","))
	agree := func(wantSee, wantCard []*user) {
		t.Helper()
		var r v1.TaskMentionAccessResponse
		watcher.must(200, "GET", path, nil, &r)
		for _, u := range people {
			see, card := slices.Contains(r.GetSeeIds(), u.id), slices.Contains(r.GetCardIds(), u.id)
			if see != slices.Contains(wantSee, u) || card != slices.Contains(wantCard, u) {
				t.Fatalf("user %s: see %v card %v (%v)", u.id, see, card, &r)
			}
			status := 404
			if see {
				status = 200
			}
			u.must(status, "GET", "/api/tasks/"+task.GetId(), nil, nil) // «see» = the task opens
		}
	}
	// The author has no role on the card and no board: she cannot open it, an @mention would call her.
	agree([]*user{o, bob, watcher}, []*user{author, outsider})
	// The reported case: the author watches her card — she opens it, so she is not «no access».
	o.must(200, "PUT", "/api/tasks/"+task.GetId()+"/watchers", &v1.SetTaskWatcherRequest{UserId: author.id}, nil)
	agree([]*user{o, author, bob, watcher}, []*user{outsider})
}

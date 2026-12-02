//go:build integration

package app_test

import (
	"slices"
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// TestInboxRead (ADR-0176): a task notice is unread until the recipient opens the task — a
// closed task too; unread=1 lists those; the entry names its board; POST /api/me/inbox/read reads
// the listed tasks or all of them, only the caller's own rows, and tells the caller's sessions.
func TestInboxRead(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	list := func(query string) []*v1.TaskNoticeEntry {
		t.Helper()
		var out v1.ListTaskNoticesResponse
		bob.must(200, "GET", "/api/me/task-notices"+query, nil, &out)
		return out.GetEntries()
	}
	unreadTasks := func() []string {
		t.Helper()
		var ids []string
		for _, e := range list("?unread=1&limit=100") {
			if !e.GetUnread() {
				t.Fatalf("unread=1 listed a read entry: %v", e)
			}
			if !slices.Contains(ids, e.GetTaskId()) {
				ids = append(ids, e.GetTaskId())
			}
		}
		slices.Sort(ids)
		return ids
	}
	b := createBoard(t, o, ws.GetId(), &v1.CreateBoardRequest{Name: "Входящие задач", Key: "INR"}, 201)
	gb := dialGW(t)
	gb.identify(bob.token)
	a := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "Первая", Assignees: []*v1.TaskAssigneeInput{{UserId: bob.id}}}, 201)
	gb.wait("assigned a", noticeOf(a.GetId(), v1.TaskNoticeKind_TASK_NOTICE_KIND_ASSIGNED))
	c := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "Вторая", Assignees: []*v1.TaskAssigneeInput{{UserId: bob.id}}}, 201)
	gb.wait("assigned c", noticeOf(c.GetId(), v1.TaskNoticeKind_TASK_NOTICE_KIND_ASSIGNED))
	send(t, o, c.GetRoomId(), "есть новости", uniq("n"))
	gb.wait("comment c", noticeOf(c.GetId(), v1.TaskNoticeKind_TASK_NOTICE_KIND_COMMENT))
	// Closed by someone else: the notice stays unread (the boards' badge leaves closed tasks out).
	done := statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED)
	patchTask(t, o, c.GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
	gb.wait("status c", noticeOf(c.GetId(), v1.TaskNoticeKind_TASK_NOTICE_KIND_STATUS))

	es := list("")
	if len(es) != 4 {
		t.Fatalf("bob notices: %v", es)
	}
	for _, e := range es {
		if !e.GetUnread() || e.GetBoardName() != "Входящие задач" {
			t.Fatalf("a fresh notice is unread and names its board: %v", e)
		}
	}
	both := []string{a.GetId(), c.GetId()}
	slices.Sort(both)
	if got := unreadTasks(); !slices.Equal(got, both) {
		t.Fatalf("unread tasks: %v", got)
	}
	bob.must(400, "GET", "/api/me/task-notices?unread=maybe", nil, nil)

	// Opening a task reads all of its notices.
	bob.must(200, "PUT", "/api/tasks/"+a.GetId()+"/read", nil, nil)
	if got := unreadTasks(); !slices.Equal(got, []string{c.GetId()}) {
		t.Fatalf("after opening a: %v", got)
	}
	// A new notice: only it is unread, the older ones of the task stay read.
	send(t, o, a.GetRoomId(), "ещё вопрос", uniq("n"))
	gb.wait("comment a", noticeOf(a.GetId(), v1.TaskNoticeKind_TASK_NOTICE_KIND_COMMENT))
	n := 0
	for _, e := range list("?unread=1") {
		if e.GetTaskId() == a.GetId() {
			n++
			if e.GetNotice().GetKind() != v1.TaskNoticeKind_TASK_NOTICE_KIND_COMMENT {
				t.Fatalf("an older notice came back unread: %v", e)
			}
		}
	}
	if n != 1 {
		t.Fatalf("unread notices of a: %d", n)
	}

	// Validation.
	bob.must(422, "POST", "/api/me/inbox/read", &v1.InboxRead{}, nil)
	bob.must(422, "POST", "/api/me/inbox/read", &v1.InboxRead{TaskIds: []string{"nope"}}, nil)
	many := make([]string, 101)
	for i := range many {
		many[i] = c.GetId()
	}
	bob.must(422, "POST", "/api/me/inbox/read", &v1.InboxRead{TaskIds: many}, nil)

	// Listed tasks: the closed one; a foreign caller changes nothing of bob's.
	var res v1.InboxRead
	o.must(200, "POST", "/api/me/inbox/read", &v1.InboxRead{TaskIds: []string{c.GetId()}}, &res)
	if got := unreadTasks(); !slices.Equal(got, both) {
		t.Fatalf("another user's read touched bob's: %v", got)
	}
	bob.must(200, "POST", "/api/me/inbox/read", &v1.InboxRead{TaskIds: []string{c.GetId()}}, &res)
	if !slices.Equal(res.GetTaskIds(), []string{c.GetId()}) || res.GetAll() {
		t.Fatalf("read c: %v", &res)
	}
	gb.wait("INBOX_READ c", func(e *v1.DispatchEvent) bool {
		r := e.GetInboxRead()
		return r != nil && slices.Equal(r.GetTaskIds(), []string{c.GetId()})
	})
	if got := unreadTasks(); !slices.Equal(got, []string{a.GetId()}) {
		t.Fatalf("after reading c: %v", got)
	}

	// All: the rest; again — nothing was unread, no event needed.
	bob.must(200, "POST", "/api/me/inbox/read", &v1.InboxRead{All: true}, &res)
	if !slices.Equal(res.GetTaskIds(), []string{a.GetId()}) {
		t.Fatalf("read all: %v", &res)
	}
	gb.wait("INBOX_READ all", func(e *v1.DispatchEvent) bool {
		r := e.GetInboxRead()
		return r != nil && slices.Equal(r.GetTaskIds(), []string{a.GetId()})
	})
	if got := unreadTasks(); len(got) != 0 {
		t.Fatalf("after read all: %v", got)
	}
	var task v1.TaskResponse
	bob.must(200, "GET", "/api/tasks/"+a.GetId(), nil, &task)
	if task.GetTask().GetUnread() {
		t.Fatal("the task is still unread for bob")
	}
	bob.must(200, "POST", "/api/me/inbox/read", &v1.InboxRead{All: true}, &res)
	if len(res.GetTaskIds()) != 0 {
		t.Fatalf("read all twice: %v", &res)
	}
	// «Недавние» carry the same fields.
	var recent v1.ListTaskNoticesResponse
	bob.must(200, "GET", "/api/workspaces/"+ws.GetId()+"/recent-tasks", nil, &recent)
	if len(recent.GetEntries()) != 2 || recent.GetEntries()[0].GetBoardName() != "Входящие задач" || recent.GetEntries()[0].GetUnread() {
		t.Fatalf("recent: %v", recent.GetEntries())
	}
	// CBF-223: the open time rides along — a was opened; c was only read (by id and by «all»),
	// which is no open. Opening the read c records it, without a TASK_UPDATE (nothing was unread).
	openedAt := func() map[string]bool {
		t.Helper()
		bob.must(200, "GET", "/api/workspaces/"+ws.GetId()+"/recent-tasks", nil, &recent)
		m := map[string]bool{}
		for _, e := range recent.GetEntries() {
			m[e.GetTaskId()] = e.GetOpenedAt() != nil
		}
		return m
	}
	if m := openedAt(); !m[a.GetId()] || m[c.GetId()] {
		t.Fatalf("opened_at before opening c: %v", recent.GetEntries())
	}
	bob.must(200, "PUT", "/api/tasks/"+c.GetId()+"/read", nil, nil)
	gb.quiet("TASK_UPDATE for opening a read task", 300*time.Millisecond, func(e *v1.DispatchEvent) bool { return e.GetTaskUpdate() != nil })
	if m := openedAt(); !m[c.GetId()] {
		t.Fatalf("opened_at not set on open: %v", recent.GetEntries())
	}
}

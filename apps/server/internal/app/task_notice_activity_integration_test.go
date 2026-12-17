//go:build integration

package app_test

import (
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// TestTaskNoticeActivity (CBF-322): a status or assignee notice carries the history entry it is
// about, live and in the inbox list, so the client opens «История» on it; an entry merged into a
// newer one by the same actor (ADR-0081) takes its notices along, and one merged back to where
// it was leaves them without an entry. A comment notice carries none.
func TestTaskNoticeActivity(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	b := createBoard(t, o, ws.GetId(), &v1.CreateBoardRequest{Name: "История", Key: "HIS"}, 201)
	gb := dialGW(t)
	gb.identify(bob.token)
	task := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "Сверка", Assignees: []*v1.TaskAssigneeInput{{UserId: bob.id}}}, 201)
	id := task.GetId()
	entries := func() map[string]string { // history entry id → kind
		t.Helper()
		var page v1.TaskActivityPage
		o.must(200, "GET", "/api/tasks/"+id+"/activity?limit=100", nil, &page)
		out := map[string]string{}
		for _, it := range page.GetItems() {
			out[it.GetActivity().GetId()] = it.GetActivity().GetKind()
		}
		return out
	}
	listed := func(kind v1.TaskNoticeKind) []string { // the activity ids of bob's notices of kind, newest first
		t.Helper()
		var out v1.ListTaskNoticesResponse
		bob.must(200, "GET", "/api/me/task-notices?limit=100", nil, &out)
		var ids []string
		for _, e := range out.GetEntries() {
			if e.GetTaskId() == id && e.GetNotice().GetKind() == kind {
				ids = append(ids, e.GetNotice().GetActivityId())
			}
		}
		return ids
	}

	// Assigned with the new task: the "created" entry.
	assigned := gb.wait("assigned", noticeOf(id, v1.TaskNoticeKind_TASK_NOTICE_KIND_ASSIGNED)).GetTaskUpdate().GetNotice()
	if k := entries()[assigned.GetActivityId()]; k != "created" {
		t.Fatalf("assigned notice → entry %q (%s), want the created one", assigned.GetActivityId(), k)
	}
	if got := listed(v1.TaskNoticeKind_TASK_NOTICE_KIND_ASSIGNED); len(got) != 1 || got[0] != assigned.GetActivityId() {
		t.Fatalf("listed assigned: %v", got)
	}

	// A status change: the "status" entry, live and listed.
	from := task.GetStatusId()
	var to, other string
	for _, s := range b.GetStatuses() {
		switch {
		case s.GetId() == from:
		case to == "":
			to = s.GetId()
		case other == "":
			other = s.GetId()
		}
	}
	patchTask(t, o, id, &v1.UpdateTaskRequest{StatusId: &to}, 200)
	status := gb.wait("status", noticeOf(id, v1.TaskNoticeKind_TASK_NOTICE_KIND_STATUS)).GetTaskUpdate().GetNotice()
	if k := entries()[status.GetActivityId()]; k != "status" {
		t.Fatalf("status notice → entry %q (%s)", status.GetActivityId(), k)
	}

	// The same actor again within the merge window: one entry, both notices point at it.
	patchTask(t, o, id, &v1.UpdateTaskRequest{StatusId: &other}, 200)
	again := gb.wait("status again", func(e *v1.DispatchEvent) bool {
		n := e.GetTaskUpdate().GetNotice()
		return e.GetTaskUpdate().GetTask().GetId() == id && n.GetKind() == v1.TaskNoticeKind_TASK_NOTICE_KIND_STATUS && n.GetId() != status.GetId()
	}).GetTaskUpdate().GetNotice()
	es := entries()
	if _, ok := es[status.GetActivityId()]; ok || es[again.GetActivityId()] != "status" {
		t.Fatalf("merged: old %q still listed or new %q not a status entry: %v", status.GetActivityId(), again.GetActivityId(), es)
	}
	if got := listed(v1.TaskNoticeKind_TASK_NOTICE_KIND_STATUS); len(got) != 2 || got[0] != again.GetActivityId() || got[1] != again.GetActivityId() {
		t.Fatalf("listed status after the merge: %v, want both %s", got, again.GetActivityId())
	}

	// Back to where it was: the merged entry goes, the notices keep no entry.
	patchTask(t, o, id, &v1.UpdateTaskRequest{StatusId: &from}, 200)
	gb.wait("status back", func(e *v1.DispatchEvent) bool {
		n := e.GetTaskUpdate().GetNotice()
		return e.GetTaskUpdate().GetTask().GetId() == id && n.GetKind() == v1.TaskNoticeKind_TASK_NOTICE_KIND_STATUS &&
			n.GetId() != status.GetId() && n.GetId() != again.GetId()
	})
	for _, a := range listed(v1.TaskNoticeKind_TASK_NOTICE_KIND_STATUS) {
		if a != "" {
			t.Fatalf("a notice of a change undone points at %q", a)
		}
	}

	// A comment notice: its message, no entry.
	send(t, o, task.GetRoomId(), "глянь @"+bob.id, "")
	m := gb.wait("mentioned", noticeOf(id, v1.TaskNoticeKind_TASK_NOTICE_KIND_MENTIONED)).GetTaskUpdate().GetNotice()
	if m.GetActivityId() != "" || m.GetMessageId() == "" {
		t.Fatalf("comment mention: %v", m)
	}
}

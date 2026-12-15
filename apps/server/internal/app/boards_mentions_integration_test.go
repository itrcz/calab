//go:build integration

package app_test

import (
	"slices"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// mentionOthers: the other sides of a task answer's «Упоминания», sorted (ADR-0194).
func mentionOthers(r *v1.TaskResponse) []string {
	var out []string
	for _, m := range r.GetMentions() {
		if m.GetKind() != v1.TaskRelationKind_TASK_RELATION_KIND_MENTIONS {
			return []string{"bad kind " + m.GetKind().String()}
		}
		o := m.GetRelatedId()
		if o == r.GetTask().GetId() {
			o = m.GetTaskId()
		}
		if !slices.Contains(out, o) {
			out = append(out, o)
		}
	}
	slices.Sort(out)
	return out
}

func sortedIDs(xs ...string) []string {
	slices.Sort(xs)
	return xs
}

// TestTaskKeyMentions (CBF-311, ADR-0194): task keys and task links in a description or a
// comment relate the tasks as «Упоминания», both ways, once per pair, and only while a text
// mentions them. Access: the relation is written only when the text's author sees the mentioned
// task; a reader who does not see the other side gets no row of it (either direction) and the
// key resolve endpoint does not name it.
func TestTaskKeyMentions(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	open := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Общая", Key: "OPN"}, 201)
	closed := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Закрытая", Key: "SEC", IsPrivate: true}, 201)
	secret := createTask(t, o, closed.GetId(), &v1.CreateTaskRequest{Title: "секретная"}, 201) // SEC-1
	b := createTask(t, o, open.GetId(), &v1.CreateTaskRequest{Title: "бэ"}, 201)               // OPN-1
	c := createTask(t, o, open.GetId(), &v1.CreateTaskRequest{Title: "цэ"}, 201)               // OPN-2
	if secret.GetKey() != "SEC-1" || b.GetKey() != "OPN-1" || c.GetKey() != "OPN-2" {
		t.Fatalf("keys %s %s %s", secret.GetKey(), b.GetKey(), c.GetKey())
	}

	// Bob (no access to SEC) writes a description: OPN-1 three times (key, lower case, link),
	// SEC-1, OPN-2 only in code, a key of no task and the task's own key (OPN-3).
	a := createTask(t, bob, open.GetId(), &v1.CreateTaskRequest{Title: "а",
		Description: "fix OPN-1, again opn-1 and https://app.example.com/t/OPN-1; SEC-1, `OPN-2`, OPN-99 and OPN-3"}, 201)
	if a.GetKey() != "OPN-3" {
		t.Fatalf("a key %s", a.GetKey())
	}
	// Author without access: no relation to SEC-1, for anyone (the owner sees SEC and still gets none).
	for _, u := range []musty{bob, o} {
		if got := mentionOthers(getTask(t, u, a.GetId())); !slices.Equal(got, sortedIDs(b.GetId())) {
			t.Fatalf("description mentions: %v", got)
		}
	}
	r := getTask(t, bob, a.GetId())
	if !slices.ContainsFunc(r.GetRelated(), func(x *v1.Task) bool { return x.GetId() == b.GetId() }) || len(r.GetTask().GetRelations()) != 0 {
		t.Fatalf("related %v relations %v", r.GetRelated(), r.GetTask().GetRelations())
	}
	// The reverse side.
	if got := mentionOthers(getTask(t, o, b.GetId())); !slices.Equal(got, sortedIDs(a.GetId())) {
		t.Fatalf("reverse: %v", got)
	}

	// The owner comments with SEC-1 and OPN-2: both written (she sees them).
	var cr v1.CreateMessageResponse
	o.must(201, "POST", "/api/rooms/"+a.GetRoomId()+"/messages", &v1.CreateMessageRequest{Content: "also SEC-1 and OPN-2, OPN-1"}, &cr)
	mid := cr.GetMessage().GetId()
	if got := mentionOthers(getTask(t, o, a.GetId())); !slices.Equal(got, sortedIDs(b.GetId(), c.GetId(), secret.GetId())) {
		t.Fatalf("owner after comment: %v", got)
	}
	// Reader without access: no row of SEC-1, nothing of it in the answer.
	r = getTask(t, bob, a.GetId())
	if got := mentionOthers(r); !slices.Equal(got, sortedIDs(b.GetId(), c.GetId())) {
		t.Fatalf("bob after comment: %v", got)
	}
	if len(r.GetLockedRelated()) != 0 {
		t.Fatalf("a mention became a locked row: %v", r.GetLockedRelated())
	}
	for _, bad := range []string{secret.GetId(), "секретная"} {
		if containsBytes(bob.lastBody, bad) {
			t.Fatalf("bob's answer leaks %q: %s", bad, bob.lastBody)
		}
	}
	// Key resolve: bob gets OPN-1 only; the owner SEC-1 too. No key of no task.
	var kr v1.TaskKeysResponse
	bob.must(200, "GET", "/api/tasks/"+a.GetId()+"/keys?keys=SEC-1,opn-1,OPN-99,junk", nil, &kr)
	if len(kr.GetTasks()) != 1 || kr.GetTasks()[0].GetId() != b.GetId() || kr.GetTasks()[0].GetKey() != "OPN-1" || kr.GetTasks()[0].GetTitle() != "бэ" {
		t.Fatalf("bob keys: %v", kr.GetTasks())
	}
	if containsBytes(bob.lastBody, "секретная") || containsBytes(bob.lastBody, secret.GetId()) || containsBytes(bob.lastBody, "SEC-1") {
		t.Fatalf("bob keys leak: %s", bob.lastBody)
	}
	o.must(200, "GET", "/api/tasks/"+a.GetId()+"/keys?keys=SEC-1,OPN-1", nil, &kr)
	if len(kr.GetTasks()) != 2 {
		t.Fatalf("owner keys: %v", kr.GetTasks())
	}
	// The resolve needs the task itself: bob cannot ask through the secret task.
	bob.must(404, "GET", "/api/tasks/"+secret.GetId()+"/keys?keys=OPN-1", nil, nil)

	// Reverse hidden: a SEC task mentions OPN-1; bob, on OPN-1, does not see that row.
	s2 := createTask(t, o, closed.GetId(), &v1.CreateTaskRequest{Title: "тайная вторая", Description: "see OPN-1"}, 201)
	if got := mentionOthers(getTask(t, o, b.GetId())); !slices.Equal(got, sortedIDs(a.GetId(), s2.GetId())) {
		t.Fatalf("owner on OPN-1: %v", got)
	}
	if got := mentionOthers(getTask(t, bob, b.GetId())); !slices.Equal(got, sortedIDs(a.GetId())) {
		t.Fatalf("bob on OPN-1: %v", got)
	}
	if containsBytes(bob.lastBody, "тайная вторая") || containsBytes(bob.lastBody, s2.GetId()) {
		t.Fatalf("bob on OPN-1 leaks the mentioning task: %s", bob.lastBody)
	}

	// A manual relation wins: no mention row on top of it.
	o.must(200, "PUT", "/api/tasks/"+a.GetId()+"/relations", &v1.SetTaskRelationRequest{
		Kind: v1.TaskRelationKind_TASK_RELATION_KIND_RELATES, RelatedId: c.GetId()}, nil)
	if got := mentionOthers(getTask(t, o, a.GetId())); !slices.Equal(got, sortedIDs(b.GetId(), secret.GetId())) {
		t.Fatalf("with a manual relation: %v", got)
	}

	// Lifecycle. OPN-1 is in the description and the comment: dropping it from the description
	// keeps the relation; editing the comment drops SEC-1; deleting the comment drops the rest.
	empty := ""
	patchTask(t, bob, a.GetId(), &v1.UpdateTaskRequest{Description: &empty}, 200)
	if got := mentionOthers(getTask(t, o, a.GetId())); !slices.Equal(got, sortedIDs(b.GetId(), secret.GetId())) {
		t.Fatalf("after the description: %v", got)
	}
	o.must(200, "PATCH", "/api/messages/"+mid, &v1.UpdateMessageRequest{Content: "only OPN-1 now"}, nil)
	if got := mentionOthers(getTask(t, o, a.GetId())); !slices.Equal(got, sortedIDs(b.GetId())) {
		t.Fatalf("after the comment edit: %v", got)
	}
	o.must(204, "DELETE", "/api/messages/"+mid, nil, nil)
	if got := mentionOthers(getTask(t, o, a.GetId())); len(got) != 0 {
		t.Fatalf("after the comment deletion: %v", got)
	}
	if got := mentionOthers(getTask(t, o, b.GetId())); !slices.Equal(got, sortedIDs(s2.GetId())) {
		t.Fatalf("OPN-1 after the deletion: %v", got)
	}

	// An editor who does not see a target keeps what the text already had while its key stays
	// (a typo fix must not unlink the tasks), cannot add one, and still never reads it.
	d := createTask(t, o, open.GetId(), &v1.CreateTaskRequest{Title: "дэ", Description: "needs SEC-1 and OPN-2",
		Assignees: []*v1.TaskAssigneeInput{{UserId: bob.id}}}, 201) // an assignee may edit it
	fixed := "needs SEC-1 and OPN-2, typo fixed"
	patchTask(t, bob, d.GetId(), &v1.UpdateTaskRequest{Description: &fixed}, 200)
	if got := mentionOthers(getTask(t, o, d.GetId())); !slices.Equal(got, sortedIDs(c.GetId(), secret.GetId())) {
		t.Fatalf("after another editor: %v", got)
	}
	if got := mentionOthers(getTask(t, bob, d.GetId())); !slices.Equal(got, sortedIDs(c.GetId())) || containsBytes(bob.lastBody, secret.GetId()) {
		t.Fatalf("the editor reads: %v", got)
	}
	gone := "needs OPN-2"
	patchTask(t, bob, d.GetId(), &v1.UpdateTaskRequest{Description: &gone}, 200)
	patchTask(t, bob, d.GetId(), &v1.UpdateTaskRequest{Description: &fixed}, 200)
	if got := mentionOthers(getTask(t, o, d.GetId())); !slices.Equal(got, sortedIDs(c.GetId())) {
		t.Fatalf("a key put back by one who does not see the task: %v", got)
	}
}

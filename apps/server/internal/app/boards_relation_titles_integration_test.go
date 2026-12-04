//go:build integration

package app_test

import (
	"encoding/json"
	"net/url"
	"slices"
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// TestRelationTitlesWithoutAccess (CBF-248, ADR-0182): a person who sees a task but not the
// task related to it gets that task as a LockedTask — key, title, status icon and nothing else
// — while the task itself stays closed (404); the related board's «названия в связях» off
// sends nothing of it; a viewer with access gets the old shape; the setting is MANAGE_BOARD's;
// the editor of their own task removes the relation to the locked one.
func TestRelationTitlesWithoutAccess(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	carol := register(t, invite(t, o, wid))
	open := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Общая", Key: "OPN"}, 201)
	closed := createBoard(t, o, wid, &v1.CreateBoardRequest{Name: "Закрытая", Key: "SEC", IsPrivate: true,
		Template: v1.BoardTemplate_BOARD_TEMPLATE_DEVELOPMENT}, 201)
	if !closed.GetRelationTitles() {
		t.Fatal("relation_titles is off by default")
	}
	mine := createTask(t, bob, open.GetId(), &v1.CreateTaskRequest{Title: "моя задача"}, 201)
	secret := createTask(t, o, closed.GetId(), &v1.CreateTaskRequest{Title: "секретная",
		Description: "тайное описание", Assignees: []*v1.TaskAssigneeInput{{UserId: carol.id}}}, 201)
	blocker := createTask(t, o, closed.GetId(), &v1.CreateTaskRequest{Title: "блокер"}, 201)
	o.must(200, "PUT", "/api/tasks/"+mine.GetId()+"/relations", &v1.SetTaskRelationRequest{
		Kind: v1.TaskRelationKind_TASK_RELATION_KIND_RELATES, RelatedId: secret.GetId()}, nil)
	o.must(200, "PUT", "/api/tasks/"+blocker.GetId()+"/relations", &v1.SetTaskRelationRequest{
		Kind: v1.TaskRelationKind_TASK_RELATION_KIND_BLOCKS, RelatedId: mine.GetId()}, nil)

	// Bob: no Related, two LockedTask rows with exactly the allowed fields.
	r := getTask(t, bob, mine.GetId())
	if len(r.GetRelated()) != 0 || len(r.GetTask().GetRelations()) != 2 {
		t.Fatalf("related %v relations %v", r.GetRelated(), r.GetTask().GetRelations())
	}
	locked := r.GetLockedRelated()
	if len(locked) != 2 {
		t.Fatalf("locked_related: %v", locked)
	}
	i := slices.IndexFunc(locked, func(x *v1.LockedTask) bool { return x.GetId() == secret.GetId() })
	if i < 0 || locked[i].GetKey() != secret.GetKey() || locked[i].GetTitle() != "секретная" ||
		locked[i].GetStatusType() == v1.BoardStatusType_BOARD_STATUS_TYPE_UNSPECIFIED || locked[i].GetStatusName() == "" {
		t.Fatalf("the locked secret: %v", locked)
	}
	var raw struct {
		LockedRelated []map[string]json.RawMessage `json:"lockedRelated"`
	}
	if err := json.Unmarshal(bob.lastBody, &raw); err != nil {
		t.Fatal(err)
	}
	allowed := []string{"id", "key", "title", "statusName", "statusType", "statusColor", "statusIcon"}
	for _, x := range raw.LockedRelated {
		for k := range x {
			if !slices.Contains(allowed, k) {
				t.Fatalf("a locked row carries %q: %s", k, bob.lastBody)
			}
		}
	}
	for _, bad := range []string{"тайное описание", carol.id, closed.GetName(), closed.GetId()} {
		if containsBytes(bob.lastBody, bad) {
			t.Fatalf("the answer leaks %q: %s", bad, bob.lastBody)
		}
	}
	// The task itself stays closed.
	bob.must(404, "GET", "/api/tasks/"+secret.GetId(), nil, nil)
	bob.must(404, "GET", "/api/t/"+secret.GetKey(), nil, nil)

	// The owner sees both: the old shape, nothing locked.
	if ro := getTask(t, o, mine.GetId()); len(ro.GetRelated()) != 2 || len(ro.GetLockedRelated()) != 0 {
		t.Fatalf("a viewer with access: related %d locked %d", len(ro.GetRelated()), len(ro.GetLockedRelated()))
	}

	// The setting: MANAGE_BOARD only; off — nothing of the hidden tasks.
	off, on := false, true
	patchBoard(t, bob, closed.GetId(), &v1.UpdateBoardRequest{RelationTitles: &off}, 404)
	patchBoard(t, bob, open.GetId(), &v1.UpdateBoardRequest{RelationTitles: &off}, 403)
	if patchBoard(t, o, closed.GetId(), &v1.UpdateBoardRequest{RelationTitles: &off}, 200).GetRelationTitles() {
		t.Fatal("PATCH answer relation_titles true")
	}
	r = getTask(t, bob, mine.GetId())
	if len(r.GetLockedRelated()) != 0 || len(r.GetRelated()) != 0 || len(r.GetTask().GetRelations()) != 2 {
		t.Fatalf("setting off: locked %v related %v", r.GetLockedRelated(), r.GetRelated())
	}
	for _, bad := range []string{"секретная", "блокер", secret.GetKey(), blocker.GetKey()} {
		if containsBytes(bob.lastBody, bad) {
			t.Fatalf("setting off: the answer names %q: %s", bad, bob.lastBody)
		}
	}
	// A task-scoped member (ADR-0059: carol is invited on one card of the closed board) gets the
	// same row of another card of that board — and nothing with the setting off (ADR-0182).
	o.must(200, "PUT", "/api/tasks/"+secret.GetId()+"/relations", &v1.SetTaskRelationRequest{
		Kind: v1.TaskRelationKind_TASK_RELATION_KIND_DUPLICATES, RelatedId: blocker.GetId()}, nil)
	if rc := getTask(t, carol, secret.GetId()); len(rc.GetLockedRelated()) != 0 || containsBytes(carol.lastBody, "блокер") {
		t.Fatalf("setting off, a task-scoped member: %s", carol.lastBody)
	}
	patchBoard(t, o, closed.GetId(), &v1.UpdateBoardRequest{RelationTitles: &on}, 200)
	rc := getTask(t, carol, secret.GetId())
	if l := rc.GetLockedRelated(); len(l) != 1 || l[0].GetId() != blocker.GetId() || l[0].GetTitle() != "блокер" {
		t.Fatalf("a task-scoped member: locked %v", l)
	}
	carol.must(404, "GET", "/api/tasks/"+blocker.GetId(), nil, nil)
	// A chain stops at the row: bob's task → secret → blocker tells bob nothing new of blocker
	// through secret (a LockedTask has no relations; the allowed keys are checked above).
	o.must(200, "DELETE", "/api/tasks/"+secret.GetId()+"/relations?kind=duplicates&related_id="+url.QueryEscape(blocker.GetId()), nil, nil)

	// Bob edits his task: he removes the locked relation; a relation that is not there is the
	// old refusal (no probe of hidden tasks).
	del := func(kind, other string, want int) {
		bob.must(want, "DELETE", "/api/tasks/"+mine.GetId()+"/relations?kind="+kind+"&related_id="+url.QueryEscape(other), nil, nil)
	}
	del("duplicates", secret.GetId(), 422)
	del("relates", secret.GetId(), 200)
	if r = getTask(t, bob, mine.GetId()); len(r.GetTask().GetRelations()) != 1 || len(r.GetLockedRelated()) != 1 ||
		r.GetLockedRelated()[0].GetId() != blocker.GetId() {
		t.Fatalf("after removal: relations %v locked %v", r.GetTask().GetRelations(), r.GetLockedRelated())
	}
	// The history of bob's task names the removed task only to those who see it (ADR-0091 §3,
	// ADR-0059): the board setting does not reach the history.
	bob.must(200, "GET", "/api/tasks/"+mine.GetId()+"/activity", nil, nil)
	if containsBytes(bob.lastBody, "секретная") || containsBytes(bob.lastBody, secret.GetKey()) {
		t.Fatalf("the history names the hidden task: %s", bob.lastBody)
	}
	o.must(200, "GET", "/api/tasks/"+mine.GetId()+"/activity", nil, nil)
	if !containsBytes(o.lastBody, "секретная") {
		t.Fatalf("the history of a viewer with access: %s", o.lastBody)
	}
	// The hidden blocker: removed from this side (its own endpoint is closed to bob).
	bob.must(404, "DELETE", "/api/tasks/"+blocker.GetId()+"/relations?kind=blocks&related_id="+url.QueryEscape(mine.GetId()), nil, nil)
	del("blocks", blocker.GetId(), 200)
	if r = getTask(t, bob, mine.GetId()); len(r.GetTask().GetRelations()) != 0 || len(r.GetLockedRelated()) != 0 {
		t.Fatalf("after removing the blocker: relations %v locked %v", r.GetTask().GetRelations(), r.GetLockedRelated())
	}
	// Adding one to a hidden task stays refused.
	bob.must(422, "PUT", "/api/tasks/"+mine.GetId()+"/relations", &v1.SetTaskRelationRequest{
		Kind: v1.TaskRelationKind_TASK_RELATION_KIND_RELATES, RelatedId: secret.GetId()}, nil)
}

func containsBytes(b []byte, s string) bool { return s != "" && strings.Contains(string(b), s) }

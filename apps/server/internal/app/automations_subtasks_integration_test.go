//go:build integration

package app_test

import (
	"strings"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// The subtasks_reached rule trigger (CBF-299): a status change of a live subtask makes an event
// on its parent; the parent's rules with the trigger fire when every live subtask that is not of
// a cancelled type has reached the level (backlog < unstarted < started < completed).

func onSubtasks(ty v1.BoardStatusType) *v1.RuleTrigger {
	return &v1.RuleTrigger{Kind: &v1.RuleTrigger_SubtasksReached_{SubtasksReached: &v1.RuleTrigger_SubtasksReached{StatusType: ty}}}
}

// subtaskBoard: a board of the dev flow — Todo / In Progress / Done plus «Ready to Deploy»
// (completed) and «Отменено» (cancelled). Returns the board, Done, Ready to Deploy, Отменено.
func subtaskBoard(t *testing.T, u musty, wsID, name, key string) (*v1.Board, string, string, string) {
	t.Helper()
	var r v1.BoardResponse
	u.must(201, "POST", "/api/workspaces/"+wsID+"/boards", &v1.CreateBoardRequest{Name: name, Key: key}, &r)
	add := func(name string, ty v1.BoardStatusType) string {
		u.must(201, "POST", "/api/boards/"+r.GetBoard().GetId()+"/statuses", &v1.CreateBoardStatusRequest{Name: name, Type: ty}, &r)
		for _, s := range r.GetBoard().GetStatuses() {
			if s.GetName() == name {
				return s.GetId()
			}
		}
		t.Fatalf("status %s not created", name)
		return ""
	}
	rtd := add("Ready to Deploy", v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED)
	cancelled := add("Отменено", v1.BoardStatusType_BOARD_STATUS_TYPE_CANCELLED)
	return r.GetBoard(), statusOf(r.GetBoard(), v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED), rtd, cancelled
}

func TestBoardRuleSubtasksReached(t *testing.T) {
	o, bob, ws, _ := setupTeam(t)
	wid := ws.GetId()
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE}) // automations
	// Every subtest has its own board: rules of one must not touch the others' parents.
	family := func(t *testing.T, key string, n int) (*v1.Board, *v1.Task, []*v1.Task, string, string, string) {
		t.Helper()
		b, done, rtd, cancelled := subtaskBoard(t, o, wid, "Board "+key, key)
		p := createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "Родитель"}, 201)
		var kids []*v1.Task
		for range n {
			kids = append(kids, createTask(t, o, b.GetId(), &v1.CreateTaskRequest{Title: "Подзадача", ParentId: p.GetId()}, 201))
		}
		return b, p, kids, done, rtd, cancelled
	}

	// The basic flow: all live subtasks reached COMPLETED → the rule acts on the parent; the lift
	// itself fires the parent's other rules (ADR-0060 chains) and TASK_UPDATE goes out.
	t.Run("all reached", func(t *testing.T) {
		b, p, kids, done, rtd, _ := family(t, "SBA", 2)
		r1 := createRule(t, o, b.GetId(), &v1.CreateBoardRuleRequest{Name: "Подзадачи готовы → RTD", Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED),
			Actions: []*v1.RuleAction{doStatus(rtd)}}, 201)
		r2 := createRule(t, o, b.GetId(), &v1.CreateBoardRuleRequest{Name: "Родитель в RTD → срочно", Trigger: onStatus(rtd),
			Actions: []*v1.RuleAction{doPriority(v1.TaskPriority_TASK_PRIORITY_URGENT)}}, 201)
		patchTask(t, o, kids[0].GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
		if s := getTask(t, o, p.GetId()).GetTask().GetStatusId(); s == rtd {
			t.Fatal("the parent moved before the last subtask")
		}
		if n := len(ruleRuns(t, o, r1.GetId())); n != 0 {
			t.Fatalf("runs before the last subtask: %d", n)
		}
		g := dialGW(t)
		g.identify(bob.token)
		patchTask(t, o, kids[1].GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
		got := getTask(t, o, p.GetId()).GetTask()
		if got.GetStatusId() != rtd {
			t.Fatalf("parent status %s, want Ready to Deploy", got.GetStatusId())
		}
		if got.GetPriority() != v1.TaskPriority_TASK_PRIORITY_URGENT {
			t.Fatalf("the lift fired no rule of the parent: %v", got.GetPriority())
		}
		acts := ruleActivities(t, o, p.GetId())
		if len(acts) != 2 || acts[0].GetKind() != "priority" || acts[1].GetKind() != "status" ||
			acts[0].GetRuleId() != r2.GetId() || acts[1].GetRuleId() != r1.GetId() || acts[1].GetActorId() != "" {
			t.Fatalf("parent journal: %v", acts)
		}
		if runs := ruleRuns(t, o, r1.GetId()); len(runs) != 1 || !runs[0].GetOk() || runs[0].GetTriggerKind() != "subtasks_reached" || runs[0].GetTaskId() != p.GetId() {
			t.Fatalf("runs: %v", runs)
		}
		g.wait("TASK_UPDATE of the parent", func(e *v1.DispatchEvent) bool {
			return e.GetTaskUpdate().GetTask().GetId() == p.GetId() && e.GetTaskUpdate().GetTask().GetStatusId() == rtd
		})
	})

	// The level is by status type: 3 Done + 1 Ready to Deploy are all COMPLETED and fire the
	// COMPLETED level; a level not every live subtask reached fires nothing.
	t.Run("level by type", func(t *testing.T) {
		b, p, kids, done, rtd, _ := family(t, "SBL", 4)
		r := createRule(t, o, b.GetId(), &v1.CreateBoardRuleRequest{Name: "Все завершены → Done", Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED),
			Actions: []*v1.RuleAction{doStatus(done)}}, 201)
		for _, k := range kids[:3] {
			patchTask(t, o, k.GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
		}
		patchTask(t, o, kids[3].GetId(), &v1.UpdateTaskRequest{StatusId: &rtd}, 200)
		if s := getTask(t, o, p.GetId()).GetTask().GetStatusId(); s != done {
			t.Fatalf("3 Done + 1 RTD must fire on COMPLETED: parent %s", s)
		}
		if runs := ruleRuns(t, o, r.GetId()); len(runs) != 1 || !runs[0].GetOk() {
			t.Fatalf("runs: %v", runs)
		}

		b2, p2, kids2, _, _, _ := family(t, "SBS", 2)
		doing := statusOf(b2, v1.BoardStatusType_BOARD_STATUS_TYPE_STARTED)
		r2 := createRule(t, o, b2.GetId(), &v1.CreateBoardRuleRequest{Name: "Все в работе", Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_STARTED),
			Actions: []*v1.RuleAction{doStatus(doing)}}, 201)
		patchTask(t, o, kids2[0].GetId(), &v1.UpdateTaskRequest{StatusId: &doing}, 200)
		if s := getTask(t, o, p2.GetId()).GetTask().GetStatusId(); s == doing {
			t.Fatal("fired while a live subtask is below the level")
		}
		if n := len(ruleRuns(t, o, r2.GetId())); n != 0 {
			t.Fatalf("runs below the level: %d", n)
		}
	})

	// A rollback of a subtask changes nothing: the condition no longer holds, the rule does not
	// run again, and what it did stays.
	t.Run("rollback changes nothing", func(t *testing.T) {
		b, p, kids, done, rtd, _ := family(t, "SBR", 2)
		createRule(t, o, b.GetId(), &v1.CreateBoardRuleRequest{Name: "Готовы → RTD", Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED),
			Actions: []*v1.RuleAction{doStatus(rtd)}}, 201)
		for _, k := range kids {
			patchTask(t, o, k.GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
		}
		doing := statusOf(b, v1.BoardStatusType_BOARD_STATUS_TYPE_STARTED)
		patchTask(t, o, kids[0].GetId(), &v1.UpdateTaskRequest{StatusId: &doing}, 200)
		if s := getTask(t, o, p.GetId()).GetTask().GetStatusId(); s != rtd {
			t.Fatalf("the parent rolled back: %s", s)
		}
	})

	// Cancelled subtasks do not count (and with none left, the trigger does not fire at all).
	t.Run("cancelled does not count", func(t *testing.T) {
		b, p, kids, done, rtd, cancelled := family(t, "SBC", 2)
		r := createRule(t, o, b.GetId(), &v1.CreateBoardRuleRequest{Name: "Последний живой готов", Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED),
			Actions: []*v1.RuleAction{doStatus(rtd)}}, 201)
		patchTask(t, o, kids[0].GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
		patchTask(t, o, kids[1].GetId(), &v1.UpdateTaskRequest{StatusId: &cancelled}, 200)
		if s := getTask(t, o, p.GetId()).GetTask().GetStatusId(); s != rtd {
			t.Fatalf("a cancelled subtask must not block: %s", s)
		}
		if runs := ruleRuns(t, o, r.GetId()); len(runs) != 1 || !runs[0].GetOk() {
			t.Fatalf("runs: %v", runs)
		}

		b2, p2, kids2, _, rtd2, cancelled2 := family(t, "SBD", 1)
		r2 := createRule(t, o, b2.GetId(), &v1.CreateBoardRuleRequest{Name: "Единственная отменена", Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED),
			Actions: []*v1.RuleAction{doStatus(rtd2)}}, 201)
		patchTask(t, o, kids2[0].GetId(), &v1.UpdateTaskRequest{StatusId: &cancelled2}, 200)
		if s := getTask(t, o, p2.GetId()).GetTask().GetStatusId(); s == rtd2 {
			t.Fatal("fired with no live subtask left")
		}
		if n := len(ruleRuns(t, o, r2.GetId())); n != 0 {
			t.Fatalf("runs with no live subtasks: %d", n)
		}
	})

	// Archived subtasks do not count either.
	t.Run("archived does not count", func(t *testing.T) {
		b, p, kids, done, rtd, _ := family(t, "SBK", 2)
		createRule(t, o, b.GetId(), &v1.CreateBoardRuleRequest{Name: "Живые готовы", Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED),
			Actions: []*v1.RuleAction{doStatus(rtd)}}, 201)
		o.must(200, "POST", "/api/tasks/"+kids[0].GetId()+"/archive", nil, nil)
		patchTask(t, o, kids[1].GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
		if s := getTask(t, o, p.GetId()).GetTask().GetStatusId(); s != rtd {
			t.Fatalf("an archived subtask must not block: %s", s)
		}
	})

	// Without the rule nothing changes (the default behaviour, CBF-299).
	t.Run("no rule nothing changes", func(t *testing.T) {
		_, p, kids, done, _, _ := family(t, "SBN", 1)
		patchTask(t, o, kids[0].GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
		if s := getTask(t, o, p.GetId()).GetTask().GetStatusId(); s == done {
			t.Fatal("the parent moved without a rule")
		}
		if acts := ruleActivities(t, o, p.GetId()); len(acts) != 0 {
			t.Fatalf("rule entries without a rule: %v", acts)
		}
	})

	// A failing action of the rule never rolls the subtask's change back (ADR-0060 §2): here the
	// approval gate of the parent refuses the move.
	t.Run("action error keeps the change", func(t *testing.T) {
		b, p, kids, done, _, _ := family(t, "SBE", 1)
		r := createRule(t, o, b.GetId(), &v1.CreateBoardRuleRequest{Name: "Согласование держит", Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED),
			Actions: []*v1.RuleAction{doStatus(done)}}, 201)
		o.must(200, "PUT", "/api/tasks/"+p.GetId()+"/approvers", &v1.SetTaskApproversRequest{UserIds: []string{bob.id}, Required: 1}, nil)
		k := patchTask(t, o, kids[0].GetId(), &v1.UpdateTaskRequest{StatusId: &done}, 200)
		if k.GetStatusId() != done {
			t.Fatalf("the subtask's change rolled back: %s", k.GetStatusId())
		}
		if s := getTask(t, o, p.GetId()).GetTask().GetStatusId(); s == done {
			t.Fatal("the parent moved through the gate")
		}
		runs := ruleRuns(t, o, r.GetId())
		if len(runs) != 1 || runs[0].GetOk() || !strings.HasPrefix(runs[0].GetError(), "set_status: TASK_APPROVAL_REQUIRED") {
			t.Fatalf("gate run: %v", runs)
		}
	})

	// Without a level, any status change of a live subtask fires.
	t.Run("any change", func(t *testing.T) {
		b, p, kids, _, rtd, _ := family(t, "SBY", 1)
		r := createRule(t, o, b.GetId(), &v1.CreateBoardRuleRequest{Name: "Любой перевод", Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_UNSPECIFIED),
			Actions: []*v1.RuleAction{doPriority(v1.TaskPriority_TASK_PRIORITY_HIGH)}}, 201)
		if patchTask(t, o, kids[0].GetId(), &v1.UpdateTaskRequest{StatusId: &rtd}, 200).GetStatusId() != rtd {
			t.Fatal("the subtask did not move")
		}
		if pr := getTask(t, o, p.GetId()).GetTask().GetPriority(); pr != v1.TaskPriority_TASK_PRIORITY_HIGH {
			t.Fatalf("any change must fire: %v", pr)
		}
		if runs := ruleRuns(t, o, r.GetId()); len(runs) != 1 || !runs[0].GetOk() {
			t.Fatalf("runs: %v", runs)
		}
	})

	// Validation: cancelled is not a level; the SUBTASKS feature must be on.
	t.Run("validation", func(t *testing.T) {
		b, _, _, done, rtd, _ := family(t, "SBV", 0)
		o.must(422, "POST", "/api/boards/"+b.GetId()+"/rules", &v1.CreateBoardRuleRequest{Name: "x",
			Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_CANCELLED), Actions: []*v1.RuleAction{doStatus(rtd)}}, nil)
		setBoardFeatures(t, b.GetId(), 1<<uint(v1.BoardFeature_BOARD_FEATURE_SUBTASKS))
		o.must(409, "POST", "/api/boards/"+b.GetId()+"/rules", &v1.CreateBoardRuleRequest{Name: "x",
			Trigger: onSubtasks(v1.BoardStatusType_BOARD_STATUS_TYPE_COMPLETED), Actions: []*v1.RuleAction{doStatus(done)}}, nil)
		if reason, _ := errReason(o.client); reason != "FEATURE_DISABLED" {
			t.Fatalf("subtasks feature reason %q", reason)
		}
		setBoardFeatures(t, b.GetId(), 0)
	})
}

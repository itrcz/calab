package boards

import (
	"context"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/notifications"
	"github.com/calaba/calaba/server/internal/perm"
)

// Task approvals (ADR-0049): approvers with a quorum; a task not approved cannot move forward.

// Approval limits and the 409 reason.
const (
	MaxApprovers       = 10
	MaxApprovalComment = 500
	// ReasonTaskApprovalRequired: 409 CONFLICT of a forward move of a task that is not
	// approved; ApiError.used = approvals, limit = the quorum.
	ReasonTaskApprovalRequired = "TASK_APPROVAL_REQUIRED"
	// MaxApprovalReminders: daily reminders of a pending vote (ADR-0049 §5).
	MaxApprovalReminders = 3
	// ReasonApprovalOverrideDenied: 403 of UpdateTaskRequest.override_approval without
	// MANAGE_BOARD on the task's board (ADR-0108).
	ReasonApprovalOverrideDenied = "APPROVAL_OVERRIDE_DENIED"
	// ReasonApprovalOnBehalfDenied: 403 of TaskApprovalRequest.on_behalf_of without
	// MANAGE_BOARD on the task's board (ADR-0108).
	ReasonApprovalOnBehalfDenied = "APPROVAL_ON_BEHALF_DENIED"
	// ReasonApproverDecided: 409 of an on-behalf vote over the approver's own decision
	// (ADR-0108): a manager never changes a personal vote.
	ReasonApproverDecided = "APPROVER_DECIDED"
)

// Journal kind of a status moved forward past an incomplete approval (ADR-0108).
const kindApprovalOverride = "approval_override"

// Why an approver is asked (task_approvers.notify_reason, ADR-0082).
const (
	reasonRequested   = "requested"    // became an approver
	reasonReRequested = "re_requested" // the task changed and the decided vote was reset
)

// approvalNotifyDelays: the allowed boards.approval_notify_delay_seconds (ADR-0082).
var approvalNotifyDelays = map[uint32]int32{0: 0, 60: 60, 300: 300, 900: 900, 1800: 1800, 3600: 3600}

// Stored approver states (task_approvers.state).
const (
	votePending  = "pending"
	voteApproved = "approved"
	voteRejected = "rejected"
)

var approverStates = map[string]v1.ApproverState{
	votePending:  v1.ApproverState_APPROVER_STATE_PENDING,
	voteApproved: v1.ApproverState_APPROVER_STATE_APPROVED,
	voteRejected: v1.ApproverState_APPROVER_STATE_REJECTED,
}

// Quorum is the number of approvals needed of n approvers: approval_required, 0 (or more than
// n) = all.
func Quorum(required, n int) int {
	if required <= 0 || required > n {
		return n
	}
	return required
}

// Tally sums up the votes of one task.
type Tally struct {
	Approvers, Approved, Rejected, Quorum int
}

// TallyOf counts stored vote states with the task's approval_required.
func TallyOf(states []string, required int) Tally {
	t := Tally{Approvers: len(states), Quorum: Quorum(required, len(states))}
	for _, s := range states {
		switch s {
		case voteApproved:
			t.Approved++
		case voteRejected:
			t.Rejected++
		}
	}
	return t
}

// State derives the task's approval state: NONE without approvers, REJECTED on any rejection
// (a veto), APPROVED with approvals ≥ the quorum, PENDING otherwise.
func (t Tally) State() v1.TaskApprovalState {
	switch {
	case t.Approvers == 0:
		return v1.TaskApprovalState_TASK_APPROVAL_STATE_NONE
	case t.Rejected > 0:
		return v1.TaskApprovalState_TASK_APPROVAL_STATE_REJECTED
	case t.Approved >= t.Quorum:
		return v1.TaskApprovalState_TASK_APPROVAL_STATE_APPROVED
	}
	return v1.TaskApprovalState_TASK_APPROVAL_STATE_PENDING
}

// Blocks reports whether the state holds a task back.
func (t Tally) Blocks() bool {
	s := t.State()
	return s == v1.TaskApprovalState_TASK_APPROVAL_STATE_PENDING || s == v1.TaskApprovalState_TASK_APPROVAL_STATE_REJECTED
}

// reset is the tally after every vote went back to pending.
func (t Tally) reset() Tally {
	t.Approved, t.Rejected = 0, 0
	return t
}

// Forward reports whether a move from → to goes "forward" (ADR-0049 §2): into a status with a
// greater position or into any COMPLETED status. The same status (order within the column) and
// CANCELLED are never forward. Between boards (a move to another board) positions do not
// compare: only entering COMPLETED from another type is forward.
func Forward(from, to sqlc.BoardStatus) bool {
	if from.ID == to.ID || to.Type == "cancelled" {
		return false
	}
	if from.BoardID != to.BoardID {
		return to.Type == "completed" && from.Type != "completed"
	}
	return to.Type == "completed" || to.Position > from.Position
}

// approvalGates: UpdateBoardRequest.approval_gate → boards.approval_gate_off (ADR-0160).
var approvalGates = map[v1.ApprovalGate]bool{v1.ApprovalGate_APPROVAL_GATE_HOLD: false, v1.ApprovalGate_APPROVAL_GATE_OFF: true}

// ApprovalGateProto is Board.approval_gate of boards.approval_gate_off.
func ApprovalGateProto(off bool) v1.ApprovalGate {
	if off {
		return v1.ApprovalGate_APPROVAL_GATE_OFF
	}
	return v1.ApprovalGate_APPROVAL_GATE_HOLD
}

// boardGate is checkApprovalGate on board boardID (the task's board, or the target board of a
// move): nil when the board's approval does not hold status changes (approval_gate_off,
// ADR-0160). The board is read only when the gate would refuse.
func boardGate(ctx context.Context, q *sqlc.Queries, boardID uuid.UUID, t Tally, from, to sqlc.BoardStatus) error {
	err := checkApprovalGate(t, from, to)
	if err == nil {
		return nil
	}
	off, qerr := q.BoardApprovalGateOff(ctx, boardID)
	if qerr != nil {
		return qerr
	}
	if off {
		return nil
	}
	return err
}

// checkApprovalGate is the one approval check of every status change (PATCH incl. kanban
// moves and list bulk actions, bots, moving to another board, deleting a status with
// move_to): 409 TASK_APPROVAL_REQUIRED when a task that is pending or rejected goes forward.
func checkApprovalGate(t Tally, from, to sqlc.BoardStatus) error {
	if !t.Blocks() || !Forward(from, to) {
		return nil
	}
	return approvalRequired(t)
}

// checkCreateGate: a new task with approvers cannot start in a COMPLETED status — its votes are
// all pending, the same 409 as the gate (lead decision on ADR-0049 §2) — unless the board's gate
// is off (ADR-0160).
func checkCreateGate(approvers int, required int16, st sqlc.BoardStatus, gateOff bool) error {
	if approvers == 0 || st.Type != "completed" || gateOff {
		return nil
	}
	return approvalRequired(TallyOf(make([]string, approvers), int(required)))
}

func approvalRequired(t Tally) error {
	msg := "the task needs approval: " + strconv.Itoa(t.Approved) + " of " + strconv.Itoa(t.Quorum)
	if t.Rejected > 0 {
		msg = "the task was rejected by an approver"
	}
	return httpx.Conflict(msg).WithDetails(ReasonTaskApprovalRequired, uint64(max(t.Approved, 0)), uint64(max(t.Quorum, 0))) //nolint:gosec // ≥ 0
}

// tallies loads the votes of tasks (one query) by task id.
func tallies(ctx context.Context, q *sqlc.Queries, ts []taskRow) (map[uuid.UUID]Tally, error) {
	out := make(map[uuid.UUID]Tally, len(ts))
	if len(ts) == 0 {
		return out, nil
	}
	ids := make([]uuid.UUID, len(ts))
	for i, t := range ts {
		ids[i] = t.ID
	}
	aps, err := q.ListTaskApprovers(ctx, ids)
	if err != nil {
		return nil, err
	}
	states := map[uuid.UUID][]string{}
	for _, a := range aps {
		states[a.TaskID] = append(states[a.TaskID], a.State)
	}
	for _, t := range ts {
		out[t.ID] = TallyOf(states[t.ID], int(t.ApprovalRequired))
	}
	return out, nil
}

func taskTally(ctx context.Context, q *sqlc.Queries, t taskRow) (Tally, error) {
	m, err := tallies(ctx, q, []taskRow{t})
	return m[t.ID], err
}

func approverProto(a sqlc.TaskApprover) *v1.TaskApprover {
	return &v1.TaskApprover{UserId: a.UserID.String(), State: approverStates[a.State], Comment: a.Comment,
		DecidedAt: tsp(a.DecidedAt), AddedBy: idp(a.AddedBy), AddedAt: timestamppb.New(a.AddedAt),
		RecordedBy: idp(a.RecordedBy), OnBehalf: a.OnBehalf}
}

// mayManageApprovals is the power of ADR-0108 (a status override, a vote on behalf): a human
// (not a bot, not a bot on behalf of its owner — the decision is a person's, ADR-0051 §5) with
// MANAGE_BOARD on the task's board, in a workspace that is not suspended. TaskBits never
// carry MANAGE_BOARD, so a task-scoped member never has it. reason: the 403's ApiError.reason.
func mayManageApprovals(r *http.Request, acc perm.BoardAccess, reason string) error {
	if isBot(r) {
		return auth.ErrBotNotAllowed
	}
	return manageBoardBits(acc, reason)
}

func manageBoardBits(acc perm.BoardAccess, reason string) error {
	if err := writable(acc); err != nil {
		return err
	}
	if !acc.Bits.Has(perm.ManageBoard) {
		return httpx.Forbidden("MANAGE_BOARD required").WithDetails(reason, 0, 0)
	}
	return nil
}

// mayOverrideApproval: UpdateTaskRequest.override_approval when the gate holds the move.
// CBF-74, ADR-0122: a bot acting on behalf of its owner (Calab-On-Behalf: owner, ADR-0106) may override
// too: the principal is the owner and acc is the owner's access, so the owner's MANAGE_BOARD
// decides; the journal marks the entry via the bot. A bot on its own and a bot acting for a
// consenting member (ADR-0111) stay refused; the vote on behalf (on_behalf_of) stays human-only.
func mayOverrideApproval(r *http.Request, acc perm.BoardAccess) error {
	if id := auth.MustFromContext(r.Context()); id.OnBehalf() && !id.IsBot && !id.ForMember {
		return manageBoardBits(acc, ReasonApprovalOverrideDenied)
	}
	return mayManageApprovals(r, acc, ReasonApprovalOverrideDenied)
}

// recordOverride journals a status moved forward past an incomplete approval (ADR-0108):
// "approval_override" with the statuses and the tally at that moment; never coalesced.
func recordOverride(ctx context.Context, q *sqlc.Queries, t taskRow, me uuid.UUID, tl Tally, from, to sqlc.BoardStatus, c *change) error {
	return c.record(ctx, q, t, me, kindApprovalOverride, nil, map[string]any{
		"from_status_id": from.ID.String(), "status_id": to.ID.String(),
		"approved": tl.Approved, "quorum": tl.Quorum, "rejected": tl.Rejected,
	})
}

// approversIn validates a requested approver list (ADR-0049 §1, ADR-0059, ADR-0076): ≤ 10
// distinct members, not guests nor bots, who see the board or will see it through the task
// (restricted boards too); required 0 = all, else ≤ their number.
func approversIn(ctx context.Context, q *sqlc.Queries, boardID uuid.UUID, raw []string, required uint32, field, reqField string) ([]uuid.UUID, int16, error) {
	if len(raw) > MaxApprovers {
		return nil, 0, httpx.Validation(field, "at most 10 approvers")
	}
	if int(required) > len(raw) {
		return nil, 0, httpx.Validation(reqField, "required approvals exceed the number of approvers")
	}
	res := perm.NewResolver(q)
	out := make([]uuid.UUID, 0, len(raw))
	for i, s := range raw {
		f := field + "[" + strconv.Itoa(i) + "]"
		u, err := uuid.Parse(strings.TrimSpace(s))
		if err != nil {
			return nil, 0, httpx.Validation(f, "invalid user id")
		}
		if slices.Contains(out, u) {
			return nil, 0, httpx.Validation(f, "duplicate approver")
		}
		usr, err := q.GetUser(ctx, u)
		if db.IsNotFound(err) {
			return nil, 0, httpx.Validation(f, "the user does not see this board")
		}
		if err != nil {
			return nil, 0, err
		}
		if usr.IsBot || usr.IsGuest {
			return nil, 0, httpx.Validation(f, "bots and guests cannot approve")
		}
		ok, err := mayInvite(ctx, q, res, boardID, u)
		if err != nil {
			return nil, 0, err
		}
		if !ok {
			return nil, 0, httpx.Validation(f, "the user does not see this board")
		}
		out = append(out, u)
	}
	return out, int16(required), nil //nolint:gosec // ≤ 10
}

// writeApprovers makes the task's approvers ids with the quorum required: those who stay keep
// their votes, removed ones lose them, new ones start pending. Returns the new approvers,
// the previous list and whether anything changed.
func writeApprovers(ctx context.Context, q *sqlc.Queries, t taskRow, ids []uuid.UUID, required int16, me *uuid.UUID) ([]uuid.UUID, []sqlc.TaskApprover, bool, error) {
	cur, err := q.ListTaskApprovers(ctx, []uuid.UUID{t.ID})
	if err != nil {
		return nil, nil, false, err
	}
	var removed, added []uuid.UUID
	for _, a := range cur {
		if !slices.Contains(ids, a.UserID) {
			removed = append(removed, a.UserID)
		}
	}
	for _, id := range ids {
		if !slices.ContainsFunc(cur, func(a sqlc.TaskApprover) bool { return a.UserID == id }) {
			added = append(added, id)
		}
	}
	if len(removed) > 0 {
		if err := q.DeleteTaskApprovers(ctx, sqlc.DeleteTaskApproversParams{TaskID: t.ID, UserIds: removed}); err != nil {
			return nil, nil, false, err
		}
	}
	for _, u := range added {
		if err := q.InsertTaskApprover(ctx, sqlc.InsertTaskApproverParams{TaskID: t.ID, UserID: u, AddedBy: me}); err != nil {
			return nil, nil, false, err
		}
	}
	changed := len(removed) > 0 || len(added) > 0 || required != t.ApprovalRequired
	if changed {
		if err := q.SetTaskApprovalRequired(ctx, sqlc.SetTaskApprovalRequiredParams{ID: t.ID, ApprovalRequired: required}); err != nil {
			return nil, nil, false, err
		}
	}
	return added, cur, changed, nil
}

func approverIDs(as []sqlc.TaskApprover) []uuid.UUID {
	out := make([]uuid.UUID, len(as))
	for i, a := range as {
		out[i] = a.UserID
	}
	return out
}

func voteStates(as []sqlc.TaskApprover) []string {
	out := make([]string, len(as))
	for i, a := range as {
		out[i] = a.State
	}
	return out
}

// notifyApprovers asks approvers for their vote (APPROVAL_REQUESTED, mandatory, ADR-0049 §5):
// after the board's approval_notify_delay_seconds (ADR-0082, the delivery worker), or at once
// when the delay is 0.
func (s *Service) notifyApprovers(ctx context.Context, q *sqlc.Queries, t taskRow, actor uuid.UUID, users []uuid.UUID, c *change) error {
	return s.askApprovers(ctx, q, t, actor, users, reasonRequested, c)
}

// askApprovers schedules (delay > 0) or sends the approval notice of users with reason
// (reasonRequested | reasonReRequested). The actor is never asked by their own change.
func (s *Service) askApprovers(ctx context.Context, q *sqlc.Queries, t taskRow, actor uuid.UUID, users []uuid.UUID, reason string, c *change) error {
	users = slices.DeleteFunc(slices.Clone(users), func(u uuid.UUID) bool { return u == actor })
	if len(users) == 0 {
		return nil
	}
	delay, err := q.BoardApprovalNotifyDelay(ctx, t.BoardID)
	if err != nil {
		return err
	}
	if delay > 0 {
		return q.ScheduleApprovalNotices(ctx, sqlc.ScheduleApprovalNoticesParams{TaskID: t.ID, UserIds: users, Delay: delay, Reason: reason})
	}
	return s.sendApprovalRequest(ctx, q, t, actor, users, reason == reasonReRequested, c)
}

// sendApprovalRequest subscribes the approvers who see the task and adds their
// APPROVAL_REQUESTED notice to c (sent after the commit).
func (s *Service) sendApprovalRequest(ctx context.Context, q *sqlc.Queries, t taskRow, actor uuid.UUID, users []uuid.UUID, reRequested bool, c *change) error {
	users, err := sees(ctx, q, t, users)
	if err != nil || len(users) == 0 {
		return err
	}
	if err := q.Subscribe(ctx, sqlc.SubscribeParams{TaskID: t.ID, UserIds: users}); err != nil {
		return err
	}
	from := len(c.notices)
	if err := decide(ctx, q, t, actor, notifications.TaskApprovalRequested, users, uuid.Nil, nil, c); err != nil {
		return err
	}
	for i := from; i < len(c.notices); i++ {
		c.notices[i].reRequested = reRequested
	}
	return nil
}

// notifyOutcome sends APPROVED / REJECTED: mandatory to the task's creator and lead assignee,
// by their task level to the other assignees and the subscribers (ADR-0049 §5).
func (s *Service) notifyOutcome(ctx context.Context, q *sqlc.Queries, t taskRow, actor uuid.UUID, kind notifications.TaskKind, c *change) error {
	mandatory := map[uuid.UUID]bool{}
	var users []uuid.UUID
	add := func(u uuid.UUID) {
		if !slices.Contains(users, u) {
			users = append(users, u)
		}
	}
	if t.CreatedBy != nil {
		mandatory[*t.CreatedBy] = true
		add(*t.CreatedBy)
	}
	as, err := q.ListTaskAssignees(ctx, []uuid.UUID{t.ID})
	if err != nil {
		return err
	}
	for _, a := range as {
		if a.IsLead {
			mandatory[a.UserID] = true
		}
		add(a.UserID)
	}
	subs, err := q.ListTaskSubscribers(ctx, t.ID)
	if err != nil {
		return err
	}
	for _, sb := range subs {
		add(sb.UserID)
	}
	if users, err = sees(ctx, q, t, users); err != nil {
		return err
	}
	// The creator and the lead get a subscription row (kept muted if they unsubscribed) so the
	// notice marks the task unread for them.
	var must []uuid.UUID
	for _, u := range users {
		if mandatory[u] {
			must = append(must, u)
		}
	}
	if len(must) > 0 {
		if err := q.Subscribe(ctx, sqlc.SubscribeParams{TaskID: t.ID, UserIds: must}); err != nil {
			return err
		}
	}
	return decide(ctx, q, t, actor, kind, users, uuid.Nil, mandatory, c)
}

// resetApprovals: the title, description or its attachments changed (ADR-0049 §3) — every
// vote goes back to pending, journal "approvals_reset"; the approvers whose decided vote was
// reset are asked again (re_requested, ADR-0082), pending ones keep their schedule.
func (s *Service) resetApprovals(ctx context.Context, q *sqlc.Queries, t taskRow, me uuid.UUID, c *change) error {
	aps, err := q.ListTaskApprovers(ctx, []uuid.UUID{t.ID})
	if err != nil {
		return err
	}
	tl := TallyOf(voteStates(aps), int(t.ApprovalRequired))
	if tl.Approved == 0 && tl.Rejected == 0 {
		return nil // nothing was decided: nothing to reset
	}
	reset, err := q.ResetTaskApprovals(ctx, t.ID)
	if err != nil {
		return err
	}
	if err := c.record(ctx, q, t, me, "approvals_reset", map[string]any{"approved": tl.Approved, "rejected": tl.Rejected}, nil); err != nil {
		return err
	}
	return s.askApprovers(ctx, q, t, me, reset, reasonReRequested, c)
}

// ---- handlers ----

// setApprovers: PUT /api/tasks/{id}/approvers — the full list and the quorum, by whoever may
// edit the task (ADR-0049 §4).
func (s *Service) setApprovers(w http.ResponseWriter, r *http.Request) error {
	var req v1.SetTaskApproversRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	me := uid(r)
	var c change
	var taskID uuid.UUID
	err := s.taskTx(r.Context(), &c, func(q *sqlc.Queries, tx pgx.Tx) error {
		t, acc, err := s.loadTask(r, tx, true)
		if err != nil {
			return err
		}
		taskID = t.ID
		if err := requireEdit(r.Context(), q, acc, t, me); err != nil {
			return err
		}
		if t.ArchivedAt != nil {
			return httpx.Conflict("the task is archived; restore it first")
		}
		ids, required, err := approversIn(r.Context(), q, t.BoardID, req.GetUserIds(), req.GetRequired(), "userIds", "required")
		if err != nil {
			return err
		}
		added, old, changed, err := writeApprovers(r.Context(), q, t, ids, required, &me)
		if err != nil || !changed {
			return err
		}
		// APPROVALS off (ADR-0058 §3): new approvers or a new quorum are refused (the
		// transaction rolls back); removing approvers and clearing the list stay allowed.
		sets := len(added) > 0 || (len(ids) > 0 && required != t.ApprovalRequired)
		if err := requireFeature(acc.DisabledFeatures, v1.BoardFeature_BOARD_FEATURE_APPROVALS, "userIds", sets); err != nil {
			return err
		}
		return s.approversChanged(r.Context(), q, t, me, old, ids, added, required, &c)
	})
	if err != nil {
		return err
	}
	s.publish(r.Context(), taskID, &c, false)
	return s.respondTask(w, r, taskID, http.StatusOK, false)
}

// approversChanged journals a change of the approver list (old → ids, quorum required), asks
// the added approvers and announces an approval it completes (removing a pending approver or
// lowering the quorum); such an entry carries approval_state "approved" (ADR-0060 trigger).
// The PUT route and the rule action set_approvers share it.
func (s *Service) approversChanged(ctx context.Context, q *sqlc.Queries, t taskRow, me uuid.UUID, old []sqlc.TaskApprover,
	ids, added []uuid.UUID, required int16, c *change) error {
	before := TallyOf(voteStates(old), int(t.ApprovalRequired))
	prevRequired := t.ApprovalRequired
	t.ApprovalRequired = required
	after, err := taskTally(ctx, q, t)
	if err != nil {
		return err
	}
	approved := after.State() == v1.TaskApprovalState_TASK_APPROVAL_STATE_APPROVED && before.State() != after.State()
	entry := map[string]any{"user_ids": idsJSON(ids), "required": int(required)}
	if approved {
		entry["approval_state"] = voteApproved
	}
	if err := c.record(ctx, q, t, me, "approvers",
		map[string]any{"user_ids": idsJSON(approverIDs(old)), "required": int(prevRequired)}, entry); err != nil {
		return err
	}
	if err := s.notifyApprovers(ctx, q, t, me, added, c); err != nil {
		return err
	}
	if approved {
		return s.notifyOutcome(ctx, q, t, me, notifications.TaskApproved, c)
	}
	return nil
}

var decisionStates = map[v1.TaskApprovalDecision]string{
	v1.TaskApprovalDecision_TASK_APPROVAL_DECISION_APPROVE:  voteApproved,
	v1.TaskApprovalDecision_TASK_APPROVAL_DECISION_REJECT:   voteRejected,
	v1.TaskApprovalDecision_TASK_APPROVAL_DECISION_WITHDRAW: votePending,
}

// vote: POST /api/tasks/{id}/approval — the caller's own vote (ADR-0049 §3), or with
// on_behalf_of a manager's approval for an approver / its withdrawal (ADR-0108).
func (s *Service) vote(w http.ResponseWriter, r *http.Request) error {
	var req v1.TaskApprovalRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	state, ok := decisionStates[req.GetDecision()]
	if !ok {
		return httpx.Validation("decision", "decision must be APPROVE, REJECT or WITHDRAW")
	}
	comment := strings.TrimSpace(req.GetComment())
	if utf8.RuneCountInString(comment) > MaxApprovalComment {
		return httpx.Validation("comment", "comment must be at most 500 characters")
	}
	if state == voteRejected && comment == "" {
		return httpx.Validation("comment", "a rejection needs a comment")
	}
	if state == votePending {
		comment = ""
	}
	me := uid(r)
	// ADR-0108: a manager records an approval for an approver, or withdraws one so recorded.
	target, onBehalf := me, false
	if raw := strings.TrimSpace(req.GetOnBehalfOf()); raw != "" {
		u, err := uuid.Parse(raw)
		if err != nil {
			return httpx.Validation("onBehalfOf", "invalid user id")
		}
		target, onBehalf = u, u != me
	}
	if onBehalf && state == voteRejected {
		return httpx.Validation("decision", "a rejection is the approver's own decision")
	}
	var c change
	var taskID uuid.UUID
	err := s.taskTx(r.Context(), &c, func(q *sqlc.Queries, tx pgx.Tx) error {
		t, acc, err := s.loadTask(r, tx, true)
		if err != nil {
			return err
		}
		taskID = t.ID
		if err := writable(acc); err != nil {
			return err
		}
		if err := humansOnly(r.Context(), acc.HumansOnly, t.ParentID); err != nil { // ADR-0171
			return err
		}
		if onBehalf {
			if err := mayManageApprovals(r, acc, ReasonApprovalOnBehalfDenied); err != nil {
				return err
			}
		}
		if t.ArchivedAt != nil {
			return httpx.Conflict("the task is archived; restore it first")
		}
		aps, err := q.ListTaskApprovers(r.Context(), []uuid.UUID{t.ID})
		if err != nil {
			return err
		}
		i := slices.IndexFunc(aps, func(a sqlc.TaskApprover) bool { return a.UserID == target })
		if i < 0 {
			if onBehalf {
				return httpx.Validation("onBehalfOf", "not an approver of the task")
			}
			return httpx.Forbidden("only an approver of the task may vote")
		}
		mine := aps[i]
		var recordedBy *uuid.UUID
		if onBehalf {
			// A manager never changes the approver's own decision: approve over a pending vote,
			// withdraw only an approval recorded on behalf.
			switch {
			case state == voteApproved && mine.State == voteApproved && mine.OnBehalf,
				state == votePending && mine.State == votePending:
				return nil
			case state == voteApproved && mine.State != votePending,
				state == votePending && !mine.OnBehalf:
				return httpx.Conflict("the approver decided themselves").WithDetails(ReasonApproverDecided, 0, 0)
			}
			if state == voteApproved {
				recordedBy = &me
			}
		} else if mine.State == state && mine.Comment == comment && !mine.OnBehalf {
			return nil
		}
		// APPROVALS off (ADR-0058 §3): no new decisions; withdrawing one stays allowed.
		if err := requireFeature(acc.DisabledFeatures, v1.BoardFeature_BOARD_FEATURE_APPROVALS, "decision", state != votePending); err != nil {
			return err
		}
		before := TallyOf(voteStates(aps), int(t.ApprovalRequired))
		if err := q.SetApproverVote(r.Context(), sqlc.SetApproverVoteParams{State: state, Comment: comment, OnBehalf: recordedBy != nil, RecordedBy: recordedBy,
			TaskID: t.ID, UserID: target}); err != nil {
			return err
		}
		aps[i].State = state
		after := TallyOf(voteStates(aps), int(t.ApprovalRequired))
		if err := q.TouchTask(r.Context(), t.ID); err != nil {
			return err
		}
		// The decision of the task, if this vote makes one (the rule trigger approval_changed).
		outcome := ""
		switch {
		case state == voteRejected && mine.State != voteRejected:
			outcome = voteRejected
		case after.State() == v1.TaskApprovalState_TASK_APPROVAL_STATE_APPROVED && before.State() != after.State():
			outcome = voteApproved
		}
		// The entry's actor is who acted; user_id is whose vote changed. on_behalf marks a vote
		// a manager recorded or withdrew for the approver (ADR-0108); before.on_behalf (and
		// recorded_by, unless that account is gone) an approval that was so recorded.
		entry := map[string]any{"user_id": target.String(), "state": state, "comment": comment}
		if outcome != "" {
			entry["approval_state"] = outcome
		}
		if onBehalf {
			entry["on_behalf"] = true
		}
		prev := map[string]any{"user_id": target.String(), "state": mine.State, "comment": mine.Comment}
		if mine.OnBehalf {
			prev["on_behalf"] = true
			if mine.RecordedBy != nil {
				prev["recorded_by"] = mine.RecordedBy.String()
			}
		}
		if err := c.record(r.Context(), q, t, me, "approval", prev, entry); err != nil {
			return err
		}
		if err := q.Subscribe(r.Context(), sqlc.SubscribeParams{TaskID: t.ID, UserIds: []uuid.UUID{me}}); err != nil {
			return err
		}
		if onBehalf && state == voteApproved {
			if err := s.notifyAddressed(r.Context(), q, t, me, notifications.TaskApprovedOnBehalf, []uuid.UUID{target}, nil, &c); err != nil {
				return err
			}
		}
		switch outcome {
		case voteRejected:
			return s.notifyOutcome(r.Context(), q, t, me, notifications.TaskRejected, &c)
		case voteApproved:
			return s.notifyOutcome(r.Context(), q, t, me, notifications.TaskApproved, &c)
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.publish(r.Context(), taskID, &c, false)
	return s.respondTask(w, r, taskID, http.StatusOK, false)
}

// ---- reminders ----

// remindBatch bounds one reminder pass (the next pass continues).
const remindBatch = 500

// Remind sends the daily APPROVAL_REQUESTED reminder of votes pending for 24 h (≤ 3 per vote,
// ADR-0049 §5; the boards sweeper) and returns how many votes it reminded of.
func (s *Service) Remind(ctx context.Context) (int, error) {
	total := 0
	for range 20 {
		due, err := s.db.Q.DueApprovalReminders(ctx, remindBatch)
		if err != nil || len(due) == 0 {
			return total, err
		}
		var order []uuid.UUID
		byTask := map[uuid.UUID][]uuid.UUID{}
		for _, d := range due {
			if _, ok := byTask[d.TaskID]; !ok {
				order = append(order, d.TaskID)
			}
			byTask[d.TaskID] = append(byTask[d.TaskID], d.UserID)
		}
		for _, id := range order {
			var c change
			claimed := 0
			err := s.tx(ctx, func(q *sqlc.Queries, tx pgx.Tx) error {
				t, ok, err := taskByID(ctx, tx, id, true)
				if err != nil || !ok {
					return err
				}
				users, err := q.ClaimApprovalReminders(ctx, sqlc.ClaimApprovalRemindersParams{TaskID: id, UserIds: byTask[id]})
				if err != nil || len(users) == 0 {
					return err
				}
				claimed = len(users)
				if users, err = sees(ctx, q, t, users); err != nil || len(users) == 0 {
					return err
				}
				return decide(ctx, q, t, uuid.Nil, notifications.TaskApprovalRequested, users, uuid.Nil, nil, &c)
			})
			if err != nil {
				return total, err
			}
			s.sendNotices(ctx, id, c.notices)
			total += claimed
		}
		if len(due) < remindBatch {
			break
		}
	}
	return total, nil
}

func (s *Service) remindLogged(ctx context.Context) {
	if n, err := s.Remind(ctx); err != nil && ctx.Err() == nil {
		slog.WarnContext(ctx, "boards: approval reminders", "err", err)
	} else if n > 0 {
		slog.InfoContext(ctx, "boards: approval reminders sent", "count", n)
	}
}

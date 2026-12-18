package boards

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/messages"
	"github.com/calaba/calaba/server/internal/notifications"
	"github.com/calaba/calaba/server/internal/perm"
)

// notice is one notification of a user about a task (ADR-0042 §4).
type notice struct {
	user    uuid.UUID
	kind    notifications.TaskKind
	actor   uuid.UUID
	message uuid.UUID
	// text / rule: the message of an automation rule (TaskRule, ADR-0060).
	text string
	rule uuid.UUID
	// reRequested: APPROVAL_REQUESTED after the recipient's decided vote was reset (ADR-0082).
	reRequested bool
	// dueOn / daysLeft: DUE_SOON, OVERDUE and DUE_CHANGED (ADR-0089).
	dueOn    string
	daysLeft int32
	// activity: the history entry the notice is about (STATUS, ASSIGNED, UNASSIGNED; CBF-322),
	// set by linkActivities after the change.
	activity uuid.UUID
	// reply: a COMMENT that replies to a message of the recipient (CBF-331).
	reply bool
}

// noticeActivity: the journal kinds of the entry a notice kind is about (CBF-322: the inbox
// opens «История» on it). An assignee added with a new task is in its "created" entry.
var noticeActivity = map[notifications.TaskKind][]string{
	notifications.TaskStatus:     {"status"},
	notifications.TaskAssigned:   {"assignees", "created"},
	notifications.TaskUnassigned: {"assignees"},
}

// linkActivities points the notices of taskID at the stored journal entries of the change they
// are about: the last entry of the task of a matching kind (one change writes one entry of a
// kind). A no-op change (merged back to where it was) stores none: the notice has no entry.
func (c *change) linkActivities(taskID uuid.UUID) {
	for i := range c.notices {
		n := &c.notices[i]
		kinds := noticeActivity[n.kind]
		if len(kinds) == 0 || n.activity != uuid.Nil {
			continue
		}
		for _, j := range slices.Backward(c.journal) {
			if j.task == taskID && j.row != nil && slices.Contains(kinds, j.row.Kind) {
				n.activity = j.row.ID
				break
			}
		}
	}
}

func actsOf(acts []sqlc.TaskActivity, taskID uuid.UUID) []sqlc.TaskActivity {
	var out []sqlc.TaskActivity
	for _, a := range acts {
		if a.TaskID == taskID {
			out = append(out, a)
		}
	}
	return out
}

// sees keeps the users who see the task (ADR-0059, ADR-0076: perm.TaskBits ≠ 0 — the board's
// viewers and, on a task-scoped board, the task's own assignees, approvers and watchers — and
// its create-only author, ADR-0115 — while it is live: taskBitsOf).
func sees(ctx context.Context, q *sqlc.Queries, t taskRow, users []uuid.UUID) ([]uuid.UUID, error) {
	res := perm.NewResolver(q)
	out := make([]uuid.UUID, 0, len(users))
	for _, u := range users {
		acc, err := res.Board(ctx, t.BoardID, u)
		if err != nil && err != perm.ErrNoBoard { //nolint:errorlint // sentinel from the resolver
			return nil, err
		}
		if err != nil || acc.Archived {
			continue
		}
		bits, err := taskBitsOf(ctx, q, acc, t, u)
		if err != nil {
			return nil, err
		}
		if bits != 0 {
			out = append(out, u)
		}
	}
	return out, nil
}

// decide applies the users' task levels to candidates of one kind and marks the notified ones.
func decide(ctx context.Context, q *sqlc.Queries, t taskRow, actor uuid.UUID, kind notifications.TaskKind, users []uuid.UUID, msg uuid.UUID, mandatory map[uuid.UUID]bool, c *change) error {
	users = slices.DeleteFunc(slices.Clone(users), func(u uuid.UUID) bool { return u == actor })
	if len(users) == 0 {
		return nil
	}
	subs, err := q.ListTaskSubscribers(ctx, t.ID)
	if err != nil {
		return err
	}
	sub := map[uuid.UUID]sqlc.TaskSubscriber{}
	for _, s := range subs {
		sub[s.UserID] = s
	}
	levels, err := q.GetTaskLevel(ctx, sqlc.GetTaskLevelParams{UserIds: users, WorkspaceID: t.WorkspaceID})
	if err != nil {
		return err
	}
	var hit []uuid.UUID
	for _, l := range levels {
		s, subscribed := sub[l.UserID]
		f := notifications.TaskFacts{Kind: kind, Level: notifications.LevelFromDB(l.TaskLevel, v1.NotificationLevel_NOTIFICATION_LEVEL_ALL),
			Subscribed: subscribed, Muted: s.Muted, Workspace: l.Muted, Mandatory: mandatory[l.UserID],
			Off: slices.Contains(l.TaskNotifyOff, string(kind))}
		if !notifications.TaskNotifies(f) {
			continue
		}
		if slices.ContainsFunc(c.notices, func(n notice) bool { return n.user == l.UserID }) {
			continue // one notice per user and change (the first reason wins)
		}
		hit = append(hit, l.UserID)
		c.notices = append(c.notices, notice{user: l.UserID, kind: kind, actor: actor, message: msg})
	}
	if len(hit) == 0 {
		return nil
	}
	return q.MarkNotified(ctx, sqlc.MarkNotifiedParams{TaskID: t.ID, UserIds: hit})
}

// notifyDirect subscribes and notifies assigned and mentioned users who see the board.
func (s *Service) notifyDirect(ctx context.Context, q *sqlc.Queries, t taskRow, actor uuid.UUID, assigned, mentioned []uuid.UUID, msg uuid.UUID, c *change) error {
	for _, g := range []struct {
		users []uuid.UUID
		kind  notifications.TaskKind
	}{{assigned, notifications.TaskAssigned}, {mentioned, notifications.TaskMentioned}} {
		if len(g.users) == 0 {
			continue
		}
		users, err := sees(ctx, q, t, g.users)
		if err != nil {
			return err
		}
		if len(users) == 0 {
			continue
		}
		if err := q.Subscribe(ctx, sqlc.SubscribeParams{TaskID: t.ID, UserIds: users}); err != nil {
			return err
		}
		if err := decide(ctx, q, t, actor, g.kind, users, msg, nil, c); err != nil {
			return err
		}
	}
	return nil
}

// notifySubscribers notifies the subscribers of a task (comment / status) by their levels.
func (s *Service) notifySubscribers(ctx context.Context, q *sqlc.Queries, t taskRow, actor uuid.UUID, kind notifications.TaskKind, msg uuid.UUID, c *change) error {
	subs, err := q.ListTaskSubscribers(ctx, t.ID)
	if err != nil {
		return err
	}
	users := make([]uuid.UUID, 0, len(subs))
	for _, sb := range subs {
		users = append(users, sb.UserID)
	}
	if users, err = sees(ctx, q, t, users); err != nil {
		return err
	}
	return decide(ctx, q, t, actor, kind, users, msg, nil, c)
}

// notifyAddressed notifies users of a kind addressed to them (ADR-0089 §1: UNASSIGNED,
// WATCHER_ADDED, DUE_SOON, OVERDUE) who see the task, without subscribing them; set fills the
// details of the notices made.
func (s *Service) notifyAddressed(ctx context.Context, q *sqlc.Queries, t taskRow, actor uuid.UUID, kind notifications.TaskKind, users []uuid.UUID, set func(*notice), c *change) error {
	if len(users) == 0 {
		return nil
	}
	users, err := sees(ctx, q, t, users)
	if err != nil || len(users) == 0 {
		return err
	}
	from := len(c.notices)
	if err := decide(ctx, q, t, actor, kind, users, uuid.Nil, nil, c); err != nil {
		return err
	}
	c.fill(from, set)
	return nil
}

// notifyChange notifies the subscribers of a change of a field (ADR-0089 §1: DUE_CHANGED,
// PRIORITY, MILESTONE, MOVED, EDITED, ATTACHMENT, ARCHIVED); set fills the details.
func (s *Service) notifyChange(ctx context.Context, q *sqlc.Queries, t taskRow, actor uuid.UUID, kind notifications.TaskKind, set func(*notice), c *change) error {
	from := len(c.notices)
	if err := s.notifySubscribers(ctx, q, t, actor, kind, uuid.Nil, c); err != nil {
		return err
	}
	c.fill(from, set)
	return nil
}

// fill applies set to the notices made since index from.
func (c *change) fill(from int, set func(*notice)) {
	if set == nil {
		return
	}
	for i := from; i < len(c.notices); i++ {
		set(&c.notices[i])
	}
}

// markReply flags the COMMENT notice of the author of the message the comment replies to
// (CBF-331: the inbox shows a direct reply first). A reply to a deleted message flags none.
func markReply(ctx context.Context, q *sqlc.Queries, msg sqlc.Message, c *change) error {
	if msg.ReplyToID == nil || !slices.ContainsFunc(c.notices, func(n notice) bool { return n.kind == notifications.TaskComment }) {
		return nil
	}
	to, err := q.GetMessage(ctx, *msg.ReplyToID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	for i := range c.notices {
		if c.notices[i].kind == notifications.TaskComment && c.notices[i].user == to.AuthorID {
			c.notices[i].reply = true
		}
	}
	return nil
}

// unassigned: the users removed from the assignees or from the lead (ADR-0089 UNASSIGNED).
func unassigned(old []sqlc.TaskAssignee, in []*v1.TaskAssigneeInput) []uuid.UUID {
	next := map[string]bool{}
	for _, a := range in {
		next[a.GetUserId()] = a.GetIsLead()
	}
	var out []uuid.UUID
	for _, a := range old {
		lead, stays := next[a.UserID.String()]
		if !stays || (a.IsLead && !lead) {
			out = append(out, a.UserID)
		}
	}
	return out
}

// sendNotices sends every notified user the task as they see it, with the notice.
func (s *Service) sendNotices(ctx context.Context, taskID uuid.UUID, ns []notice) {
	if len(ns) == 0 {
		return
	}
	t, ok, err := taskByID(ctx, s.db.Pool, taskID, false)
	if err != nil || !ok {
		return
	}
	pbs := make([]*v1.Task, len(ns))
	tns := make([]*v1.TaskNotice, len(ns))
	for i, n := range ns {
		ps, err := tasksProto(ctx, s.db.Q, []taskRow{t}, n.user)
		if err != nil {
			return
		}
		pbs[i] = ps[0]
		tn := &v1.TaskNotice{Kind: n.kind.Notice()}
		if n.actor != uuid.Nil { // the approval reminder has no actor
			tn.ActorId = n.actor.String()
		}
		if n.message != uuid.Nil {
			tn.MessageId = n.message.String()
		}
		tn.ReRequested, tn.Reply = n.reRequested, n.reply
		tn.DueOn, tn.DaysLeft = n.dueOn, n.daysLeft
		if n.activity != uuid.Nil {
			tn.ActivityId = n.activity.String()
		}
		if n.text != "" && n.rule == uuid.Nil { // the details of an ADR-0089 notice
			tn.Text = n.text
		}
		if n.rule != uuid.Nil {
			tn.Text, tn.RuleId = n.text, n.rule.String()
		}
		tns[i] = tn
	}
	s.logNotices(ctx, t.ID, ns, tns)
	var boardName *string // read once, for the first relayed notice
	for i, n := range ns {
		s.ev.User(ctx, n.user, &v1.DispatchEvent{Event: &v1.DispatchEvent_TaskUpdate{TaskUpdate: &v1.TaskUpdate{Task: pbs[i], Notice: tns[i]}}})
		s.relayNotice(ctx, t, n.user, pbs[i], tns[i], &boardName)
	}
}

// NoticeRelay passes a user's task notices on to the bots they chose (bots.Service, ADR-0090).
type NoticeRelay interface {
	// HasTaskRelay: the user may relay task notices (cheap, cached); a TASK_NOTICE is built
	// only then.
	HasTaskRelay(ctx context.Context, user uuid.UUID) bool
	// RelayTaskNotice sends the notice to the user's bots that are members of its workspace.
	RelayTaskNotice(ctx context.Context, n *v1.TaskNoticeRelay)
}

// relayNotice passes a notice the user just got on to the bots they chose (ADR-0090 §3): the
// task as they see it (the relay drops the viewer's state), with a link and the board.
func (s *Service) relayNotice(ctx context.Context, t taskRow, user uuid.UUID, task *v1.Task, tn *v1.TaskNotice, boardName **string) {
	if s.Relay == nil || !s.Relay.HasTaskRelay(ctx, user) {
		return
	}
	if *boardName == nil {
		name := ""
		if b, err := s.db.Q.GetBoard(ctx, t.BoardID); err == nil {
			name = b.Name
		}
		*boardName = &name
	}
	n := &v1.TaskNoticeRelay{WorkspaceId: t.WorkspaceID.String(), UserId: user.String(), Task: task, Notice: tn,
		BoardKey: t.BoardKey, BoardName: **boardName}
	if s.PublicURL != "" {
		n.TaskUrl = strings.TrimRight(s.PublicURL, "/") + "/t/" + task.GetKey()
	}
	s.Relay.RelayTaskNotice(ctx, n)
}

// TaskHook runs after a comment is posted (or forwarded) into a task room (messages.Handlers
// .TaskHook): the journal gets a "comment" entry (ADR-0091; the rule trigger comment_created,
// ADR-0060, fires on it); the author subscribes; the @mentioned members become watchers
// (ADR-0076 §5, ADR-0120: any commenter); the mentioned who see the task are
// subscribed and notified, the other subscribers get a COMMENT notice by their levels, and the
// board gets TASK_UPDATE (comment_count) and TASK_ACTIVITY.
func (s *Service) TaskHook(ctx context.Context, acc perm.RoomAccess, msg sqlc.Message) {
	// The comment is committed: finish even if the client goes away.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	var c change
	var files []sqlc.ListAttachmentsRow
	err := s.taskTx(ctx, &c, func(q *sqlc.Queries, tx pgx.Tx) error {
		c.acts, c.journal, c.notices = nil, nil, nil // a retried closure starts clean
		t, ok, err := taskByID(ctx, tx, acc.TaskID, false)
		if err != nil || !ok {
			return err
		}
		if files, err = q.ListAttachments(ctx, []uuid.UUID{msg.ID}); err != nil {
			return err
		}
		after := commentSnap(msg, attachmentsSnap(files))
		if msg.ReplyToID != nil {
			after["reply_to_id"] = msg.ReplyToID.String()
		}
		after["forwarded"] = msg.ForwardedFrom != nil
		if err := c.record(ctx, q, t, msg.AuthorID, kindComment, nil, after); err != nil {
			return err
		}
		// Task keys of the comment relate the tasks as «Упоминания» (ADR-0194).
		if err := s.syncMentions(ctx, q, tx, t, msg.ID, msg.Content, msg.AuthorID); err != nil {
			return err
		}
		// A comment is activity: the list's «updated» age and the sort by it follow it.
		if err := q.TouchTask(ctx, t.ID); err != nil {
			return err
		}
		if err := q.Subscribe(ctx, sqlc.SubscribeParams{TaskID: t.ID, UserIds: []uuid.UUID{msg.AuthorID}}); err != nil {
			return err
		}
		mentioned, _ := messages.ParseMentions(msg.Content)
		// A forwarded message carries someone else's text: its @mentions notify, never invite.
		if len(mentioned) > 0 && msg.ForwardedFrom == nil {
			// Any commenter may call a workspace member (CBF-53, ADR-0076 §5): the right to
			// comment is the right to mention; editing the task is not required.
			if _, err := mentionWatchers(ctx, q, t, msg.AuthorID, mentioned, &c); err != nil {
				return err
			}
		}
		if err := s.notifyDirect(ctx, q, t, msg.AuthorID, nil, mentioned, msg.ID, &c); err != nil {
			return err
		}
		if err := s.notifySubscribers(ctx, q, t, msg.AuthorID, notifications.TaskComment, msg.ID, &c); err != nil {
			return err
		}
		return markReply(ctx, q, msg, &c)
	})
	if err != nil {
		slog.WarnContext(ctx, "boards: task comment hook", "task", acc.TaskID, "err", err)
		return
	}
	s.publish(ctx, acc.TaskID, &c, false)
	s.commentCreated(ctx, acc, msg, files)
}

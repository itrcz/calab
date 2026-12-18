package boards

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/messages"
	"github.com/calaba/calaba/server/internal/perm"
)

// NoticeLogRetention is how long the inbox keeps a task notice (ADR-0141).
const NoticeLogRetention = 90 * 24 * time.Hour

// logNotices writes the notices of one task change the users are about to get into their
// notice history (ADR-0141), one statement and one transaction for all recipients, and sets
// each TaskNotice.Id. A failure leaves the ids empty: the live notices still go out.
func (s *Service) logNotices(ctx context.Context, taskID uuid.UUID, ns []notice, tns []*v1.TaskNotice) {
	p := sqlc.InsertTaskNoticesParams{TaskID: taskID}
	ids := make([]uuid.UUID, len(ns))
	for i, n := range ns {
		id, err := uuid.NewV7()
		if err != nil {
			return
		}
		ids[i] = id
		tn := tns[i]
		p.Ids = append(p.Ids, id)
		p.UserIds = append(p.UserIds, n.user)
		p.Kinds = append(p.Kinds, int16(tn.GetKind())) //nolint:gosec // enum, < 100
		p.ActorIds = append(p.ActorIds, n.actor)
		p.MessageIds = append(p.MessageIds, n.message)
		p.Texts = append(p.Texts, tn.GetText())
		p.RuleIds = append(p.RuleIds, n.rule)
		p.ReRequested = append(p.ReRequested, n.reRequested)
		p.DueOns = append(p.DueOns, n.dueOn)
		p.DaysLeft = append(p.DaysLeft, n.daysLeft)
		p.ActivityIds = append(p.ActivityIds, n.activity)
	}
	// The same commit admission as the task write that produced the notices: request-born
	// notices are admitted for their actor; background notices (reminders) carry none.
	err := db.GuardExec(ctx, s.db, func(guarded *sqlc.Queries) error {
		return guarded.InsertTaskNotices(ctx, p)
	})
	if err != nil {
		slog.WarnContext(ctx, "boards: notice log", "task", taskID, "err", err)
		return
	}
	for i, tn := range tns {
		tn.Id = ids[i].String()
	}
}

// listNotices: GET /api/me/task-notices?before=&limit=&unread=1 — the caller's task notices
// (ADR-0141), newest first, of tasks the caller still sees, with the task's current key, title
// and board, and whether each is unread (ADR-0176; unread=1 lists only those).
func (s *Service) listNotices(w http.ResponseWriter, r *http.Request) error {
	p, err := messages.ParsePage(r)
	if err != nil {
		return err
	}
	if p.After != nil {
		return httpx.BadRequest("only before is supported")
	}
	unreadOnly := false
	switch r.URL.Query().Get("unread") {
	case "", "0", "false":
	case "1", "true":
		unreadOnly = true
	default:
		return httpx.BadRequest("unread must be 1 or 0")
	}
	ctx := r.Context()
	me := uid(r)
	rows, err := s.db.Q.ListTaskNoticeLog(ctx, sqlc.ListTaskNoticeLogParams{UserID: me, Before: p.Before, UnreadOnly: unreadOnly, Lim: p.Limit + 1})
	if err != nil {
		return err
	}
	out := &v1.ListTaskNoticesResponse{Entries: []*v1.TaskNoticeEntry{}, HasMore: len(rows) > int(p.Limit)}
	if out.HasMore {
		rows = rows[:p.Limit]
		// The cursor is the last scanned row, not the last listed one: a page whose rows are
		// all of tasks the caller no longer sees must still move the client past them.
		out.NextBefore = rows[len(rows)-1].TaskNoticeLog.ID.String()
	}
	if len(rows) == 0 {
		httpx.Write(w, http.StatusOK, out)
		return nil
	}
	ids := make([]uuid.UUID, 0, len(rows))
	seen := map[uuid.UUID]bool{}
	for _, l := range rows {
		if !seen[l.TaskNoticeLog.TaskID] {
			seen[l.TaskNoticeLog.TaskID] = true
			ids = append(ids, l.TaskNoticeLog.TaskID)
		}
	}
	visible, err := s.visibleTasks(ctx, me, ids)
	if err != nil {
		return err
	}
	var comments []uuid.UUID
	for _, l := range rows {
		t, ok := visible[l.TaskNoticeLog.TaskID]
		if !ok {
			continue
		}
		out.Entries = append(out.Entries, entryOf(l.TaskNoticeLog, t, l.Unread))
		if l.TaskNoticeLog.MessageID != nil && v1.TaskNoticeKind(l.TaskNoticeLog.Kind) == v1.TaskNoticeKind_TASK_NOTICE_KIND_COMMENT {
			comments = append(comments, *l.TaskNoticeLog.MessageID)
		}
	}
	if err := s.markReplies(ctx, me, comments, out.Entries); err != nil {
		return err
	}
	if err := s.nameBoards(ctx, out.Entries); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// markReplies flags the COMMENT entries whose comment replies to a message of the caller
// (TaskNotice.reply, CBF-331), one query for the page.
func (s *Service) markReplies(ctx context.Context, me uuid.UUID, comments []uuid.UUID, es []*v1.TaskNoticeEntry) error {
	if len(comments) == 0 {
		return nil
	}
	ids, err := s.db.Q.RepliesToUser(ctx, sqlc.RepliesToUserParams{Ids: comments, UserID: me})
	if err != nil || len(ids) == 0 {
		return err
	}
	replies := make(map[string]bool, len(ids))
	for _, id := range ids {
		replies[id.String()] = true
	}
	for _, e := range es {
		n := e.GetNotice()
		if n.GetKind() == v1.TaskNoticeKind_TASK_NOTICE_KIND_COMMENT && replies[n.GetMessageId()] {
			n.Reply = true
		}
	}
	return nil
}

// RecentTasksLimit is how many tasks «Недавние» lists (CBF-179).
const RecentTasksLimit = 50

// listRecentTasks: GET /api/workspaces/{id}/recent-tasks — «Недавние» in «Мои задачи» (CBF-179): the
// latest notice of each task of the workspace the caller got one about, newest first, up to 50
// tasks the caller sees now (the same visibility as GET /api/me/task-notices).
func (s *Service) listRecentTasks(w http.ResponseWriter, r *http.Request) error {
	wsID, err := httpx.PathUUID(r, "id", "workspace")
	if err != nil {
		return err
	}
	if _, err := member(r, wsID); err != nil {
		return err
	}
	ctx := r.Context()
	me := uid(r)
	out := &v1.ListTaskNoticesResponse{Entries: []*v1.TaskNoticeEntry{}}
	// Visibility is checked after the SQL page, so a user who lost access to many tasks would get
	// a short list from one page: take further batches (by the notice id) until the list is full
	// or the rows run out. Bounded: a page of 100 rows × recentMaxBatches.
	var before *uuid.UUID
	for range recentMaxBatches {
		rows, err := s.db.Q.ListRecentTaskNoticeLog(ctx, sqlc.ListRecentTaskNoticeLogParams{UserID: me, WorkspaceID: wsID, Before: before, Lim: recentBatch})
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			break
		}
		ids := make([]uuid.UUID, len(rows))
		for i, l := range rows {
			ids[i] = l.TaskID
		}
		visible, err := s.visibleTasks(ctx, me, ids)
		if err != nil {
			return err
		}
		for _, l := range rows {
			if t, ok := visible[l.TaskID]; ok && t.WorkspaceID == wsID {
				e := entryOf(recentLog(l), t, l.Unread)
				if l.OpenedAt != nil {
					e.OpenedAt = timestamppb.New(*l.OpenedAt)
				}
				out.Entries = append(out.Entries, e)
				if len(out.Entries) == RecentTasksLimit {
					break
				}
			}
		}
		if len(out.Entries) == RecentTasksLimit || len(rows) < recentBatch {
			break
		}
		last := rows[len(rows)-1].ID
		before = &last
	}
	if err := s.nameBoards(ctx, out.Entries); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// recentBatch rows per SQL page of «Недавние»; recentMaxBatches bounds the loop.
const (
	recentBatch      = 2 * RecentTasksLimit
	recentMaxBatches = 10
)

// visibleTasks: of the tasks ids, those the caller may see now, by id — the workspace is open to
// them (suspension, identity policy) and the task is visible (sees: board access, task scope,
// live).
func (s *Service) visibleTasks(ctx context.Context, me uuid.UUID, ids []uuid.UUID) (map[uuid.UUID]taskRow, error) {
	ts, err := queryTasks(ctx, s.db.Pool, "WHERE t.id = ANY($1)", ids)
	if err != nil {
		return nil, err
	}
	visible := map[uuid.UUID]taskRow{}
	wsOK := map[uuid.UUID]bool{}
	for _, t := range ts {
		ok, known := wsOK[t.WorkspaceID]
		if !known {
			err := perm.CheckAccess(ctx, t.WorkspaceID, me)
			if err != nil && httpx.AsError(err).Status >= 500 {
				return nil, err
			}
			ok = err == nil
			wsOK[t.WorkspaceID] = ok
		}
		if !ok {
			continue
		}
		users, err := sees(ctx, s.db.Q, t, []uuid.UUID{me})
		if err != nil {
			return nil, err
		}
		if len(users) == 1 {
			visible[t.ID] = t
		}
	}
	return visible, nil
}

// entryOf is the wire entry of a history row of the task t as it is now (the board's name is
// filled by nameBoards).
func entryOf(l sqlc.TaskNoticeLog, t taskRow, unread bool) *v1.TaskNoticeEntry {
	return &v1.TaskNoticeEntry{
		Id: l.ID.String(), WorkspaceId: t.WorkspaceID.String(), BoardId: t.BoardID.String(), TaskId: t.ID.String(),
		TaskKey: TaskKey(t.BoardKey, t.Number), TaskTitle: t.Title, CreatedAt: timestamppb.New(l.CreatedAt),
		Notice: noticeOf(l), Unread: unread, TaskDueOn: DateString(t.DueOn),
	}
}

// recentLog is the history row of a «Недавние» row.
func recentLog(l sqlc.ListRecentTaskNoticeLogRow) sqlc.TaskNoticeLog {
	return sqlc.TaskNoticeLog{ID: l.ID, UserID: l.UserID, TaskID: l.TaskID, Kind: l.Kind, ActorID: l.ActorID, MessageID: l.MessageID,
		Text: l.Text, RuleID: l.RuleID, ReRequested: l.ReRequested, DueOn: l.DueOn, DaysLeft: l.DaysLeft, CreatedAt: l.CreatedAt, Dismissed: l.Dismissed,
		ActivityID: l.ActivityID}
}

// nameBoards fills the entries' board names, one query for the page.
func (s *Service) nameBoards(ctx context.Context, es []*v1.TaskNoticeEntry) error {
	if len(es) == 0 {
		return nil
	}
	ids := make([]uuid.UUID, 0, len(es))
	seen := map[string]bool{}
	for _, e := range es {
		if !seen[e.GetBoardId()] {
			seen[e.GetBoardId()] = true
			ids = append(ids, uuid.MustParse(e.GetBoardId()))
		}
	}
	rows, err := s.db.Q.BoardNames(ctx, ids)
	if err != nil {
		return err
	}
	names := make(map[string]string, len(rows))
	for _, b := range rows {
		names[b.ID.String()] = b.Name
	}
	for _, e := range es {
		e.BoardName = names[e.GetBoardId()]
	}
	return nil
}

// maxInboxRead caps the task ids of one POST /api/me/inbox/read.
const maxInboxRead = 100

// readInbox: POST /api/me/inbox/read (ADR-0176) — «Прочитать всё» of the task inbox: the caller's
// unread tasks among task_ids, or all of them (all), become read. Only the caller's own
// subscription rows change, so an unknown or foreign id is ignored and no visibility is checked.
// The tasks that were unread come back and go to the caller's sessions as INBOX_READ.
func (s *Service) readInbox(w http.ResponseWriter, r *http.Request) error {
	var req v1.InboxRead
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	if len(req.GetTaskIds()) > maxInboxRead {
		return httpx.Validation("taskIds", "too many ids")
	}
	if !req.GetAll() && len(req.GetTaskIds()) == 0 {
		return httpx.Validation("taskIds", "nothing to read")
	}
	ids := make([]uuid.UUID, 0, len(req.GetTaskIds()))
	for _, v := range req.GetTaskIds() {
		id, err := uuid.Parse(v)
		if err != nil {
			return httpx.Validation("taskIds", "invalid id")
		}
		ids = append(ids, id)
	}
	ctx := r.Context()
	me := uid(r)
	type inboxRead struct {
		tasks []uuid.UUID
		pages []uuid.UUID
	}
	out, err := db.GuardValue(ctx, s.db, func(guarded *sqlc.Queries) (inboxRead, error) {
		tasks, err := guarded.ReadInboxTasks(ctx, sqlc.ReadInboxTasksParams{UserID: me, All: req.GetAll(), TaskIds: ids})
		if err != nil {
			return inboxRead{}, err
		}
		if !req.GetAll() {
			return inboxRead{tasks: tasks}, nil
		}
		// CBF-303: «Прочитать всё» reads the wiki notices too (the caller's own rows only).
		pages, err := guarded.ReadAllWikiPages(ctx, me)
		return inboxRead{tasks: tasks, pages: pages}, err
	})
	if err != nil {
		return err
	}
	read, pages := out.tasks, out.pages
	res := &v1.InboxRead{TaskIds: make([]string, len(read)), WikiPageIds: make([]string, len(pages))}
	for i, id := range read {
		res.TaskIds[i] = id.String()
	}
	for i, id := range pages {
		res.WikiPageIds[i] = id.String()
	}
	if len(read) > 0 {
		s.ev.User(context.WithoutCancel(ctx), me, &v1.DispatchEvent{Event: &v1.DispatchEvent_InboxRead{InboxRead: res}})
	}
	httpx.Write(w, http.StatusOK, res)
	return nil
}

// noticeOf is the wire notice of a history row.
func noticeOf(l sqlc.TaskNoticeLog) *v1.TaskNotice {
	return &v1.TaskNotice{
		Id: l.ID.String(), Kind: v1.TaskNoticeKind(l.Kind), ActorId: idp(l.ActorID), MessageId: idp(l.MessageID),
		Text: l.Text, RuleId: idp(l.RuleID), ReRequested: l.ReRequested, DueOn: l.DueOn, DaysLeft: l.DaysLeft,
		ActivityId: idp(l.ActivityID),
	}
}

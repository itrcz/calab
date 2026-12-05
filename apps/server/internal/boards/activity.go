package boards

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/messages"
	"github.com/calaba/calaba/server/internal/perm"
)

// Feed limits.
const (
	feedDefault   = 50
	feedMax       = 100
	exportPage    = 1000
	exportMaxRows = 1_000_000
)

// taskActivity: GET /api/tasks/{id}/activity?before=&limit=&only= — comments and journal
// entries newest first (both ids are uuidv7: their order is the time order). only=journal: the
// journal alone (with its comment entries, ADR-0091); only=comments: the comments alone; none:
// both, the journal without its "comment" entries (the comment is in the feed as its message).
func (s *Service) taskActivity(w http.ResponseWriter, r *http.Request) error {
	t, _, err := s.loadTask(r, s.db.Pool, false)
	if err != nil {
		return err
	}
	only := r.URL.Query().Get("only")
	if only != "" && only != "journal" && only != "comments" {
		return httpx.BadRequest("only must be journal or comments")
	}
	limit := feedDefault
	if l := r.URL.Query().Get("limit"); l != "" {
		n, err := strconv.Atoi(l)
		if err != nil || n < 1 || n > feedMax {
			return httpx.BadRequest("limit must be 1..100")
		}
		limit = n
	}
	var before *uuid.UUID
	if b := r.URL.Query().Get("before"); b != "" {
		id, err := uuid.Parse(b)
		if err != nil {
			return httpx.BadRequest("before must be an item id")
		}
		before = &id
	}
	lim := int32(limit + 1) //nolint:gosec // ≤ 101
	var ms []sqlc.Message
	if only != "journal" {
		if ms, err = s.db.Q.ListTaskRoomMessages(r.Context(), sqlc.ListTaskRoomMessagesParams{RoomID: t.RoomID, Before: before, Lim: lim}); err != nil {
			return err
		}
	}
	var as []sqlc.TaskActivity
	if only != "comments" {
		p := sqlc.ListTaskActivityParams{TaskID: t.ID, Before: before, Lim: lim}
		if only == "" {
			skip := kindComment
			p.SkipKind = &skip
		}
		if as, err = s.db.Q.ListTaskActivity(r.Context(), p); err != nil {
			return err
		}
	}
	sides := make([]refSide, 0, 2*len(as))
	for i := range as {
		sides = append(sides, refSide{as[i].Kind, &as[i].Before}, refSide{as[i].Kind, &as[i].After})
	}
	if err := s.hideUnseenRefs(r.Context(), uid(r), sides); err != nil {
		return err
	}
	msgs, err := messages.Details(r.Context(), s.db.Q, ms, uid(r))
	if err != nil {
		return err
	}
	out := &v1.TaskActivityPage{}
	i, j := 0, 0
	for len(out.Items) < limit && (i < len(msgs) || j < len(as)) {
		if j >= len(as) || (i < len(msgs) && bytes.Compare(ms[i].ID[:], as[j].ID[:]) > 0) {
			out.Items = append(out.Items, &v1.TaskActivityItem{Item: &v1.TaskActivityItem_Message{Message: msgs[i]}})
			i++
			continue
		}
		out.Items = append(out.Items, &v1.TaskActivityItem{Item: &v1.TaskActivityItem_Activity{Activity: activity(as[j])}})
		j++
	}
	out.HasMore = i < len(msgs) || j < len(as)
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// taskStatusSpans: GET /api/tasks/{id}/status-spans — the periods the task spent in its
// statuses, oldest first (to empty = the open one). Every created / status / moved_board entry
// opens a period of its after.status_id at created_at; consecutive entries of one status merge
// into it (a no-op change, an entry merged away by ADR-0081 do not break the period). A journal
// whose entries carry no status (old data, ADR-0081 ageing) still tells the whole story: see
// statusSpans.
func (s *Service) taskStatusSpans(w http.ResponseWriter, r *http.Request) error {
	t, _, err := s.loadTask(r, s.db.Pool, false)
	if err != nil {
		return err
	}
	rows, err := s.db.Q.ListTaskStatusHistory(r.Context(), t.ID)
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.TaskStatusSpansResponse{Spans: statusSpans(rows, t.BoardID, t.StatusID, t.CreatedAt)})
	return nil
}

// statusSpans folds the task's journal rows (ListTaskStatusHistory order: oldest first) into its
// status periods, oldest first, the last one open. Pure: rows in, spans out — the task itself
// only fills the gaps of a journal that does not open with its creation:
//   - the first usable entry is a change (status / moved_board), the "created" entry has no
//     status (old data): the time before it was spent in that entry's before.status_id — a
//     first period from the task's creation to the entry is prepended (a moved_board entry's
//     before.board_id names the board of that status);
//   - no usable entries at all (an empty journal, or only entries without a status): one open
//     period of the task's current status from its creation.
func statusSpans(rows []sqlc.TaskActivity, boardID, statusID uuid.UUID, createdAt time.Time) []*v1.TaskStatusSpan {
	out := []*v1.TaskStatusSpan{}
	first := -1 // the row that opened the first period
	for i, a := range rows {
		var after struct {
			StatusID string `json:"status_id"`
		}
		if json.Unmarshal(a.After, &after) != nil || after.StatusID == "" {
			continue
		}
		if n := len(out); n > 0 {
			last := out[n-1]
			if last.GetStatusId() == after.StatusID {
				continue // the period goes on
			}
			last.To = timestamppb.New(a.CreatedAt)
		}
		if first < 0 {
			first = i
		}
		out = append(out, &v1.TaskStatusSpan{
			BoardId: a.BoardID.String(), StatusId: after.StatusID, From: timestamppb.New(a.CreatedAt),
		})
	}
	if first < 0 {
		// No period ever opened from the journal: the whole life so far in the current status.
		return []*v1.TaskStatusSpan{{BoardId: boardID.String(), StatusId: statusID.String(), From: timestamppb.New(createdAt)}}
	}
	if a := rows[first]; a.Kind != "created" {
		var before struct {
			StatusID string `json:"status_id"`
			BoardID  string `json:"board_id"`
		}
		if json.Unmarshal(a.Before, &before) == nil && before.StatusID != "" {
			board := a.BoardID // a status change: the same board; moved_board names the old one
			if id, err := uuid.Parse(before.BoardID); err == nil {
				board = id
			}
			out = append([]*v1.TaskStatusSpan{{
				BoardId: board.String(), StatusId: before.StatusID,
				From: timestamppb.New(createdAt), To: out[0].GetFrom(),
			}}, out...)
		}
	}
	return out
}

// boardActivity: GET /api/boards/{id}/activity?since=&until=&actor=&kind=&cursor=&format=csv —
// the journal of a board, oldest first (MANAGE_BOARD or EDIT_TASKS on the board, or
// VIEW_JOURNALS of the workspace, ADR-0048 — always on a board the caller sees).
func (s *Service) boardActivity(w http.ResponseWriter, r *http.Request) error {
	id, acc, err := fullBoard(r, false) // not for task-scoped members, even with VIEW_JOURNALS (ADR-0059)
	if err != nil {
		return err
	}
	if !acc.Bits.Has(perm.ManageBoard) && !acc.Bits.Has(perm.EditTasks) && !acc.Member.Workspace().Has(perm.ViewJournals) {
		return httpx.Forbidden("MANAGE_BOARD, EDIT_TASKS or VIEW_JOURNALS required")
	}
	qs := r.URL.Query()
	p := sqlc.ListBoardActivityParams{BoardID: id, Lim: exportPage}
	for name, dst := range map[string]**time.Time{"since": &p.Since, "until": &p.Until} {
		if v := qs.Get(name); v != "" {
			t, err := time.Parse(time.RFC3339, v)
			if err != nil {
				return httpx.BadRequest(name + " must be RFC 3339")
			}
			*dst = &t
		}
	}
	if v := qs.Get("actor"); v != "" {
		a, err := uuid.Parse(v)
		if err != nil {
			return httpx.BadRequest("actor must be a user id")
		}
		p.Actor = &a
	}
	if v := qs.Get("kind"); v != "" {
		p.Kind = &v
	}
	if v := qs.Get("cursor"); v != "" {
		c, err := uuid.Parse(v)
		if err != nil {
			return httpx.BadRequest("invalid cursor")
		}
		p.AfterID = &c
	}
	if qs.Get("format") == "csv" {
		return s.exportCSV(w, r, p)
	}
	rows, err := s.boardActivityPage(r, p)
	if err != nil {
		return err
	}
	out := &v1.BoardActivityResponse{Activities: make([]*v1.TaskActivity, len(rows))}
	for i, a := range rows {
		out.Activities[i] = activity(sqlc.TaskActivity{ID: a.ID, TaskID: a.TaskID, BoardID: a.BoardID, ActorID: a.ActorID,
			Kind: a.Kind, Before: a.Before, After: a.After, CreatedAt: a.CreatedAt, RuleID: a.RuleID, ViaBotID: a.ViaBotID, Via: a.Via})
	}
	if len(rows) == exportPage {
		out.NextCursor = rows[len(rows)-1].ID.String()
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// boardActivityPage: a page of the board journal, the tasks the caller does not see unnamed in
// it (a relation to another board, ADR-0091 §3 snapshots).
func (s *Service) boardActivityPage(r *http.Request, p sqlc.ListBoardActivityParams) ([]sqlc.ListBoardActivityRow, error) {
	rows, err := s.db.Q.ListBoardActivity(r.Context(), p)
	if err != nil {
		return nil, err
	}
	sides := make([]refSide, 0, 2*len(rows))
	for i := range rows {
		sides = append(sides, refSide{rows[i].Kind, &rows[i].Before}, refSide{rows[i].Kind, &rows[i].After})
	}
	return rows, s.hideUnseenRefs(r.Context(), uid(r), sides)
}

func (s *Service) exportCSV(w http.ResponseWriter, r *http.Request, p sqlc.ListBoardActivityParams) error {
	first, err := s.boardActivityPage(r, p)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="board-activity.csv"`)
	cw := csv.NewWriter(w)
	_ = cw.Write([]string{"id", "created_at", "task_key", "actor_id", "kind", "before", "after", "rule_id"})
	rows, n := first, 0
	for len(rows) > 0 && n < exportMaxRows {
		for _, a := range rows {
			_ = cw.Write([]string{a.ID.String(), a.CreatedAt.UTC().Format(time.RFC3339), TaskKey(a.BoardKey, a.TaskNumber),
				idp(a.ActorID), a.Kind, string(a.Before), string(a.After), idp(a.RuleID)})
		}
		n += len(rows)
		if len(rows) < exportPage {
			break
		}
		last := rows[len(rows)-1].ID
		p.AfterID = &last
		if rows, err = s.boardActivityPage(r, p); err != nil {
			break // headers are out: the file ends early
		}
	}
	cw.Flush()
	return nil
}

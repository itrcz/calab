package search

import (
	"bytes"
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/boards"
	"github.com/calaba/calaba/server/internal/calendar"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/diskacl"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/recording"
	"github.com/calaba/calaba/server/internal/searchq"
	"github.com/calaba/calaba/server/internal/wikiacl"
)

// candidateCap bounds what a section considers: ranking happens among at most this many matches
// (key matches first, then the newest), and total_estimate counts up to it.
const candidateCap = searchq.MessageCap

// transcriptCandidates: transcripts are ordered by recency (ranking long texts would mean
// parsing each of them per query).
const transcriptCandidates = 200

// fresh is the freshness factor 1 / (1 + days / 30) of timestamp column col at reference now.
func fresh(col, now string) string {
	return "(1.0 / (1.0 + greatest(0, extract(epoch FROM (" + now + "::timestamptz - " + col + ")))::float8 / 2592000.0))"
}

// keyset adds the cursor condition and order of a page over inner (columns id and score) and
// returns the page SQL (limit+1 rows: one more tells there is a next page).
func keyset(inner string, rel bool, req *request, a *boards.Args) string {
	sql := "SELECT * FROM (" + inner + ") c"
	if req.cur != nil {
		if rel {
			r := a.Add(req.cur.R)
			sql += " WHERE (c.score < " + r + "::float8 OR (c.score = " + r + "::float8 AND c.id < " + a.Add(req.cur.id()) + "::uuid))"
		} else {
			sql += " WHERE c.id < " + a.Add(req.cur.id()) + "::uuid"
		}
	}
	return sql + order(rel, "c") + " LIMIT " + strconv.Itoa(req.limit+1)
}

func order(rel bool, alias string) string {
	if rel {
		return " ORDER BY " + alias + ".score DESC, " + alias + ".id DESC"
	}
	return " ORDER BY " + alias + ".id DESC"
}

// newer is the "newest first" cursor condition on the id column col ("" otherwise).
func newer(col string, rel bool, req *request, a *boards.Args) string {
	if rel || req.cur == nil {
		return ""
	}
	return " AND " + col + " < " + a.Add(req.cur.id()) + "::uuid"
}

// ranked is the page query of a section over capped candidates. cands is a complete SELECT
// (with an id column) whose rows are taken in the order first, at most candidateCap; score is
// computed over them as alias (relevance only: callers build score only then, so that no
// parameter is left unused); the result has the candidates' columns, score and total (the
// number of candidates), keyset-paged.
func ranked(cands, first, alias, score string, rel bool, req *request, a *boards.Args) string {
	if !rel {
		score = "0::float8"
	}
	return "WITH c AS MATERIALIZED (" + cands + " ORDER BY " + first + " LIMIT " + strconv.Itoa(candidateCap) + "), " +
		"s AS (SELECT " + alias + ".*, " + score + " AS score, (SELECT count(*) FROM c) AS total FROM c AS " + alias + ") " +
		keyset("SELECT * FROM s", rel, req, a)
}

// page trims rows to the limit and sets the section's next cursor (feeds only).
func page[T any](req *request, sec *v1.SearchSection, rows []T, key func(T) (float64, uuid.UUID)) []T {
	if len(rows) <= req.limit {
		return rows
	}
	rows = rows[:req.limit]
	if req.feed {
		score, id := key(rows[len(rows)-1])
		sec.NextCursor = req.encodeCursor(sec.Type, score, id)
	}
	return rows
}

// total sets total_estimate on the first page.
func total(req *request, sec *v1.SearchSection, n int64) {
	if req.cur == nil {
		sec.TotalEstimate = uint32(min(n, candidateCap)) //nolint:gosec // ≤ candidateCap
	}
}

func ts(t time.Time) *timestamppb.Timestamp { return timestamppb.New(t) }

func str(id *uuid.UUID) string {
	if id == nil {
		return ""
	}
	return id.String()
}

// ---- messages, task comments, notes ----

// msgScope is the SQL condition over messages m of a messages-like section ("" = nothing to
// search): the rooms the caller views and their DMs (after their «Удалить чат» mark), the task
// rooms of the tasks they see (TaskBits != 0), their own notes shelves. Always a room_id = ANY
// list, so that the room index can narrow the full-text index (BitmapAnd).
func (sc *scope) msgScope(ctx context.Context, tx pgx.Tx, t v1.SearchType, a *boards.Args) (string, error) {
	var rooms []uuid.UUID
	extra := ""
	switch t {
	case v1.SearchType_SEARCH_TYPE_MESSAGES:
		var cr, cs []uuid.UUID
		for _, sp := range sc.wss {
			rooms = append(rooms, sp.rooms...)
		}
		for _, d := range sc.dms {
			rooms = append(rooms, d.id)
			if d.since != nil {
				cr, cs = append(cr, d.id), append(cs, *d.since)
			}
		}
		if len(cr) > 0 {
			// A reply outside the feed under a root at or before the mark: that thread is gone
			// for the caller too (ADR-0192 §4).
			cleared := "m.id <= x.s"
			if sc.threads {
				cleared = "(" + cleared + " OR " + searchq.ClearedThreadSQL("x.s") + ")"
			}
			extra = " AND NOT EXISTS (SELECT 1 FROM unnest(" + a.Add(cr) + "::uuid[], " + a.Add(cs) + "::uuid[]) AS x (r, s) WHERE x.r = m.room_id AND " + cleared + ")"
		}
	case v1.SearchType_SEARCH_TYPE_TASK_COMMENTS:
		var b boards.Args
		var vis []string
		for _, sp := range sc.wss {
			if !sp.boards.Empty() {
				vis = append(vis, sp.boards.Cond(&b))
			}
		}
		if len(vis) == 0 {
			return "", nil
		}
		rows, err := tx.Query(ctx, "SELECT t.room_id FROM tasks t WHERE "+strings.Join(vis, " OR "), b.Values()...)
		if err != nil {
			return "", err
		}
		if rooms, err = pgx.CollectRows(rows, pgx.RowTo[uuid.UUID]); err != nil {
			return "", err
		}
	case v1.SearchType_SEARCH_TYPE_NOTES:
		rooms = sc.notes
	}
	if len(rooms) == 0 {
		return "", nil
	}
	return "m.room_id = ANY(" + a.Add(rooms) + "::uuid[])" + extra, nil
}

type msgRow struct {
	id, room            uuid.UUID
	author              uuid.UUID
	at                  time.Time
	score               float64
	ws                  *uuid.UUID
	threadRoot          *uuid.UUID // a reply outside the feed (ADR-0192)
	snippet             string
	taskID              *uuid.UUID
	boardKey, taskTitle *string
	taskNumber          *int32
}

// messages runs a messages-like section (messages, task comments, notes): the candidates come
// from searchq.MessageIDs (GIN first, the primary key for frequent words), the page is ranked
// (relevance: ts_rank_cd × freshness among the newest MessageCap matches) or newest first.
func (s *Service) messages(ctx context.Context, tx pgx.Tx, req *request, sc *scope, sec *v1.SearchSection) error {
	t := sec.Type
	var a boards.Args
	cond, err := sc.msgScope(ctx, tx, t, &a)
	if err != nil || cond == "" {
		return err
	}
	// The feed only (ADR-0192); replies outside the feed join with SearchRequest.threads (§6).
	where := cond + " AND m.deleted_at IS NULL AND " + searchq.Visible(req.threads) + " AND " + searchq.MessageMatch(a.Add(req.q.TS))
	rel := req.relevance(t)
	need := req.limit + 1
	if rel {
		need = searchq.MessageCap
	}
	where += newer("m.id", rel, req, &a)
	ids, capped, err := searchq.MessageIDs(ctx, tx, where, a.Values(), need)
	if err != nil {
		return err
	}
	if capped {
		total(req, sec, candidateCap)
	} else {
		total(req, sec, int64(len(ids)))
	}
	if len(ids) == 0 {
		return nil
	}
	if !rel && len(ids) > req.limit+1 {
		ids = ids[:req.limit+1]
	}
	var b boards.Args
	tsq := b.Add(req.q.TS)
	score := "0::float8"
	if rel {
		score = "(ts_rank_cd(" + searchq.MessageVector + ", " + searchq.TSQuery(tsq) + ") * " + fresh("m.created_at", b.Add(req.now)) + ")::float8"
	}
	inner := "SELECT m.id, m.room_id, m.author_id, m.created_at, m.content, " + searchq.ThreadRootSQL + " AS thread_root, " + score + " AS score FROM messages m WHERE m.id = ANY(" + b.Add(ids) + "::uuid[]) AND m.deleted_at IS NULL" // deleted meanwhile (read committed)
	task := "NULL::uuid, NULL::text, NULL::integer, NULL::text"
	join := ""
	if t == v1.SearchType_SEARCH_TYPE_TASK_COMMENTS {
		task = "t.id, bd.key, t.number, t.title"
		join = " LEFT JOIN tasks t ON t.room_id = p.room_id LEFT JOIN boards bd ON bd.id = t.board_id"
	}
	sql := "SELECT p.id, p.room_id, p.author_id, p.created_at, p.score, r.workspace_id, p.thread_root, " +
		searchq.Headline("p.content", tsq, b.Add(searchq.HeadlineOptions)) + ", " + task +
		" FROM (" + keyset(inner, rel, req, &b) + ") p LEFT JOIN rooms r ON r.id = p.room_id" + join + order(rel, "p")
	rows, err := tx.Query(ctx, sql, b.Values()...)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (msgRow, error) {
		var m msgRow
		err := row.Scan(&m.id, &m.room, &m.author, &m.at, &m.score, &m.ws, &m.threadRoot, &m.snippet, &m.taskID, &m.boardKey, &m.taskNumber, &m.taskTitle)
		return m, err
	})
	if err != nil {
		return err
	}
	for _, m := range page(req, sec, list, func(m msgRow) (float64, uuid.UUID) { return m.score, m.id }) {
		h := &v1.SearchHit{Snippet: m.snippet, WorkspaceId: str(m.ws), At: ts(m.at), AuthorId: m.author.String()}
		ref := &v1.SearchMessageRef{MessageId: m.id.String(), RoomId: m.room.String(), ThreadRootId: str(m.threadRoot)}
		switch t {
		case v1.SearchType_SEARCH_TYPE_TASK_COMMENTS:
			c := &v1.SearchTaskCommentRef{MessageId: ref.MessageId, RoomId: ref.RoomId, TaskId: str(m.taskID)}
			if m.boardKey != nil && m.taskNumber != nil {
				c.TaskKey = boards.TaskKey(*m.boardKey, *m.taskNumber)
			}
			if m.taskTitle != nil {
				c.TaskTitle = *m.taskTitle
			}
			h.Ref = &v1.SearchHit_TaskComment{TaskComment: c}
		case v1.SearchType_SEARCH_TYPE_NOTES:
			h.Ref = &v1.SearchHit_Note{Note: ref}
		default:
			h.Ref = &v1.SearchHit_Message{Message: ref}
		}
		sec.Items = append(sec.Items, h)
	}
	return nil
}

// ---- tasks ----

func (s *Service) tasks(ctx context.Context, tx pgx.Tx, req *request, sc *scope, sec *v1.SearchSection) error {
	var a boards.Args
	var vis []string
	for _, sp := range sc.wss {
		if !sp.boards.Empty() {
			vis = append(vis, sp.boards.Cond(&a))
		}
	}
	if len(vis) == 0 {
		return nil
	}
	rel := req.relevance(sec.Type)
	cond, key, rank := boards.SearchMatch(req.q, req.raw, &a)
	cands := "SELECT t.id, t.board_id, b.key, t.number, t.title, t.description, t.created_by, t.updated_at, b.workspace_id, t.status_id, " +
		key + " AS key_match FROM tasks t JOIN boards b ON b.id = t.board_id WHERE (" + strings.Join(vis, " OR ") +
		") AND t.archived_at IS NULL AND " + cond + newer("t.id", rel, req, &a)
	first := "t.id DESC"
	if rel {
		first = "key_match DESC, t.id DESC"
	}
	score := "" // relevance only: a parameter added but not used is an error
	if rel {
		score = "(CASE WHEN t.key_match THEN 10 ELSE 0 END + " + rank() + " * " + fresh("t.updated_at", a.Add(req.now)) + ")::float8"
	}
	tsq := a.Add(req.fq.TS)
	sql := "SELECT p.id, p.board_id, p.key, p.number, p.title, p.created_by, p.updated_at, p.workspace_id, st.type, p.key_match, p.score, p.total, " +
		searchq.Headline("coalesce(nullif(p.description, ''), p.title)", tsq, a.Add(searchq.HeadlineOptions)) +
		" FROM (" + ranked(cands, first, "t", score, rel, req, &a) + ") p JOIN board_statuses st ON st.id = p.status_id" + order(rel, "p")
	type row struct {
		id, board, ws uuid.UUID
		key, title    string
		number        int32
		creator       *uuid.UUID
		at            time.Time
		status        string
		keyMatch      bool
		score         float64
		total         int64
		snippet       string
	}
	rows, err := tx.Query(ctx, sql, a.Values()...)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.board, &x.key, &x.number, &x.title, &x.creator, &x.at, &x.ws, &x.status, &x.keyMatch, &x.score, &x.total, &x.snippet)
		return x, err
	})
	if err != nil {
		return err
	}
	if len(list) > 0 {
		total(req, sec, list[0].total)
	}
	for _, x := range page(req, sec, list, func(x row) (float64, uuid.UUID) { return x.score, x.id }) {
		sec.Items = append(sec.Items, &v1.SearchHit{Snippet: x.snippet, Title: x.title, WorkspaceId: x.ws.String(), At: ts(x.at),
			AuthorId: str(x.creator), Ref: &v1.SearchHit_Task{Task: &v1.SearchTaskRef{TaskId: x.id.String(), BoardId: x.board.String(),
				Key: boards.TaskKey(x.key, x.number), StatusType: boards.StatusTypeFromDB(x.status), KeyMatch: x.keyMatch}}})
	}
	return nil
}

// ---- events ----

// eventVector must stay the expression of events_search_idx (00064).
const eventVector = "(to_tsvector('russian', e.title || ' ' || e.description) || to_tsvector('simple', e.title || ' ' || e.description))"

func (s *Service) events(ctx context.Context, tx pgx.Tx, req *request, sc *scope, sec *v1.SearchSection) error {
	var a boards.Args
	viewers := map[uuid.UUID]*calendar.SearchViewer{}
	var vis []string
	for _, sp := range sc.wss {
		if sp.events != nil {
			viewers[sp.id] = sp.events
			vis = append(vis, "(e.workspace_id = "+a.Add(sp.id)+" AND "+sp.events.Cond(a.Add)+")")
		}
	}
	if len(vis) == 0 {
		return nil
	}
	rel := req.relevance(sec.Type)
	tsq := a.Add(req.fq.TS) + "::text"
	cands := "SELECT e.id, e.workspace_id, e.title, e.description, e.updated_at FROM events e WHERE e.cancelled_at IS NULL AND " + orJoin(vis) +
		" AND (" + eventVector + " @@ " + searchq.TSQuery(tsq) + " OR " + searchq.TitleMatch("e.title", req.fq, a.Add) + ")" + newer("e.id", rel, req, &a)
	score := ""
	if rel {
		score = "((greatest(ts_rank_cd(" + eventVector + ", " + searchq.TSQuery(tsq) + "), word_similarity(" + a.Add(req.fq.Text) + "::text, " + searchq.FoldSQL("e.title") + "))) * " +
			fresh("e.updated_at", a.Add(req.now)) + ")::float8"
	}
	sql := "SELECT p.id, p.workspace_id, p.score, p.total, " + searchq.Headline("coalesce(nullif(p.description, ''), p.title)", tsq, a.Add(searchq.HeadlineOptions)) +
		" FROM (" + ranked(cands, "e.id DESC", "e", score, rel, req, &a) + ") p" + order(rel, "p")
	type row struct {
		id, ws  uuid.UUID
		score   float64
		total   int64
		snippet string
	}
	rows, err := tx.Query(ctx, sql, a.Values()...)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.ws, &x.score, &x.total, &x.snippet)
		return x, err
	})
	if err != nil {
		return err
	}
	if len(list) > 0 {
		total(req, sec, list[0].total)
	}
	list = page(req, sec, list, func(x row) (float64, uuid.UUID) { return x.score, x.id })
	// The SQL above is the calendar's rule; Hits applies the rule itself (viewer.sees) and finds
	// the occurrence to show.
	q := s.db.Q.WithTx(tx)
	hits := map[uuid.UUID]calendar.SearchHit{}
	byWS := map[uuid.UUID][]uuid.UUID{}
	for _, x := range list {
		byWS[x.ws] = append(byWS[x.ws], x.id)
	}
	for ws, ids := range byWS {
		hs, err := viewers[ws].Hits(ctx, q, ids, s.Now())
		if err != nil {
			return err
		}
		for _, h := range hs {
			hits[h.Event.ID] = h
		}
	}
	for _, x := range list {
		h, ok := hits[x.id]
		if !ok {
			continue
		}
		sec.Items = append(sec.Items, &v1.SearchHit{Snippet: x.snippet, Title: h.Event.Title, WorkspaceId: x.ws.String(), At: ts(h.Start),
			AuthorId: h.Event.OrganizerID.String(), Ref: &v1.SearchHit_Event{Event: &v1.SearchEventRef{EventId: x.id.String(),
				OccurrenceStart: ts(h.Start), OccurrenceEnd: ts(h.End), RoomId: str(h.Event.RoomID), Recurring: h.Recurring}}})
	}
	return nil
}

func orJoin(parts []string) string {
	if len(parts) == 1 {
		return parts[0]
	}
	return "(" + strings.Join(parts, " OR ") + ")"
}

// ---- files ----

func (s *Service) files(ctx context.Context, tx pgx.Tx, req *request, sc *scope, sec *v1.SearchSection) error {
	var a boards.Args
	var parts []string
	for _, t := range []v1.SearchType{v1.SearchType_SEARCH_TYPE_MESSAGES, v1.SearchType_SEARCH_TYPE_TASK_COMMENTS, v1.SearchType_SEARCH_TYPE_NOTES} {
		c, err := sc.msgScope(ctx, tx, t, &a)
		if err != nil {
			return err
		}
		if c != "" {
			parts = append(parts, "("+c+")")
		}
	}
	if len(parts) == 0 {
		return nil
	}
	wsCond := "f.workspace_id = ANY(" + a.Add(sc.workspaceIDs()) + "::uuid[])"
	if len(sc.dms) > 0 || len(sc.notes) > 0 {
		wsCond = "(" + wsCond + " OR f.workspace_id IS NULL)"
	}
	rel := req.relevance(sec.Type)
	// One hit per file: its newest live message among those the caller sees.
	// With threads (ADR-0192 §6) a reply's attachment counts too, by its room's rights.
	cands := "SELECT f.id, f.name, f.mime, f.size, f.created_at, mm.id AS message_id, mm.room_id, mm.author_id, mm.thread_root FROM files f" +
		" CROSS JOIN LATERAL (SELECT m.id, m.room_id, m.author_id, " + searchq.ThreadRootSQL + " AS thread_root FROM message_attachments ma JOIN messages m ON m.id = ma.message_id" +
		" WHERE ma.file_id = f.id AND m.deleted_at IS NULL AND " + searchq.Visible(req.threads) + " AND " + orJoin(parts) + " ORDER BY m.id DESC LIMIT 1) mm" +
		" WHERE " + wsCond + " AND " + searchq.TitleMatch("f.name", req.fq, a.Add) + newer("f.id", rel, req, &a)
	score := ""
	if rel {
		fname := searchq.FoldSQL("f.name")
		score = "((CASE WHEN " + fname + " ILIKE " + a.Add(searchq.Like(req.fq.Text)) + "::text THEN 1.0 ELSE word_similarity(" + a.Add(req.fq.Text) +
			"::text, " + fname + ") END) * " + fresh("f.created_at", a.Add(req.now)) + ")::float8"
	}
	sql := "SELECT p.id, p.name, p.mime, p.size, p.created_at, p.message_id, p.room_id, p.author_id, p.thread_root, p.score, p.total, r.workspace_id FROM (" +
		ranked(cands, "f.id DESC", "f", score, rel, req, &a) + ") p LEFT JOIN rooms r ON r.id = p.room_id" + order(rel, "p")
	type row struct {
		id, msg, room, author uuid.UUID
		threadRoot            *uuid.UUID
		name, mime            string
		size                  int64
		at                    time.Time
		score                 float64
		total                 int64
		ws                    *uuid.UUID
	}
	rows, err := tx.Query(ctx, sql, a.Values()...)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.name, &x.mime, &x.size, &x.at, &x.msg, &x.room, &x.author, &x.threadRoot, &x.score, &x.total, &x.ws)
		return x, err
	})
	if err != nil {
		return err
	}
	if len(list) > 0 {
		total(req, sec, list[0].total)
	}
	for _, x := range page(req, sec, list, func(x row) (float64, uuid.UUID) { return x.score, x.id }) {
		sec.Items = append(sec.Items, &v1.SearchHit{Snippet: markWords(x.name, req.fq.Words), Title: x.name, WorkspaceId: str(x.ws), At: ts(x.at),
			AuthorId: x.author.String(), Ref: &v1.SearchHit_File{File: &v1.SearchFileRef{FileId: x.id.String(), MessageId: x.msg.String(),
				RoomId: x.room.String(), Mime: x.mime, Size: x.size, ThreadRootId: str(x.threadRoot)}}})
	}
	return nil
}

// markWords wraps the case-insensitive occurrences of words in s with the highlight markers
// (file names: trigram matches have no ts_headline); «е» and «ё» alike (CBF-169).
func markWords(s string, words []string) string {
	s = strings.NewReplacer(searchq.MarkStart, "", searchq.MarkStop, "").Replace(s)
	rs := []rune(s)
	// Words and name are compared folded; Fold keeps the length in runes.
	lower := []rune(searchq.Fold(strings.ToLower(s)))
	if len(lower) != len(rs) { // a case mapping changed the length: no highlight
		return s
	}
	mark := make([]bool, len(rs))
	for _, w := range words {
		w = searchq.Fold(w)
		wr := []rune(w)
		if len(wr) == 0 {
			continue
		}
		for i := 0; i+len(wr) <= len(lower); i++ {
			if string(lower[i:i+len(wr)]) == w {
				for j := i; j < i+len(wr); j++ {
					mark[j] = true
				}
			}
		}
	}
	var b strings.Builder
	for i, r := range rs {
		if mark[i] && (i == 0 || !mark[i-1]) {
			b.WriteString(searchq.MarkStart)
		}
		b.WriteRune(r)
		if mark[i] && (i == len(rs)-1 || !mark[i+1]) {
			b.WriteString(searchq.MarkStop)
		}
	}
	return b.String()
}

// ---- transcripts ----

// transcriptVector must stay the expression of room_recordings_transcript_search_idx (00064).
const transcriptVector = "(to_tsvector('russian', rr.transcript_text) || to_tsvector('simple', rr.transcript_text))"

// transcripts: recordings whose card the caller sees (recording.VisibleSQL, the rule of the
// recording endpoints) in the rooms they view, their DMs and notes; newest first.
func (s *Service) transcripts(ctx context.Context, tx pgx.Tx, req *request, sc *scope, sec *v1.SearchSection) error {
	var roomIDs []uuid.UUID
	for _, sp := range sc.wss {
		roomIDs = append(roomIDs, sp.rooms...)
	}
	for _, d := range sc.dms {
		roomIDs = append(roomIDs, d.id)
	}
	roomIDs = append(roomIDs, sc.notes...)
	if len(roomIDs) == 0 {
		return nil
	}
	var a boards.Args
	p, tsq := a.Add(roomIDs), a.Add(req.q.TS)
	from := " FROM room_recordings rr WHERE rr.result_state = 'ready' AND rr.transcript_text IS NOT NULL AND " +
		transcriptVector + " @@ " + searchq.TSQuery(tsq) + " AND " + recording.VisibleSQL("rr", p)
	if req.cur == nil {
		var n int64
		if err := tx.QueryRow(ctx, "SELECT count(*) FROM (SELECT 1"+from+" LIMIT "+strconv.Itoa(candidateCap)+") x", a.Values()...).Scan(&n); err != nil {
			return err
		}
		total(req, sec, n)
	}
	from += newer("rr.id", false, req, &a)
	opts := a.Add(searchq.HeadlineOptions)
	// The first segment matching on its own gives the offset and the snippet (a phrase across
	// segments: the start of the transcript).
	sql := "SELECT c.id, c.room_id, c.message_id, r.workspace_id, c.started_by, c.started_at, coalesce(seg.start, 0)::float8, " +
		searchq.Headline("coalesce(seg.text, left(c.transcript_text, 2000))", tsq, opts) +
		" FROM (SELECT rr.id, rr.started_by, rr.started_at, rr.transcript_json, rr.transcript_text, " + recording.VisibleRoomSQL("rr", p) + " AS room_id, " + recording.VisibleMessageSQL("rr", p) + " AS message_id" +
		from + " ORDER BY rr.id DESC LIMIT " + strconv.Itoa(min(req.limit+1, transcriptCandidates)) + ") c" +
		" LEFT JOIN rooms r ON r.id = c.room_id" +
		" LEFT JOIN LATERAL (SELECT (x.seg->>'start')::float8 AS start, x.seg->>'text' AS text" +
		" FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.transcript_json) = 'array' THEN c.transcript_json ELSE '[]'::jsonb END) WITH ORDINALITY AS x (seg, ord)" +
		" WHERE (to_tsvector('russian', x.seg->>'text') || to_tsvector('simple', x.seg->>'text')) @@ " + searchq.TSQuery(tsq) +
		" ORDER BY x.ord LIMIT 1) seg ON true ORDER BY c.id DESC"
	type row struct {
		id, room uuid.UUID
		msg      *uuid.UUID
		ws       *uuid.UUID
		by       *uuid.UUID
		at       time.Time
		start    float64
		snippet  string
	}
	rows, err := tx.Query(ctx, sql, a.Values()...)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.room, &x.msg, &x.ws, &x.by, &x.at, &x.start, &x.snippet)
		return x, err
	})
	if err != nil {
		return err
	}
	for _, x := range page(req, sec, list, func(x row) (float64, uuid.UUID) { return 0, x.id }) {
		sec.Items = append(sec.Items, &v1.SearchHit{Snippet: x.snippet, WorkspaceId: str(x.ws), At: ts(x.at), AuthorId: str(x.by),
			Ref: &v1.SearchHit_Transcript{Transcript: &v1.SearchTranscriptRef{RecordingId: x.id.String(), RoomId: x.room.String(),
				OffsetMs: int64(x.start * 1000), MessageId: str(x.msg)}}})
	}
	return nil
}

// ---- wiki ----

// WikiVector must stay the expression of wiki_pages_search_idx (00091) over wiki_pages w; the
// sqlc query SearchWikiPages (queries/wiki.sql) spells it out too.
const WikiVector = "(to_tsvector('russian', w.title || ' ' || w.plain_text) || to_tsvector('simple', w.title || ' ' || w.plain_text))"

// wiki is the section of wiki pages (ADR-0096 §7): the candidates come from sqlc
// SearchWikiPages (full text over title and text, trigram / substring over the title, ranked by
// relevance × freshness), the access filter is the page rule itself (perm.ComputeWikiPageIn over
// the candidates' chains, wikiacl) and the snippets are ts_headline of the page's text. Newest
// first (sort=new) orders by id (uuidv7: creation).
func (s *Service) wiki(ctx context.Context, tx pgx.Tx, req *request, sc *scope, sec *v1.SearchSection) error {
	if len(sc.wss) == 0 {
		return nil
	}
	members := make(map[uuid.UUID]perm.Member, len(sc.wss))
	for _, sp := range sc.wss {
		members[sp.id] = sp.m
	}
	q := s.db.Q.WithTx(tx)
	rows, err := q.SearchWikiPages(ctx, sqlc.SearchWikiPagesParams{Tsq: req.fq.TS, Words: req.fq.Text, Phrase: searchq.Like(req.fq.Text),
		Now: req.now, WorkspaceIds: sc.workspaceIDs(), Lim: candidateCap})
	if err != nil || len(rows) == 0 {
		return err
	}
	ids := make([]uuid.UUID, len(rows))
	for i, r := range rows {
		ids[i] = r.ID
	}
	ch, err := wikiacl.Load(ctx, q, ids)
	if err != nil {
		return err
	}
	rel := req.relevance(sec.Type)
	visible := rows[:0]
	for _, r := range rows {
		if ch.Has(r.ID) && ch.Bits(members[r.WorkspaceID], &r.ID).Has(perm.WikiView) {
			visible = append(visible, r)
		}
	}
	total(req, sec, int64(len(visible)))
	if !rel {
		slices.SortFunc(visible, func(a, b sqlc.SearchWikiPagesRow) int { return bytes.Compare(b.ID[:], a.ID[:]) })
	}
	if req.cur != nil {
		cid := req.cur.id()
		after := visible[:0]
		for _, r := range visible {
			if rel && (r.Score < req.cur.R || (r.Score == req.cur.R && bytes.Compare(r.ID[:], cid[:]) < 0)) ||
				!rel && bytes.Compare(r.ID[:], cid[:]) < 0 {
				after = append(after, r)
			}
		}
		visible = after
	}
	if len(visible) > req.limit+1 {
		visible = visible[:req.limit+1]
	}
	list := page(req, sec, visible, func(r sqlc.SearchWikiPagesRow) (float64, uuid.UUID) { return r.Score, r.ID })
	if len(list) == 0 {
		return nil
	}
	pageIDs := make([]uuid.UUID, len(list))
	for i, r := range list {
		pageIDs[i] = r.ID
	}
	heads, err := q.WikiSearchHeadlines(ctx, sqlc.WikiSearchHeadlinesParams{Tsq: req.fq.TS, Options: searchq.HeadlineOptions, Ids: pageIDs})
	if err != nil {
		return err
	}
	snippets := make(map[uuid.UUID]string, len(heads))
	for _, h := range heads {
		snippets[h.ID] = h.Snippet
	}
	for _, r := range list {
		icon := ""
		if r.Icon != nil {
			icon = *r.Icon
		}
		sec.Items = append(sec.Items, &v1.SearchHit{Snippet: snippets[r.ID], Title: r.Title, WorkspaceId: r.WorkspaceID.String(), At: ts(r.UpdatedAt),
			AuthorId: str(r.UpdatedBy), Ref: &v1.SearchHit_Wiki{Wiki: &v1.SearchWikiRef{PageId: r.ID.String(), Icon: icon, Path: wikiPath(ch, members[r.WorkspaceID], r.ID)}}})
	}
	return nil
}

// wikiPath names the pages above id that m sees, the topmost first — the rule of the page's
// breadcrumbs: above a page they do not see, nothing is named.
func wikiPath(ch *wikiacl.Chains, m perm.Member, id uuid.UUID) []string {
	chain := ch.Path(id)
	if len(chain) < 2 {
		return nil
	}
	chain = chain[:len(chain)-1]
	start := 0
	for i, p := range chain {
		if !ch.Bits(m, &p.ID).Has(perm.WikiView) {
			start = i + 1
		}
	}
	out := make([]string, 0, len(chain)-start)
	for _, p := range chain[start:] {
		out = append(out, p.Title)
	}
	return out
}

// ---- disk ----

type diskRow struct {
	id, ws       uuid.UUID
	parent, file *uuid.UUID
	owner        *uuid.UUID
	kind, name   string
	mime         string
	size         int64
	at           time.Time
	score        float64
}

// disk is the section of Disk folders and files (ADR-0094): live items of the caller's
// workspaces whose name matches like a file name (trigram / substring per word, over
// disk_items_name_fold_trgm_idx), ranked like files (whole phrase in the name, else word similarity,
// × freshness of updated_at) or newest first (id: uuidv7, creation). The access filter is the
// Disk rule itself (perm.ComputeDiskItemIn over the candidates' chains, diskacl): an item the
// caller has no DISK_VIEW on — another member's private folder and everything in it — is never
// returned, nor counted.
func (s *Service) disk(ctx context.Context, tx pgx.Tx, req *request, sc *scope, sec *v1.SearchSection) error {
	if len(sc.wss) == 0 {
		return nil
	}
	members := make(map[uuid.UUID]perm.Member, len(sc.wss))
	for _, sp := range sc.wss {
		members[sp.id] = sp.m
	}
	rel := req.relevance(sec.Type)
	var a boards.Args
	score, first := "0::float8", "di.id DESC"
	if rel {
		dname := searchq.FoldSQL("di.name")
		score = "((CASE WHEN " + dname + " ILIKE " + a.Add(searchq.Like(req.fq.Text)) + "::text THEN 1.0 ELSE word_similarity(" + a.Add(req.fq.Text) +
			"::text, " + dname + ") END) * " + fresh("di.updated_at", a.Add(req.now)) + ")::float8"
		first = "score DESC, di.id DESC"
	}
	sql := "SELECT di.id, di.workspace_id, di.parent_id, di.kind, di.name, di.file_id, di.owner_id, coalesce(f.mime, ''), coalesce(f.size, 0)::bigint, di.updated_at, " +
		score + " AS score FROM disk_items di LEFT JOIN files f ON f.id = di.file_id" +
		" WHERE di.workspace_id = ANY(" + a.Add(sc.workspaceIDs()) + "::uuid[]) AND di.trashed_at IS NULL AND " +
		searchq.TitleMatch("di.name", req.fq, a.Add) + newer("di.id", rel, req, &a) +
		" ORDER BY " + first + " LIMIT " + strconv.Itoa(candidateCap)
	rows, err := tx.Query(ctx, sql, a.Values()...)
	if err != nil {
		return err
	}
	cands, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (diskRow, error) {
		var x diskRow
		err := r.Scan(&x.id, &x.ws, &x.parent, &x.kind, &x.name, &x.file, &x.owner, &x.mime, &x.size, &x.at, &x.score)
		return x, err
	})
	if err != nil || len(cands) == 0 {
		return err
	}
	ids := make([]uuid.UUID, len(cands))
	for i, x := range cands {
		ids[i] = x.id
	}
	ch, err := diskacl.Load(ctx, s.db.Q.WithTx(tx), ids)
	if err != nil {
		return err
	}
	visible := cands[:0]
	for _, x := range cands {
		if ch.Has(x.id) && ch.Bits(members[x.ws], &x.id).Has(perm.DiskView) {
			visible = append(visible, x)
		}
	}
	total(req, sec, int64(len(visible)))
	if rel && req.cur != nil { // newest first is paged by the SQL above (newer)
		cid := req.cur.id()
		after := visible[:0]
		for _, x := range visible {
			if x.score < req.cur.R || (x.score == req.cur.R && bytes.Compare(x.id[:], cid[:]) < 0) {
				after = append(after, x)
			}
		}
		visible = after
	}
	if len(visible) > req.limit+1 {
		visible = visible[:req.limit+1]
	}
	for _, x := range page(req, sec, visible, func(x diskRow) (float64, uuid.UUID) { return x.score, x.id }) {
		ref := &v1.SearchDiskRef{ItemId: x.id.String(), ParentId: str(x.parent), Folder: x.kind == "folder", Path: diskPath(ch, members[x.ws], x.id)}
		if x.file != nil {
			ref.FileId, ref.Mime, ref.Size = x.file.String(), x.mime, x.size
		}
		sec.Items = append(sec.Items, &v1.SearchHit{Snippet: markWords(x.name, req.fq.Words), Title: x.name, WorkspaceId: x.ws.String(),
			At: ts(x.at), AuthorId: str(x.owner), Ref: &v1.SearchHit_Disk{Disk: ref}})
	}
	return nil
}

// diskPath names the folders above id that m sees, the topmost first — the breadcrumbs rule of
// GET /api/disk/items/{id}/path: above a folder they do not see, nothing is named.
func diskPath(ch *diskacl.Chains, m perm.Member, id uuid.UUID) []string {
	chain := ch.Path(id)
	if len(chain) < 2 {
		return nil
	}
	chain = chain[:len(chain)-1]
	start := 0
	for i, it := range chain {
		if !ch.Bits(m, &it.ID).Has(perm.DiskView) {
			start = i + 1
		}
	}
	out := make([]string, 0, len(chain)-start)
	for _, it := range chain[start:] {
		out = append(out, it.Name)
	}
	return out
}

package search

import (
	"context"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/boards"
	"github.com/calaba/calaba/server/internal/conversations"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/searchq"
)

// phraseVector must stay the expression of crr_phrases_search_idx (00172) over crr_phrases p.
const phraseVector = "(to_tsvector('russian', coalesce(p.text, '')) || to_tsvector('simple', coalesce(p.text, '')))"

// conversationViewer is the caller as a reader of the archive over the workspaces of the scope:
// the rooms' computed bits (rooms.VisibleBits, like every section) through the one visibility
// rule (conversations.Viewer). Guests and bots read nothing (ADR-0181 §6.4, §12.6); an agent of
// a person (MCP connection, a bot on behalf) only the workspaces its `conversations` grant opens
// (conversations.Granted; open = nil: none). room: the room filter (nil = every room).
func conversationViewer(sc *scope, room *uuid.UUID, open func(ws uuid.UUID) bool) (conversations.Viewer, []uuid.UUID) {
	var v conversations.Viewer
	if sc.bot || open == nil {
		return v, nil
	}
	v.User = sc.user
	var rooms []uuid.UUID
	for _, sp := range sc.wss {
		if !open(sp.id) {
			continue
		}
		guest := sp.m.Role == perm.RoleGuest || sp.m.Bot
		for rid, b := range sp.bits {
			if room != nil && rid != *room {
				continue
			}
			n := len(v.Full) + len(v.Heard)
			v.Room(rid, b, guest, false)
			if len(v.Full)+len(v.Heard) > n {
				rooms = append(rooms, rid)
			}
		}
	}
	return v, rooms
}

// conversations is the section of recorded conversations (ADR-0181 §5.5): remarks matching q
// that the caller may read — the visibility rule in the same WHERE as the full-text match
// (§12.3), hidden remarks found by nobody (ADR-0200 §7) — newest first; without q (type=conversations with a filter) the readable
// conversations themselves. Filters: from / to (the start), people, room.
func (s *Service) conversations(ctx context.Context, tx pgx.Tx, req *request, sc *scope, sec *v1.SearchSection) error {
	open, err := s.conversationGrants(ctx, sc)
	if err != nil {
		return err
	}
	if open == nil && conversations.Agent(ctx) && len(req.types) == 1 { // asked for the archive alone: say why it is empty
		if sc.bot {
			return auth.ErrBotNotAllowed // never a bot as itself (ADR-0181 §6.4)
		}
		return conversations.ErrNotGranted
	}
	v, rooms := conversationViewer(sc, req.conv.room, open)
	if len(rooms) == 0 {
		return nil
	}
	if req.raw == "" {
		return s.conversationList(ctx, tx, req, sc, v, rooms, sec)
	}
	var a boards.Args
	b := v.Bind(a.Add)
	tsq := a.Add(req.q.TS)
	from := " FROM crr_phrases p JOIN crr_conversations c ON c.id = p.conversation_id" + b.HeardSpan("c") + " WHERE " + phraseVector + " @@ " + searchq.TSQuery(tsq) +
		" AND p.room_id = ANY(" + a.Add(rooms) + "::uuid[]) AND c.deleted_at IS NULL AND " + conversations.Shown("p") + " AND " + b.Remark("p")
	from += convFilterSQL(req, b, "p.started_at", &a)
	if req.cur == nil {
		var n int64
		if err := tx.QueryRow(ctx, "SELECT count(*) FROM (SELECT 1"+from+" LIMIT "+strconv.Itoa(candidateCap)+") x", a.Values()...).Scan(&n); err != nil {
			return err
		}
		total(req, sec, n)
	}
	from += newer("p.id", false, req, &a)
	opts := a.Add(searchq.HeadlineOptions)
	// The speech a partial participant heard, not the whole conversation's (ADR-0181 §6.4).
	sql := "SELECT p.id, p.conversation_id, p.room_id, p.workspace_id, p.author_user_id, p.started_at, " + conversations.SeenSpeech("c") + ", " +
		searchq.Headline("coalesce(p.text, '')", tsq, opts) + from + " ORDER BY p.id DESC LIMIT " + strconv.Itoa(req.limit+1)
	type row struct {
		id, conv, room, ws uuid.UUID
		author             *uuid.UUID
		at                 time.Time
		speech             int64
		snippet            string
	}
	rows, err := tx.Query(ctx, sql, a.Values()...)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.conv, &x.room, &x.ws, &x.author, &x.at, &x.speech, &x.snippet)
		return x, err
	})
	if err != nil {
		return err
	}
	for _, x := range page(req, sec, list, func(x row) (float64, uuid.UUID) { return 0, x.id }) {
		sec.Items = append(sec.Items, &v1.SearchHit{Snippet: x.snippet, WorkspaceId: x.ws.String(), At: ts(x.at), AuthorId: str(x.author),
			Ref: &v1.SearchHit_Conversation{Conversation: &v1.SearchConversationRef{ConversationId: x.conv.String(), RoomId: x.room.String(),
				RemarkId: x.id.String(), SpeechMs: x.speech}}})
	}
	return nil
}

// conversationGrants: which workspaces of the scope the caller reads the archive of at all
// (conversations.Granted per workspace); nil when none.
func (s *Service) conversationGrants(ctx context.Context, sc *scope) (func(uuid.UUID) bool, error) {
	if sc.bot {
		return nil, nil
	}
	open := map[uuid.UUID]bool{}
	// Only a member's consent is per workspace (ADR-0111); any other grant is the identity's own.
	id, _ := auth.FromContext(ctx)
	perWS := id.OnBehalf() && id.ForMember
	var all *bool
	for _, sp := range sc.wss {
		if all != nil {
			open[sp.id] = *all
			continue
		}
		ok, err := conversations.Granted(ctx, s.db.Q, sp.id)
		if err != nil {
			return nil, err
		}
		open[sp.id] = ok
		if !perWS {
			all = &ok
		}
	}
	for ws, ok := range open {
		if !ok {
			delete(open, ws)
		}
	}
	if len(open) == 0 {
		return nil, nil
	}
	return func(ws uuid.UUID) bool { return open[ws] }, nil
}

// convFilterSQL is the filters' condition over remark p / conversation c (at: the column of the
// start the dates bound).
func convFilterSQL(req *request, b *conversations.Bound, at string, a *boards.Args) string {
	sql := ""
	if req.conv.from != nil {
		sql += " AND " + at + " >= " + a.Add(*req.conv.from)
	}
	if req.conv.to != nil {
		sql += " AND " + at + " < " + a.Add(*req.conv.to)
	}
	if len(req.conv.people) > 0 {
		sql += " AND " + b.PeopleSQL("c", a.Add(req.conv.people))
	}
	return sql
}

// conversationList: the readable conversations by the filters alone, newest first; the snippet
// is the summary's first line for a reader of the whole conversation.
func (s *Service) conversationList(ctx context.Context, tx pgx.Tx, req *request, sc *scope, v conversations.Viewer, rooms []uuid.UUID, sec *v1.SearchSection) error {
	var a boards.Args
	b := v.Bind(a.Add)
	from := " FROM crr_conversations c" + b.HeardSpan("c") + " WHERE c.workspace_id = ANY(" + a.Add(sc.workspaceIDs()) + "::uuid[]) AND c.room_id = ANY(" + a.Add(rooms) + "::uuid[]) AND " + b.Readable("c")
	from += convFilterSQL(req, b, conversations.SeenStart("c"), &a)
	if req.cur == nil {
		var n int64
		if err := tx.QueryRow(ctx, "SELECT count(*) FROM (SELECT 1"+from+" LIMIT "+strconv.Itoa(candidateCap)+") x", a.Values()...).Scan(&n); err != nil {
			return err
		}
		total(req, sec, n)
	}
	// Newest first by the start the reader knows, then id (ids are random, ADR-0181 §6.4: nothing
	// is ordered by them in time); the cursor carries that start (score, µs) and the id.
	seen := conversations.SeenStart("c")
	if req.cur != nil {
		from += " AND (" + seen + ", c.id) < (" + a.Add(time.UnixMicro(int64(req.cur.R))) + "::timestamptz, " + a.Add(req.cur.id()) + "::uuid)"
	}
	// The archive's own columns and presentation (conversations.Row.Proto): a partial participant's
	// start, end and speech are those of what they heard, their people only those they heard
	// (ADR-0181 §6.4).
	sql := "SELECT " + conversations.Columns(b) + from + " ORDER BY " + seen + " DESC, c.id DESC LIMIT " + strconv.Itoa(req.limit+1)
	rows, err := tx.Query(ctx, sql, a.Values()...)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, conversations.ScanRow)
	if err != nil {
		return err
	}
	shown := page(req, sec, list, func(x conversations.Row) (float64, uuid.UUID) { return float64(x.SeenStart().UnixMicro()), x.ID() })
	convs := make([]*v1.Conversation, len(shown))
	for i, x := range shown {
		convs[i] = x.Proto(v.User)
	}
	if err := conversations.NamePeople(ctx, s.db.Q, convs...); err != nil {
		return err
	}
	for _, c := range convs {
		snippet := ""
		if c.GetAccess() == v1.ConversationAccess_CONVERSATION_ACCESS_FULL {
			snippet = firstLine(c.GetSummary())
		}
		sec.Items = append(sec.Items, &v1.SearchHit{Snippet: snippet, WorkspaceId: c.GetWorkspaceId(), At: c.GetStartedAt(),
			Ref: &v1.SearchHit_Conversation{Conversation: &v1.SearchConversationRef{ConversationId: c.GetId(), RoomId: c.GetRoomId(), SpeechMs: c.GetSpeechMs(), Conversation: c}}})
	}
	return nil
}

// firstLine is the first non-empty line of a summary, without highlight marks (the client
// shows it as plain text), at most 200 characters.
func firstLine(s string) string {
	s = strings.NewReplacer(searchq.MarkStart, "", searchq.MarkStop, "").Replace(s)
	for _, l := range strings.Split(s, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			if r := []rune(l); len(r) > 200 {
				return string(r[:200]) + "…"
			}
			return l
		}
	}
	return ""
}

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
// rule (conversations.Viewer). Guests, bots and a bot on behalf of its owner read nothing
// (ADR-0181 §6.4, §12.6). room: the room filter (nil = every room).
func conversationViewer(ctx context.Context, sc *scope, room *uuid.UUID) (conversations.Viewer, []uuid.UUID) {
	var v conversations.Viewer
	if sc.bot || auth.ViaBot(ctx) != nil {
		return v, nil
	}
	v.User = sc.user
	var rooms []uuid.UUID
	for _, sp := range sc.wss {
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
// (§12.3) — newest first; without q (type=conversations with a filter) the readable
// conversations themselves. Filters: from / to (the start), people, room.
func (s *Service) conversations(ctx context.Context, tx pgx.Tx, req *request, sc *scope, sec *v1.SearchSection) error {
	v, rooms := conversationViewer(ctx, sc, req.conv.room)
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
		" AND p.room_id = ANY(" + a.Add(rooms) + "::uuid[]) AND c.deleted_at IS NULL AND " + b.Remark("p")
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
	from += newer("c.id", false, req, &a)
	// A partial participant's start and speech are those of what they heard (ADR-0181 §6.4).
	sql := "SELECT c.id, c.room_id, c.workspace_id, " + conversations.SeenStart("c") + ", " + conversations.SeenSpeech("c") + ", " + b.Access("c") + ", coalesce(c.summary, '')" + from +
		" ORDER BY c.id DESC LIMIT " + strconv.Itoa(req.limit+1)
	type row struct {
		id, room, ws uuid.UUID
		at           time.Time
		speech       int64
		access       int32
		summary      string
	}
	rows, err := tx.Query(ctx, sql, a.Values()...)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.room, &x.ws, &x.at, &x.speech, &x.access, &x.summary)
		return x, err
	})
	if err != nil {
		return err
	}
	for _, x := range page(req, sec, list, func(x row) (float64, uuid.UUID) { return 0, x.id }) {
		snippet := ""
		if v1.ConversationAccess(x.access) == v1.ConversationAccess_CONVERSATION_ACCESS_FULL {
			snippet = firstLine(x.summary)
		}
		sec.Items = append(sec.Items, &v1.SearchHit{Snippet: snippet, WorkspaceId: x.ws.String(), At: ts(x.at),
			Ref: &v1.SearchHit_Conversation{Conversation: &v1.SearchConversationRef{ConversationId: x.id.String(), RoomId: x.room.String(), SpeechMs: x.speech}}})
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

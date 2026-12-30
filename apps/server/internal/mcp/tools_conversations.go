package mcp

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
)

// The archive of recorded conversations, read-only (ADR-0181 addendum 2026-12-07, before RAG):
// `conversations` lists what the caller sees for a period, `conversation` reads one with its
// remarks; `conversations_search` (ADR-0186 step 4) finds remarks by words. All call the archive's own REST routes (GET /api/rooms/{id}/conversations,
// GET /api/conversations/{id}, the archive section of GET /api/search, POST
// /api/conversations/search) — the visibility rule
// (conversations.Viewer / Bound: VIEW_CONVERSATIONS, presence, the bounds a partial participant
// heard) and the person's `conversations` grant (conversations.Granted) are theirs; the tools
// only shape the answer. No audio, no writes.

// metricConversationReads counts the archive reads of the tools (the archive has no read journal).
var metricConversationReads = promauto.NewCounterVec(prometheus.CounterOpts{
	Name: "calaba_mcp_conversations_reads_total",
	Help: "Reads of the conversation archive through the MCP tools, by tool (ADR-0181 addendum).",
}, []string{"tool"})

// logRead records who read what of the archive through MCP (the server log; the metric above).
func logRead(ctx context.Context, tool string, ids []string) {
	metricConversationReads.WithLabelValues(tool).Inc()
	id, _ := auth.FromContext(ctx)
	attrs := []any{"tool", tool, "user_id", id.UserID, "conversations", ids}
	if id.OnBehalf() {
		attrs = append(attrs, "via_bot", id.ViaBot)
	} else if id.MCP {
		attrs = append(attrs, "mcp_session", id.SessionID)
	}
	slog.InfoContext(ctx, "mcp conversations read", attrs...)
}

// notGrantedHint adds what to do to the archive's refusal of an agent without the scope.
func notGrantedHint(err error) error {
	var ae *apiError
	if errors.As(err, &ae) && ae.status == http.StatusForbidden && ae.e.GetReason() == "CONVERSATIONS_NOT_GRANTED" {
		return errors.New(ae.Error() + ": the person has not let this agent read their conversations; only they can, in Calab")
	}
	return err
}

// zoneOf is the caller with their zone; on behalf of a member (ADR-0111: the profile is closed to
// such a bot) UTC.
func zoneOf(ctx context.Context, c *api) (whoAmI, error) {
	me, err := caller(ctx, c)
	var ae *apiError
	if errors.As(err, &ae) && ae.status == http.StatusForbidden && ae.e.GetReason() == "ON_BEHALF_ROUTE" {
		return whoAmI{loc: time.UTC}, nil
	}
	return me, err
}

// convWindow is [from, to) of the arguments; default the 7 days to the end of today (or to `to`).
func convWindow(a args, loc *time.Location) (time.Time, time.Time, error) {
	now := time.Now().In(loc)
	to := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc).AddDate(0, 0, 1)
	from := to.AddDate(0, 0, -7)
	var err error
	if a.From != "" {
		if from, err = parseWhen(a.From, loc); err != nil {
			return from, to, err
		}
	}
	if a.To != "" {
		if to, err = parseWhen(a.To, loc); err != nil {
			return from, to, err
		}
		if len(strings.TrimSpace(a.To)) == len(time.DateOnly) { // a date: the whole day
			to = to.AddDate(0, 0, 1)
		}
		if a.From == "" { // only to: the 7 days before it, not before today
			from = to.AddDate(0, 0, -7)
		}
	}
	if !to.After(from) {
		return from, to, errors.New("to must be after from")
	}
	return from, to, nil
}

// roomNames caches the names of the rooms of workspaces (one call per workspace).
type roomNames map[string]map[string]string

func (n roomNames) name(ctx context.Context, c *api, ws, room string) string {
	m, ok := n[ws]
	if !ok {
		m = map[string]string{}
		var r v1.ListRoomsResponse
		if err := c.call(ctx, http.MethodGet, "/api/workspaces/"+seg(ws)+"/rooms", nil, nil, &r); err == nil {
			for _, x := range r.GetRooms() {
				m[x.GetId()] = x.GetName()
			}
		}
		n[ws] = m
	}
	if s := m[room]; s != "" {
		return s
	}
	return room
}

// convBrief is a conversation as listed: times in the caller's zone (for a partial participant
// those of what they heard — the archive gives them so), people by their labels, the summary's
// first line.
func convBrief(ctx context.Context, c *api, x *v1.Conversation, me whoAmI, rooms roomNames, ws bool) map[string]any {
	start := x.GetStartedAt().AsTime()
	out := map[string]any{"id": x.GetId(), "room": rooms.name(ctx, c, x.GetWorkspaceId(), x.GetRoomId())}
	if x.GetEndedAt() != nil {
		end := x.GetEndedAt().AsTime()
		out["when"] = span(start, end, false, me.loc)
		out["duration"] = minutes(end.Sub(start))
	} else {
		out["when"] = start.In(me.loc).Format("2006-01-02 15:04") + "–…"
	}
	out["speech"] = minutes(time.Duration(x.GetSpeechMs()) * time.Millisecond)
	if ws {
		out["workspace"] = x.GetWorkspaceId()
	}
	switch x.GetStatus() {
	case v1.ConversationStatus_CONVERSATION_STATUS_OPEN:
		out["status"] = "ongoing"
	case v1.ConversationStatus_CONVERSATION_STATUS_PROCESSING:
		out["status"] = "processing"
	}
	if x.GetAccess() == v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL {
		out["partial"] = true // only what the caller heard: its remarks and times, no status (ADR-0181 §6.4)
	}
	if names := x.GetParticipantNames(); len(names) > 0 {
		out["people"] = names
	}
	out["summary"] = firstLine(x.GetSummary())
	out["remarks"] = x.GetRemarkCount()
	return compact(out)
}

// minutes is a short duration: "45s", "12m", "1h05m".
func minutes(d time.Duration) string {
	switch {
	case d < time.Minute:
		return strconv.Itoa(int(d.Round(time.Second)/time.Second)) + "s"
	case d < time.Hour:
		return strconv.Itoa(int(d.Round(time.Minute)/time.Minute)) + "m"
	}
	d = d.Round(time.Minute)
	return strconv.Itoa(int(d/time.Hour)) + "h" + leftPad2(int(d%time.Hour/time.Minute)) + "m"
}

func leftPad2(n int) string {
	if n < 10 {
		return "0" + strconv.Itoa(n)
	}
	return strconv.Itoa(n)
}

// firstLine is the first non-empty line of a text, at most 300 characters.
func firstLine(s string) string {
	for _, l := range strings.Split(s, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			return clipRunes(l, 300)
		}
	}
	return ""
}

// listConversations: the caller's conversations of a period, newest first. With room — the room's
// list (GET /api/rooms/{id}/conversations); without — the archive section of the search across the
// caller's workspaces (or one).
func listConversations(ctx context.Context, c *api, a args) (any, error) {
	me, err := zoneOf(ctx, c)
	if err != nil {
		return nil, err
	}
	from, to, err := convWindow(a, me.loc)
	if err != nil {
		return nil, err
	}
	limit := clamp(a.Limit, 10, 20)
	qs := url.Values{"from": {from.UTC().Format(time.RFC3339)}, "to": {to.UTC().Format(time.RFC3339)}, "limit": {strconv.Itoa(limit)}}
	var list []*v1.Conversation
	next := ""
	if room := strings.TrimSpace(a.Room); room != "" {
		if _, perr := uuid.Parse(room); perr != nil {
			ws, err := oneWorkspace(ctx, c, a.Workspace)
			if err != nil {
				return nil, err
			}
			if room, err = resolveRoom(ctx, c, ws, room, true); err != nil {
				return nil, err
			}
		}
		if a.Cursor != "" {
			qs.Set("before", a.Cursor)
		}
		var r v1.ListConversationsResponse
		if err := c.call(ctx, http.MethodGet, "/api/rooms/"+seg(room)+"/conversations", qs, nil, &r); err != nil {
			return nil, notGrantedHint(err)
		}
		list, next = r.GetConversations(), r.GetNextBefore()
	} else {
		scope := "all"
		if ws := strings.TrimSpace(a.Workspace); ws != "" {
			scope = ws
		}
		qs.Set("type", "conversations")
		qs.Set("scope", scope)
		if a.Cursor != "" {
			qs.Set("cursor", a.Cursor)
		}
		var r v1.SearchResponse
		if err := c.call(ctx, http.MethodGet, "/api/search", qs, nil, &r); err != nil {
			return nil, onBehalfHint(notGrantedHint(err), "on behalf of a member give room: listing across rooms is closed to such a bot")
		}
		for _, sec := range r.GetSections() {
			for _, h := range sec.GetItems() {
				if cv := h.GetConversation().GetConversation(); cv != nil {
					list = append(list, cv)
				}
			}
			if sec.GetNextCursor() != "" {
				next = sec.GetNextCursor()
			}
		}
	}
	several := map[string]bool{}
	for _, x := range list {
		several[x.GetWorkspaceId()] = true
	}
	rooms := roomNames{}
	items := make([]map[string]any, 0, len(list))
	ids := make([]string, 0, len(list))
	for _, x := range list {
		items = append(items, convBrief(ctx, c, x, me, rooms, len(several) > 1))
		ids = append(ids, x.GetId())
	}
	logRead(ctx, "conversations", ids)
	out := map[string]any{"tz": me.zone(), "from": from.In(me.loc).Format("2006-01-02 15:04"), "to": to.In(me.loc).Format("2006-01-02 15:04"), "conversations": items, "cursor": next}
	return compact(out), nil
}

// readConversation: one conversation with the remarks the caller may read
// (GET /api/conversations/{id}), names as the archive labels them; a page of remarks.
func readConversation(ctx context.Context, c *api, a args) (any, error) {
	if err := need("conversation", a.Conversation); err != nil {
		return nil, err
	}
	me, err := zoneOf(ctx, c)
	if err != nil {
		return nil, err
	}
	var r v1.GetConversationResponse
	if err := c.call(ctx, http.MethodGet, "/api/conversations/"+seg(a.Conversation), nil, nil, &r); err != nil {
		return nil, notGrantedHint(err)
	}
	x := r.GetConversation()
	out := convBrief(ctx, c, x, me, roomNames{}, true)
	out["tz"] = me.zone()
	delete(out, "summary")
	if s := strings.TrimSpace(x.GetSummary()); s != "" {
		out["summary"] = s
	}
	start := 0
	if a.Cursor != "" {
		n, err := strconv.Atoi(a.Cursor)
		if err != nil || n < 0 {
			return nil, errors.New("cursor: a number from the previous answer")
		}
		start = n
	}
	limit := clamp(a.Limit, 300, 1000)
	all := r.GetRemarks()
	remarks := make([]map[string]any, 0, min(limit, max(len(all)-start, 0)))
	for i := start; i < len(all) && len(remarks) < limit; i++ {
		rm := all[i]
		item := map[string]any{
			"at":   rm.GetStartedAt().AsTime().In(me.loc).Format("2006-01-02 15:04:05"),
			"dur":  minutes(time.Duration(rm.GetDurationMs()) * time.Millisecond),
			"who":  rm.GetName(),
			"text": rm.GetText(),
		}
		switch rm.GetStatus() {
		case v1.RemarkStatus_REMARK_STATUS_PENDING:
			item["status"] = "not recognized yet"
		case v1.RemarkStatus_REMARK_STATUS_FAILED:
			item["status"] = "not recognized"
		case v1.RemarkStatus_REMARK_STATUS_SKIPPED:
			item["status"] = "no speech"
		}
		if rm.GetHidden() { // the archive gives no text of it to anyone (ADR-0200 §7)
			item["status"] = "hidden"
		}
		remarks = append(remarks, compact(item))
	}
	out["remarks"] = remarks
	if end := start + len(remarks); end < len(all) {
		out["cursor"] = strconv.Itoa(end)
		out["total"] = len(all)
	}
	logRead(ctx, "conversation", []string{x.GetId()})
	return out, nil
}

// searchConversations: remarks of the caller's archive that match a query
// (POST /api/conversations/search, ADR-0186 §6, step 4) — the chunks the caller may read whole,
// best first, each with its conversation (as `conversation` shows it) and its remarks. No LLM on
// the server: the agent's own model answers from them. Only where RAG is on (CRR_RAG,
// CRR_WORKSPACES) and with the person's `conversations` grant — the route's own gates.
func searchConversations(ctx context.Context, c *api, a args) (any, error) {
	if err := need("query", a.Query); err != nil {
		return nil, err
	}
	me, err := zoneOf(ctx, c)
	if err != nil {
		return nil, err
	}
	req := &v1.SearchConversationsRequest{Query: a.Query, WorkspaceId: strings.TrimSpace(a.Workspace), Limit: uint32(clamp(a.Limit, 10, 20))} //nolint:gosec // 1..20
	if a.From != "" {
		from, err := parseWhen(a.From, me.loc)
		if err != nil {
			return nil, err
		}
		req.From = timestamppb.New(from)
	}
	if a.To != "" {
		to, err := parseWhen(a.To, me.loc)
		if err != nil {
			return nil, err
		}
		if len(strings.TrimSpace(a.To)) == len(time.DateOnly) { // a date: the whole day
			to = to.AddDate(0, 0, 1)
		}
		if req.From != nil && !to.After(req.From.AsTime()) {
			return nil, errors.New("to must be after from")
		}
		req.To = timestamppb.New(to)
	}
	// A room or a person by name is looked up in one workspace (ids need none).
	room := strings.TrimSpace(a.Room)
	byName := false
	if _, perr := uuid.Parse(room); room != "" && perr != nil {
		byName = true
	}
	for _, p := range a.People {
		if _, perr := uuid.Parse(strings.TrimSpace(p)); perr != nil {
			byName = true
		}
	}
	ws := req.GetWorkspaceId()
	if byName {
		if ws, err = oneWorkspace(ctx, c, ws); err != nil {
			return nil, err
		}
	}
	if room != "" {
		if req.RoomId, err = resolveRoom(ctx, c, ws, room, true); err != nil {
			return nil, err
		}
	}
	if len(a.People) > 0 {
		if req.People, err = users(ctx, c, ws, a.People); err != nil {
			return nil, err
		}
	}
	var r v1.SearchConversationsResponse
	if err := c.call(ctx, http.MethodPost, "/api/conversations/search", nil, req, &r); err != nil {
		var ae *apiError
		if errors.As(err, &ae) && ae.status == http.StatusNotFound {
			return nil, errors.New(ae.Error() + ": search of recorded conversations is not enabled in this workspace (or in any of yours)")
		}
		return nil, onBehalfHint(notGrantedHint(err), "on behalf of a member the search is closed: list a room with conversations, then read with conversation")
	}
	several := map[string]bool{}
	for _, h := range r.GetHits() {
		several[h.GetConversation().GetWorkspaceId()] = true
	}
	rooms := roomNames{}
	hits := make([]map[string]any, 0, len(r.GetHits()))
	var ids []string
	for _, h := range r.GetHits() {
		x := h.GetConversation()
		hit := map[string]any{"conversation": x.GetId(), "room": rooms.name(ctx, c, x.GetWorkspaceId(), x.GetRoomId())}
		if x.GetEndedAt() != nil {
			hit["when"] = span(x.GetStartedAt().AsTime(), x.GetEndedAt().AsTime(), false, me.loc)
		}
		if len(several) > 1 {
			hit["workspace"] = x.GetWorkspaceId()
		}
		if x.GetAccess() == v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL {
			hit["partial"] = true // the bounds and remarks of what the caller heard (ADR-0181 §6.4)
		}
		remarks := make([]map[string]any, 0, len(h.GetRemarks()))
		for _, rm := range h.GetRemarks() {
			remarks = append(remarks, map[string]any{
				"at":   rm.GetStartedAt().AsTime().In(me.loc).Format("2006-01-02 15:04:05"),
				"who":  rm.GetName(),
				"text": rm.GetText(),
			})
		}
		hit["remarks"] = remarks
		hits = append(hits, compact(hit))
		if !slices.Contains(ids, x.GetId()) {
			ids = append(ids, x.GetId())
		}
	}
	logRead(ctx, "conversations_search", ids)
	return map[string]any{"tz": me.zone(), "hits": hits}, nil
}

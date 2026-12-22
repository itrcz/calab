package messages

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/rooms"
)

// Subscriptions and read state of threads (ADR-0192 §2, CBF-258 S2). A follower's row in
// thread_subscriptions carries the read marker and two flags written only when they change:
// unread (replies of others after the marker) and mentioned. Nothing here scales with the size of
// the room: a reply costs the author's upsert, the automatic subscriptions of the first reply and
// of the directly mentioned, one flag UPDATE over the thread's followers and one index-only read of
// its addressees. Rows in a room the user no longer sees are inert: every read filters by the
// rooms the user sees now, the gateway by VIEW_ROOM, the push re-checks it at send time.

// Page bounds of GET /api/me/threads.
const (
	threadsListDefault = 30
	threadsListMax     = 50
)

// followReply writes the subscriptions of a new reply inside its transaction, after the
// aggregate (t) and the mention rows: its author follows and has read it; on the first reply of a
// thread the root's author follows (a DM: both people); the directly mentioned who see the room
// follow; the followers get unread (the mentioned among them mentioned). A manual «off» is
// overridden only by the user's own reply. Returns the addressees of THREAD_MESSAGE_CREATE: the
// followers and the directly mentioned who see the room, but the author, those who blocked the
// author and a DM's participant who cleared the chat past the root; and the author's own row when
// the reply changed it (own: THREAD_STATE_UPDATE for the author's sessions). @everyone, @here and role mentions never subscribe or address anyone here: in a
// reply outside the feed they are not expanded (saveMentions), and in a broadcast reply they act
// on the room as any message does.
func followReply(ctx context.Context, q *sqlc.Queries, msg sqlc.Message, acc perm.RoomAccess, t sqlc.MessageThread) (notify []uuid.UUID, own *sqlc.ThreadSubscription, err error) {
	root := *msg.ThreadRootID
	written, err := q.SubscribeReplyAuthor(ctx, sqlc.SubscribeReplyAuthorParams{UserID: msg.AuthorID, RootID: root, RoomID: msg.RoomID, ReplyID: &msg.ID})
	if err != nil {
		return nil, nil, err
	}
	if len(written) > 0 {
		own = &written[0]
	}
	var others, mentioned []uuid.UUID
	if acc.DM {
		// ADR-0192 §2: every DM message is addressed to the other person; a new thread follows
		// both. A DM has no mention rows (ADR-0020).
		if t.ReplyCount == 1 {
			others = acc.Members
		}
	} else {
		var cands []uuid.UUID
		if t.ReplyCount == 1 { // a new thread: the root's author
			r, err := q.GetMessageAny(ctx, root)
			if err != nil {
				return nil, nil, err
			}
			if r.AuthorID != msg.AuthorID {
				cands = append(cands, r.AuthorID)
			}
		}
		direct, _ := ParseMentions(msg.Content)
		for _, u := range direct {
			if u != msg.AuthorID && !slices.Contains(cands, u) {
				cands = append(cands, u)
			}
		}
		if len(cands) > 0 {
			viewers, err := perm.NewResolver(q).Viewers(ctx, msg.RoomID, cands)
			if err != nil {
				return nil, nil, err
			}
			others = viewers
			for _, v := range viewers {
				if slices.Contains(direct, v) {
					mentioned = append(mentioned, v)
				}
			}
		}
	}
	if len(others) > 0 {
		if err := q.SubscribeThreadUsers(ctx, sqlc.SubscribeThreadUsersParams{RootID: root, RoomID: msg.RoomID, UserIds: others, AuthorID: msg.AuthorID}); err != nil {
			return nil, nil, err
		}
	}
	if mentioned == nil {
		mentioned = []uuid.UUID{}
	}
	if _, err := q.MarkThreadUnread(ctx, sqlc.MarkThreadUnreadParams{Mentioned: mentioned, RootID: root, AuthorID: msg.AuthorID}); err != nil {
		return nil, nil, err
	}
	notify, err = q.ListThreadAddressees(ctx, sqlc.ListThreadAddresseesParams{RootID: root, RoomID: msg.RoomID, AuthorID: msg.AuthorID, Mentioned: mentioned})
	return notify, own, err
}

// threadAddressees lists the addressees of an edit or a deletion of a reply: the thread's
// followers but the author, those who blocked the author and a DM's participant who cleared the
// chat past the root.
func threadAddressees(ctx context.Context, q *sqlc.Queries, m sqlc.Message) ([]uuid.UUID, error) {
	return q.ListThreadAddressees(ctx, sqlc.ListThreadAddresseesParams{RootID: *m.ThreadRootID, RoomID: m.RoomID, AuthorID: m.AuthorID, Mentioned: []uuid.UUID{}})
}

// idStrings is notify_user_ids on the internal event.
func idStrings(ids []uuid.UUID) []string {
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = id.String()
	}
	return out
}

// caughtUp drops unread of the followers left with no unread reply after a deletion (inside the
// transaction, the deleted reply already gone); returns the changed rows.
func caughtUp(ctx context.Context, q *sqlc.Queries, t *sqlc.MessageThread) ([]sqlc.ThreadSubscription, error) {
	if t == nil {
		return nil, nil // the thread is gone, its subscriptions with it
	}
	return q.ClearThreadUnreadCaughtUp(ctx, t.RootID)
}

// publishStates sends THREAD_STATE_UPDATE to the users whose state changed — only those who see
// the room now: a subscription in a room someone lost reveals nothing (ADR-0192 §4).
func (h *Handlers) publishStates(ctx context.Context, acc perm.RoomAccess, states []sqlc.ThreadSubscription) {
	if len(states) == 0 {
		return
	}
	users := make([]uuid.UUID, len(states))
	for i, s := range states {
		users[i] = s.UserID
	}
	see := users
	if !acc.DM { // a DM's subscriptions are its two people's
		var err error
		if see, err = perm.NewResolver(h.db.Q).Viewers(ctx, states[0].RoomID, users); err != nil {
			return
		}
	}
	for _, s := range states {
		if slices.Contains(see, s.UserID) {
			h.events.User(ctx, s.UserID, stateEvent(s))
		}
	}
}

func stateEvent(s sqlc.ThreadSubscription) *v1.DispatchEvent {
	return &v1.DispatchEvent{Event: &v1.DispatchEvent_ThreadStateUpdate{ThreadStateUpdate: &v1.ThreadStateUpdate{State: pbconv.ThreadState(s)}}}
}

// subscribedRoots: the roots among ids the caller follows (ThreadSummary.subscribed).
func (h *Handlers) subscribedRoots(ctx context.Context, me uuid.UUID, ids []uuid.UUID) (map[uuid.UUID]bool, error) {
	rows, err := h.db.Q.ListSubscribedRoots(ctx, sqlc.ListSubscribedRootsParams{UserID: me, RootIds: ids})
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID]bool, len(rows))
	for _, id := range rows {
		out[id] = true
	}
	return out, nil
}

// callerState is the caller's ThreadState of a thread; without a row: not followed, nothing read.
func (h *Handlers) callerState(ctx context.Context, me, roomID, root uuid.UUID) (*v1.ThreadState, error) {
	s, err := h.db.Q.GetThreadSubscription(ctx, sqlc.GetThreadSubscriptionParams{UserID: me, RootID: root})
	if db.IsNotFound(err) {
		return &v1.ThreadState{RoomId: roomID.String(), RootId: root.String()}, nil
	}
	if err != nil {
		return nil, err
	}
	return pbconv.ThreadState(s), nil
}

// threadOf resolves {id}/{rootId} of a subscription route: THREADS_ENABLED, a live room the
// caller sees (VIEW_ROOM; an archived temporary room is 410), not a task or notes room, a root
// after the caller's «Удалить чат» mark.
func (h *Handlers) threadOf(r *http.Request) (perm.RoomAccess, uuid.UUID, uuid.UUID, error) {
	if !h.threadsOn() {
		return perm.RoomAccess{}, uuid.Nil, uuid.Nil, httpx.NotFound("thread")
	}
	roomID, err := httpx.PathUUID(r, "id", "room")
	if err != nil {
		return perm.RoomAccess{}, uuid.Nil, uuid.Nil, err
	}
	acc, err := rooms.Access(r, roomID)
	if err != nil {
		return acc, uuid.Nil, uuid.Nil, err
	}
	rootID, err := httpx.PathUUID(r, "rootId", "message")
	if err != nil {
		return acc, uuid.Nil, uuid.Nil, err
	}
	if acc.Task || acc.Notes {
		return acc, uuid.Nil, uuid.Nil, httpx.NotFound("thread")
	}
	since, err := h.clearedBefore(r, acc, roomID)
	if err != nil {
		return acc, uuid.Nil, uuid.Nil, err
	}
	if since != nil && bytes.Compare(rootID[:], since[:]) <= 0 {
		return acc, uuid.Nil, uuid.Nil, httpx.NotFound("thread")
	}
	return acc, roomID, rootID, nil
}

// readThread: PUT /api/rooms/{id}/threads/{rootId}/read {reply_id} — moves the caller's read marker
// forward (never back); unread and mentioned go when it reaches the last reply. Without a
// subscription a no-op. 204; THREAD_STATE_UPDATE to the caller's sessions when it moved.
func (h *Handlers) readThread(w http.ResponseWriter, r *http.Request) error {
	_, roomID, rootID, err := h.threadOf(r)
	if err != nil {
		return err
	}
	var req v1.UpdateThreadReadRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	reply, err := uuid.Parse(req.GetReplyId())
	if err != nil {
		return httpx.Validation("replyId", "invalid message id")
	}
	m, err := h.db.Q.GetMessageAny(r.Context(), reply)
	if db.IsNotFound(err) || (err == nil && (m.RoomID != roomID || m.ThreadRootID == nil || *m.ThreadRootID != rootID)) {
		return httpx.Validation("replyId", "not a reply of this thread")
	}
	if err != nil {
		return err
	}
	me := uid(r)
	st, err := db.GuardValue(r.Context(), h.db, func(guarded *sqlc.Queries) (sqlc.ThreadSubscription, error) {
		return guarded.AdvanceThreadRead(r.Context(), sqlc.AdvanceThreadReadParams{ReplyID: reply, UserID: me, RootID: rootID})
	})
	if db.IsNotFound(err) { // not followed, or the marker is already there
		httpx.NoContent(w)
		return nil
	}
	if err != nil {
		return err
	}
	h.events.User(context.WithoutCancel(r.Context()), me, stateEvent(st))
	httpx.NoContent(w)
	return nil
}

// subscribeThread: PUT /api/rooms/{id}/threads/{rootId}/subscription {subscribed} → ThreadState.
// Only for an existing thread (404). THREAD_STATE_UPDATE to the caller's sessions.
func (h *Handlers) subscribeThread(w http.ResponseWriter, r *http.Request) error {
	_, roomID, rootID, err := h.threadOf(r)
	if err != nil {
		return err
	}
	var req v1.UpdateThreadSubscriptionRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	t, err := h.db.Q.GetThread(r.Context(), rootID)
	if db.IsNotFound(err) || (err == nil && t.RoomID != roomID) {
		return httpx.NotFound("thread")
	}
	if err != nil {
		return err
	}
	me := uid(r)
	st, err := db.GuardValue(r.Context(), h.db, func(guarded *sqlc.Queries) (sqlc.ThreadSubscription, error) {
		return guarded.SetThreadSubscription(r.Context(), sqlc.SetThreadSubscriptionParams{UserID: me, Subscribed: req.GetSubscribed(), RootID: rootID})
	})
	if db.IsNotFound(err) || db.IsForeignKeyViolation(err) { // the thread went meanwhile (its last reply deleted)
		return httpx.NotFound("thread")
	}
	if err != nil {
		return err
	}
	h.events.User(context.WithoutCancel(r.Context()), me, stateEvent(st))
	httpx.Write(w, http.StatusOK, pbconv.ThreadState(st))
	return nil
}

// threadsScope resolves ?workspace_id=<id> | ?dm=1 of GET /api/me/threads to the rooms the caller
// sees now: a workspace's visible rooms (archived temporary rooms are not among them), or the
// caller's DMs when the global access policy allows personal rooms.
func (h *Handlers) threadsScope(r *http.Request, me uuid.UUID) (scope []uuid.UUID, dm bool, err error) {
	q := r.URL.Query()
	ws, dmParam := q.Get("workspace_id"), q.Get("dm")
	switch {
	case dmParam == "1" && ws == "":
		if err := perm.CheckAccess(r.Context(), uuid.Nil, me); err != nil {
			if httpx.AsError(err).Status >= 500 {
				return nil, true, err
			}
			return nil, true, nil
		}
		rows, err := h.db.Q.ListSearchPersonalRooms(r.Context(), me)
		if err != nil {
			return nil, true, err
		}
		for _, row := range rows {
			if row.Type == "dm" {
				scope = append(scope, row.ID)
			}
		}
		return scope, true, nil
	case ws != "" && dmParam == "":
		id, err := uuid.Parse(ws)
		if err != nil {
			return nil, false, httpx.BadRequest("workspace_id must be a workspace id")
		}
		m, err := perm.FromContext(r.Context()).Member(r.Context(), id, me)
		if errors.Is(err, perm.ErrNotMember) {
			return nil, false, httpx.NotFound("workspace")
		}
		if err != nil {
			return nil, false, err
		}
		w, err := h.db.Q.GetWorkspace(r.Context(), id)
		if db.IsNotFound(err) {
			return nil, false, httpx.NotFound("workspace")
		}
		if err != nil {
			return nil, false, err
		}
		ids, err := rooms.VisibleIDs(r.Context(), h.db.Q, w, m)
		return ids, false, err
	}
	return nil, false, httpx.BadRequest("give workspace_id or dm=1")
}

// threadsPage parses ?limit=&before= of a list of threads: limit 1..50 (default 30), before = the
// last_reply_id of the previous page's last item.
func threadsPage(r *http.Request) (int32, *uuid.UUID, error) {
	lim := int32(threadsListDefault)
	if s := r.URL.Query().Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > threadsListMax {
			return 0, nil, httpx.BadRequest("limit must be 1..50")
		}
		lim = int32(n) //nolint:gosec // bounded above
	}
	var before *uuid.UUID
	if s := r.URL.Query().Get("before"); s != "" {
		id, err := uuid.Parse(s)
		if err != nil {
			return 0, nil, httpx.BadRequest("before must be a reply id")
		}
		before = &id
	}
	return lim, before, nil
}

// listThreads: GET /api/me/threads?workspace_id=<id> | ?dm=1 &before=&limit= — the threads the
// caller follows in the rooms they see now, the latest reply first (ADR-0192 §2). A page is one
// query over the caller's subscriptions in scope, then the roots and last replies by id and the
// unread counts of the unread items (≤ 99 each, a range of messages_thread_idx).
func (h *Handlers) listThreads(w http.ResponseWriter, r *http.Request) error {
	if !h.threadsOn() {
		return httpx.NotFound("threads")
	}
	me := uid(r)
	lim, before, err := threadsPage(r)
	if err != nil {
		return err
	}
	scope, dm, err := h.threadsScope(r, me)
	if err != nil {
		return err
	}
	out := &v1.ListThreadsResponse{Items: []*v1.ThreadListItem{}}
	if len(scope) == 0 {
		httpx.Write(w, http.StatusOK, out)
		return nil
	}
	rows, err := h.db.Q.ListFollowedThreads(r.Context(), sqlc.ListFollowedThreadsParams{UserID: me, RoomIds: scope, Before: before, Dm: dm, Lim: lim + 1})
	if err != nil {
		return err
	}
	if out.HasMore = len(rows) > int(lim); out.HasMore {
		rows = rows[:lim]
	}
	ts := make([]sqlc.MessageThread, len(rows))
	subs := make(map[uuid.UUID]sqlc.ThreadSubscription, len(rows))
	for i, row := range rows {
		ts[i] = row.MessageThread
		subs[row.MessageThread.RootID] = row.ThreadSubscription
	}
	if out.Items, err = h.threadItems(r, me, ts, subs, false); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// threadItems builds the ThreadListItem of each thread of a page, in its order: the root with its
// summary (a deleted root: its placeholder, or — dropDeleted — no item at all), the last reply, the
// caller's state (subs; no row = not followed, nothing read) and, for an unread one, the number of
// unread replies (≤ 99, a range of messages_thread_idx each). Two queries by id plus one count.
func (h *Handlers) threadItems(r *http.Request, me uuid.UUID, ts []sqlc.MessageThread, subs map[uuid.UUID]sqlc.ThreadSubscription, dropDeleted bool) ([]*v1.ThreadListItem, error) {
	items := []*v1.ThreadListItem{}
	if len(ts) == 0 {
		return items, nil
	}
	ids := make([]uuid.UUID, 0, 2*len(ts))
	var unreadRoots, unreadAfter []uuid.UUID
	for _, t := range ts {
		ids = append(ids, t.RootID, t.LastReplyID)
		if s, ok := subs[t.RootID]; ok && s.Unread {
			unreadRoots = append(unreadRoots, s.RootID)
			after := uuid.Nil
			if s.LastReadID != nil {
				after = *s.LastReadID
			}
			unreadAfter = append(unreadAfter, after)
		}
	}
	ms, err := h.db.Q.ListMessagesAnyByIDs(r.Context(), ids)
	if err != nil {
		return nil, err
	}
	live := make([]sqlc.Message, 0, len(ms))
	created := make(map[uuid.UUID]sqlc.Message, len(ms))
	for _, m := range ms {
		created[m.ID] = m
		if m.DeletedAt == nil {
			live = append(live, m)
		}
	}
	pbs, err := h.withDetails(r, live)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]*v1.Message, len(pbs))
	for _, m := range pbs {
		byID[m.GetId()] = m
	}
	counts := map[uuid.UUID]uint32{}
	if len(unreadRoots) > 0 {
		cs, err := h.db.Q.CountThreadUnreadReplies(r.Context(), sqlc.CountThreadUnreadRepliesParams{UserID: me, RootIds: unreadRoots, AfterIds: unreadAfter})
		if err != nil {
			return nil, err
		}
		for _, c := range cs {
			counts[c.RootID] = uint32(max(c.Unread, 0))
		}
	}
	for _, t := range ts {
		root := byID[t.RootID.String()]
		if root == nil { // deleted: the placeholder (ADR-0192 §1)
			rm, ok := created[t.RootID]
			if !ok || dropDeleted {
				continue
			}
			root = pbconv.DeletedRoot(t, rm.CreatedAt)
		} else {
			root.Thread = pbconv.ThreadSummary(t)
		}
		state := &v1.ThreadState{RoomId: t.RoomID.String(), RootId: t.RootID.String()}
		if s, ok := subs[t.RootID]; ok {
			state = pbconv.ThreadState(s)
			root.Thread.Subscribed = s.Subscribed
		}
		items = append(items, &v1.ThreadListItem{
			Root: root, LastReply: byID[t.LastReplyID.String()], State: state, UnreadCount: counts[t.RootID],
		})
	}
	return items, nil
}

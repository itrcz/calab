package messages

import (
	"bytes"
	"context"
	"net/http"
	"slices"
	"sync/atomic"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/rooms"
)

// Message threads (ADR-0192). A reply is a row of messages with thread_root_id; the feed is
// "thread_root_id IS NULL OR thread_broadcast". A reply outside the feed never travels as
// MESSAGE_* and never enters a pre-thread read of a room (history, unread counts, previews,
// pins, searches, mentions): old clients cannot open it.

// ApiError.reason values of the thread rules (422).
const (
	ReasonThreadsDisabled        = "THREADS_DISABLED"
	ReasonThreadsNotHere         = "THREADS_NOT_HERE"
	ReasonThreadNested           = "THREAD_NESTED"
	ReasonThreadRootKind         = "THREAD_ROOT_KIND"
	ReasonThreadFull             = "THREAD_FULL"
	ReasonQuoteNotInFeed         = "QUOTE_NOT_IN_FEED"
	ReasonQuoteNotInThread       = "QUOTE_NOT_IN_THREAD"
	ReasonThreadReplyNotPinnable = "THREAD_REPLY_NOT_PINNABLE"
)

// MaxThreadReplies bounds the live replies of one thread (the recounts stay bounded).
const MaxThreadReplies = 10000

// maxThreadParticipants: ThreadSummary.participant_ids.
const maxThreadParticipants = 5

var (
	errThreadsDisabled  = httpx.Validation("threadRootId", "threads are off on this server").WithDetails(ReasonThreadsDisabled, 0, 0)
	errThreadsNotHere   = httpx.Validation("threadRootId", "no threads in task comments and notes").WithDetails(ReasonThreadsNotHere, 0, 0)
	errThreadNested     = httpx.Validation("threadRootId", "a reply cannot have a thread").WithDetails(ReasonThreadNested, 0, 0)
	errThreadRootKind   = httpx.Validation("threadRootId", "this message cannot have a thread").WithDetails(ReasonThreadRootKind, 0, 0)
	errThreadFull       = httpx.Validation("threadRootId", "the thread is full").WithDetails(ReasonThreadFull, MaxThreadReplies, MaxThreadReplies)
	errThreadRoot       = httpx.Validation("threadRootId", "message not found in this room")
	errQuoteNotInFeed   = httpx.Validation("replyToId", "a room message cannot quote a reply of a thread").WithDetails(ReasonQuoteNotInFeed, 0, 0)
	errQuoteNotInThread = httpx.Validation("replyToId", "a reply quotes its root or a reply of the same thread").WithDetails(ReasonQuoteNotInThread, 0, 0)
	errNotPinnable      = httpx.Validation("id", "replies of a thread cannot be pinned").WithDetails(ReasonThreadReplyNotPinnable, 0, 0)
)

// Flag is THREADS_ENABLED, shared with the gateway (Ready.threads_enabled); tests flip it.
type Flag = atomic.Bool

// threadsOn reports THREADS_ENABLED.
func (h *Handlers) threadsOn() bool { return h.Threads != nil && h.Threads.Load() }

// InFeed reports whether a message is in the room's feed: not a reply, or a reply also sent to
// the room (thread_broadcast).
func InFeed(m sqlc.Message) bool { return m.ThreadRootID == nil || m.ThreadBroadcast }

// threadReq is the thread part of CreateMessageRequest.
type threadReq struct {
	root      uuid.UUID
	broadcast bool
}

// parseThread validates CreateMessageRequest.thread_root_id / thread_broadcast; nil = an
// ordinary message.
func (h *Handlers) parseThread(req *v1.CreateMessageRequest, acc perm.RoomAccess) (*threadReq, error) {
	if req.GetThreadRootId() == "" {
		if req.GetThreadBroadcast() {
			return nil, httpx.Validation("threadBroadcast", "requires threadRootId")
		}
		return nil, nil
	}
	if !h.threadsOn() {
		return nil, errThreadsDisabled
	}
	if acc.Task || acc.Notes {
		return nil, errThreadsNotHere
	}
	root, err := uuid.Parse(req.GetThreadRootId())
	if err != nil {
		return nil, httpx.Validation("threadRootId", "invalid message id")
	}
	return &threadReq{root: root, broadcast: req.GetThreadBroadcast()}, nil
}

// forceBroadcast: in a DM, a reply only in a thread whose root is not after the other person's
// «Удалить чат» mark would reach nobody — the thread is gone for them (404, no addressee, ADR-0192
// §4). Such a reply is sent to the DM too (thread_broadcast forced, the request's tr changed): the
// person sees it in the feed and is notified as for any DM message. Reports whether it forced.
func (h *Handlers) forceBroadcast(ctx context.Context, tr *threadReq, acc perm.RoomAccess, roomID, author uuid.UUID) (bool, error) {
	if tr == nil || tr.broadcast || !acc.DM || acc.Notes {
		return false, nil
	}
	for _, u := range acc.Members {
		if u == author {
			continue
		}
		mark, err := h.db.Q.GetDMClearedBefore(ctx, sqlc.GetDMClearedBeforeParams{UserID: u, RoomID: roomID})
		if err != nil {
			return false, err
		}
		if mark != uuid.Nil && bytes.Compare(tr.root[:], mark[:]) <= 0 {
			tr.broadcast = true
			return true, nil
		}
	}
	return false, nil
}

// quoteAllowed: a reply outside the feed quotes its root or a reply of the same thread; a feed
// message (a broadcast reply too) quotes a feed message only — an older client never gets a
// quote of a message it cannot open.
func quoteAllowed(ref sqlc.Message, tr *threadReq) error {
	if tr != nil && !tr.broadcast {
		if ref.ID == tr.root || (ref.ThreadRootID != nil && *ref.ThreadRootID == tr.root) {
			return nil
		}
		return errQuoteNotInThread
	}
	if !InFeed(ref) {
		return errQuoteNotInFeed
	}
	return nil
}

// lockRoot locks the root of a new reply and checks it (inside the transaction): a message of the
// room, not a reply itself, not a system card but a recording's, live — or deleted with its thread
// still alive — not before a cleared DM's mark, the thread not full.
func lockRoot(ctx context.Context, q *sqlc.Queries, tr *threadReq, roomID uuid.UUID, since *uuid.UUID) error {
	if _, err := q.LockThreadRoot(ctx, tr.root); db.IsNotFound(err) {
		return errThreadRoot
	} else if err != nil {
		return err
	}
	root, err := q.ThreadRoot(ctx, tr.root)
	if err != nil {
		return err
	}
	switch {
	case root.RoomID != roomID, since != nil && bytes.Compare(root.ID[:], since[:]) <= 0,
		root.DeletedAt != nil && !root.HasThread:
		return errThreadRoot
	case root.ThreadRootID != nil:
		return errThreadNested
	case root.Kind == pbconv.MessageKindSystem && pbconv.SystemPayload(root.Payload).GetRecording() == nil:
		return errThreadRootKind
	case root.ReplyCount >= MaxThreadReplies:
		return errThreadFull
	}
	return nil
}

// replyAdded updates the thread of a new reply (inside the transaction, under the root's lock).
func replyAdded(ctx context.Context, q *sqlc.Queries, msg sqlc.Message) (sqlc.MessageThread, error) {
	return q.UpsertThreadOnReply(ctx, sqlc.UpsertThreadOnReplyParams{
		RootID: *msg.ThreadRootID, RoomID: msg.RoomID, ReplyID: msg.ID, ReplyAt: msg.CreatedAt, AuthorID: msg.AuthorID,
	})
}

// replyDeleted updates the thread of a deleted reply (inside the transaction, under the root's
// lock): nil = the last reply is gone and so is the thread. last_reply_* and participants are
// recounted from the newest 50 live replies when the deleted one was the last or its author is
// among the participants.
func replyDeleted(ctx context.Context, q *sqlc.Queries, m sqlc.Message) (*sqlc.MessageThread, error) {
	root := *m.ThreadRootID
	if n, err := q.DeleteThreadIfLast(ctx, root); err != nil || n > 0 {
		return nil, err
	}
	t, err := q.DecrementThread(ctx, root)
	if db.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if t.LastReplyID != m.ID && !slices.Contains(t.Participants, m.AuthorID) {
		return &t, nil
	}
	rows, err := q.RecentThreadReplies(ctx, &root)
	if err != nil || len(rows) == 0 {
		return &t, err
	}
	authors := make([]uuid.UUID, 0, maxThreadParticipants)
	for _, r := range rows {
		if !slices.Contains(authors, r.AuthorID) {
			authors = append(authors, r.AuthorID)
			if len(authors) == maxThreadParticipants {
				break
			}
		}
	}
	t, err = q.SetThreadLast(ctx, sqlc.SetThreadLastParams{RootID: root, LastReplyID: rows[0].ID, LastReplyAt: rows[0].CreatedAt, Participants: authors})
	return &t, err
}

// ---- events ----

// threadUpdate is THREAD_UPDATE of the thread under root; t nil = the thread is gone.
func threadUpdate(acc perm.RoomAccess, roomID, root uuid.UUID, t *sqlc.MessageThread) *v1.DispatchEvent {
	ev := &v1.ThreadUpdate{WorkspaceId: rooms.WorkspaceIDString(acc), RoomId: roomID.String(), RootId: root.String()}
	if t != nil {
		ev.Thread = pbconv.ThreadSummary(*t)
	}
	return &v1.DispatchEvent{Event: &v1.DispatchEvent_ThreadUpdate{ThreadUpdate: ev}}
}

// publishThread sends THREAD_UPDATE to the room (everyone with VIEW_ROOM: the strip under the
// root). The only event by which a reply wakes the room's clients.
func (h *Handlers) publishThread(ctx context.Context, acc perm.RoomAccess, roomID, root uuid.UUID, t *sqlc.MessageThread) {
	rooms.Publish(ctx, h.events, acc, threadUpdate(acc, roomID, root, t))
}

// publishUpdate sends an edited message (forEvent copy): MESSAGE_UPDATE for the feed, and
// THREAD_MESSAGE_UPDATE for a reply (first: a broadcast reply goes both ways) to the sessions with
// the thread open and to its followers (notify_user_ids, ADR-0192 §3).
func (h *Handlers) publishUpdate(ctx context.Context, acc perm.RoomAccess, m *v1.Message) {
	ws := rooms.WorkspaceIDString(acc)
	if m.GetThreadRootId() != "" {
		root, _ := uuid.Parse(m.GetThreadRootId())
		author, _ := uuid.Parse(m.GetAuthorId())
		room, _ := uuid.Parse(m.GetRoomId())
		notify, err := threadAddressees(ctx, h.db.Q, sqlc.Message{ThreadRootID: &root, RoomID: room, AuthorID: author})
		if err != nil { // the open panels still get it; the followers read it with the thread
			notify = nil
		}
		rooms.Publish(ctx, h.events, acc, &v1.DispatchEvent{Event: &v1.DispatchEvent_ThreadMessageUpdate{
			ThreadMessageUpdate: &v1.ThreadMessageUpdate{WorkspaceId: ws, Message: m, NotifyUserIds: idStrings(notify)},
		}})
		if !m.GetThreadBroadcast() {
			return
		}
	}
	rooms.Publish(ctx, h.events, acc, &v1.DispatchEvent{Event: &v1.DispatchEvent_MessageUpdate{
		MessageUpdate: &v1.MessageUpdate{WorkspaceId: ws, Message: m},
	}})
}

// ---- REST ----

// withThreads fills Message.thread of the roots among out (THREADS_ENABLED only; one query of
// primary-key probes), subscribed relative to me (a second one, only when a thread is there).
func (h *Handlers) withThreads(ctx context.Context, me uuid.UUID, out []*v1.Message) error {
	if !h.threadsOn() || len(out) == 0 {
		return nil
	}
	ids := make([]uuid.UUID, 0, len(out))
	for _, m := range out {
		if m.GetThreadRootId() == "" && !m.GetDeleted() {
			ids = append(ids, parseMsgID(m))
		}
	}
	if len(ids) == 0 {
		return nil
	}
	ts, err := h.db.Q.ListThreadsByRoots(ctx, ids)
	if err != nil || len(ts) == 0 {
		return err
	}
	roots := make([]uuid.UUID, len(ts))
	for i, t := range ts {
		roots[i] = t.RootID
	}
	subscribed, err := h.subscribedRoots(ctx, me, roots)
	if err != nil {
		return err
	}
	by := make(map[string]*v1.ThreadSummary, len(ts))
	for _, t := range ts {
		s := pbconv.ThreadSummary(t)
		s.Subscribed = subscribed[t.RootID]
		by[t.RootID.String()] = s
	}
	for _, m := range out {
		if s := by[m.GetId()]; s != nil {
			m.Thread = s
		}
	}
	return nil
}

// withDeletedRoots merges into a history page (out, in the page's order: newest first without
// after) the placeholders of deleted roots with a live thread in the same id range (?threads=1,
// ADR-0192 §1): a second bounded range read, merged and cut to lim+1 like the page itself.
func (h *Handlers) withDeletedRoots(ctx context.Context, roomID uuid.UUID, p Page, since *uuid.UUID, out []*v1.Message) ([]*v1.Message, error) {
	var stubs []*v1.Message
	if p.After != nil {
		after := *p.After
		if since != nil && bytes.Compare(after[:], since[:]) < 0 {
			after = *since
		}
		rows, err := h.db.Q.ListDeletedRootsAfter(ctx, sqlc.ListDeletedRootsAfterParams{RoomID: roomID, After: after, Lim: p.Limit + 1})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			stubs = append(stubs, pbconv.DeletedRoot(r.MessageThread, r.RootCreatedAt))
		}
	} else {
		rows, err := h.db.Q.ListDeletedRootsBefore(ctx, sqlc.ListDeletedRootsBeforeParams{RoomID: roomID, Before: p.Before, Since: since, Lim: p.Limit + 1})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			stubs = append(stubs, pbconv.DeletedRoot(r.MessageThread, r.RootCreatedAt))
		}
	}
	if len(stubs) == 0 {
		return out, nil
	}
	asc := p.After != nil
	merged := append(slices.Clone(out), stubs...)
	slices.SortFunc(merged, func(a, b *v1.Message) int {
		ia, ib := parseMsgID(a), parseMsgID(b)
		if asc {
			return bytes.Compare(ia[:], ib[:])
		}
		return bytes.Compare(ib[:], ia[:])
	})
	if len(merged) > int(p.Limit)+1 {
		merged = merged[:p.Limit+1]
	}
	return merged, nil
}

// getThread: GET /api/rooms/{id}/threads/{rootId}?before=&after=&limit= (ADR-0192 §3) — the root
// (a placeholder when deleted) and a page of live replies, with the history read rules (VIEW_ROOM,
// an archived temporary room too, a cleared DM's mark).
func (h *Handlers) getThread(w http.ResponseWriter, r *http.Request) error {
	if !h.threadsOn() {
		return httpx.NotFound("thread")
	}
	roomID, err := httpx.PathUUID(r, "id", "room")
	if err != nil {
		return err
	}
	acc, err := rooms.ReadAccess(r, roomID)
	if err != nil {
		return err
	}
	rootID, err := httpx.PathUUID(r, "rootId", "message")
	if err != nil {
		return err
	}
	if acc.Task || acc.Notes {
		return httpx.NotFound("thread")
	}
	p, err := ParsePage(r)
	if err != nil {
		return err
	}
	since, err := h.clearedBefore(r, acc, roomID)
	if err != nil {
		return err
	}
	if since != nil && bytes.Compare(rootID[:], since[:]) <= 0 {
		return httpx.NotFound("thread")
	}
	root, err := h.db.Q.GetMessageAny(r.Context(), rootID)
	if db.IsNotFound(err) || (err == nil && (root.RoomID != roomID || root.ThreadRootID != nil)) {
		return httpx.NotFound("thread")
	}
	if err != nil {
		return err
	}
	var rootPB *v1.Message
	if root.DeletedAt != nil {
		t, err := h.db.Q.GetThread(r.Context(), rootID)
		if db.IsNotFound(err) {
			return httpx.NotFound("thread")
		}
		if err != nil {
			return err
		}
		rootPB = pbconv.DeletedRoot(t, root.CreatedAt)
		subscribed, err := h.subscribedRoots(r.Context(), uid(r), []uuid.UUID{rootID})
		if err != nil {
			return err
		}
		rootPB.Thread.Subscribed = subscribed[rootID]
	} else {
		out, err := h.withDetails(r, []sqlc.Message{root})
		if err != nil {
			return err
		}
		rootPB = out[0]
		if err := h.withThreads(r.Context(), uid(r), out); err != nil {
			return err
		}
	}
	var ms []sqlc.Message
	if p.After != nil {
		after := *p.After
		if since != nil && bytes.Compare(after[:], since[:]) < 0 {
			after = *since
		}
		ms, err = h.db.Q.ListThreadRepliesAfter(r.Context(), sqlc.ListThreadRepliesAfterParams{RootID: rootID, After: after, Lim: p.Limit + 1})
	} else {
		ms, err = h.db.Q.ListThreadRepliesBefore(r.Context(), sqlc.ListThreadRepliesBeforeParams{RootID: rootID, Before: p.Before, Since: since, Lim: p.Limit + 1})
	}
	if err != nil {
		return err
	}
	more := len(ms) > int(p.Limit)
	if more {
		ms = ms[:p.Limit]
	}
	replies, err := h.withDetails(r, ms)
	if err != nil {
		return err
	}
	state, err := h.callerState(r.Context(), uid(r), roomID, rootID) // ADR-0192 §2
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, &v1.GetThreadResponse{Root: rootPB, Replies: replies, HasMore: more, State: state})
	return nil
}

// listRoomThreads: GET /api/rooms/{id}/threads?before=&limit= (CBF-337) — every thread of the room,
// followed or not, the latest reply first; limit ≤ 50 (default 30), before = the last item's
// last_reply_id. The right is the history's (rooms.ReadAccess: VIEW_ROOM through the permission
// resolver, an archived temporary room too) and so are its bounds: a thread whose root is deleted
// is left out (the list shows a root's author and text), and in a DM only roots after the caller's
// «Удалить чат» mark are listed. A task or notes room has no threads: 404, as a thread there.
func (h *Handlers) listRoomThreads(w http.ResponseWriter, r *http.Request) error {
	if !h.threadsOn() {
		return httpx.NotFound("threads")
	}
	roomID, err := httpx.PathUUID(r, "id", "room")
	if err != nil {
		return err
	}
	acc, err := rooms.ReadAccess(r, roomID)
	if err != nil {
		return err
	}
	if acc.Task || acc.Notes {
		return httpx.NotFound("threads")
	}
	lim, before, err := threadsPage(r)
	if err != nil {
		return err
	}
	since, err := h.clearedBefore(r, acc, roomID)
	if err != nil {
		return err
	}
	ts, err := h.db.Q.ListRoomThreads(r.Context(), sqlc.ListRoomThreadsParams{RoomID: roomID, Before: before, Since: since, Lim: lim + 1})
	if err != nil {
		return err
	}
	out := &v1.ListThreadsResponse{}
	if out.HasMore = len(ts) > int(lim); out.HasMore {
		ts = ts[:lim]
	}
	me := uid(r)
	subs := map[uuid.UUID]sqlc.ThreadSubscription{}
	if len(ts) > 0 {
		roots := make([]uuid.UUID, len(ts))
		for i, t := range ts {
			roots[i] = t.RootID
		}
		rows, err := h.db.Q.ListThreadSubscriptionsByRoots(r.Context(), sqlc.ListThreadSubscriptionsByRootsParams{UserID: me, RootIds: roots})
		if err != nil {
			return err
		}
		for _, s := range rows {
			subs[s.RootID] = s
		}
	}
	if out.Items, err = h.threadItems(r, me, ts, subs, true); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

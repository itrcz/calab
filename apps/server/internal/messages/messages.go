// Package messages implements room chat: history, idempotent send, edit, delete, read state.
package messages

import (
	"bytes"
	"context"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/dms"
	"github.com/calaba/calaba/server/internal/events"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/pbconv"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/redisx"
	"github.com/calaba/calaba/server/internal/rooms"
)

// Limits (docs/04, docs/05).
const (
	MaxContent     = 4000
	MaxAttachments = 20
	MaxNonce       = 64
	DefaultLimit   = 50
	MaxLimit       = 100
)

// Handlers serves message endpoints.
type Handlers struct {
	db      *db.DB
	events  events.Publisher
	limiter *redisx.RateLimiter // per (room, user): burst 5, 1/s
	// BotLimiter bounds the messages of one bot in all rooms and DMs (ADR-0031,
	// BOT_MESSAGES_PER_MIN); nil = none.
	BotLimiter *redisx.RateLimiter
	// Receipts publishes READ_RECEIPT after reads (docs/09 #92); nil = none.
	Receipts *Receipts
	// TaskHook runs after a message is posted (or forwarded) into a task's comment room
	// (ADR-0042): subscriptions, notifications, TASK_UPDATE; nil = none.
	TaskHook func(ctx context.Context, acc perm.RoomAccess, msg sqlc.Message)
	// TaskCommentHook runs after a comment of a task room is edited or deleted: the journal of
	// the task (ADR-0091) and the board webhook (ADR-0058 §4); nil = none.
	TaskCommentHook func(ctx context.Context, acc perm.RoomAccess, ch TaskCommentChange)
	// Threads is THREADS_ENABLED (ADR-0192); nil = off.
	Threads *Flag
	// RecordingCardHook runs before the card of a meeting recording is deleted as a message in
	// the recording's own room (the original, not a forwarded copy; CBF-353): it deletes the
	// live recording when the caller may, else answers 409 — the message must not go and leave
	// the recording behind (recording.Service.DeleteWithCard); nil = none.
	RecordingCardHook func(r *http.Request, acc perm.RoomAccess, roomID, recordingID uuid.UUID) error
}

// TaskCommentChange is an edit or a deletion of a task comment, for TaskCommentHook.
type TaskCommentChange struct {
	Kind string // "updated" | "deleted"
	// Msg: the comment after the edit, or as it was when deleted.
	Msg sqlc.Message
	// Before: the text before the edit ("updated").
	Before string
	// Files: the attachments of a deleted comment, read before the deletion detached them.
	Files []sqlc.ListAttachmentsRow
	Actor uuid.UUID // who edited or deleted it
}

// NewHandlers creates the message handlers.
func NewHandlers(d *db.DB, ev events.Publisher, limiter *redisx.RateLimiter) *Handlers {
	return &Handlers{db: d, events: ev, limiter: limiter}
}

// Routes registers authenticated routes; wrap must apply auth + perm resolver.
func (h *Handlers) Routes(mux httpx.Router, wrap func(http.Handler) http.Handler) {
	mux.Handle("GET /api/rooms/{id}/messages", wrap(httpx.HandlerFunc(h.list)))
	mux.Handle("GET /api/rooms/{id}/messages/{messageId}", wrap(httpx.HandlerFunc(h.get)))
	mux.Handle("GET /api/rooms/{id}/messages/{messageId}/readers", wrap(httpx.HandlerFunc(h.readers)))
	mux.Handle("POST /api/rooms/{id}/messages", wrap(httpx.HandlerFunc(h.create)))
	mux.Handle("POST /api/rooms/{id}/messages/{mid}/forward", wrap(httpx.HandlerFunc(h.forward)))
	mux.Handle("POST /api/messages/{id}/interactions", wrap(httpx.HandlerFunc(h.interact)))
	mux.Handle("POST /api/messages/{id}/buttons/{buttonId}/contact", wrap(httpx.HandlerFunc(h.shareContact)))
	mux.Handle("GET /api/workspaces/{id}/bot-contact-shares", wrap(httpx.HandlerFunc(h.listContactShares)))
	mux.Handle("PATCH /api/messages/{id}", wrap(httpx.HandlerFunc(h.update)))
	mux.Handle("DELETE /api/messages/{id}", wrap(httpx.HandlerFunc(h.delete)))
	mux.Handle("PUT /api/rooms/{id}/read", wrap(httpx.HandlerFunc(h.read)))
	mux.Handle("GET /api/workspaces/{id}/messages/search", wrap(httpx.HandlerFunc(h.searchWorkspace)))
	mux.Handle("GET /api/messages/{id}/reactions/{emoji}", wrap(httpx.HandlerFunc(h.listReactionUsers)))
	mux.Handle("PUT /api/messages/{id}/reactions/{emoji}", wrap(httpx.HandlerFunc(h.addReaction)))
	mux.Handle("DELETE /api/messages/{id}/reactions/{emoji}", wrap(httpx.HandlerFunc(h.removeReaction)))
	mux.Handle("PUT /api/messages/{id}/pin", wrap(httpx.HandlerFunc(func(w http.ResponseWriter, r *http.Request) error { return h.setPin(w, r, true) })))
	mux.Handle("DELETE /api/messages/{id}/pin", wrap(httpx.HandlerFunc(func(w http.ResponseWriter, r *http.Request) error { return h.setPin(w, r, false) })))
	mux.Handle("GET /api/rooms/{id}/pins", wrap(httpx.HandlerFunc(h.listPins)))
	mux.Handle("GET /api/me/mentions", wrap(httpx.HandlerFunc(h.listMentions)))
	mux.Handle("POST /api/me/inbox/dismiss", wrap(httpx.HandlerFunc(h.dismissInbox)))
	mux.Handle("PUT /api/messages/{id}/embeds-hidden", wrap(httpx.HandlerFunc(h.setEmbedsHidden)))
	mux.Handle("GET /api/rooms/{id}/threads", wrap(httpx.HandlerFunc(h.listRoomThreads)))
	mux.Handle("GET /api/rooms/{id}/threads/{rootId}", wrap(httpx.HandlerFunc(h.getThread)))
	mux.Handle("PUT /api/rooms/{id}/threads/{rootId}/read", wrap(httpx.HandlerFunc(h.readThread)))
	mux.Handle("PUT /api/rooms/{id}/threads/{rootId}/subscription", wrap(httpx.HandlerFunc(h.subscribeThread)))
	mux.Handle("GET /api/me/threads", wrap(httpx.HandlerFunc(h.listThreads)))
}

func uid(r *http.Request) uuid.UUID { return auth.MustFromContext(r.Context()).UserID }

// withAttachments converts messages, loading all attachments in one query.
func withAttachments(ctx context.Context, q *sqlc.Queries, ms []sqlc.Message) ([]*v1.Message, error) {
	ids := make([]uuid.UUID, len(ms))
	for i, m := range ms {
		ids[i] = m.ID
	}
	files := map[uuid.UUID][]sqlc.File{}
	if len(ids) > 0 {
		rows, err := q.ListAttachments(ctx, ids)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			files[r.MessageID] = append(files[r.MessageID], r.File)
		}
	}
	out := make([]*v1.Message, len(ms))
	for i, m := range ms {
		out[i] = pbconv.Message(m, files[m.ID])
	}
	if err := withForwardRooms(ctx, q, out); err != nil {
		return nil, err
	}
	return out, withStickers(ctx, q, ms, out)
}

// withForwardRooms fills Forward.room_id of forwarded copies (ADR-0033) in one query; a DM's
// room is not disclosed.
func withForwardRooms(ctx context.Context, q *sqlc.Queries, out []*v1.Message) error {
	var ids []uuid.UUID
	for _, m := range out {
		if id, err := uuid.Parse(m.GetForward().GetMessageId()); err == nil {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := q.ForwardSources(ctx, ids)
	if err != nil {
		return err
	}
	by := make(map[string]string, len(rows))
	for _, r := range rows {
		if r.RoomID != uuid.Nil {
			by[r.ID.String()] = r.RoomID.String()
		}
	}
	for _, m := range out {
		if f := m.GetForward(); f != nil {
			f.RoomId = by[f.GetMessageId()]
		}
	}
	return nil
}

// withStickers fills Message.sticker of sticker messages (ADR-0030) in one query; deleted
// stickers are included (the history keeps showing them).
func withStickers(ctx context.Context, q *sqlc.Queries, ms []sqlc.Message, out []*v1.Message) error {
	var ids []uuid.UUID
	for _, m := range ms {
		if m.StickerID != nil {
			ids = append(ids, *m.StickerID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := q.ListStickersByID(ctx, ids)
	if err != nil {
		return err
	}
	by := make(map[uuid.UUID]*v1.Sticker, len(rows))
	for _, r := range rows {
		by[r.Sticker.ID] = pbconv.Sticker(r.Sticker, r.FileSize)
	}
	for i, m := range ms {
		if m.StickerID != nil {
			out[i].Sticker = by[*m.StickerID]
		}
	}
	return nil
}

// sticker resolves CreateMessageRequest.sticker_id (ADR-0030 §4): a live sticker whose pack
// may be used in the room — a room of the pack's workspace by a member who is not a guest
// there, or a DM whose two participants are both non-guest members of it.
func (h *Handlers) sticker(ctx context.Context, raw string, acc perm.RoomAccess, author uuid.UUID) (*sqlc.GetStickerRow, error) {
	id, err := uuid.Parse(raw)
	if err != nil {
		return nil, httpx.Validation("stickerId", "invalid sticker id")
	}
	s, err := h.db.Q.GetSticker(ctx, id)
	if db.IsNotFound(err) {
		return nil, httpx.Validation("stickerId", "sticker not found")
	}
	if err != nil {
		return nil, err
	}
	if s.WorkspaceID == uuid.Nil {
		return &s, nil
	}
	users, ws := []uuid.UUID{author}, s.WorkspaceID
	if acc.DM {
		users = acc.Members
	} else if acc.WorkspaceID != ws {
		return nil, httpx.Forbidden("this sticker pack cannot be used here")
	}
	n, err := h.db.Q.CountNonGuestMembers(ctx, sqlc.CountNonGuestMembersParams{WorkspaceID: ws, UserIds: users})
	if err != nil {
		return nil, err
	}
	if int(n) != len(users) {
		return nil, httpx.Forbidden("this sticker pack cannot be used here")
	}
	return &s, nil
}

// Page parses ?before=&after=&limit=. A malformed cursor is a 400.
type Page struct {
	Before, After *uuid.UUID
	Limit         int32
}

// ParsePage validates pagination query parameters.
func ParsePage(r *http.Request) (Page, error) {
	q := r.URL.Query()
	p := Page{Limit: DefaultLimit}
	if s := q.Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > MaxLimit {
			return p, httpx.BadRequest("limit must be 1..100")
		}
		p.Limit = int32(n) //nolint:gosec // bounded above
	}
	for name, dst := range map[string]**uuid.UUID{"before": &p.Before, "after": &p.After} {
		if s := q.Get(name); s != "" {
			id, err := uuid.Parse(s)
			if err != nil {
				return p, httpx.BadRequest(name + " must be a message id")
			}
			*dst = &id
		}
	}
	if p.Before != nil && p.After != nil {
		return p, httpx.BadRequest("use either before or after")
	}
	return p, nil
}

// get resolves a reply target without paging through history. It uses the history read
// policy, including the caller's cleared DM boundary, and returns the existing Message.
func (h *Handlers) get(w http.ResponseWriter, r *http.Request) error {
	roomID, err := httpx.PathUUID(r, "id", "room")
	if err != nil {
		return err
	}
	acc, err := rooms.ReadAccess(r, roomID) // history: archived temporary rooms too (ADR-0044)
	if err != nil {
		return err
	}
	id, err := httpx.PathUUID(r, "messageId", "message")
	if err != nil {
		return err
	}
	since, err := h.clearedBefore(r, acc, roomID)
	if err != nil {
		return err
	}
	if since != nil && bytes.Compare(id[:], since[:]) <= 0 {
		return httpx.NotFound("message")
	}
	m, err := h.db.Q.GetMessage(r.Context(), id)
	if db.IsNotFound(err) || (err == nil && m.RoomID != roomID) {
		return httpx.NotFound("message")
	}
	if err != nil {
		return err
	}
	out, err := h.withDetails(r, []sqlc.Message{m})
	if err != nil {
		return err
	}
	if err := h.withThreads(r.Context(), uid(r), out); err != nil { // ADR-0192
		return err
	}
	if err := h.withReadBy(r, acc, roomID, []sqlc.Message{m}, out); err != nil { // the author's (ADR-0140)
		return err
	}
	httpx.Write(w, http.StatusOK, out[0])
	return nil
}

func (h *Handlers) list(w http.ResponseWriter, r *http.Request) error {
	roomID, err := httpx.PathUUID(r, "id", "room")
	if err != nil {
		return err
	}
	acc, err := rooms.ReadAccess(r, roomID) // history: archived temporary rooms too (ADR-0044)
	if err != nil {
		return err
	}
	since, err := h.clearedBefore(r, acc, roomID)
	if err != nil {
		return err
	}
	if r.URL.Query().Has("q") {
		return h.search(w, r, []uuid.UUID{roomID}, nil, since)
	}
	p, err := ParsePage(r)
	if err != nil {
		return err
	}
	var ms []sqlc.Message
	if p.After != nil {
		after := *p.After
		if since != nil && bytes.Compare(after[:], since[:]) < 0 {
			after = *since
		}
		ms, err = h.db.Q.ListMessagesAfter(r.Context(), sqlc.ListMessagesAfterParams{RoomID: roomID, After: after, Lim: p.Limit + 1})
	} else {
		ms, err = h.db.Q.ListMessagesBefore(r.Context(), sqlc.ListMessagesBeforeParams{RoomID: roomID, Before: p.Before, Since: since, Lim: p.Limit + 1})
	}
	if err != nil {
		return err
	}
	var out []*v1.Message
	var more bool
	if r.URL.Query().Get("threads") == "1" && h.threadsOn() {
		// ADR-0192: placeholders of deleted roots with a live thread join the page.
		if out, err = h.withDetails(r, ms); err != nil {
			return err
		}
		if out, err = h.withDeletedRoots(r.Context(), roomID, p, since, out); err != nil {
			return err
		}
		if more = len(out) > int(p.Limit); more {
			out = out[:p.Limit]
		}
	} else {
		if more = len(ms) > int(p.Limit); more {
			ms = ms[:p.Limit]
		}
		if out, err = h.withDetails(r, ms); err != nil {
			return err
		}
	}
	if err := h.withThreads(r.Context(), uid(r), out); err != nil {
		return err
	}
	resp := &v1.ListMessagesResponse{Messages: out, HasMore: more}
	// ADR-0140: a bot learns who saw its own messages; a person gets the room's ✓✓ marker.
	if auth.MustFromContext(r.Context()).IsBot {
		err = h.withReadBy(r, acc, roomID, ms, out)
	} else {
		resp.PeerReadMessageId, err = h.peerRead(r.Context(), roomID, uid(r))
	}
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, resp)
	return nil
}

// clearedBefore is the caller's «Удалить чат» mark in a DM (docs/09 item 51): they see only
// messages after it. nil = the whole history (never cleared, or not a DM).
func (h *Handlers) clearedBefore(r *http.Request, acc perm.RoomAccess, roomID uuid.UUID) (*uuid.UUID, error) {
	if !acc.DM || acc.Notes { // a notes shelf is never cleared (ADR-0039)
		return nil, nil
	}
	id, err := h.db.Q.GetDMClearedBefore(r.Context(), sqlc.GetDMClearedBeforeParams{UserID: uid(r), RoomID: roomID})
	if err != nil || id == uuid.Nil {
		return nil, err
	}
	return &id, nil
}

// ValidateContent checks message text; empty text is allowed only with attachments.
func ValidateContent(content string, attachments int) error {
	if utf8.RuneCountInString(content) > MaxContent {
		return httpx.Validation("content", "content must be at most 4000 characters")
	}
	if strings.TrimSpace(content) == "" && attachments == 0 {
		return httpx.Validation("content", "message is empty")
	}
	return nil
}

func parseAttachments(ids []string) ([]uuid.UUID, error) {
	if len(ids) > MaxAttachments {
		return nil, httpx.Validation("attachmentIds", "at most 20 attachments")
	}
	out := make([]uuid.UUID, 0, len(ids))
	seen := map[uuid.UUID]bool{}
	for _, s := range ids {
		id, err := uuid.Parse(s)
		if err != nil || seen[id] {
			return nil, httpx.Validation("attachmentIds", "invalid or duplicate file id")
		}
		seen[id] = true
		out = append(out, id)
	}
	return out, nil
}

// sameScope reports whether a file may be attached in the room: a workspace room takes
// uploads to its workspace, a DM takes user-scoped uploads (POST /api/dms/{id}/files).
func sameScope(fileWS *uuid.UUID, acc perm.RoomAccess) bool {
	if acc.DM {
		return fileWS == nil
	}
	return fileWS != nil && *fileWS == acc.WorkspaceID
}

func (h *Handlers) existing(ctx context.Context, roomID, author uuid.UUID, nonce string) (*v1.Message, error) {
	m, err := h.db.Q.GetMessageByNonce(ctx, sqlc.GetMessageByNonceParams{AuthorID: author, Nonce: &nonce})
	if db.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if m.RoomID != roomID || m.DeletedAt != nil {
		return nil, httpx.Conflict("nonce already used")
	}
	out, err := withAttachments(ctx, h.db.Q, []sqlc.Message{m})
	if err != nil {
		return nil, err
	}
	return out[0], nil
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) error {
	roomID, err := httpx.PathUUID(r, "id", "room")
	if err != nil {
		return err
	}
	acc, err := rooms.Access(r, roomID)
	if err != nil {
		return err
	}
	if !acc.Bits.Has(perm.SendMessages) {
		return httpx.Forbidden("SEND_MESSAGES required")
	}
	if acc.HumansOnly && auth.Agent(r.Context()) { // ADR-0171: a top-level task of a board of people
		return auth.ErrHumansOnly
	}
	var req v1.CreateMessageRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	if req.InlineKeyboard != nil && !auth.MustFromContext(r.Context()).IsBot {
		return httpx.Forbidden("only bots can attach keyboards")
	}
	keyboard, err := encodeKeyboard(req.InlineKeyboard)
	if err != nil {
		return err
	}
	if err := contactDMOnly(req.InlineKeyboard, acc); err != nil {
		return err
	}
	if req.InlineKeyboard != nil && req.GetStickerId() != "" {
		return httpx.Validation("inlineKeyboard", "sticker messages cannot have keyboards")
	}
	thread, err := h.parseThread(&req, acc) // a reply in a thread (ADR-0192); nil = none
	if err != nil {
		return err
	}
	forced, err := h.forceBroadcast(r.Context(), thread, acc, roomID, uid(r)) // a cleared DM (ADR-0192, S6 addendum)
	if err != nil {
		return err
	}
	fileIDs, err := parseAttachments(req.GetAttachmentIds())
	if err != nil {
		return err
	}
	var sticker *sqlc.GetStickerRow
	if sid := req.GetStickerId(); sid != "" {
		if req.GetContent() != "" || len(fileIDs) > 0 {
			return httpx.Validation("stickerId", "a sticker message has no text or attachments")
		}
		if sticker, err = h.sticker(r.Context(), sid, acc, uid(r)); err != nil {
			return err
		}
	} else if err := ValidateContent(req.GetContent(), len(fileIDs)); err != nil {
		return err
	}
	if len(fileIDs) > 0 && !acc.Bits.Has(perm.AttachFiles) {
		return httpx.Forbidden("ATTACH_FILES required")
	}
	var nonce *string
	if n := req.GetNonce(); n != "" {
		if len(n) > MaxNonce {
			return httpx.Validation("nonce", "nonce must be at most 64 bytes")
		}
		nonce = &n
		// A retry must not be rate limited or create a duplicate.
		if m, err := h.existing(r.Context(), roomID, uid(r), n); err != nil || m != nil {
			if err == nil {
				httpx.Write(w, http.StatusOK, &v1.CreateMessageResponse{Message: m})
			}
			return err
		}
	}
	if err := h.limiter.Take(r.Context(), roomID.String()+":"+uid(r).String()); err != nil {
		return err
	}
	isBot := auth.MustFromContext(r.Context()).IsBot
	if isBot {
		if err := h.botSend(r.Context(), uid(r), acc); err != nil {
			return err
		}
	} else if err := h.personSend(r.Context(), uid(r), acc); err != nil {
		return err
	}
	via := auth.ViaBot(r.Context()) // ADR-0106: the owner's message, on the bot's message limit
	if err := h.botOnBehalf(r.Context(), via); err != nil {
		return err
	}
	content := req.GetContent()
	if sticker == nil {
		if content, err = resolveNicks(r.Context(), h.db.Q, content, acc, uid(r)); err != nil { // ADR-0077
			return err
		}
	}
	var replyTo *uuid.UUID
	if s := req.GetReplyToId(); s != "" {
		id, err := uuid.Parse(s)
		if err != nil {
			return httpx.Validation("replyToId", "invalid message id")
		}
		ref, err := h.db.Q.GetMessage(r.Context(), id)
		if db.IsNotFound(err) || (err == nil && ref.RoomID != roomID) {
			return httpx.Validation("replyToId", "message not found in this room")
		}
		if err != nil {
			return err
		}
		asked := thread
		if forced { // the rule of the reply the author wrote: only in the thread
			asked = &threadReq{root: thread.root}
		}
		switch err := quoteAllowed(ref, asked); {
		case err != nil:
			return err
		case forced && !InFeed(ref):
			// The quote of a reply outside the feed stays in the thread: the forced copy in the feed
			// goes without it (an older client never gets a quote it cannot open).
		default:
			replyTo = &id
		}
	}
	var since *uuid.UUID // a cleared DM's mark: a thread before it is gone for the author
	if thread != nil {
		if since, err = h.clearedBefore(r, acc, roomID); err != nil {
			return err
		}
	}

	var (
		msg     sqlc.Message
		files   []sqlc.File
		dup     bool
		summary sqlc.MessageThread       // the thread after the reply
		notify  []uuid.UUID              // its addressees (ADR-0192 §2)
		own     *sqlc.ThreadSubscription // the author's subscription, when the reply changed it
	)
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if thread != nil { // first: every change of a thread serializes on its root (ADR-0192 §1)
			if err := lockRoot(r.Context(), q, thread, roomID, since); err != nil {
				return err
			}
		}
		if len(fileIDs) > 0 {
			rows, err := q.GetFilesWithUsage(r.Context(), fileIDs)
			if err != nil {
				return err
			}
			byID := map[uuid.UUID]sqlc.GetFilesWithUsageRow{}
			for _, f := range rows {
				byID[f.ID] = f
			}
			for _, id := range fileIDs {
				f, ok := byID[id]
				if !ok || f.UploaderID == nil || *f.UploaderID != uid(r) || !sameScope(f.WorkspaceID, acc) || f.Attached {
					return httpx.Validation("attachmentIds", "file "+id.String()+" is not an unattached upload of yours in this workspace")
				}
				files = append(files, sqlc.File{
					ID: f.ID, WorkspaceID: f.WorkspaceID, UploaderID: f.UploaderID, Key: f.Key, ThumbnailKey: f.ThumbnailKey,
					Name: f.Name, Mime: f.Mime, Size: f.Size, Width: f.Width, Height: f.Height, Sha256: f.Sha256, CreatedAt: f.CreatedAt,
					VoiceDurationMs: f.VoiceDurationMs, VoiceWaveform: f.VoiceWaveform,
				})
			}
		}
		var err error
		params := sqlc.InsertMessageParams{
			RoomID: roomID, AuthorID: uid(r), Content: content, ReplyToID: replyTo, Nonce: nonce, InlineKeyboard: keyboard,
			ViaBotID: via, Via: auth.Channel(r.Context()), // ADR-0156: «via MCP»
		}
		if sticker != nil {
			params.StickerID = &sticker.Sticker.ID
		}
		if thread != nil {
			params.ThreadRootID, params.ThreadBroadcast = &thread.root, thread.broadcast
		}
		msg, err = q.InsertMessage(r.Context(), params)
		if db.IsNotFound(err) { // concurrent retry with the same nonce won the race
			dup = true
			return nil
		}
		if err != nil {
			return err
		}
		for i, f := range files {
			if err := q.InsertAttachment(r.Context(), sqlc.InsertAttachmentParams{MessageID: msg.ID, FileID: f.ID, Position: int16(i)}); err != nil { //nolint:gosec // ≤ 20
				if db.UniqueViolation(err) != "" {
					return httpx.Conflict("file is already attached to another message")
				}
				return err
			}
		}
		if thread != nil {
			if summary, err = replyAdded(r.Context(), q, msg); err != nil {
				return err
			}
		}
		if err := saveMentions(r.Context(), q, msg, acc, false); err != nil {
			return err
		}
		if thread != nil { // the subscriptions, unread flags and addressees (ADR-0192 §2)
			if notify, own, err = followReply(r.Context(), q, msg, acc, summary); err != nil {
				return err
			}
		}
		if !InFeed(msg) { // a reply outside the feed is no read marker of the room (ADR-0192 §2)
			return nil
		}
		_, err = q.UpsertReadState(r.Context(), sqlc.UpsertReadStateParams{UserID: uid(r), RoomID: roomID, LastReadMessageID: msg.ID})
		return err
	})
	if err != nil {
		return err
	}
	if dup {
		m, err := h.existing(r.Context(), roomID, uid(r), *nonce)
		if err != nil {
			return err
		}
		httpx.Write(w, http.StatusOK, &v1.CreateMessageResponse{Message: m})
		return nil
	}
	pb := pbconv.Message(msg, files)
	if sticker != nil {
		pb.Sticker = pbconv.Sticker(sticker.Sticker, sticker.FileSize)
	}
	// A bot command (ADR-0031): the event carries it; the gateway and the webhook outbox keep
	// it only for the addressed bot. The author's response is the plain message.
	cmd := resolveCommand(r.Context(), h.db.Q, acc, roomID, uid(r), isBot, msg.Content)
	if thread != nil {
		// ADR-0192 §3: THREAD_MESSAGE_CREATE first (one channel keeps the order: a broadcast
		// reply's MESSAGE_CREATE comes after it), to the sessions with the thread open and to its
		// addressees (notify_user_ids: the gateway strips the list, the push service addresses
		// them — the room-wide intent of a broadcast reply has the same event key).
		tev := pb
		if cmd != nil && !InFeed(msg) {
			// §7: a command in a thread makes its bot an addressee of this reply; a broadcast
			// reply's command rides its MESSAGE_CREATE, as any room message's (never twice).
			tev = proto.CloneOf(pb)
			tev.Command = cmd
			notify = withCommandBot(notify, cmd)
		}
		rooms.Publish(r.Context(), h.events, acc, &v1.DispatchEvent{Event: &v1.DispatchEvent_ThreadMessageCreate{
			ThreadMessageCreate: &v1.ThreadMessageCreate{WorkspaceId: rooms.WorkspaceIDString(acc), Message: tev, NotifyUserIds: idStrings(notify)},
		}})
		if own != nil {
			// The reply subscribed its author (again) or cleared their unread: the author is no
			// addressee of the event above, so their other sessions — the thread closed there —
			// learn it here; a second reply in a row changes nothing and sends nothing.
			h.events.User(r.Context(), uid(r), stateEvent(*own))
		}
		if !InFeed(msg) {
			h.publishThread(r.Context(), acc, roomID, thread.root, &summary)
			httpx.Write(w, http.StatusCreated, &v1.CreateMessageResponse{Message: pb})
			return nil
		}
	}
	if acc.DM && !acc.Notes { // docs/09 item 51: an incoming message takes the DM out of the recipient's archive
		states, err := db.GuardValue(r.Context(), h.db, func(guarded *sqlc.Queries) ([]sqlc.DmState, error) {
			return guarded.UnarchiveDMForRecipients(r.Context(), sqlc.UnarchiveDMForRecipientsParams{RoomID: roomID, AuthorID: uid(r)})
		})
		if err != nil {
			return err
		}
		for _, st := range states {
			h.events.User(r.Context(), st.UserID, dms.StateEvent(st))
		}
	}
	ev := pb
	if cmd != nil {
		ev = proto.CloneOf(pb)
		ev.Command = cmd
	}
	rooms.Publish(r.Context(), h.events, acc, &v1.DispatchEvent{Event: &v1.DispatchEvent_MessageCreate{
		MessageCreate: &v1.MessageCreate{WorkspaceId: rooms.WorkspaceIDString(acc), Message: ev},
	}})
	if thread != nil { // a broadcast reply: the strip under the root after the room's message
		h.publishThread(r.Context(), acc, roomID, thread.root, &summary)
	}
	if acc.Task && h.TaskHook != nil {
		h.TaskHook(r.Context(), acc, msg)
	}
	h.events.User(r.Context(), uid(r), &v1.DispatchEvent{Event: &v1.DispatchEvent_ReadStateUpdate{
		ReadStateUpdate: &v1.ReadStateUpdate{ReadState: &v1.ReadState{RoomId: roomID.String(), LastReadMessageId: msg.ID.String()}},
	}})
	httpx.Write(w, http.StatusCreated, &v1.CreateMessageResponse{Message: pb})
	return nil
}

// load returns a live message and the caller's access to its room (404 if hidden).
func (h *Handlers) load(r *http.Request) (sqlc.Message, perm.RoomAccess, error) {
	id, err := httpx.PathUUID(r, "id", "message")
	if err != nil {
		return sqlc.Message{}, perm.RoomAccess{}, err
	}
	m, err := h.db.Q.GetMessage(r.Context(), id)
	if db.IsNotFound(err) {
		return m, perm.RoomAccess{}, httpx.NotFound("message")
	}
	if err != nil {
		return m, perm.RoomAccess{}, err
	}
	acc, err := rooms.Access(r, m.RoomID)
	if err != nil {
		return m, acc, httpx.NotFound("message")
	}
	return m, acc, nil
}

// editor checks the author rule of an edit (perm.MessageAuthor, ADR-0162): the author, or the
// current owner of the bot author in the bot's home workspace. The caller already sees the room
// (load). The owner lookup runs only for someone else's message.
func (h *Handlers) editor(r *http.Request, m sqlc.Message, acc perm.RoomAccess) error {
	me := uid(r)
	if m.AuthorID == me {
		return nil
	}
	var ws *uuid.UUID
	if !acc.DM {
		ws = &acc.WorkspaceID
	}
	owner, err := h.db.Q.GetMessageBotOwner(r.Context(), sqlc.GetMessageBotOwnerParams{AuthorID: m.AuthorID, WorkspaceID: ws})
	if err != nil && !db.IsNotFound(err) {
		return err
	}
	var botOwner *uuid.UUID
	if err == nil {
		botOwner = &owner
	}
	if !perm.MessageAuthor(m.AuthorID, botOwner, me) {
		return httpx.Forbidden("only the author can edit a message")
	}
	return nil
}

func (h *Handlers) update(w http.ResponseWriter, r *http.Request) error {
	m, acc, err := h.load(r)
	if err != nil {
		return err
	}
	if err := h.editor(r, m, acc); err != nil {
		return err
	}
	if m.Kind == pbconv.MessageKindSystem {
		return httpx.Forbidden("system messages cannot be edited")
	}
	if m.StickerID != nil {
		return httpx.Forbidden("sticker messages cannot be edited")
	}
	if m.ForwardSentAt != nil {
		return errNotEditable
	}
	if err := h.personSend(r.Context(), uid(r), acc); err != nil { // ADR-0154: no edits in a blocked DM
		return err
	}
	var req v1.UpdateMessageRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	if req.InlineKeyboard != nil && !auth.MustFromContext(r.Context()).IsBot {
		return httpx.Forbidden("only bots can attach keyboards")
	}
	keyboard, err := encodeKeyboard(req.InlineKeyboard)
	if err != nil {
		return err
	}
	if err := contactDMOnly(req.InlineKeyboard, acc); err != nil {
		return err
	}
	// The additive flag preserves the legacy content field and PATCH {} semantics.
	if req.GetPreserveContent() && (req.InlineKeyboard == nil || req.GetContent() != "") {
		return httpx.Validation("preserveContent", "requires a keyboard and no replacement text")
	}
	content := &req.Content
	if req.GetPreserveContent() {
		content = nil
	}
	// Length first (the DB CHECK would otherwise surface as a 500); "empty only with
	// attachments" needs the attachment count and is checked in the transaction.
	if utf8.RuneCountInString(req.GetContent()) > MaxContent {
		return httpx.Validation("content", "content must be at most 4000 characters")
	}
	if content != nil {
		resolved, err := resolveNicks(r.Context(), h.db.Q, *content, acc, uid(r)) // ADR-0077
		if err != nil {
			return err
		}
		content = &resolved
	}
	var out []*v1.Message
	var edited sqlc.Message
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		upd, err := q.UpdateMessageContent(r.Context(), sqlc.UpdateMessageContentParams{ID: m.ID, Content: content, SetKeyboard: req.InlineKeyboard != nil, InlineKeyboard: keyboard})
		if db.IsNotFound(err) {
			return httpx.NotFound("message")
		}
		if err != nil {
			return err
		}
		edited = upd
		if out, err = withAttachments(r.Context(), q, []sqlc.Message{upd}); err != nil {
			return err
		}
		if err := saveMentions(r.Context(), q, upd, acc, true); err != nil {
			return err
		}
		return ValidateContent(upd.Content, len(out[0].GetAttachments())) // rolls back if empty
	})
	if err != nil {
		return err
	}
	full, err := h.details(r.Context(), []sqlc.Message{{ID: parseMsgID(out[0])}}, uid(r))
	if err != nil {
		return err
	}
	out[0].Reactions = full[0].GetReactions()
	h.publishUpdate(r.Context(), acc, forEvent(out[0])) // a reply of a thread: THREAD_MESSAGE_UPDATE (ADR-0192)
	if acc.Task && h.TaskCommentHook != nil {
		h.TaskCommentHook(r.Context(), acc, TaskCommentChange{Kind: "updated", Msg: edited, Before: m.Content, Actor: uid(r)})
	}
	httpx.Write(w, http.StatusOK, &v1.UpdateMessageResponse{Message: out[0]})
	return nil
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) error {
	m, acc, err := h.load(r)
	if err != nil {
		return err
	}
	if m.AuthorID != uid(r) && !acc.Bits.Has(perm.ManageMessages) {
		return httpx.Forbidden("MANAGE_MESSAGES required to delete others' messages")
	}
	if m.Kind == pbconv.MessageKindSystem && m.ForwardSentAt == nil && h.RecordingCardHook != nil {
		if card := pbconv.SystemPayload(m.Payload).GetRecording(); card != nil {
			if rid, err := uuid.Parse(card.GetRecordingId()); err == nil {
				if err := h.RecordingCardHook(r, acc, m.RoomID, rid); err != nil {
					return err
				}
			}
		}
	}
	var (
		files  []sqlc.ListAttachmentsRow // a task comment's, for its journal entry (ADR-0091)
		thread *sqlc.MessageThread       // a reply's thread after the deletion; nil = gone
		kept   bool                      // the root of a live thread: a placeholder stays (ADR-0192)
		notify []uuid.UUID               // a reply's addressees, read before its thread may go
		states []sqlc.ThreadSubscription // followers with nothing unread any more
	)
	err = h.db.Tx(r.Context(), func(q *sqlc.Queries) error {
		if m.ThreadRootID != nil { // every change of a thread serializes on its root first
			if _, err := q.LockThreadRoot(r.Context(), *m.ThreadRootID); err != nil {
				return err
			}
		}
		n, err := q.SoftDeleteMessage(r.Context(), m.ID)
		if err != nil {
			return err
		}
		if n == 0 {
			return httpx.NotFound("message")
		}
		if m.ThreadRootID != nil {
			if notify, err = threadAddressees(r.Context(), q, m); err != nil {
				return err
			}
			if thread, err = replyDeleted(r.Context(), q, m); err != nil {
				return err
			}
			if states, err = caughtUp(r.Context(), q, thread); err != nil {
				return err
			}
		} else {
			// The root's row lock (SoftDeleteMessage) orders this after any reply in flight.
			k, err := q.MarkThreadRootDeleted(r.Context(), m.ID)
			if err != nil {
				return err
			}
			kept = k > 0
		}
		if acc.Task && h.TaskCommentHook != nil {
			if files, err = q.ListAttachments(r.Context(), []uuid.UUID{m.ID}); err != nil {
				return err
			}
		}
		if err := clearMentions(r.Context(), q, m.ID); err != nil {
			return err
		}
		if err := q.DeleteMentionDismissals(r.Context(), m.ID); err != nil {
			return err
		}
		// Detached files become orphans and are removed by the cleanup job.
		return q.DetachMessageFiles(r.Context(), m.ID)
	})
	if err != nil {
		return err
	}
	ws := rooms.WorkspaceIDString(acc)
	if m.ThreadRootID != nil { // ADR-0192: first to the thread, then (a broadcast reply) the room
		rooms.Publish(r.Context(), h.events, acc, &v1.DispatchEvent{Event: &v1.DispatchEvent_ThreadMessageDelete{
			ThreadMessageDelete: &v1.ThreadMessageDelete{WorkspaceId: ws, RoomId: m.RoomID.String(), RootId: m.ThreadRootID.String(), MessageId: m.ID.String(),
				NotifyUserIds: idStrings(notify)},
		}})
	}
	if InFeed(m) {
		rooms.Publish(r.Context(), h.events, acc, &v1.DispatchEvent{Event: &v1.DispatchEvent_MessageDelete{
			MessageDelete: &v1.MessageDelete{WorkspaceId: ws, RoomId: m.RoomID.String(), MessageId: m.ID.String(), ThreadKept: kept},
		}})
	}
	if m.ThreadRootID != nil {
		h.publishThread(r.Context(), acc, m.RoomID, *m.ThreadRootID, thread)
		h.publishStates(r.Context(), acc, states)
	}
	if acc.Task && h.TaskCommentHook != nil {
		h.TaskCommentHook(r.Context(), acc, TaskCommentChange{Kind: "deleted", Msg: m, Files: files, Actor: uid(r)})
	}
	httpx.NoContent(w)
	return nil
}

func (h *Handlers) read(w http.ResponseWriter, r *http.Request) error {
	roomID, err := httpx.PathUUID(r, "id", "room")
	if err != nil {
		return err
	}
	acc, err := rooms.Access(r, roomID)
	if err != nil {
		return err
	}
	var req v1.UpdateReadStateRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	mid, err := uuid.Parse(req.GetMessageId())
	if err != nil {
		return httpx.Validation("messageId", "invalid message id")
	}
	m, err := h.db.Q.GetMessage(r.Context(), mid)
	if db.IsNotFound(err) || (err == nil && (m.RoomID != roomID || !InFeed(m))) { // a thread's reply is no room marker (ADR-0192)
		return httpx.Validation("messageId", "message not found in this room")
	}
	if err != nil {
		return err
	}
	// ADR-0140: «on screen» moves the seen marker too; a bot's reads never count — nor a bot's
	// request on behalf of a person (ADR-0106, ADR-0111): no screen is behind it.
	seen := req.GetSeen() && !auth.MustFromContext(r.Context()).Machine()
	rs, err := db.GuardValue(r.Context(), h.db, func(guarded *sqlc.Queries) (sqlc.AdvanceReadStateRow, error) {
		rs, err := guarded.AdvanceReadState(r.Context(), sqlc.AdvanceReadStateParams{UserID: uid(r), RoomID: roomID, MessageID: mid, Seen: seen})
		if err != nil || !rs.SeenAdvanced {
			return rs, err
		}
		return rs, recordReadSpan(r.Context(), guarded, roomID, uid(r), rs.PrevSeenMessageID, mid)
	})
	if err != nil {
		return err
	}
	// Read receipts (docs/09 #92, ADR-0140): only when the seen marker moved.
	if h.Receipts != nil && rs.SeenAdvanced {
		h.Receipts.afterRead(r.Context(), acc, roomID, uid(r), mid)
	}
	h.events.User(r.Context(), uid(r), &v1.DispatchEvent{Event: &v1.DispatchEvent_ReadStateUpdate{
		ReadStateUpdate: &v1.ReadStateUpdate{ReadState: &v1.ReadState{RoomId: roomID.String(), LastReadMessageId: rs.LastReadMessageID.String()}},
	}})
	httpx.NoContent(w)
	return nil
}

// setEmbedsHidden hides or shows the link previews of a message (author, or
// MANAGE_MESSAGES). The message is not marked edited; the room gets MESSAGE_UPDATE.
func (h *Handlers) setEmbedsHidden(w http.ResponseWriter, r *http.Request) error {
	m, acc, err := h.load(r)
	if err != nil {
		return err
	}
	if m.AuthorID != uid(r) && !acc.Bits.Has(perm.ManageMessages) {
		return httpx.Forbidden("only the author or MANAGE_MESSAGES can hide link previews")
	}
	var req v1.SetEmbedsHiddenRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	upd, err := db.GuardValue(r.Context(), h.db, func(guarded *sqlc.Queries) (sqlc.Message, error) {
		return guarded.SetEmbedsHidden(r.Context(), sqlc.SetEmbedsHiddenParams{ID: m.ID, EmbedsHidden: req.GetHidden()})
	})
	if db.IsNotFound(err) {
		return httpx.NotFound("message")
	}
	if err != nil {
		return err
	}
	out, err := h.details(r.Context(), []sqlc.Message{upd}, uid(r))
	if err != nil {
		return err
	}
	h.publishUpdate(r.Context(), acc, forEvent(out[0]))
	httpx.Write(w, http.StatusOK, &v1.UpdateMessageResponse{Message: out[0]})
	return nil
}

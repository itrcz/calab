package conversations

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/blob"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/rooms"
)

// Reading the archive (ADR-0181 §5.6, §6.4, §11; stage 3c): the room's «Переговоры», one
// conversation with its remarks, a remark's audio and deletion. Every read takes its filter from
// the visibility rule (access.go) in its own statement. Archived reads work with CRR_ENABLED=off
// too (§10: «уже записанное читается»).

// Journal kinds of deletions (room_recording_policy_log.kind, 00174).
const (
	KindConversationDelete      = "conversation_delete"
	KindConversationAudioDelete = "conversation_audio_delete"
)

const (
	listDefault = 30
	listMax     = 100
	// remarksMax bounds the remarks of one answer: a 3 h conversation has ≈ 1–2 thousand.
	remarksMax = 5000
)

// ArchiveRoutes registers the readers' endpoints; wrap applies auth + the permission resolver.
func (s *Service) ArchiveRoutes(mux httpx.Router, wrap func(http.Handler) http.Handler) {
	mux.Handle("GET /api/rooms/{id}/conversations", wrap(httpx.HandlerFunc(s.listRoom)))
	mux.Handle("GET /api/conversations/{id}", wrap(httpx.HandlerFunc(s.getConversation)))
	mux.Handle("GET /api/conversations/{id}/remarks/{rid}/audio", wrap(httpx.HandlerFunc(s.remarkAudio)))
	mux.Handle("DELETE /api/conversations/{id}", wrap(httpx.HandlerFunc(s.deleteConversation)))
	// Hidden remarks (ADR-0200 §7, hidden.go).
	mux.Handle("POST /api/conversations/{id}/remarks/{rid}/hide", wrap(httpx.HandlerFunc(s.hideRemark)))
	mux.Handle("DELETE /api/conversations/{id}/remarks/{rid}/hide", wrap(httpx.HandlerFunc(s.unhideRemark)))
	mux.Handle("GET /api/conversations/{id}/remarks/{rid}/hidden", wrap(httpx.HandlerFunc(s.revealRemark)))
	// The file of a migrated meeting recording (ADR-0200 §8): registered and classified, stage S7.
	mux.Handle("GET /api/conversations/{id}/audio", wrap(httpx.HandlerFunc(notImplemented)))
}

// notImplemented answers 501 on a route whose contract is fixed and whose stage has not landed.
// It reads nothing and says nothing of the conversation, whoever asks.
func notImplemented(http.ResponseWriter, *http.Request) error {
	return httpx.Coded(http.StatusNotImplemented, v1.ErrorCode_ERROR_CODE_UNAVAILABLE, "not implemented yet")
}

// args collects a statement's arguments.
type args struct{ vals []any }

func (a *args) add(v any) string {
	a.vals = append(a.vals, v)
	return "$" + strconv.Itoa(len(a.vals))
}

// open reports whether the caller reads the archive of workspace ws at all (Granted): a bot as
// itself reads nothing; an agent of a person without the `conversations` grant is refused
// outright (ErrNotGranted), so that it learns why rather than reading an empty archive.
func (s *Service) open(ctx context.Context, ws uuid.UUID) (bool, error) {
	ok, err := Granted(ctx, s.db.Q, ws)
	if err != nil {
		return false, err
	}
	if !ok && !auth.MustFromContext(ctx).IsBot {
		return false, ErrNotGranted
	}
	return ok, nil
}

// roomViewer is the caller as a reader of one room's archive; manage = they may delete there.
// open: Granted. Guests and bots read nothing (ADR-0181 §6.4, §12.6); an agent with the grant
// reads what the person reads but never manages (no times-only rows, no deletion).
func roomViewer(ctx context.Context, roomID uuid.UUID, acc perm.RoomAccess, open bool) (Viewer, bool) {
	shut := !open || acc.Role == perm.RoleGuest || acc.Member.Bot
	manage := !shut && !Agent(ctx) && rooms.MayManageRecordings(acc)
	v := Viewer{}
	if !shut {
		v.User = auth.MustFromContext(ctx).UserID
	}
	v.Room(roomID, acc.Bits, shut, manage)
	return v, manage
}

// conversationRoom resolves conversation {id} and the caller's view of its room: 404 when the
// conversation does not exist or the caller does not see its room.
func (s *Service) conversationRoom(r *http.Request) (sqlc.CrrConversation, Viewer, bool, error) {
	c, _, v, manage, err := s.conversationAccess(r)
	return c, v, manage, err
}

// conversationAccess is conversationRoom with the caller's access to the room.
func (s *Service) conversationAccess(r *http.Request) (c sqlc.CrrConversation, acc perm.RoomAccess, v Viewer, manage bool, err error) {
	id, err := httpx.PathUUID(r, "id", "conversation")
	if err != nil {
		return c, acc, v, false, err
	}
	c, err = s.db.Q.CrrGetConversation(r.Context(), id)
	if db.IsNotFound(err) {
		return c, acc, v, false, httpx.NotFound("conversation")
	}
	if err != nil {
		return c, acc, v, false, err
	}
	acc, err = rooms.ReadAccess(r, c.RoomID)
	if err != nil {
		var he *httpx.Error
		if errors.As(err, &he) && he.Status == http.StatusNotFound {
			return c, acc, v, false, httpx.NotFound("conversation")
		}
		return c, acc, v, false, err
	}
	open, err := s.open(r.Context(), c.WorkspaceID)
	if err != nil {
		return c, acc, v, false, err
	}
	v, manage = roomViewer(r.Context(), c.RoomID, acc, open)
	return c, acc, v, manage, nil
}

// filters of the lists and of search (ADR-0181 §5.5): the start's bounds and people.
type filters struct {
	from, to *time.Time
	people   []uuid.UUID
}

func parseFilters(r *http.Request) (filters, error) {
	var f filters
	q := r.URL.Query()
	for _, p := range []struct {
		name string
		dst  **time.Time
	}{{"from", &f.from}, {"to", &f.to}} {
		if v := q.Get(p.name); v != "" {
			t, err := time.Parse(time.RFC3339, v)
			if err != nil {
				return f, httpx.Validation(p.name, p.name+" must be an RFC 3339 time")
			}
			*p.dst = &t
		}
	}
	if v := q.Get("people"); v != "" {
		for _, s := range strings.Split(v, ",") {
			id, err := uuid.Parse(strings.TrimSpace(s))
			if err != nil {
				return f, httpx.Validation("people", "people must be user ids")
			}
			f.people = append(f.people, id)
		}
		if len(f.people) > 50 {
			return f, httpx.Validation("people", "at most 50 people")
		}
	}
	return f, nil
}

// PeopleSQL is the condition that conversation c has one of people — any of its people for a reader of everything,
// else an author of a remark the reader may read (a partial reader learns nobody else's presence;
// a reader of the times only, nobody).
func (b *Bound) PeopleSQL(c, people string) string {
	return "((" + c + ".room_id = ANY(" + b.F() + ") AND " + c + ".participant_ids && " + people + "::uuid[]) OR EXISTS (SELECT 1 FROM crr_phrases fp WHERE fp.conversation_id = " +
		c + ".id AND fp.author_user_id = ANY(" + people + "::uuid[]) AND " + b.Remark("fp") + "))"
}

// Columns are the columns of a conversation row as listed (ScanRow): the access and what it may show
// (the FROM joins b.HeardSpan("c")).
func Columns(b *Bound) string {
	return "c.id, c.workspace_id, c.room_id, c.started_at, c.ended_at, c.speech_ms, c.status, c.has_external, c.summary, c.audio_deleted_at IS NOT NULL, c.participant_ids, " +
		"hspan.started, hspan.ended, hspan.speech_ms, " +
		b.Access("c") + ", " +
		"(SELECT count(*) FROM crr_phrases rp WHERE rp.conversation_id = c.id AND " + Spoken("rp") + " AND " + b.Remark("rp") + "), " +
		"ARRAY(SELECT DISTINCT rp.author_user_id FROM crr_phrases rp WHERE rp.conversation_id = c.id AND rp.author_user_id IS NOT NULL AND " +
		Spoken("rp") + " AND " + b.Remark("rp") + ")"
}

// Row is a conversation as read with Columns, shown by Proto.
type Row struct {
	id, ws, room uuid.UUID
	started      time.Time
	ended        *time.Time
	speech       int64
	status       string
	external     bool
	summary      *string
	audioGone    bool
	people       []uuid.UUID
	// heard*: the span of the remarks a partial reader heard (HeardSpan); nil = not one.
	heardStart, heardEnd *time.Time
	heardSpeech          *int64
	access               int32
	remarks              int64
	authors              []uuid.UUID
}

// ScanRow scans a row of Columns.
func ScanRow(r pgx.CollectableRow) (Row, error) {
	var x Row
	err := r.Scan(&x.id, &x.ws, &x.room, &x.started, &x.ended, &x.speech, &x.status, &x.external, &x.summary, &x.audioGone, &x.people, &x.heardStart, &x.heardEnd, &x.heardSpeech, &x.access, &x.remarks, &x.authors)
	return x, err
}

// StatusOf is the wire status of a stored one.
func StatusOf(s string) v1.ConversationStatus {
	switch s {
	case "open":
		return v1.ConversationStatus_CONVERSATION_STATUS_OPEN
	case "done":
		return v1.ConversationStatus_CONVERSATION_STATUS_DONE
	case "failed":
		return v1.ConversationStatus_CONVERSATION_STATUS_FAILED
	}
	return v1.ConversationStatus_CONVERSATION_STATUS_PROCESSING
}

// ID is the conversation's id: random (v4; older ones uuidv7), never an order in time — the
// lists' cursor is (start, id).
func (x Row) ID() uuid.UUID { return x.id }

// SeenStart is the start the reader knows (SeenStart in SQL): what they heard, else the whole's.
func (x Row) SeenStart() time.Time {
	if x.heardStart != nil {
		return *x.heardStart
	}
	return x.started
}

// Proto shows a conversation row as its access allows (me: the reader, among a partial
// reader's people).
func (x Row) Proto(me uuid.UUID) *v1.Conversation {
	access := v1.ConversationAccess(x.access)
	out := &v1.Conversation{Id: x.id.String(), WorkspaceId: x.ws.String(), RoomId: x.room.String(), StartedAt: timestamppb.New(x.started),
		SpeechMs: x.speech, Status: StatusOf(x.status), Access: access, AudioDeleted: x.audioGone}
	if x.ended != nil && x.status != "open" {
		out.EndedAt = timestamppb.New(*x.ended)
	}
	switch access {
	case v1.ConversationAccess_CONVERSATION_ACCESS_FULL:
		out.ParticipantIds = ids(x.people)
		out.HasExternal = x.external
		if x.summary != nil {
			out.Summary = *x.summary
		}
		out.RemarkCount = uint32(x.remarks) //nolint:gosec // a conversation's remarks
	case v1.ConversationAccess_CONVERSATION_ACCESS_PARTIAL:
		// Only the bounds of what they heard (ADR-0181 §6.4): not when the whole began or ended,
		// nor whether it still goes on — no status, and the end is that of the last remark heard
		// whether the conversation is open or not. Without a heard span (HeardSpan is NULL for a
		// partial reader only where they manage the room's recordings, Times) the times and the
		// status of the whole stay: they are that reader's by MANAGE_RECORDINGS.
		if x.heardStart != nil && x.heardEnd != nil && x.heardSpeech != nil {
			out.Status = v1.ConversationStatus_CONVERSATION_STATUS_UNSPECIFIED
			out.StartedAt, out.EndedAt, out.SpeechMs = timestamppb.New(*x.heardStart), timestamppb.New(*x.heardEnd), *x.heardSpeech
		}
		people := x.authors
		if me != uuid.Nil && !contains(people, me) {
			people = append(people, me)
		}
		out.ParticipantIds = ids(people)
		out.RemarkCount = uint32(x.remarks) //nolint:gosec // a conversation's remarks
	}
	return out
}

// NamePeople fills participant_names of conversations (participant_ids as shown) with the labels
// of their workspace (Names; an id without a user — unknownLabel).
func NamePeople(ctx context.Context, q *sqlc.Queries, convs ...*v1.Conversation) error {
	byWS := map[uuid.UUID][]uuid.UUID{}
	for _, c := range convs {
		ws, err := uuid.Parse(c.GetWorkspaceId())
		if err != nil {
			return err
		}
		for _, p := range c.GetParticipantIds() {
			if id, err := uuid.Parse(p); err == nil {
				byWS[ws] = append(byWS[ws], id)
			}
		}
	}
	names := make(map[uuid.UUID]map[uuid.UUID]string, len(byWS))
	for ws, ids := range byWS {
		m, err := Names(ctx, q, ws, ids)
		if err != nil {
			return err
		}
		names[ws] = m
	}
	for _, c := range convs {
		if len(c.GetParticipantIds()) == 0 {
			continue
		}
		m := names[uuid.MustParse(c.GetWorkspaceId())]
		c.ParticipantNames = make([]string, len(c.GetParticipantIds()))
		for i, p := range c.GetParticipantIds() {
			n := ""
			if id, err := uuid.Parse(p); err == nil {
				n = m[id]
			}
			if n == "" {
				n = unknownLabel
			}
			c.ParticipantNames[i] = n
		}
	}
	return nil
}

func ids(us []uuid.UUID) []string {
	out := make([]string, len(us))
	for i, u := range us {
		out[i] = u.String()
	}
	return out
}

func contains(us []uuid.UUID, u uuid.UUID) bool {
	for _, x := range us {
		if x == u {
			return true
		}
	}
	return false
}

// listRoom: GET /api/rooms/{id}/conversations (ListConversationsResponse).
func (s *Service) listRoom(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	roomID, err := httpx.PathUUID(r, "id", "room")
	if err != nil {
		return err
	}
	acc, err := rooms.ReadAccess(r, roomID)
	if err != nil {
		return err
	}
	if acc.DM {
		return httpx.NotFound("room")
	}
	f, err := parseFilters(r)
	if err != nil {
		return err
	}
	limit := listDefault
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > listMax {
			return httpx.Validation("limit", "limit must be 1..100")
		}
		limit = n
	}
	var before *uuid.UUID
	if v := r.URL.Query().Get("before"); v != "" {
		id, err := uuid.Parse(v)
		if err != nil {
			return httpx.Validation("before", "before must be a conversation id")
		}
		before = &id
	}
	open, err := s.open(ctx, acc.WorkspaceID)
	if err != nil {
		return err
	}
	v, _ := roomViewer(ctx, roomID, acc, open)
	out := &v1.ListConversationsResponse{Conversations: []*v1.Conversation{}}
	if v.Empty() {
		httpx.Write(w, http.StatusOK, out)
		return nil
	}
	var a args
	b := v.Bind(a.add)
	sql := "SELECT " + Columns(b) + " FROM crr_conversations c" + b.HeardSpan("c") + " WHERE c.workspace_id = " + a.add(acc.WorkspaceID) +
		" AND c.room_id = " + a.add(roomID) + " AND " + b.Listed("c")
	if f.from != nil {
		sql += " AND " + SeenStart("c") + " >= " + a.add(*f.from)
	}
	if f.to != nil {
		sql += " AND " + SeenStart("c") + " < " + a.add(*f.to)
	}
	if len(f.people) > 0 {
		sql += " AND " + b.PeopleSQL("c", a.add(f.people))
	}
	if before != nil {
		sql += " AND (c.started_at, c.id) < (SELECT bc.started_at, bc.id FROM crr_conversations bc WHERE bc.id = " + a.add(*before) +
			" AND bc.room_id = " + a.add(roomID) + ")" // a cursor of this room only: a foreign id must not place another room's conversation in time
	}
	sql += " ORDER BY c.started_at DESC, c.id DESC LIMIT " + strconv.Itoa(limit+1)
	var list []Row
	err = s.db.ReadTx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, sql, a.vals...)
		if err != nil {
			return err
		}
		list, err = pgx.CollectRows(rows, ScanRow)
		return err
	})
	if err != nil {
		return err
	}
	if len(list) > limit {
		list = list[:limit]
		out.NextBefore = list[len(list)-1].id.String()
	}
	for _, x := range list {
		out.Conversations = append(out.Conversations, x.Proto(v.User))
	}
	if err := NamePeople(ctx, s.db.Q, out.Conversations...); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// RemarkColumns are the columns of a remark p (crr_phrases) as ScanRemark reads them. The text and
// the audio of a hidden remark are not among them (Shown): what reads remarks with these columns
// has nothing hidden to leak.
var RemarkColumns = remarkColumns(ShownText("p"))

// remarkColumns are RemarkColumns with the given expression as the text.
func remarkColumns(text string) string {
	return "p.id, p.author_user_id, p.author_kind, p.started_at, p.duration_ms, " + text + ", p.asr_status, p.blob_key IS NOT NULL AND " + Shown("p") +
		", p.hidden_at, p.hidden_by"
}

// Remark is a remark as read with RemarkColumns.
type Remark = remarkRow

// ScanRemark scans a row of RemarkColumns.
func ScanRemark(r pgx.CollectableRow) (Remark, error) {
	var x remarkRow
	err := r.Scan(x.dest()...)
	return x, err
}

// ScanChunkRemark scans a row of a chunk's id followed by RemarkColumns.
func ScanChunkRemark(r pgx.Rows, chunk *uuid.UUID, x *Remark) error {
	return r.Scan(append([]any{chunk}, x.dest()...)...)
}

// dest are the scan targets of RemarkColumns.
func (x *remarkRow) dest() []any {
	return []any{&x.id, &x.author, &x.kind, &x.started, &x.duration, &x.text, &x.status, &x.audio, &x.hiddenAt, &x.hiddenBy}
}

// RemarkProtos shows remarks of workspace ws, their authors labelled as the transcript names
// them (current names: nothing of a name is kept with a remark).
func RemarkProtos(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, remarks []Remark) ([]*v1.ConversationRemark, error) {
	seen := map[uuid.UUID]bool{}
	var people []uuid.UUID // the authors and who hid a remark
	for _, x := range remarks {
		for _, u := range []*uuid.UUID{x.author, x.hiddenBy} {
			if u != nil && !seen[*u] {
				seen[*u] = true
				people = append(people, *u)
			}
		}
	}
	names, err := Names(ctx, q, ws, people)
	if err != nil {
		return nil, err
	}
	out := make([]*v1.ConversationRemark, 0, len(remarks))
	for _, x := range remarks {
		out = append(out, x.proto(names))
	}
	return out, nil
}

// proto shows a remark with the labels of its author and of who hid it from names.
func (x remarkRow) proto(names map[uuid.UUID]string) *v1.ConversationRemark {
	rm := &v1.ConversationRemark{Id: x.id.String(), StartedAt: timestamppb.New(x.started), DurationMs: x.duration, Status: remarkStatus(x.status), HasAudio: x.audio}
	switch {
	case x.kind == "sip":
		rm.Name = phoneLabel
	case x.author == nil:
		rm.Name = deletedLabel
	default:
		rm.UserId = x.author.String()
		rm.Name = names[*x.author]
		if rm.Name == "" {
			rm.Name = unknownLabel
		}
	}
	if x.text != nil {
		rm.Text = strings.TrimSpace(*x.text)
	}
	if x.hiddenAt != nil {
		rm.Hidden, rm.HiddenAt, rm.HiddenByName = true, timestamppb.New(*x.hiddenAt), deletedLabel
		if x.hiddenBy != nil {
			rm.HiddenBy, rm.HiddenByName = x.hiddenBy.String(), names[*x.hiddenBy]
			if rm.HiddenByName == "" {
				rm.HiddenByName = unknownLabel
			}
		}
	}
	return rm
}

// remarkRow is a remark as read.
type remarkRow struct {
	id       uuid.UUID
	author   *uuid.UUID
	kind     string
	started  time.Time
	duration int32
	text     *string // nil while hidden (RemarkColumns)
	status   string
	audio    bool
	hiddenAt *time.Time
	hiddenBy *uuid.UUID // nil: not hidden, or the account is gone
}

// getConversation: GET /api/conversations/{id} (GetConversationResponse).
func (s *Service) getConversation(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	c, v, _, err := s.conversationRoom(r)
	if err != nil {
		return err
	}
	if v.Empty() {
		return httpx.NotFound("conversation")
	}
	var conv Row
	var remarks []remarkRow
	err = s.db.ReadTx(ctx, func(tx pgx.Tx) error {
		var a args
		b := v.Bind(a.add)
		rows, err := tx.Query(ctx, "SELECT "+Columns(b)+" FROM crr_conversations c"+b.HeardSpan("c")+" WHERE c.id = "+a.add(c.ID)+" AND "+b.Listed("c"), a.vals...)
		if err != nil {
			return err
		}
		list, err := pgx.CollectRows(rows, ScanRow)
		if err != nil {
			return err
		}
		if len(list) == 0 {
			return httpx.NotFound("conversation")
		}
		conv = list[0]
		if v1.ConversationAccess(conv.access) == v1.ConversationAccess_CONVERSATION_ACCESS_TIMES {
			return nil
		}
		var ra args
		rb := v.Bind(ra.add)
		rows, err = tx.Query(ctx, "SELECT "+RemarkColumns+
			" FROM crr_phrases p WHERE p.conversation_id = "+ra.add(c.ID)+" AND "+Spoken("p")+" AND "+rb.Remark("p")+
			" ORDER BY p.started_at, p.id LIMIT "+strconv.Itoa(remarksMax), ra.vals...)
		if err != nil {
			return err
		}
		remarks, err = pgx.CollectRows(rows, ScanRemark)
		return err
	})
	if err != nil {
		return err
	}
	shown, err := RemarkProtos(ctx, s.db.Q, c.WorkspaceID, remarks)
	if err != nil {
		return err
	}
	out := &v1.GetConversationResponse{Conversation: conv.Proto(v.User), Remarks: shown}
	if err := NamePeople(ctx, s.db.Q, out.Conversation); err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

func remarkStatus(s string) v1.RemarkStatus {
	switch s {
	case "done":
		return v1.RemarkStatus_REMARK_STATUS_DONE
	case "failed":
		return v1.RemarkStatus_REMARK_STATUS_FAILED
	case "skipped":
		return v1.RemarkStatus_REMARK_STATUS_SKIPPED
	}
	return v1.RemarkStatus_REMARK_STATUS_PENDING
}

// remarkAudio: GET /api/conversations/{id}/remarks/{rid}/audio — the remark's Ogg/Opus for an
// <audio> element (ADR-0181 §5.6: no WebAudio, docs/02), when the caller may read the remark. The
// audio of a hidden remark is given to nobody (ADR-0200 §7).
func (s *Service) remarkAudio(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	c, v, _, err := s.conversationRoom(r)
	if err != nil {
		return err
	}
	rid, err := httpx.PathUUID(r, "rid", "remark")
	if err != nil {
		return err
	}
	if v.Empty() || Agent(ctx) { // no audio for agents, the `conversations` scope is text (ADR-0181 addendum)
		return httpx.NotFound("remark")
	}
	var key *string
	err = s.db.ReadTx(ctx, func(tx pgx.Tx) error {
		var a args
		b := v.Bind(a.add)
		return tx.QueryRow(ctx, "SELECT p.blob_key FROM crr_phrases p JOIN crr_conversations c ON c.id = p.conversation_id WHERE p.id = "+a.add(rid)+
			" AND p.conversation_id = "+a.add(c.ID)+" AND c.deleted_at IS NULL AND "+Shown("p")+" AND "+b.Remark("p"), a.vals...).Scan(&key)
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && key == nil) {
		return httpx.NotFound("remark")
	}
	if err != nil {
		return err
	}
	body, meta, err := s.store.Get(ctx, *key)
	if errors.Is(err, blob.ErrNotFound) {
		return httpx.NotFound("remark")
	}
	if err != nil {
		return err
	}
	defer func() { _ = body.Close() }()
	w.Header().Set("Content-Type", "audio/ogg")
	// no-store: a deleted remark or a lost access must not keep playing from a cache (ADR-0181 §6.4).
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, "", meta.ModTime, body)
	return nil
}

// deleteConversation: DELETE /api/conversations/{id}[?audio_only=1] — MANAGE_RECORDINGS in the
// room (ADR-0181 §6.3), journaled. audio_only: the remarks' audio goes, the text stays.
func (s *Service) deleteConversation(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	c, v, manage, err := s.conversationRoom(r)
	if err != nil {
		return err
	}
	if v.Empty() {
		return httpx.NotFound("conversation")
	}
	if !manage {
		return httpx.Forbidden("deleting conversations needs MANAGE_RECORDINGS")
	}
	audioOnly := false
	switch r.URL.Query().Get("audio_only") {
	case "", "0", "false":
	case "1", "true":
		audioOnly = true
	default:
		return httpx.Validation("audio_only", "audio_only must be 1 or 0")
	}
	actor := auth.MustFromContext(ctx).UserID
	what := map[string]any{"conversation_id": c.ID, "started_at": c.StartedAt, "speech_ms": c.SpeechMs}
	if audioOnly {
		rows, err := s.db.Q.CrrConversationAudio(ctx, []uuid.UUID{c.ID})
		if err != nil {
			return err
		}
		batch := make([]audioRow, len(rows))
		for i, x := range rows {
			batch[i] = audioRow{id: x.ID, conv: x.ConversationID, started: x.StartedAt, key: x.BlobKey}
		}
		if err := s.deleteAudio(ctx, batch); err != nil {
			return err
		}
		left, err := s.db.Q.CrrConversationAudio(ctx, []uuid.UUID{c.ID})
		if err != nil {
			return err
		}
		if err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
			return crr.Log(ctx, q, c.WorkspaceID, &c.RoomID, actor, KindConversationAudioDelete, what, nil)
		}); err != nil {
			return err
		}
		s.NotifyByPerson(ctx, c.ID)
		if len(left) > 0 {
			// The store refused some objects: their remarks still play. Not a success — the
			// person asks again (the journal already has the attempt).
			return httpx.Unavailable(errors.New("crr: some audio could not be deleted"))
		}
	} else {
		// Its people, while its presence and remarks are still there: who heard nothing of it
		// must not learn that it was (ADR-0181 §6.4).
		full, partial, herr := s.hearers(ctx, c.ID)
		if herr != nil { // the bit holders still learn of it; the people reload on open
			slog.WarnContext(ctx, "crr: conversation event audience", "conversation", c.ID, "err", herr)
		}
		gone, err := s.deleteByPerson(ctx, c, actor, what)
		if err != nil {
			return err
		}
		if !gone {
			return httpx.NotFound("conversation") // deleted by someone else meanwhile
		}
		s.NotifyDeleted(ctx, c, append(full, partial...))
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// purgeDeleted finishes the conversations a person deleted whose rows are still there (an object
// could not be deleted from the store then): part of the retention pass.
func (s *Service) purgeDeleted(ctx context.Context) error {
	ids, err := s.db.Q.CrrDeletedConversations(ctx, textBatch)
	if err != nil || len(ids) == 0 {
		return err
	}
	_, err = s.deleteConversations(ctx, ids)
	return err
}

// deleteByPerson deletes conversation c for actor: deleted for everyone and journaled in one
// commit, before anything is removed — a failed object delete leaves the rows
// (DeleteConversations keeps a conversation whose audio is still in the store), and they must not
// stay readable, nor the deletion unjournaled. false: it was deleted already.
func (s *Service) deleteByPerson(ctx context.Context, c sqlc.CrrConversation, actor uuid.UUID, what any) (bool, error) {
	var n int64
	if err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		var err error
		if n, err = q.CrrMarkConversationDeleted(ctx, sqlc.CrrMarkConversationDeletedParams{ID: c.ID, Actor: &actor}); err != nil || n == 0 {
			return err
		}
		return crr.Log(ctx, q, c.WorkspaceID, &c.RoomID, actor, KindConversationDelete, what, nil)
	}); err != nil || n == 0 {
		return false, err
	}
	if err := s.DeleteConversations(ctx, []uuid.UUID{c.ID}); err != nil {
		slog.WarnContext(ctx, "crr: delete conversation, left to the retention pass", "conversation", c.ID, "err", err)
	}
	return true, nil
}

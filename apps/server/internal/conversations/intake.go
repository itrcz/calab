package conversations

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/recorderwire"
	"github.com/calaba/calaba/server/internal/voice"
)

// maxConversation: a conversation longer than this is cut (ADR-0181 §5.4: 3 h).
const maxConversation = 3 * time.Hour

// maxPhrase bounds a phrase's declared length (the recorder cuts at RECORDER_PHRASE_MAX_SEC ≤ 600).
const maxPhrase = 10 * time.Minute

// maxClockAhead: a phrase that starts later than this after now comes from a broken clock.
const maxClockAhead = time.Hour

// phraseFloor is the oldest start a phrase may have: the first day of the previous month (UTC) —
// crr_phrases keeps no partition before it (crr_ensure_phrase_partitions, dropEmptyPartitions),
// and audio that old is past any spool the recorder holds.
func phraseFloor(now time.Time) time.Time {
	y, m, _ := now.UTC().Date()
	return time.Date(y, m-1, 1, 0, 0, 0, 0, time.UTC)
}

// Phrase is one uploaded phrase.
type Phrase struct {
	ID         uuid.UUID
	Room       uuid.UUID
	Generation int64
	Identity   string
	Kind       string // user | sip
	Track      string
	StartedAt  time.Time
	Duration   time.Duration
	Audio      []byte // Ogg/Opus
}

func (p Phrase) end() time.Time { return p.StartedAt.Add(p.Duration) }

// Intake outcomes.
var (
	// ErrStale: the phrase's generation lost the room (fencing, ADR-0181 §4) — or the room is
	// not recorded at all.
	ErrStale = errors.New("conversations: stale generation")
	// ErrOff: CRR_ENABLED=off — nothing is taken.
	ErrOff = errors.New("conversations: continuous recording is off")
	// errBadPhrase: the recorder sent something the API will never take.
	errBadPhrase = errors.New("conversations: bad phrase")
	// errModeChanging: a phrase of the lease's generation from a room no longer in mode A — the
	// sweeper has not revoked the generation yet; sent again later, it is judged as its tail.
	errModeChanging = errors.New("conversations: the room's recording mode is changing")
)

func (s *Service) intakeRoutes(mux httpx.Router) {
	mux.Handle("PUT "+recorderwire.PhrasesPath+"{id}", http.HandlerFunc(s.servePhrase))
	mux.Handle("POST "+recorderwire.SpeechPath+"{id}", http.HandlerFunc(s.serveSpeech))
}

// servePhrase: PUT /api/internal/recorder/phrases/{id} (ADR-0181 §3.6) — 201 stored, 200 already
// stored, 409 stale (the recorder leaves the room), 400/413 never taken, 503 later (spool).
func (s *Service) servePhrase(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		http.NotFound(w, r)
		return
	}
	p, status, err := parsePhrase(r)
	if err != nil {
		metricReceived.WithLabelValues("rejected").Inc()
		http.Error(w, err.Error(), status)
		return
	}
	created, err := s.Intake(r.Context(), p)
	switch {
	case errors.Is(err, ErrOff):
		http.Error(w, "continuous recording is off", http.StatusServiceUnavailable)
	case errors.Is(err, ErrStale):
		metricReceived.WithLabelValues("stale").Inc()
		http.Error(w, "stale generation", http.StatusConflict)
	case errors.Is(err, errBadPhrase):
		metricReceived.WithLabelValues("rejected").Inc()
		http.Error(w, err.Error(), http.StatusUnprocessableEntity)
	case errors.Is(err, errModeChanging):
		metricReceived.WithLabelValues("later").Inc()
		http.Error(w, "the room's recording mode is changing, try again later", http.StatusServiceUnavailable)
	case err != nil:
		metricReceived.WithLabelValues("error").Inc()
		slog.ErrorContext(r.Context(), "crr: phrase intake", "phrase", p.ID, "room", p.Room, "err", err)
		http.Error(w, "try again later", http.StatusServiceUnavailable)
	case created:
		w.WriteHeader(http.StatusCreated)
	default:
		metricReceived.WithLabelValues("duplicate").Inc()
		w.WriteHeader(http.StatusOK)
	}
}

func parsePhrase(r *http.Request) (Phrase, int, error) {
	bad := func(msg string) (Phrase, int, error) { return Phrase{}, http.StatusBadRequest, errors.New(msg) }
	id, err := uuid.Parse(r.PathValue("id"))
	if err != nil || id.Version() != 7 {
		return bad("the phrase id must be a uuidv7")
	}
	h := r.Header
	p := Phrase{ID: id, Identity: h.Get(recorderwire.HeaderIdentity), Kind: h.Get(recorderwire.HeaderKind), Track: h.Get(recorderwire.HeaderTrack)}
	if p.Room, err = uuid.Parse(h.Get(recorderwire.HeaderRoom)); err != nil {
		return bad("bad " + recorderwire.HeaderRoom)
	}
	if p.Generation, err = strconv.ParseInt(h.Get(recorderwire.HeaderGeneration), 10, 64); err != nil || p.Generation < 1 {
		return bad("bad " + recorderwire.HeaderGeneration)
	}
	if p.StartedAt, err = time.Parse(time.RFC3339Nano, h.Get(recorderwire.HeaderStartedAt)); err != nil {
		return bad("bad " + recorderwire.HeaderStartedAt)
	}
	ms, err := strconv.ParseInt(h.Get(recorderwire.HeaderDuration), 10, 64)
	if err != nil || ms < 1 || time.Duration(ms)*time.Millisecond > maxPhrase {
		return bad("bad " + recorderwire.HeaderDuration)
	}
	p.Duration = time.Duration(ms) * time.Millisecond
	if p.Track == "" || len(p.Track) > 64 || p.Identity == "" || len(p.Identity) > 256 {
		return bad("bad track or identity")
	}
	if p.Kind != "user" && p.Kind != "sip" {
		return bad("bad " + recorderwire.HeaderKind)
	}
	if r.ContentLength > recorderwire.MaxPhraseBytes {
		return Phrase{}, http.StatusRequestEntityTooLarge, errors.New("phrase too large")
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, recorderwire.MaxPhraseBytes+1))
	if err != nil {
		return Phrase{}, http.StatusBadRequest, err
	}
	if len(body) > recorderwire.MaxPhraseBytes {
		return Phrase{}, http.StatusRequestEntityTooLarge, errors.New("phrase too large")
	}
	if !bytes.HasPrefix(body, []byte("OggS")) {
		return bad("the body must be Ogg/Opus")
	}
	p.Audio = body
	return p, 0, nil
}

// PhraseKey is the files store key of a phrase's audio (ADR-0181 §7):
// crr/<workspace>/<yyyy-mm>/<conversation>/<phrase>.ogg.
func PhraseKey(ws, conversation, phrase uuid.UUID, started time.Time) string {
	return fmt.Sprintf("crr/%s/%s/%s/%s.ogg", ws, started.UTC().Format("2006-01"), conversation, phrase)
}

// continuous reports whether a room is in mode A now (crr.Mode in its workspace's Env).
func (s *Service) continuous(ctx context.Context, room sqlc.Room) (bool, error) {
	if room.WorkspaceID == nil {
		return false, nil
	}
	w, err := s.db.Q.GetWorkspace(ctx, *room.WorkspaceID)
	if db.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return crr.RoomMode(room, s.policy.EnvOf(ctx, w)) == v1.RecordingMode_RECORDING_MODE_CONTINUOUS, nil
}

// Intake stores a phrase (ADR-0181 §3.6, §4, §5.4, §7): fenced by the room's lease, attached to
// the room's conversation (or one is opened), its audio in the workspace's files store and
// quota. created=false: the phrase was already stored (idempotent by id).
func (s *Service) Intake(ctx context.Context, p Phrase) (created bool, err error) {
	if !s.policy.Gate().Enabled {
		return false, ErrOff
	}
	// Outside the months crr_phrases has partitions for: never storable. Refused for good (the
	// recorder drops it) — a «try later» would keep it at the head of the spool forever.
	if now := time.Now(); p.StartedAt.Before(phraseFloor(now)) || p.StartedAt.After(now.Add(maxClockAhead)) {
		return false, fmt.Errorf("%w: started at %s", errBadPhrase, p.StartedAt.UTC().Format(time.RFC3339))
	}
	lease, err := s.db.Q.CrrLease(ctx, p.Room)
	if db.IsNotFound(err) {
		return false, ErrStale
	}
	if err != nil {
		return false, err
	}
	// Fencing: the lease's generation, or the tail of an older one — a phrase that started before
	// the generation changed (recording switched off: cut there by the recorder, kept).
	if p.Generation > lease.Generation || (p.Generation < lease.Generation && !p.StartedAt.Before(lease.UpdatedAt)) {
		return false, ErrStale
	}
	// Phrases come only from mode A (ADR-0181 addendum 2026-12-08): a meeting's recorder reports
	// speech times and never audio — a recorder that ignored no_audio would otherwise open a
	// conversation from a meeting. A lease without audio takes no phrase at all (its tails
	// included), and neither does a generation older than the lease's run of audio generations
	// (audio_from): once the room is in mode A again, a meeting generation's tail would
	// otherwise pass as mode A's.
	if !lease.Audio || p.Generation < lease.AudioFrom {
		return false, ErrStale
	}
	room, err := s.db.Q.GetRoom(ctx, p.Room)
	if db.IsNotFound(err) || (err == nil && room.WorkspaceID == nil) {
		return false, ErrStale
	}
	if err != nil {
		return false, err
	}
	ws := *room.WorkspaceID
	// The room itself must be in mode A now; a tail of an older generation (started before the
	// recording was switched off, the lease revoked) is kept as before. Only while an agent
	// holds the lease: then the sweeper revokes the generation within a pass and the phrase
	// comes again as its tail. A lease nobody holds (the recorder left after its last person,
	// or the lease ran out) is never revoked — «later» would keep the phrase at the head of
	// the recorder's spool forever, so it is taken as before.
	if held := lease.AgentID != nil && lease.LeaseUntil != nil && lease.LeaseUntil.After(time.Now()); held && p.Generation == lease.Generation {
		on, err := s.continuous(ctx, room)
		if err != nil {
			return false, err
		}
		if !on {
			return false, errModeChanging
		}
	}
	var author *uuid.UUID
	kind, external := p.Kind, false
	if p.Kind == "user" {
		u, _, ok := voice.ParseIdentity(p.Identity)
		if !ok {
			return false, fmt.Errorf("%w: identity %q is not a device", errBadPhrase, p.Identity)
		}
		rows, err := s.db.Q.CrrPeople(ctx, sqlc.CrrPeopleParams{WorkspaceID: ws, Ids: []uuid.UUID{u}})
		if err != nil {
			return false, err
		}
		if len(rows) != 1 || rows[0].IsBot {
			return false, fmt.Errorf("%w: the author is not a person", errBadPhrase)
		}
		author = &u
		if rows[0].Guest {
			kind, external = "guest", true
		}
	} else {
		// A phone line is recorded only where the workspace records its calls (ADR-0181 §3.2, the
		// legal decision of ADR-0131): checked here too, not left to the recorder honouring the
		// flag of its commands.
		calls, err := s.db.Q.CrrRecordsCalls(ctx, ws)
		if err != nil {
			return false, err
		}
		if !calls {
			return false, fmt.Errorf("%w: the workspace does not record calls", errBadPhrase)
		}
		external = true // a phone line is outside the workspace
	}
	var key string
	var opened uuid.UUID // a conversation this phrase opened (ROOM_CONVERSATION)
	intake := func(q *sqlc.Queries) error {
		// A retry after a deadlock: the previous attempt's object (maybe another conversation's key) goes.
		s.dropObject(ctx, key)
		key, created, opened = "", false, uuid.Nil
		if err := q.CrrLockRoom(ctx, p.Room); err != nil {
			return err
		}
		// A room deleted meanwhile (rooms.Handlers.delete archives it under this lock and
		// deletes its conversations): no new one opens there.
		if cur, err := q.GetRoom(ctx, p.Room); db.IsNotFound(err) || (err == nil && cur.ArchivedAt != nil) {
			return ErrStale
		} else if err != nil {
			return err
		}
		dup, err := q.CrrPhraseExists(ctx, sqlc.CrrPhraseExistsParams{ID: p.ID, StartedAt: p.StartedAt})
		if err != nil || dup {
			return err
		}
		conv, isNew, err := s.conversationFor(ctx, q, ws, p)
		if err != nil {
			return err
		}
		size := int64(len(p.Audio))
		// The object first: the quota's row lock (taken by Reserve) is then held for the inserts
		// only, not for the store's round trip.
		key = PhraseKey(ws, conv.ID, p.ID, p.StartedAt)
		if err := s.store.Put(ctx, key, bytes.NewReader(p.Audio), size, "audio/ogg"); err != nil {
			key = ""
			return err
		}
		counted := size
		if s.Reserve != nil {
			if err := s.Reserve(ctx, q, ws, size); err != nil {
				if s.NoRoom == nil || !s.NoRoom(err) {
					return err
				}
				// No room: the audio is kept only until it is recognized (ADR-0181 §7).
				counted = 0
				metricReceived.WithLabelValues("no_quota").Inc()
				slog.WarnContext(ctx, "crr: workspace storage full, phrase audio kept only for recognition", "workspace", ws)
			}
		}
		if err := q.CrrInsertPhrase(ctx, sqlc.CrrInsertPhraseParams{ID: p.ID, ConversationID: conv.ID, WorkspaceID: ws, RoomID: p.Room,
			AuthorUserID: author, AuthorKind: kind, TrackSid: p.Track, StartedAt: p.StartedAt,
			DurationMs: int32(p.Duration.Milliseconds()), BlobKey: &key, Bytes: int32(counted)}); err != nil { //nolint:gosec // bounded by maxPhrase / MaxPhraseBytes
			return err
		}
		if err := q.CrrAttachPhrase(ctx, sqlc.CrrAttachPhraseParams{StartedAt: p.StartedAt, EndedAt: p.end(),
			SpeechMs: p.Duration.Milliseconds(), Author: author, External: external, ID: conv.ID}); err != nil {
			return err
		}
		if conv.Status != "open" {
			created = true
			return nil
		}
		// Presence: the author was there (the voice state may lag behind the phrase), and a new
		// conversation starts with everyone in the voice of the room.
		if author != nil {
			if err := q.CrrOpenPresence(ctx, sqlc.CrrOpenPresenceParams{ConversationID: conv.ID, UserID: *author,
				JoinedAt: p.StartedAt, External: external}); err != nil {
				return err
			}
		}
		if isNew {
			opened = conv.ID
			if err := s.openPresence(ctx, q, ws, conv); err != nil {
				return err
			}
		}
		created = true
		return nil
	}
	err = retryTx(ctx, func() error { return s.db.Tx(ctx, intake) })
	if err != nil {
		s.dropObject(ctx, key) // stored, then the transaction failed: the next upload stores it again
		return false, err
	}
	if created {
		metricReceived.WithLabelValues("stored").Inc()
		s.wakeASR()
	}
	if opened != uuid.Nil {
		s.Notify(ctx, opened)
	}
	return created, nil
}

// dropObject deletes a phrase object whose transaction did not commit.
func (s *Service) dropObject(ctx context.Context, key string) {
	if key == "" {
		return
	}
	if err := s.store.Delete(context.WithoutCancel(ctx), key); err != nil {
		slog.WarnContext(ctx, "crr: orphan phrase audio", "key", key, "err", err)
	}
}

// intakeAttempts bounds the tries of the intake transaction.
var intakeAttempts = 3

// retryTx repeats fn when PostgreSQL aborted its transaction as a deadlock victim (40P01) or on a
// serialization failure (40001): the other side has committed or rolled back by then. The lock
// order of Intake (room, then the workspace's quota row, then the conversation rows) avoids the
// known cycles; the retry covers the ones nobody has met yet. Few tries, a jittered pause.
func retryTx(ctx context.Context, fn func() error) error {
	for attempt := 1; ; attempt++ {
		err := fn()
		var pg *pgconn.PgError
		if err == nil || attempt >= intakeAttempts || !errors.As(err, &pg) || (pg.Code != "40P01" && pg.Code != "40001") {
			return err
		}
		metricReceived.WithLabelValues("retried").Inc()
		slog.WarnContext(ctx, "crr: phrase intake retried", "attempt", attempt, "err", err)
		select {
		case <-ctx.Done():
			return err
		case <-time.After(time.Duration(20+rand.IntN(80)) * time.Millisecond): //nolint:gosec // jitter
		}
	}
}

// conversationFor finds the room's conversation the phrase belongs to or opens one (ADR-0181 §5.4):
// speech within the gap joins a conversation; a conversation longer than maxConversation is cut;
// a phrase far from every conversation starts its own — open when it is recent, closed when it
// is a late one (from the recorder's spool). The caller holds the room's intake lock.
func (s *Service) conversationFor(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, p Phrase) (sqlc.CrrConversation, bool, error) {
	gap := s.cfg.Gap.Seconds()
	near, err := q.CrrConversationNear(ctx, sqlc.CrrConversationNearParams{RoomID: p.Room, PhraseEnd: p.end(), GapSeconds: gap, PhraseStart: p.StartedAt})
	tooLong := err == nil && near.Status == "open" && p.end().Sub(near.StartedAt) > maxConversation
	switch {
	case err == nil && !tooLong:
		return near, false, nil
	case err != nil && !db.IsNotFound(err):
		return sqlc.CrrConversation{}, false, err
	}
	open, err := q.CrrOpenConversationOf(ctx, p.Room)
	switch {
	case db.IsNotFound(err):
	case err != nil:
		return sqlc.CrrConversation{}, false, err
	case !p.StartedAt.Before(open.LastSpeechAt) || p.end().Sub(open.StartedAt) > maxConversation:
		// Newer than the open conversation's speech (beyond the gap, or past its 3 h): it ends.
		// The workspace's quota row first: Reserve takes it later, then the conversation rows
		// (attach), and so do retention and uploads; closing before it would hold a conversation
		// row while waiting for the quota — a cycle with the sweeper's multi-row UPDATE.
		if err := q.CrrLockQuota(ctx, ws); err != nil {
			return sqlc.CrrConversation{}, false, err
		}
		if err := q.CrrCloseConversation(ctx, open.ID); err != nil {
			return sqlc.CrrConversation{}, false, err
		}
		metricConversations.WithLabelValues("closed").Inc()
	default:
		// An old phrase far before the open conversation: a closed one of its own.
		return s.insertConversation(ctx, q, ws, p, false)
	}
	recent := time.Since(p.end()) < s.cfg.Gap
	return s.insertConversation(ctx, q, ws, p, recent)
}

func (s *Service) insertConversation(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, p Phrase, open bool) (sqlc.CrrConversation, bool, error) {
	arg := sqlc.CrrInsertConversationParams{WorkspaceID: ws, RoomID: p.Room, StartedAt: p.StartedAt, LastSpeechAt: p.end(), Status: "open"}
	if !open {
		end := p.end()
		arg.Status, arg.EndedAt = "closed", &end
	}
	c, err := q.CrrInsertConversation(ctx, arg)
	if err == nil {
		metricConversations.WithLabelValues("opened").Inc()
	}
	return c, open, err
}

// openPresence starts a new conversation's presence with the people in the voice of its room.
func (s *Service) openPresence(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, conv sqlc.CrrConversation) error {
	sessions, err := s.voice.List(ctx, ws)
	if err != nil {
		slog.WarnContext(ctx, "crr: voice state for presence", "workspace", ws, "err", err) // the sweeper repairs it
		return nil
	}
	joined := map[uuid.UUID]time.Time{}
	for _, st := range sessions {
		if st.RoomID != conv.RoomID || st.Pending {
			continue
		}
		at := time.UnixMilli(st.JoinedAt)
		if t, ok := joined[st.UserID]; !ok || at.Before(t) {
			joined[st.UserID] = at
		}
	}
	if len(joined) == 0 {
		return nil
	}
	users := make([]uuid.UUID, 0, len(joined))
	for u := range joined {
		users = append(users, u)
	}
	rows, err := q.CrrPeople(ctx, sqlc.CrrPeopleParams{WorkspaceID: ws, Ids: users})
	if err != nil {
		return err
	}
	for _, r := range rows {
		if r.IsBot {
			continue
		}
		if err := q.CrrOpenPresence(ctx, sqlc.CrrOpenPresenceParams{ConversationID: conv.ID, UserID: r.ID, JoinedAt: joined[r.ID], External: r.Guest}); err != nil {
			return err
		}
	}
	return nil
}

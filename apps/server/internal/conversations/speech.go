package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/recorderwire"
	"github.com/calaba/calaba/server/internal/voice"
)

// Speech times of recorded meetings (ADR-0181 addendum 2026-12-08, option (a)): while a recording
// of ADR-0025 is in progress in a room the recorder is in it (sweep.go, CRR_MEETING_SPEECH) and
// reports who spoke when — no audio. Each span is put on the recording of the room in progress at
// its time, in ms from the recording's started_at (room_recording_track_speech), and each batch's
// window adds to how much of the recording the recorder heard (speech_covered_ms). The recording
// pipeline names the transcript's speakers by this timeline when it covers the recording
// (internal/recording, speech.go).

// maxSpeechWindow bounds a batch's window: the recorder sends one every recorderwire.SpeechEvery,
// a longer one comes from a broken clock.
const maxSpeechWindow = 10 * time.Minute

// sipCallSlack: the call of a phone line started at most this long before its speech (a call is
// at most sip.MaxCallTime, 2 h).
const sipCallSlack = 3 * time.Hour

// speechBatch is a parsed recorderwire.SpeechBatch.
type speechBatch struct {
	ID         uuid.UUID
	Room       uuid.UUID
	Generation int64
	From, To   time.Time
	Spans      []speechSpan
}

type speechSpan struct {
	Identity, Kind string
	Start, End     time.Time
}

// serveSpeech: POST /api/internal/recorder/speech/{id} — 201 stored (or nothing of it was
// needed), 200 already stored, 409 stale (the recorder leaves the room), 400/413 never taken,
// 422 outside any recording or meeting speech off (dropped), 503 later (spool).
func (s *Service) serveSpeech(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		http.NotFound(w, r)
		return
	}
	b, status, err := parseSpeech(r)
	if err != nil {
		http.Error(w, err.Error(), status)
		return
	}
	created, err := s.IntakeSpeech(r.Context(), b)
	switch {
	case errors.Is(err, ErrOff):
		http.Error(w, "continuous recording is off", http.StatusServiceUnavailable)
	case errors.Is(err, ErrStale):
		metricSpans.WithLabelValues("stale").Add(float64(len(b.Spans)))
		http.Error(w, "stale generation", http.StatusConflict)
	case errors.Is(err, errBadPhrase):
		http.Error(w, err.Error(), http.StatusUnprocessableEntity)
	case err != nil:
		slog.ErrorContext(r.Context(), "crr: speech intake", "batch", b.ID, "room", b.Room, "err", err)
		http.Error(w, "try again later", http.StatusServiceUnavailable)
	case created:
		w.WriteHeader(http.StatusCreated)
	default:
		w.WriteHeader(http.StatusOK)
	}
}

func parseSpeech(r *http.Request) (speechBatch, int, error) {
	bad := func(msg string) (speechBatch, int, error) {
		return speechBatch{}, http.StatusBadRequest, errors.New(msg)
	}
	id, err := uuid.Parse(r.PathValue("id"))
	if err != nil || id.Version() != 7 {
		return bad("the batch id must be a uuidv7")
	}
	if r.ContentLength > recorderwire.MaxSpeechBytes {
		return speechBatch{}, http.StatusRequestEntityTooLarge, errors.New("batch too large")
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, recorderwire.MaxSpeechBytes+1))
	if err != nil {
		return speechBatch{}, http.StatusBadRequest, err
	}
	if len(body) > recorderwire.MaxSpeechBytes {
		return speechBatch{}, http.StatusRequestEntityTooLarge, errors.New("batch too large")
	}
	var in recorderwire.SpeechBatch
	if err := json.Unmarshal(body, &in); err != nil {
		return bad("bad JSON: " + err.Error())
	}
	b := speechBatch{ID: id, Generation: in.Generation}
	if b.Room, err = uuid.Parse(in.Room); err != nil {
		return bad("bad room")
	}
	if b.Generation < 1 {
		return bad("bad generation")
	}
	if b.From, err = time.Parse(time.RFC3339Nano, in.Window.From); err != nil {
		return bad("bad window")
	}
	if b.To, err = time.Parse(time.RFC3339Nano, in.Window.To); err != nil || b.To.Before(b.From) || b.To.Sub(b.From) > maxSpeechWindow {
		return bad("bad window")
	}
	if len(in.Spans) > recorderwire.MaxSpeechSpans {
		return bad("too many spans")
	}
	b.Spans = make([]speechSpan, 0, len(in.Spans))
	for _, sp := range in.Spans {
		start, err := time.Parse(time.RFC3339Nano, sp.StartedAt)
		if err != nil || sp.DurationMs < 1 || time.Duration(sp.DurationMs)*time.Millisecond > maxPhrase {
			return bad("bad span time")
		}
		if sp.Identity == "" || len(sp.Identity) > 256 || len(sp.Track) > 64 {
			return bad("bad span identity")
		}
		if sp.Kind != recorderwire.KindUser && sp.Kind != recorderwire.KindSIP {
			return bad("bad span kind")
		}
		b.Spans = append(b.Spans, speechSpan{Identity: sp.Identity, Kind: sp.Kind, Start: start,
			End: start.Add(time.Duration(sp.DurationMs) * time.Millisecond)})
	}
	return b, 0, nil
}

// spanAuthor is who a span's identity is: a person (user) or a phone call (call); neither = not
// stored.
type spanAuthor struct {
	user, call uuid.UUID
}

// IntakeSpeech stores a batch of speech times (ADR-0181 addendum 2026-12-08): fenced by the
// room's lease like a phrase, put on the room's recordings it overlaps. created=false: the batch
// was already stored (idempotent by its id).
func (s *Service) IntakeSpeech(ctx context.Context, b speechBatch) (created bool, err error) {
	if !s.policy.Gate().Enabled {
		return false, ErrOff
	}
	if !s.cfg.MeetingSpeech {
		return false, fmt.Errorf("%w: CRR_MEETING_SPEECH is off", errBadPhrase)
	}
	if now := time.Now(); b.To.After(now.Add(maxClockAhead)) {
		return false, fmt.Errorf("%w: window ends at %s", errBadPhrase, b.To.UTC().Format(time.RFC3339))
	}
	lease, err := s.db.Q.CrrLease(ctx, b.Room)
	if db.IsNotFound(err) {
		return false, ErrStale
	}
	if err != nil {
		return false, err
	}
	// Fencing as for phrases: the lease's generation, or what an older one heard before the
	// generation changed.
	spans := b.Spans
	if b.Generation > lease.Generation {
		return false, ErrStale
	}
	if b.Generation < lease.Generation {
		cut := lease.UpdatedAt
		if !b.From.Before(cut) {
			return false, ErrStale
		}
		b.To = minTime(b.To, cut)
		kept := spans[:0:0]
		for _, sp := range spans {
			if sp.Start.Before(cut) {
				sp.End = minTime(sp.End, cut)
				kept = append(kept, sp)
			} else {
				metricSpans.WithLabelValues("stale").Inc()
			}
		}
		spans = kept
	}
	room, err := s.db.Q.GetRoom(ctx, b.Room)
	if db.IsNotFound(err) || (err == nil && room.WorkspaceID == nil) {
		return false, ErrStale
	}
	if err != nil {
		return false, err
	}
	ws := *room.WorkspaceID
	from, until := b.From, b.To
	for _, sp := range spans {
		from, until = minTime(from, sp.Start), maxTime(until, sp.End)
	}
	recs, err := s.db.Q.TrackSpeechRecordings(ctx, sqlc.TrackSpeechRecordingsParams{RoomID: b.Room, From: from, Until: until})
	if err != nil {
		return false, err
	}
	if len(recs) == 0 {
		metricSpans.WithLabelValues("outside").Add(float64(len(spans)))
		return false, fmt.Errorf("%w: no recording of the room then", errBadPhrase)
	}
	authors, err := s.spanAuthors(ctx, ws, spans)
	if err != nil {
		return false, err
	}
	now := time.Now()
	stored, hit := 0, make([]bool, len(spans))
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		stored, created = 0, false
		clear(hit)
		for _, rec := range recs {
			// A recording in progress ends «now» — on the recorder's clock too, which may run
			// ahead of the API's (b.To ≤ now + maxClockAhead): its last spans are not cut off.
			lo, hi := rec.StartedAt, maxTime(now, b.To)
			if rec.StoppedAt != nil {
				hi = *rec.StoppedAt
			}
			covered := overlapMs(b.From, b.To, lo, hi)
			_, err := q.InsertTrackBatch(ctx, sqlc.InsertTrackBatchParams{RecordingID: rec.ID, BatchID: b.ID, CoveredMs: int32(covered)}) //nolint:gosec // ≤ maxSpeechWindow
			if db.IsNotFound(err) {                                                                                                       // counted before
				continue
			}
			if err != nil {
				return err
			}
			created = true
			if covered > 0 {
				if err := q.AddRecordingSpeechCovered(ctx, sqlc.AddRecordingSpeechCoveredParams{ID: rec.ID, Ms: int32(covered)}); err != nil { //nolint:gosec // ≤ maxSpeechWindow
					return err
				}
			}
			arg := sqlc.InsertTrackSpeechParams{RecordingID: rec.ID}
			for i, sp := range spans {
				a, e := maxTime(sp.Start, lo), minTime(sp.End, hi)
				if !e.After(a) {
					continue
				}
				hit[i] = true
				who, ok := authors[sp.Identity]
				if !ok {
					metricSpans.WithLabelValues("unknown").Inc()
					continue
				}
				startMs, endMs := a.Sub(lo).Milliseconds(), e.Sub(lo).Milliseconds()
				if endMs <= startMs || endMs > math.MaxInt32 {
					continue
				}
				arg.Identities = append(arg.Identities, sp.Identity)
				arg.Kinds = append(arg.Kinds, sp.Kind)
				arg.UserIds = append(arg.UserIds, who.user)
				arg.SipCallIds = append(arg.SipCallIds, who.call)
				arg.Starts = append(arg.Starts, int32(startMs)) //nolint:gosec // 0 ≤ startMs < endMs ≤ MaxInt32
				arg.Ends = append(arg.Ends, int32(endMs))       //nolint:gosec // checked above
				stored++
			}
			if len(arg.Starts) > 0 {
				if err := q.InsertTrackSpeech(ctx, arg); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		return false, err
	}
	if !created {
		metricSpans.WithLabelValues("duplicate").Add(float64(len(spans)))
		return false, nil
	}
	metricSpans.WithLabelValues("stored").Add(float64(stored))
	for _, h := range hit {
		if !h {
			metricSpans.WithLabelValues("outside").Inc()
		}
	}
	return true, nil
}

// spanAuthors resolves the identities of a batch: a device of a person of the workspace (not a
// bot — the recorder never hears one, a stale list must not let one in either), or a phone line
// of the workspace's call — only where the workspace records its calls (ADR-0181 §3.2, decision
// of 08.12: the line is listened to only then). The rest are not stored.
func (s *Service) spanAuthors(ctx context.Context, ws uuid.UUID, spans []speechSpan) (map[string]spanAuthor, error) {
	out := map[string]spanAuthor{}
	users := map[uuid.UUID][]string{}
	lines := map[string]time.Time{} // identity → its earliest span
	for _, sp := range spans {
		if sp.Kind == recorderwire.KindUser {
			if u, _, ok := voice.ParseIdentity(sp.Identity); ok {
				users[u] = append(users[u], sp.Identity)
			}
			continue
		}
		if t, ok := lines[sp.Identity]; !ok || sp.Start.Before(t) {
			lines[sp.Identity] = sp.Start
		}
	}
	if len(users) > 0 {
		ids := make([]uuid.UUID, 0, len(users))
		for u := range users {
			ids = append(ids, u)
		}
		rows, err := s.db.Q.CrrPeople(ctx, sqlc.CrrPeopleParams{WorkspaceID: ws, Ids: ids})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			if r.IsBot {
				continue
			}
			for _, id := range users[r.ID] {
				out[id] = spanAuthor{user: r.ID}
			}
		}
	}
	if len(lines) > 0 {
		calls, err := s.db.Q.CrrRecordsCalls(ctx, ws)
		if err != nil {
			return nil, err
		}
		if !calls {
			return out, nil
		}
		for id, first := range lines {
			call, err := s.db.Q.SipCallOfIdentity(ctx, sqlc.SipCallOfIdentityParams{WorkspaceID: ws, Identity: id, Since: first.Add(-sipCallSlack)})
			if db.IsNotFound(err) {
				continue
			}
			if err != nil {
				return nil, err
			}
			out[id] = spanAuthor{call: call}
		}
	}
	return out, nil
}

// overlapMs is the length of [a1, a2) ∩ [b1, b2) in ms.
func overlapMs(a1, a2, b1, b2 time.Time) int64 {
	lo, hi := maxTime(a1, b1), minTime(a2, b2)
	if !hi.After(lo) {
		return 0
	}
	return hi.Sub(lo).Milliseconds()
}

func minTime(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

func maxTime(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

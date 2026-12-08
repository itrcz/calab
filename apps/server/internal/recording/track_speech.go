package recording

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"

	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// The recorder's timeline (ADR-0181 addendum 2026-12-08, option (a)): while a room is recorded
// the room recorder reports who spoke when (internal/conversations, speech.go) into
// room_recording_track_speech. With CRR_MEETING_SPEECH=on it replaces the clients' reports when
// it covers the recording; shadow keeps naming by the clients' reports and only compares.

// Timelines of a match (room_recordings.speech_source).
const (
	SourceClient   = "client"
	SourceRecorder = "recorder"
)

// Modes of CRR_MEETING_SPEECH (config.MeetingSpeech*).
const (
	meetingSpeechOff    = "off"
	meetingSpeechShadow = "shadow"
	meetingSpeechOn     = "on"
)

// recorderCoverage: the recorder's timeline names the speakers only when it heard at least this
// share of the recording (it joins within a sweep, may have been away; ADR: refine on the shadow
// measurements).
const recorderCoverage = 0.8

var (
	metricSpeechSource = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "calaba_recording_speech_source_total",
		Help: "Transcripts whose speakers were named, by the timeline used: client (the clients' on-air reports, ADR-0169) or recorder (the room recorder, ADR-0181 addendum 2026-12-08).",
	}, []string{"source"})
	metricRemarks = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "calaba_recording_remarks_total",
		Help: "Transcript remarks by timeline (client, recorder; with CRR_MEETING_SPEECH=shadow both are counted) and whether that timeline named them (yes, no).",
	}, []string{"timeline", "named"})
	metricDisagree = promauto.NewCounter(prometheus.CounterOpts{
		Name: "calaba_recording_remarks_disagree_total",
		Help: "Remarks both timelines named, differently (CRR_MEETING_SPEECH=shadow|on with both timelines).",
	})
)

func init() {
	for _, s := range []string{SourceClient, SourceRecorder} {
		metricSpeechSource.WithLabelValues(s)
		metricRemarks.WithLabelValues(s, "yes")
		metricRemarks.WithLabelValues(s, "no")
	}
}

// SetMeetingSpeech sets CRR_MEETING_SPEECH: off | shadow | on (anything else = off).
func (s *Service) SetMeetingSpeech(mode string) {
	switch mode {
	case meetingSpeechShadow, meetingSpeechOn:
	default:
		mode = meetingSpeechOff
	}
	s.meetingSpeech.Store(mode)
}

func (s *Service) meetingSpeechMode() string {
	if m, ok := s.meetingSpeech.Load().(string); ok {
		return m
	}
	return meetingSpeechOff
}

// trackInFile moves the recorder's timeline from ms of started_at to ms of the file (as
// speechInFile); a line whose call is gone has no name and is left out.
func trackInFile(rows []sqlc.ListRecordingTrackSpeechRow, startedAt time.Time, fileStartedAt *time.Time) (out []speechSpan, lines bool) {
	var shift int64
	if fileStartedAt != nil {
		shift = startedAt.Sub(*fileStartedAt).Milliseconds()
	}
	out = make([]speechSpan, 0, len(rows))
	for _, r := range rows {
		sp := speechSpan{Start: int64(r.StartMs) + shift, End: int64(r.EndMs) + shift}
		switch {
		case r.Kind == "user" && r.UserID != nil:
			sp.User = *r.UserID
		case r.Kind == "sip" && r.Number != "":
			sp.Phone, lines = r.Number, true
		default:
			continue
		}
		out = append(out, sp)
	}
	return out, lines
}

// recorderCovers reports whether the recorder heard enough of a recording of durationMs.
func recorderCovers(coveredMs, durationMs int64) bool {
	return durationMs > 0 && float64(coveredMs) >= recorderCoverage*float64(durationMs)
}

// nameSpeakers matches the transcript's speaker numbers to people from a timeline and the room's
// phone calls (ADR-0169 §3–5, ADR-0181 addendum 2026-12-08): it sets the segments' user_id and
// returns speakers_json (nil = nobody identified). Failures leave the transcript numbered.
func (s *Service) nameSpeakers(ctx context.Context, rec sqlc.RoomRecording, segs []segment) []byte {
	out, ok, _ := s.matchRecordingReport(ctx, rec, segs, true) // an error is logged: the transcript stays numbered
	if !ok {
		return nil
	}
	if out.Source != "" {
		metricSpeechSource.WithLabelValues(out.Source).Inc()
	}
	// With CRR_MEETING_SPEECH off there is only the clients' timeline: speech_source stays ''
	// (nothing to compare), no write per recording.
	if out.Source != "" && s.meetingSpeechMode() != meetingSpeechOff {
		if err := db.GuardExec(ctx, s.db, func(guarded *sqlc.Queries) error {
			return guarded.SetRecordingSpeechSource(ctx, sqlc.SetRecordingSpeechSourceParams{ID: rec.ID, SpeechSource: out.Source})
		}); err != nil {
			slog.WarnContext(ctx, "recording: speech source", "recording", rec.ID, "err", err)
		}
	}
	for i, m := range out.Segments { // one per segment
		if i < len(segs) && m.User != uuid.Nil {
			segs[i].UserID = m.User.String()
		}
	}
	if len(out.Speakers) == 0 {
		return nil
	}
	list := make([]speakerJSON, 0, len(out.Speakers))
	for k, m := range out.Speakers {
		e := speakerJSON{Speaker: k, Name: m.Name}
		if m.User != uuid.Nil {
			e.UserID = m.User.String()
		}
		list = append(list, e)
	}
	slices.SortFunc(list, func(a, b speakerJSON) int { return a.Speaker - b.Speaker })
	b, err := json.Marshal(list)
	if err != nil {
		return nil
	}
	slog.InfoContext(ctx, "recording: speakers named", "recording", rec.ID, "named", len(list), "offset_ms", out.OffsetMs, "source", out.Source)
	return b
}

// named counts the remarks a match named: by the timeline, or by their number.
func named(out matchOutput, segs []matchSegment) (yes, no int) {
	for i, sg := range segs {
		_, byNum := out.Speakers[sg.Speaker]
		if (i < len(out.Segments) && !out.Segments[i].none()) || byNum {
			yes++
		} else {
			no++
		}
	}
	return yes, no
}

// whoOf is who a match says remark i is (zero = nobody).
func whoOf(out matchOutput, segs []matchSegment, i int) speakerMatch {
	if i < len(out.Segments) && !out.Segments[i].none() {
		return out.Segments[i]
	}
	return out.Speakers[segs[i].Speaker]
}

// matchRecording runs matchSpeakers on the recording's timeline and phone calls: the one match
// both the summary's labels (ADR-0170 §10) and the stored transcript use, so they agree. The
// timeline is the recorder's when CRR_MEETING_SPEECH=on and it covers the recording, else the
// clients' reports (with shadow the recorder's match is only compared, report=true). ok = false:
// nothing to match (switched off, no remarks); err: the database failed — the match is unknown
// (reports) or partial (phone calls), not empty.
func (s *Service) matchRecording(ctx context.Context, rec sqlc.RoomRecording, segs []segment) (matchOutput, bool, error) {
	return s.matchRecordingReport(ctx, rec, segs, false)
}

func (s *Service) matchRecordingReport(ctx context.Context, rec sqlc.RoomRecording, segs []segment, report bool) (matchOutput, bool, error) {
	if len(segs) == 0 || rec.StartedAt.IsZero() || s.namesOff.Load() {
		return matchOutput{}, false, nil
	}
	rows, err := s.db.Q.ListRecordingSpeech(ctx, rec.ID)
	if err != nil {
		slog.WarnContext(ctx, "recording: speech for speaker names", "recording", rec.ID, "err", err)
		return matchOutput{}, false, err
	}
	in := matchInput{Segments: make([]matchSegment, len(segs)), Speech: speechInFile(rows, rec.StartedAt, rec.FileStartedAt),
		DurationMs: int64(rec.DurationSec) * 1000}
	for i, sg := range segs {
		k := -1
		if sg.Speaker != nil {
			k = *sg.Speaker
		}
		in.Segments[i] = matchSegment{Speaker: k, Start: int64(ms(sg.Start)), End: int64(ms(sg.End))}
	}
	if in.DurationMs == 0 {
		in.DurationMs = in.Segments[len(segs)-1].End
	}
	// The recorder's timeline: read whenever the recorder may have been there.
	mode := s.meetingSpeechMode()
	var track []speechSpan
	lines := false
	if mode != meetingSpeechOff && rec.SpeechCoveredMs > 0 {
		trows, err := s.db.Q.ListRecordingTrackSpeech(ctx, rec.ID)
		if err != nil {
			slog.WarnContext(ctx, "recording: the recorder's speech for speaker names", "recording", rec.ID, "err", err)
			if mode == meetingSpeechOn {
				return matchOutput{}, false, err
			}
		}
		track, lines = trackInFile(trows, rec.StartedAt, rec.FileStartedAt)
	}
	covers := len(track) > 0 && recorderCovers(int64(rec.SpeechCoveredMs), in.DurationMs)
	var calls []string
	if rec.StoppedAt != nil {
		calls, err = s.db.Q.RecordingPhoneCalls(ctx, sqlc.RecordingPhoneCallsParams{RoomID: rec.RoomID, Since: rec.StartedAt, Until: *rec.StoppedAt})
		if err != nil {
			slog.WarnContext(ctx, "recording: phone calls for speaker names", "recording", rec.ID, "err", err)
			calls = nil // matched without the caller; err: not the whole match
		}
	}
	// The client-less rule (ADR-0169 §4) stays only for a timeline without the line: the clients'
	// reports, or the recorder's where the workspace does not record calls.
	clientless := func(hasLine bool) string {
		if len(calls) == 1 && !hasLine {
			return calls[0]
		}
		return ""
	}
	client := in
	client.Clientless = clientless(false)
	var out matchOutput
	if mode == meetingSpeechOn && covers {
		rin := in
		rin.Speech, rin.Clientless = track, clientless(lines)
		out = matchSpeakers(rin)
		out.Source = SourceRecorder
		if report {
			alt := matchSpeakers(client)
			s.compareTimelines(ctx, rec, in.Segments, out, alt)
		}
	} else {
		out = matchSpeakers(client)
		out.Source = SourceClient
		if report && mode == meetingSpeechShadow && covers {
			rin := in
			rin.Speech, rin.Clientless = track, clientless(lines)
			s.compareTimelines(ctx, rec, in.Segments, matchSpeakers(rin), out)
		}
	}
	if report {
		yes, no := named(out, in.Segments)
		metricRemarks.WithLabelValues(out.Source, "yes").Add(float64(yes))
		metricRemarks.WithLabelValues(out.Source, "no").Add(float64(no))
	}
	return out, true, err
}

// compareTimelines logs and counts how the recorder's match differs from the clients' (the shadow
// measurements of ADR-0181 addendum 2026-12-08: remarks without a name, disagreements).
func (s *Service) compareTimelines(ctx context.Context, rec sqlc.RoomRecording, segs []matchSegment, recorder, client matchOutput) {
	ry, rn := named(recorder, segs)
	cy, cn := named(client, segs)
	disagree := 0
	for i := range segs {
		a, b := whoOf(recorder, segs, i), whoOf(client, segs, i)
		if !a.none() && !b.none() && a != b {
			disagree++
		}
	}
	if recorder.Source != SourceRecorder { // shadow: the used timeline is counted by the caller
		metricRemarks.WithLabelValues(SourceRecorder, "yes").Add(float64(ry))
		metricRemarks.WithLabelValues(SourceRecorder, "no").Add(float64(rn))
	} else {
		metricRemarks.WithLabelValues(SourceClient, "yes").Add(float64(cy))
		metricRemarks.WithLabelValues(SourceClient, "no").Add(float64(cn))
	}
	metricDisagree.Add(float64(disagree))
	slog.InfoContext(ctx, "recording: speaker timelines compared", "recording", rec.ID, "remarks", len(segs),
		"recorder_named", ry, "client_named", cy, "disagree", disagree, "covered_ms", rec.SpeechCoveredMs)
}

package recording

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// TestMatchRecorderTimeline (ADR-0181 addendum 2026-12-08): on the recorder's timeline a phone
// line is a participant like a person — two calls in one meeting, a caller with little speech and
// a participant without a client are all named; the client-less guess is not needed.
func TestMatchRecorderTimeline(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	sp := func(u uuid.UUID, s, e int64) speechSpan { return speechSpan{User: u, Start: s * 100, End: e * 100} }
	line := func(n string, s, e int64) speechSpan { return speechSpan{Phone: n, Start: s * 100, End: e * 100} }
	sg := func(k int, s, e int64) matchSegment { return matchSegment{Speaker: k, Start: s * 100, End: e * 100} }
	const p1, p2 = "+79160000001", "+79160000002"
	tests := []struct {
		name     string
		in       matchInput
		speakers map[int]speakerMatch
		segments []speakerMatch
	}{
		{
			name: "two calls in one meeting",
			in: matchInput{
				Segments: []matchSegment{sg(0, 0, 50), sg(1, 60, 100), sg(2, 110, 150), sg(0, 160, 200)},
				Speech:   []speechSpan{sp(a, 0, 50), line(p1, 60, 100), line(p2, 110, 150), sp(a, 160, 200)},
			},
			speakers: map[int]speakerMatch{0: {User: a}, 1: {Name: p1}, 2: {Name: p2}},
		},
		{
			name: "a caller with under 10 % of the speech",
			in: matchInput{
				Segments:   []matchSegment{sg(0, 0, 900), sg(1, 910, 930), sg(0, 940, 1000)},
				Speech:     []speechSpan{sp(a, 0, 900), line(p1, 910, 930), sp(a, 940, 1000)},
				DurationMs: 100000,
			},
			speakers: map[int]speakerMatch{0: {User: a}, 1: {Name: p1}},
		},
		{
			name: "a participant without a client (a bot on behalf, an old client) and a silent caller",
			in: matchInput{
				Segments: []matchSegment{sg(0, 0, 50), sg(1, 60, 100), sg(0, 110, 150)},
				Speech:   []speechSpan{sp(a, 0, 50), sp(b, 60, 100), sp(a, 110, 150)},
			},
			speakers: map[int]speakerMatch{0: {User: a}, 1: {User: b}},
		},
		{
			name: "the caller merged with a person under one number: remark by remark",
			in: matchInput{
				Segments: []matchSegment{sg(0, 0, 50), sg(0, 60, 100), sg(0, 110, 150), sg(0, 160, 200)},
				Speech:   []speechSpan{sp(a, 0, 50), line(p1, 60, 100), sp(a, 110, 150), line(p1, 160, 200)},
			},
			speakers: map[int]speakerMatch{},
			segments: []speakerMatch{{User: a}, {Name: p1}, {User: a}, {Name: p1}},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := matchSpeakers(tc.in)
			if len(got.Speakers) != len(tc.speakers) {
				t.Fatalf("speakers: got %v, want %v", got.Speakers, tc.speakers)
			}
			for k, want := range tc.speakers {
				if got.Speakers[k] != want {
					t.Fatalf("speaker %d: got %v, want %v", k, got.Speakers[k], want)
				}
			}
			for i, want := range tc.segments {
				if got.Segments[i] != want {
					t.Fatalf("segment %d: got %v, want %v", i, got.Segments[i], want)
				}
			}
		})
	}
}

// The recorder names the speakers only when it heard enough of the recording: one that came in
// the middle (or was away) leaves the clients' reports in charge.
func TestRecorderCovers(t *testing.T) {
	for _, tc := range []struct {
		covered, duration int64
		want              bool
	}{
		{60000, 60000, true},
		{48000, 60000, true},
		{30000, 60000, false}, // came in the middle
		{0, 60000, false},
		{1000, 0, false},
	} {
		if got := recorderCovers(tc.covered, tc.duration); got != tc.want {
			t.Errorf("recorderCovers(%d, %d) = %v", tc.covered, tc.duration, got)
		}
	}
}

func TestTrackInFile(t *testing.T) {
	u := uuid.New()
	started := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	rows := []sqlc.ListRecordingTrackSpeechRow{
		{Kind: "user", UserID: &u, StartMs: 5000, EndMs: 8000},
		{Kind: "sip", Number: "+79160000001", StartMs: 9000, EndMs: 9500},
		{Kind: "sip", Number: "", StartMs: 10000, EndMs: 11000}, // the call is gone: no name
	}
	got, lines := trackInFile(rows, started, new(started.Add(time.Second)))
	if !lines || len(got) != 2 || got[0].User != u || got[0].Start != 4000 || got[1].Phone != "+79160000001" || got[1].End != 8500 {
		t.Fatalf("got %+v (lines %v)", got, lines)
	}
}

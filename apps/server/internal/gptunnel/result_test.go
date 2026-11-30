package gptunnel_test

import (
	"bytes"
	"context"
	"testing"

	"github.com/calaba/calaba/server/internal/gptunnel"
	"github.com/calaba/calaba/server/internal/gptunnel/gptunneltest"
)

func sp(n int) *int { return &n }

func isCode(err error, code string) bool {
	e, ok := gptunnel.AsError(err)
	return ok && e.Code == code
}

func TestResultAndTranscript(t *testing.T) {
	fake, c, tok := setup(t)
	ctx := context.Background()
	data := blob(1500)
	st, err := c.Upload(ctx, tok, bytes.NewReader(data), req("cid-r", len(data)), "", nil)
	if err != nil {
		t.Fatal(err)
	}
	segs := make([]gptunneltest.Segment, 5)
	for i := range segs {
		segs[i] = gptunneltest.Segment{Speaker: sp(i % 2), Start: float64(i), End: float64(i) + 0.5, Text: "remark"}
	}
	segs[4].Speaker = nil
	fake.Lock()
	fake.Statuses, fake.Summary, fake.Language, fake.Transcript, fake.PageSize = []string{"done"}, "## Темы\n- релиз", "ru", segs, 2
	fake.Unlock()
	// Not done yet: no summary, no transcript (409 not_ready).
	r, err := c.Result(ctx, tok, st.ID)
	if err != nil || r.Summary != nil || r.TranscriptSegments != nil {
		t.Fatalf("result before done: %+v %v", r, err)
	}
	if _, _, err := c.Transcript(ctx, tok, st.ID); !isCode(err, gptunnel.CodeNotReady) {
		t.Fatalf("transcript before done: %v", err)
	}
	if _, err := c.Recording(ctx, tok, st.ID); err != nil { // → done
		t.Fatal(err)
	}
	r, err = c.Result(ctx, tok, st.ID)
	if err != nil || r.Summary == nil || *r.Summary != "## Темы\n- релиз" || r.TranscriptSegments == nil || *r.TranscriptSegments != 5 || *r.Speakers != 2 {
		t.Fatalf("result: %+v %v", r, err)
	}
	lang, got, err := c.Transcript(ctx, tok, st.ID) // 3 pages of 2
	if err != nil || lang != "ru" || len(got) != 5 || got[4].Speaker != nil || *got[3].Speaker != 1 || got[2].Start != 2 {
		t.Fatalf("transcript: %q %+v %v", lang, got, err)
	}
	// An older GPTunneL without the methods: 404 not_found (the recording is fine).
	fake.Lock()
	fake.NoResultAPI = true
	fake.Unlock()
	if _, err := c.Result(ctx, tok, st.ID); !isCode(err, gptunnel.CodeNotFound) {
		t.Fatalf("no result API: %v", err)
	}
	fake.Lock()
	fake.NoResultAPI = false
	fake.Unlock()
	if err := c.DeleteRecording(ctx, tok, st.ID); err != nil || fake.DeleteCalled != 1 {
		t.Fatalf("delete: %v", err)
	}
	if _, err := c.Recording(ctx, tok, st.ID); !isCode(err, gptunnel.CodeNotFound) {
		t.Fatalf("after delete: %v", err)
	}
}

func TestNormalizeWebURL(t *testing.T) {
	for _, tc := range []struct{ in, base, want string }{
		{"https://app.gptunnel.ai/meetings/abc?x=1", "https://gptunnel.ru", "https://gptunnel.ru/meetings/abc?x=1"},
		{"https://gptunnel.ai/meetings/abc", "https://gptunnel.ru/", "https://gptunnel.ru/meetings/abc"},
		{"https://APP.gptunnel.ai/m", "http://gpt.test:8080/base", "http://gpt.test:8080/base/m"},
		{"https://gptunnel.ru/meetings/abc", "https://other.example", "https://gptunnel.ru/meetings/abc"},
		{"https://my.gptunnel.example/m/1", "https://gptunnel.ru", "https://my.gptunnel.example/m/1"},
		{"javascript:alert(1)", "https://gptunnel.ru", ""},
		{"/meetings/abc", "https://gptunnel.ru", ""},
		{"", "https://gptunnel.ru", ""},
		{"https://app.gptunnel.ai/m", "not a url", "https://app.gptunnel.ai/m"},
	} {
		if got := gptunnel.NormalizeWebURL(tc.in, tc.base); got != tc.want {
			t.Errorf("NormalizeWebURL(%q, %q) = %q, want %q", tc.in, tc.base, got, tc.want)
		}
	}
}

// TestSpeakers (ADR-0170): defer_summary at create, speakers_wanted while the summary is held, the
// transcript readable while summarizing, POST …/speakers releases the hold; empty arrays go out as
// [] (not null); a repeat after the names is 200; an older GPTunneL answers without speakers_wanted.
func TestSpeakers(t *testing.T) {
	fake, c, tok := setup(t)
	ctx := context.Background()
	fake.Lock()
	fake.HoldSummary, fake.Statuses = true, []string{"summarizing", "done"}
	fake.Transcript = []gptunneltest.Segment{{Speaker: sp(0), Start: 0, End: 1, Text: "a"}, {Speaker: sp(1), Start: 1, End: 2, Text: "b"}}
	fake.Unlock()
	data := blob(1200)
	r := req("cid-s", len(data))
	r.DeferSummary = true
	up, err := c.Upload(ctx, tok, bytes.NewReader(data), r, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 { // held: polls do not move it on
		st, err := c.Recording(ctx, tok, up.ID)
		if err != nil || st.Status != gptunnel.StatusSummarizing || !st.SpeakersWanted {
			t.Fatalf("held: %+v %v", st, err)
		}
	}
	if _, segs, err := c.Transcript(ctx, tok, up.ID); err != nil || len(segs) != 2 {
		t.Fatalf("transcript while summarizing: %v %v", segs, err)
	}
	st, err := c.Speakers(ctx, tok, up.ID, gptunnel.SpeakersRequest{Labels: []string{"Анна"}, Speakers: [][2]int{{0, 0}}, Remarks: [][2]int{{1, 0}}})
	if err != nil || st.SpeakersWanted {
		t.Fatalf("speakers: %+v %v", st, err)
	}
	if st, err := c.Recording(ctx, tok, up.ID); err != nil || st.Status != gptunnel.StatusDone || st.SpeakersWanted {
		t.Fatalf("after speakers: %+v %v", st, err)
	}
	got, _ := fake.ByClientID("cid-s")
	if !got.DeferSummary || got.Speakers == nil || got.Speakers.Labels[0] != "Анна" || got.Speakers.Remarks[0] != [2]int{1, 0} {
		t.Fatalf("stored: %+v", got.Speakers)
	}
	// Empty request: [] arrays, not null; names already there → 200 (the first wins).
	if _, err := c.Speakers(ctx, tok, up.ID, gptunnel.SpeakersRequest{}); err != nil {
		t.Fatalf("repeat after names: %v", err)
	}
	fake.Lock()
	last := fake.SpeakersBodies[len(fake.SpeakersBodies)-1]
	fake.Unlock()
	if last != `{"labels":[],"speakers":[],"remarks":[]}`+"\n" && last != `{"labels":[],"speakers":[],"remarks":[]}` {
		t.Fatalf("empty body: %q", last)
	}
	// An older GPTunneL: no speakers_wanted, no hold.
	fake.Lock()
	fake.HoldSummary = false
	fake.Unlock()
	r.ClientID = "cid-old"
	up, err = c.Upload(ctx, tok, bytes.NewReader(data), r, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if st, err := c.Recording(ctx, tok, up.ID); err != nil || st.SpeakersWanted || st.Status != gptunnel.StatusSummarizing {
		t.Fatalf("old GPTunneL: %+v %v", st, err)
	}
}

// TestSpeakersValidation: the fake answers as GPTunneL's handler — no transcript yet → 409 (even
// with remarks), control characters → 400, JS \s (U+FEFF too) collapsed and trimmed.
func TestSpeakersValidation(t *testing.T) {
	fake, c, tok := setup(t)
	ctx := context.Background()
	fake.Lock()
	fake.HoldSummary = true
	fake.Unlock()
	data := blob(100)
	r := req("cid-v", len(data))
	r.DeferSummary = true
	up, err := c.Upload(ctx, tok, bytes.NewReader(data), r, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	status := func(err error) int {
		if e, ok := gptunnel.AsError(err); ok {
			return e.Status
		}
		return 200
	}
	one := gptunnel.SpeakersRequest{Labels: []string{"А"}, Remarks: [][2]int{{5, 0}}}
	if _, err := c.Speakers(ctx, tok, up.ID, one); status(err) != 409 || !isCode(err, "not_ready") {
		t.Fatalf("before the transcript: %v", err)
	}
	fake.Lock()
	fake.Statuses = []string{"summarizing"}
	fake.Transcript = []gptunneltest.Segment{{Speaker: sp(0), Text: "a"}, {Speaker: sp(0), Text: "b"}}
	fake.Unlock()
	if _, err := c.Recording(ctx, tok, up.ID); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []gptunnel.SpeakersRequest{
		one, // remark 5 of 2
		{Labels: []string{"А\u0001"}},
		{Labels: []string{"\uFEFF "}},
		{Labels: []string{"А"}, Speakers: [][2]int{{0, 1}}},
		{Labels: []string{"А"}, Speakers: [][2]int{{0, 0}, {0, 0}}},
	} {
		if _, err := c.Speakers(ctx, tok, up.ID, bad); status(err) != 400 {
			t.Fatalf("%+v: %v", bad, err)
		}
	}
	if _, err := c.Speakers(ctx, tok, up.ID, gptunnel.SpeakersRequest{Labels: []string{"\uFEFFАнна  Петрова "}, Speakers: [][2]int{{0, 0}}}); err != nil {
		t.Fatal(err)
	}
	if got, _ := fake.ByClientID("cid-v"); got.Speakers == nil || got.Speakers.Labels[0] != "Анна Петрова" {
		t.Fatalf("stored: %+v", got.Speakers)
	}
}

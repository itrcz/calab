package recording

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/gptunnel"
	"github.com/calaba/calaba/server/internal/gptunnel/gptunneltest"
)

func num(n int) *int { return &n }

// TestCleanTranscriptKeepsSourceIndex: per-remark labels address GPTunneL's array, so the
// remarks kept after dropping empty ones remember where they were.
func TestCleanTranscriptKeepsSourceIndex(t *testing.T) {
	segs := cleanTranscript([]gptunnel.Segment{
		{Speaker: num(0), Text: "a"}, {Speaker: num(1), Text: "  "}, {Speaker: num(1), Text: "b"}, {Text: ""}, {Text: "c"},
	})
	if len(segs) != 3 || segs[0].src != 0 || segs[1].src != 2 || segs[2].src != 4 {
		t.Fatalf("src: %+v", segs)
	}
	if b, _ := json.Marshal(segs[1]); strings.Contains(string(b), "src") {
		t.Fatalf("src is stored: %s", b)
	}
}

func TestSpeakerLabels(t *testing.T) {
	anna, boris, guest, gone := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	people := map[uuid.UUID]string{
		anna: "Анна Петрова", boris: "  Борис\n\tИванов ", guest: "Анна Петрова", // a guest with the same name
	}
	const phone = "+79161234567"
	// GPTunneL's transcript: index 1 and 4 were empty and dropped by cleanTranscript.
	src := []gptunnel.Segment{
		{Speaker: num(0), Text: "раз"}, // 0: anna (number 0)
		{Speaker: num(0), Text: " "},
		{Speaker: num(1), Text: "два"},  // 2: boris (number 1)
		{Speaker: num(2), Text: "три"},  // 3: number 2 merged: guest
		{Speaker: num(2), Text: ""},     //
		{Speaker: num(2), Text: "четы"}, // 5: number 2 merged: boris
		{Speaker: nil, Text: "угу"},     // 6: no number: anna
		{Speaker: num(3), Text: "алло"}, // 7: the caller (number 3)
		{Speaker: num(4), Text: "кто"},  // 8: number 4: someone who left the workspace (no name)
		{Speaker: nil, Text: "м-м"},     // 9: nobody
	}
	segs := cleanTranscript(src)
	out := matchOutput{
		Speakers: map[int]speakerMatch{0: {User: anna}, 1: {User: boris}, 3: {Name: phone}, 4: {User: gone}},
		Segments: []speakerMatch{{User: anna}, {User: boris}, {User: guest}, {User: boris}, {User: anna}, {}, {User: gone}, {}},
	}

	t.Run("caller without a contact", func(t *testing.T) {
		req := speakerLabels(segs, out, people, nil)
		want := gptunnel.SpeakersRequest{
			Labels:   []string{"Анна Петрова", "Борис Иванов", "Анна Петрова (2)", phoneLabel},
			Speakers: [][2]int{{0, 0}, {1, 1}, {3, 3}},
			Remarks:  [][2]int{{3, 2}, {5, 1}, {6, 0}},
		}
		got, _ := json.Marshal(req)
		exp, _ := json.Marshal(want)
		if string(got) != string(exp) {
			t.Fatalf("labels:\n got %s\nwant %s", got, exp)
		}
		if strings.Contains(string(got), phone) || strings.Contains(string(got), "79161234567") {
			t.Fatalf("a raw phone number in the body: %s", got)
		}
	})
	t.Run("caller with a contact", func(t *testing.T) {
		req := speakerLabels(segs, out, people, map[string]string{phone: "ООО Ромашка\nПётр"})
		if req.Labels[3] != "ООО Ромашка Пётр" {
			t.Fatalf("contact label: %q", req.Labels)
		}
	})
	t.Run("nobody identified", func(t *testing.T) {
		req := speakerLabels(segs, matchOutput{Speakers: map[int]speakerMatch{}, Segments: make([]speakerMatch, len(segs))}, people, nil)
		got, _ := json.Marshal(req)
		if string(got) != `{"labels":[],"speakers":[],"remarks":[]}` {
			t.Fatalf("empty: %s", got)
		}
	})
	t.Run("one person under several numbers: one label", func(t *testing.T) {
		segs := cleanTranscript([]gptunnel.Segment{{Speaker: num(0), Text: "a"}, {Speaker: num(5), Text: "b"}})
		req := speakerLabels(segs, matchOutput{Speakers: map[int]speakerMatch{0: {User: anna}, 5: {User: anna}}, Segments: []speakerMatch{{User: anna}, {User: anna}}}, people, nil)
		if len(req.Labels) != 1 || len(req.Speakers) != 2 || req.Speakers[1] != [2]int{5, 0} || len(req.Remarks) != 0 {
			t.Fatalf("%+v", req)
		}
	})
}

func TestCleanLabel(t *testing.T) {
	long := strings.Repeat("я", 70)
	for in, want := range map[string]string{
		"  Анна \x00 Петрова\r\n": "Анна Петрова",
		long:                      strings.Repeat("я", 64),
		"\t\n":                    "",
		"\uFEFFАнна\u00A0Петрова": "Анна Петрова",
		"\uFEFF\u200B\u2028":      "",
		"Ан\u200Bна \u202Eх":      "Анна х",
		"👩\u200D💻":                "👩\u200D💻",
	} {
		if got := cleanLabel(in); got != want {
			t.Errorf("cleanLabel(%q) = %q, want %q", in, got, want)
		}
	}
	// A suffix keeps the label within 64 runes.
	segs := cleanTranscript([]gptunnel.Segment{{Speaker: num(0), Text: "a"}, {Speaker: num(1), Text: "b"}})
	a, b := uuid.New(), uuid.New()
	req := speakerLabels(segs, matchOutput{Speakers: map[int]speakerMatch{0: {User: a}, 1: {User: b}}, Segments: []speakerMatch{{User: a}, {User: b}}},
		map[uuid.UUID]string{a: long, b: long}, nil)
	if len(req.Labels) != 2 || len([]rune(req.Labels[1])) != 64 || !strings.HasSuffix(req.Labels[1], " (2)") {
		t.Fatalf("suffixed: %q", req.Labels)
	}
}

// TestSpeakersHoldInvariant (ADR-0170 §2): GPTunneL's default hold (30 min) outlasts our row
// lease (a crashed worker gives the row back only then) plus the poll interval while processing.
func TestSpeakersHoldInvariant(t *testing.T) {
	s := New(Config{}, nil, nil, nil, nil, nil)
	if hold := 30 * time.Minute; s.Lease+pollMax+s.SpeakersAfterStop >= hold-5*time.Minute {
		t.Fatalf("lease %v + poll %v + wait %v leave no margin in a %v hold", s.Lease, pollMax, s.SpeakersAfterStop, hold)
	}
}

// TestSpeakerLabelsUnlabelledRemark: a number labelled as the caller (the client-less rule took a
// merged number) with a remark of someone without a label: no number→label pair (GPTunneL would
// put the caller's label on that remark); the caller's and Anna's remarks go one by one.
func TestSpeakerLabelsUnlabelledRemark(t *testing.T) {
	anna, gone := uuid.New(), uuid.New()
	segs := cleanTranscript([]gptunnel.Segment{
		{Speaker: num(3), Text: "кто"},  // gone: a name that cleans to nothing
		{Speaker: num(3), Text: "алло"}, // the caller
		{Speaker: num(3), Text: "да"},   // anna
		{Speaker: num(0), Text: "раз"},  // anna by her number
	})
	out := matchOutput{Speakers: map[int]speakerMatch{3: {Name: "+79160000000"}, 0: {User: anna}},
		Segments: []speakerMatch{{User: gone}, {}, {User: anna}, {User: anna}}}
	got, _ := json.Marshal(speakerLabels(segs, out, map[uuid.UUID]string{anna: "Анна", gone: "\uFEFF"}, nil))
	want := `{"labels":["Абонент по телефону","Анна"],"speakers":[[0,1]],"remarks":[[1,0],[2,1]]}`
	if string(got) != want {
		t.Fatalf("\n got %s\nwant %s", got, want)
	}
}

// TestSendSpeakersDatabaseError: the on-air reports cannot be read — the match is unknown, not
// empty: no POST this poll (an empty one would number the summary for good).
func TestSendSpeakersDatabaseError(t *testing.T) {
	ctx := context.Background()
	fake := gptunneltest.New()
	t.Cleanup(fake.Close)
	fake.HoldSummary, fake.Statuses = true, []string{"summarizing"}
	fake.Transcript = []gptunneltest.Segment{{Speaker: num(0), Start: 0, End: 1, Text: "a"}}
	fake.AddCode("ABCD-EFGH")
	c := gptunnel.New(fake.URL)
	sess, err := c.Pair(ctx, gptunnel.PairRequest{Code: "ABCD-EFGH", Name: "t", Platform: "linux"})
	if err != nil {
		t.Fatal(err)
	}
	data := "0123456789"
	st, err := c.Upload(ctx, sess.Token, strings.NewReader(data), gptunnel.CreateRequest{ClientID: "c", Kind: "video", Mime: "video/mp4",
		SizeBytes: int64(len(data)), DurationSec: 1, StartedAt: time.Now().UTC().Format(time.RFC3339), DeferSummary: true}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if r, err := c.Recording(ctx, sess.Token, st.ID); err != nil || !r.SpeakersWanted {
		t.Fatalf("held: %+v %v", r, err)
	}
	pool, err := pgxpool.New(ctx, "postgres://x:x@127.0.0.1:1/x?connect_timeout=1")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	s := New(Config{}, &db.DB{Pool: pool, Q: sqlc.New(pool)}, nil, nil, c, nil)
	stopped := time.Now().Add(-5 * time.Minute)
	rec := sqlc.RoomRecording{ID: uuid.New(), GptunnelID: st.ID, StartedAt: stopped.Add(-time.Minute), StoppedAt: &stopped}
	if wait, failed := s.sendSpeakers(ctx, rec, sess.Token, nil); wait || failed {
		t.Fatalf("wait %v failed %v", wait, failed)
	}
	if r, _ := fake.ByClientID("c"); r.SpeakerPosts != 0 {
		t.Fatalf("posted on a database error: %d", r.SpeakerPosts)
	}
	s.SetSpeakerNames(false) // switched off: an empty POST, no database needed
	if _, failed := s.sendSpeakers(ctx, rec, sess.Token, nil); failed {
		t.Fatal("failed")
	}
	if r, _ := fake.ByClientID("c"); r.SpeakerPosts != 1 || r.Speakers == nil || len(r.Speakers.Labels) != 0 {
		t.Fatalf("off: %+v", r)
	}
}

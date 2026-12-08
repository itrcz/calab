package conversations

import (
	"math/rand/v2"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

var chunkT0 = time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)

// phrase i starts at second at and lasts 5 s.
func cp(at int, text string) cutPhrase {
	s := chunkT0.Add(time.Duration(at) * time.Second)
	return cutPhrase{id: uuid.New(), start: s, end: s.Add(5 * time.Second), text: text}
}

// span: user in the voice from second from to second to (to < 0: still there).
func pspan(u uuid.UUID, from, to int) presenceSpan {
	x := presenceSpan{user: u, joined: chunkT0.Add(time.Duration(from) * time.Second)}
	if to >= 0 {
		l := chunkT0.Add(time.Duration(to) * time.Second)
		x.left = &l
	}
	return x
}

func ranges(cs []cutChunk) [][2]int {
	out := make([][2]int, len(cs))
	for i, c := range cs {
		out[i] = [2]int{c.first, c.last}
	}
	return out
}

func eqRanges(a, b [][2]int) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// The cut (ADR-0186 §1): a chunk per set of listeners, a pause of 2 min, the size with an overlap
// of one remark; phrases without text count for the listeners but are in no chunk's text.
func TestCut(t *testing.T) {
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	// c comes in for phrases 2–3 (seconds 20–35) and leaves before phrase 4.
	ps := []cutPhrase{cp(0, "раз"), cp(10, "два"), cp(20, "три"), cp(30, "четыре"), cp(40, "пять"), cp(50, "шесть")}
	pr := []presenceSpan{pspan(a, 0, -1), pspan(b, 0, -1), pspan(c, 18, 38)}
	if got := ranges(cut(ps, pr)); !eqRanges(got, [][2]int{{0, 1}, {2, 3}, {4, 5}}) {
		t.Fatalf("listeners: %v", got)
	}
	// Entering in the middle of a phrase is hearing it (overlap, not containment).
	pr = []presenceSpan{pspan(a, 0, -1), pspan(c, 12, -1)}
	if got := ranges(cut(ps, pr)); !eqRanges(got, [][2]int{{0, 0}, {1, 5}}) {
		t.Fatalf("overlap: %v", got)
	}
	// Left and came back: the gap is a boundary on both sides.
	pr = []presenceSpan{pspan(a, 0, -1), pspan(b, 0, 22), pspan(b, 46, -1)}
	if got := ranges(cut(ps, pr)); !eqRanges(got, [][2]int{{0, 2}, {3, 4}, {5, 5}}) {
		t.Fatalf("came back: %v", got)
	}
	// A pause of 2 min.
	ps2 := []cutPhrase{cp(0, "раз"), cp(10, "два"), cp(200, "три")}
	if got := ranges(cut(ps2, []presenceSpan{pspan(a, 0, -1)})); !eqRanges(got, [][2]int{{0, 1}, {2, 2}}) {
		t.Fatalf("pause: %v", got)
	}
	// A phrase without text with other listeners splits too and is in no chunk.
	ps3 := []cutPhrase{cp(0, "раз"), cp(10, ""), cp(20, "три")}
	pr3 := []presenceSpan{pspan(a, 0, -1), pspan(b, 9, 16)}
	cs := cut(ps3, pr3)
	if got := ranges(cs); !eqRanges(got, [][2]int{{0, 0}, {2, 2}}) || cs[0].text != "раз" || cs[0].remarks != 1 {
		t.Fatalf("no text: %v %+v", got, cs)
	}
	// The size: 400 characters a remark — 4 remarks reach the target; the next chunk starts with
	// the last remark of the previous (the overlap).
	long := strings.Repeat("я", 400)
	var ps4 []cutPhrase
	for i := range 10 {
		ps4 = append(ps4, cp(i*10, long))
	}
	cs = cut(ps4, []presenceSpan{pspan(a, 0, -1)})
	if got := ranges(cs); !eqRanges(got, [][2]int{{0, 3}, {3, 6}, {6, 9}}) || cs[0].chars != 1600 || cs[0].remarks != 4 {
		t.Fatalf("size: %v %+v", got, cs[0])
	}
	// A remark longer than the maximum is a chunk of its own, with no overlap around it.
	ps5 := []cutPhrase{cp(0, long), cp(10, strings.Repeat("ы", 2300)), cp(20, long)}
	if got := ranges(cut(ps5, []presenceSpan{pspan(a, 0, -1)})); !eqRanges(got, [][2]int{{0, 0}, {1, 1}, {2, 2}}) {
		t.Fatalf("long remark: %v", got)
	}
	// The same texts give the same hash (a re-cut keeps the row), another text another.
	h1, h2 := cut(ps, nil)[0].hash, cut(ps, nil)[0].hash
	ps[0].text = "иначе"
	if string(h1) != string(h2) || string(cut(ps, nil)[0].hash) == string(h1) {
		t.Fatal("hash")
	}
	if len(cut(nil, nil)) != 0 || len(cut([]cutPhrase{cp(0, "")}, nil)) != 0 {
		t.Fatal("nothing to cut")
	}
}

// The invariant on random conversations: every phrase of a chunk's range has the same listeners,
// no chunk is over the maximum unless it is one remark, every phrase with text is in a chunk.
func TestCutInvariant(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2)) //nolint:gosec // a reproducible test sequence
	users := []uuid.UUID{uuid.New(), uuid.New(), uuid.New(), uuid.New()}
	for range 300 {
		var ps []cutPhrase
		at := 0
		for range r.IntN(60) {
			at += r.IntN(40)
			if r.IntN(30) == 0 {
				at += 150
			}
			text := ""
			if r.IntN(5) > 0 {
				text = strings.Repeat("с", 1+r.IntN(700))
			}
			ps = append(ps, cp(at, text))
		}
		var pr []presenceSpan
		for _, u := range users {
			from := 0
			for range r.IntN(4) {
				from += r.IntN(400)
				to := from + r.IntN(600)
				pr = append(pr, pspan(u, from, to))
				from = to + 1
			}
		}
		covered := map[int]bool{}
		for _, c := range cut(ps, pr) {
			key := listeners(ps[c.first], pr)
			for i := c.first; i <= c.last; i++ {
				if listeners(ps[i], pr) != key {
					t.Fatalf("chunk %d..%d mixes listeners at %d", c.first, c.last, i)
				}
				covered[i] = true
			}
			if c.chars > chunkMax && c.remarks > 1 {
				t.Fatalf("chunk %d..%d: %d characters", c.first, c.last, c.chars)
			}
			if ps[c.first].text == "" || ps[c.last].text == "" {
				t.Fatalf("chunk %d..%d starts or ends without text", c.first, c.last)
			}
		}
		for i, p := range ps {
			if p.text != "" && !covered[i] {
				t.Fatalf("phrase %d with text is in no chunk", i)
			}
		}
	}
}

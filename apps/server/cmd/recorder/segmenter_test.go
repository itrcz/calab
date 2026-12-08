package main

import (
	"fmt"
	"io"
	"testing"
	"time"
	"unsafe"
)

// A synthetic author: 20 ms Opus packets (TOC 0x78: hybrid fullband 20 ms), speech = 80 bytes,
// silence = a 3-byte frame every 20 ms (a disabled track) or a 1-byte DTX frame every 400 ms.
type author struct {
	t   *testing.T
	s   *segmenter
	ts  uint32
	at  time.Time
	out []phrase
	gb  int // gate bytes
}

func newAuthor(t *testing.T) *author {
	return &author{t: t, s: newSegmenter(defaultSegConfig()), ts: 12345, at: time.Unix(1_700_000_000, 0), gb: 12}
}

func (a *author) push(size int, step uint32) {
	data := make([]byte, size)
	data[0] = 0x78
	p := packet{TS: a.ts, At: a.at, Data: data}
	p.Speech = gateSpeech(size, a.gb, false, false, false)
	a.out = append(a.out, a.s.Push(p)...)
	a.ts += step
	a.at = a.at.Add(durationOf(int(step)))
}

func (a *author) speak(d time.Duration) {
	for range d / (20 * time.Millisecond) {
		a.push(80, frameSamples)
	}
}

func (a *author) quiet(d time.Duration) { // continuous tiny frames (no DTX)
	for range d / (20 * time.Millisecond) {
		a.push(3, frameSamples)
	}
}

func (a *author) dtx(d time.Duration) { // a DTX frame every 400 ms
	for range d / (400 * time.Millisecond) {
		a.push(1, 20*frameSamples)
	}
}

// refresh: a disabled (muted) track as it comes in production — a 3-byte frame every 20 ms and
// a 32-byte DTX refresh frame every 20160 samples (420 ms); the refresh frame is above the
// 12-byte gate.
func (a *author) refresh(d time.Duration) {
	for range d / (20 * time.Millisecond) {
		size := 3
		if a.ts%(21*frameSamples) == 0 {
			size = 32
		}
		a.push(size, frameSamples)
	}
}

func ms(samples int) int64 { return durationOf(samples).Milliseconds() }

func TestGateSpeech(t *testing.T) {
	cases := []struct {
		size            int
		need, as, muted bool
		want            bool
		description     string
	}{
		{80, false, false, false, true, "a speech-sized packet"},
		{12, false, false, false, false, "at the gate: not speech"},
		{13, false, false, false, true, "just above the gate"},
		{1, false, true, false, false, "DTX even while LiveKit hears something"},
		{80, true, false, false, false, "no DTX track: size alone is not enough"},
		{80, true, true, false, true, "no DTX track with ActiveSpeakers"},
		{80, false, false, true, false, "a muted publication"},
		{80, true, true, true, false, "a muted publication LiveKit hears"},
	}
	for _, c := range cases {
		if got := gateSpeech(c.size, 12, c.need, c.as, c.muted); got != c.want {
			t.Errorf("%s: gateSpeech(%d, need=%v, as=%v, muted=%v) = %v", c.description, c.size, c.need, c.as, c.muted, got)
		}
	}
}

// A muted track's DTX refresh frames (ADR-0181 §3.4, note of 2026-12-09): 30 s of them make no
// phrase. Before the run rule every refresh frame was «speech», the 1 s gap never came and the
// author got an endless chain of 20 s phrases of digital silence.
func TestDTXRefreshIsNotSpeech(t *testing.T) {
	a := newAuthor(t)
	a.ts = 0 // the refresh frames on a 20160-sample grid
	a.refresh(30 * time.Second)
	a.out = append(a.out, a.s.Tick(a.at.Add(5*time.Second))...)
	a.out = append(a.out, a.s.Flush()...)
	if len(a.out) != 0 {
		t.Fatalf("%d phrases of DTX refresh frames", len(a.out))
	}

	// The same stream with the run rule off (RECORDER_SPEECH_RUN=1): the bug reproduces.
	old := newAuthor(t)
	old.ts = 0
	c := defaultSegConfig()
	c.MinRun = 1
	old.s = newSegmenter(c)
	old.refresh(30 * time.Second)
	kept := 0
	for _, p := range old.out {
		if !p.Short {
			kept++
		}
	}
	if kept == 0 {
		t.Fatal("without the run rule the refresh frames should make phrases (the reproduction is off)")
	}
}

// Speech between the refresh frames is still speech: the phrase starts with the preroll before
// the first speech packet (the run's first packets are kept), its speech is only the speech,
// and a refresh frame after it does not hold the phrase open.
func TestSpeechAmongRefreshFrames(t *testing.T) {
	a := newAuthor(t)
	a.ts = 0
	a.refresh(5 * time.Second)
	speechAt := a.at
	a.speak(time.Second)
	a.refresh(5 * time.Second)
	if len(a.out) != 1 {
		t.Fatalf("phrases = %d, want 1", len(a.out))
	}
	p := a.out[0]
	if p.Reason != closeGap || p.Short {
		t.Fatalf("reason %q short %v", p.Reason, p.Short)
	}
	if got := ms(p.SpeechSamples); got != 1000 {
		t.Errorf("speech = %d ms, want 1000 (refresh frames are not speech)", got)
	}
	if d := speechAt.Sub(p.StartedAt); d < 400*time.Millisecond || d > 420*time.Millisecond {
		t.Errorf("started %v before the first speech packet, want ≈ 400 ms", d)
	}
	if got := ms(p.Samples); got < 1700 || got > 1740 { // 400 preroll + 1000 + 300 tail
		t.Errorf("duration = %d ms, want ≈ 1700", got)
	}
}

// A phrase carries no long silence: refresh frames between two remarks 2 s apart do not join
// them, and each phrase is its speech plus the preroll (400 ms) and the tail (300 ms) only.
func TestRefreshFramesDoNotJoinRemarks(t *testing.T) {
	a := newAuthor(t)
	a.ts = 0
	a.refresh(time.Second)
	a.speak(time.Second)
	a.refresh(2 * time.Second)
	a.speak(time.Second)
	a.refresh(3 * time.Second)
	if len(a.out) != 2 {
		t.Fatalf("phrases = %d, want 2", len(a.out))
	}
	for i, p := range a.out {
		if got := ms(p.Samples); ms(p.SpeechSamples) != 1000 || got < 1700 || got > 1740 {
			t.Errorf("phrase %d: %d ms with %d ms of speech, want ≈ 1700 with 1000", i, got, ms(p.SpeechSamples))
		}
	}
}

// The run rule: two packets above the gate are a burst, three are speech; a burst inside a
// phrase is its silence (it does not hold the gap off).
func TestSpeechRun(t *testing.T) {
	a := newAuthor(t)
	for range 20 { // bursts of two between silence: never a phrase, however many
		a.quiet(100 * time.Millisecond)
		a.push(80, frameSamples)
		a.push(80, frameSamples)
	}
	a.quiet(2 * time.Second)
	if len(a.out) != 0 || a.s.Open() {
		t.Fatalf("bursts of two made %d phrases (open %v)", len(a.out), a.s.Open())
	}
	a.push(80, frameSamples)
	a.push(80, frameSamples)
	if a.s.Open() {
		t.Fatal("a phrase opened before the run was long enough")
	}
	a.push(80, frameSamples)
	if !a.s.Open() {
		t.Fatal("a run of three did not open a phrase")
	}
	a.speak(time.Second)
	// 800 ms later a burst: not speech, the phrase still closes 1 s after the speech.
	a.quiet(800 * time.Millisecond)
	a.push(80, frameSamples)
	a.quiet(2 * time.Second)
	if len(a.out) != 1 {
		t.Fatalf("phrases = %d, want 1", len(a.out))
	}
	if got := ms(a.out[0].SpeechSamples); got != 1060 {
		t.Errorf("speech = %d ms, want 1060 (the run and the second of speech)", got)
	}
	if got := ms(a.out[0].Samples); got < 1760 || got > 1780 { // 400 preroll + 1060 + 300 tail
		t.Errorf("duration = %d ms, want ≈ 1760", got)
	}
}

func TestPhraseClosesOnGapWithTail(t *testing.T) {
	a := newAuthor(t)
	start := a.at
	a.speak(time.Second)
	a.dtx(3 * time.Second)
	if len(a.out) != 1 {
		t.Fatalf("phrases = %d, want 1", len(a.out))
	}
	p := a.out[0]
	if p.Reason != closeGap || p.Short {
		t.Fatalf("reason %q short %v", p.Reason, p.Short)
	}
	if got := ms(p.SpeechSamples); got != 1000 {
		t.Errorf("speech = %d ms, want 1000", got)
	}
	// 1 s of speech + the 300 ms tail, rounded up to the next frame
	if got := ms(p.Samples); got < 1300 || got > 1320 {
		t.Errorf("duration = %d ms, want ≈ 1300", got)
	}
	if !p.StartedAt.Equal(start) {
		t.Errorf("started at %v, want %v", p.StartedAt, start)
	}
	if p.Packets+fill(p) != len(p.Frames) {
		t.Errorf("packets %d + filled %d != frames %d", p.Packets, fill(p), len(p.Frames))
	}
}

func fill(p phrase) int {
	n := 0
	for _, f := range p.Frames {
		if len(f) == 3 && f[0] == 0xF8 {
			n++
		}
	}
	return n
}

func TestPrerollKeepsTheAttack(t *testing.T) {
	a := newAuthor(t)
	a.quiet(time.Second)
	speechAt := a.at
	a.speak(time.Second)
	a.quiet(2 * time.Second)
	if len(a.out) != 1 {
		t.Fatalf("phrases = %d, want 1", len(a.out))
	}
	p := a.out[0]
	if got := ms(p.Samples); got < 1700 || got > 1740 { // 400 preroll + 1000 + 300 tail
		t.Errorf("duration = %d ms, want ≈ 1700", got)
	}
	if d := speechAt.Sub(p.StartedAt); d < 400*time.Millisecond || d > 420*time.Millisecond {
		t.Errorf("started %v before the first speech packet, want ≈ 400 ms", d)
	}
}

func TestShortPhraseIsDropped(t *testing.T) {
	a := newAuthor(t)
	a.speak(200 * time.Millisecond)
	a.dtx(2 * time.Second)
	if len(a.out) != 1 || !a.out[0].Short {
		t.Fatalf("got %+v, want one short phrase", a.out)
	}
	a = newAuthor(t)
	a.speak(400 * time.Millisecond)
	a.dtx(2 * time.Second)
	if len(a.out) != 1 || a.out[0].Short {
		t.Fatalf("400 ms of speech must be kept")
	}
}

func TestHardMaxCutsContinuousSpeech(t *testing.T) {
	a := newAuthor(t)
	a.speak(30 * time.Second)
	if len(a.out) != 1 || a.out[0].Reason != closeMax {
		t.Fatalf("got %d phrases, want one cut at max", len(a.out))
	}
	if got := ms(a.out[0].Samples); got != 25000 {
		t.Errorf("first phrase = %d ms, want 25000", got)
	}
	rest := a.s.Flush()
	if len(rest) != 1 || ms(rest[0].Samples) != 5000 || rest[0].Reason != closeEnd {
		t.Fatalf("rest = %+v, want 5 s closed by end", rest)
	}
	if !rest[0].StartedAt.Equal(a.out[0].StartedAt.Add(25 * time.Second)) {
		t.Errorf("the second part must follow the first without a hole")
	}
}

func TestSoftMaxCutsOnPause(t *testing.T) {
	a := newAuthor(t)
	a.speak(15 * time.Second)
	a.quiet(200 * time.Millisecond) // a short pause before SoftMax: no cut
	a.speak(6 * time.Second)        // 21.2 s
	a.quiet(500 * time.Millisecond) // pause ≥ 300 ms after 20 s: cut
	a.speak(2 * time.Second)
	if len(a.out) != 1 || a.out[0].Reason != closePause {
		t.Fatalf("got %d phrases (%v), want one cut on the pause", len(a.out), reasons(a.out))
	}
	if got := ms(a.out[0].Samples); got < 21400 || got > 21600 {
		t.Errorf("first phrase = %d ms, want ≈ 21.5 s (speech + tail)", got)
	}
	rest := a.s.Flush()
	if len(rest) != 1 || ms(rest[0].SpeechSamples) != 2000 {
		t.Fatalf("rest = %v", reasons(rest))
	}
}

func reasons(ps []phrase) []string {
	var out []string
	for _, p := range ps {
		out = append(out, p.Reason)
	}
	return out
}

func TestTickClosesASilentTrack(t *testing.T) {
	a := newAuthor(t)
	a.speak(time.Second)
	last := a.at
	if got := a.s.Tick(last.Add(500 * time.Millisecond)); len(got) != 0 {
		t.Fatalf("closed too early")
	}
	got := a.s.Tick(last.Add(time.Second))
	if len(got) != 1 || got[0].Reason != closeGap || ms(got[0].SpeechSamples) != 1000 {
		t.Fatalf("got %+v, want the phrase closed by the wall clock", reasons(got))
	}
	if a.s.Open() {
		t.Fatal("still open")
	}
}

func TestGapFillAndLatePackets(t *testing.T) {
	a := newAuthor(t)
	a.speak(500 * time.Millisecond)
	a.ts += 3 * frameSamples // three lost packets
	a.speak(500 * time.Millisecond)
	late := packet{TS: a.ts - 2*frameSamples, At: a.at, Data: []byte{0x78, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13}, Speech: true}
	if out := a.s.Push(late); len(out) != 0 || a.s.Late != 1 {
		t.Fatalf("a packet behind the stream must be dropped (late=%d)", a.s.Late)
	}
	p := a.s.Flush()[0]
	if fill(p) != 3 {
		t.Errorf("filled %d frames, want 3", fill(p))
	}
	if got := ms(p.Samples); got != 1060 {
		t.Errorf("duration = %d ms, want 1060 (granules follow RTP time)", got)
	}
	if a.s.Push(packet{TS: a.ts, Data: []byte{}}) != nil || a.s.Malformed != 1 {
		t.Error("an empty payload is not Opus")
	}
}

func TestLongHoleClosesThePhrase(t *testing.T) {
	a := newAuthor(t)
	a.speak(time.Second)
	a.ts += 5 * opusRate // the author sent nothing for 5 s (e.g. muted)
	a.at = a.at.Add(5 * time.Second)
	a.speak(time.Second)
	if len(a.out) != 1 || ms(a.out[0].Samples) > 1320 {
		t.Fatalf("the hole must close the first phrase without filling 5 s: %v", reasons(a.out))
	}
	if rest := a.s.Flush(); len(rest) != 1 || ms(rest[0].SpeechSamples) != 1000 {
		t.Fatalf("second phrase: %v", reasons(rest))
	}
}

func TestOpusSamples(t *testing.T) {
	cases := []struct {
		p    []byte
		want int
	}{
		{[]byte{0x78}, 960},             // hybrid FB 20 ms, one frame
		{[]byte{0xF8, 0xFF, 0xFE}, 960}, // CELT FB 20 ms
		{[]byte{0x08}, 960},             // SILK NB 20 ms
		{[]byte{0x18}, 2880},            // SILK NB 60 ms
		{[]byte{0x79, 0, 0}, 1920},      // two frames
		{[]byte{0x7B, 0x03}, 2880},      // code 3, three frames
		{[]byte{0x1B, 0x03}, 0},         // 3 × 60 ms > 120 ms: invalid
		{[]byte{0x7B}, 0},               // code 3 without a count byte
		{nil, 0},
	}
	for _, c := range cases {
		if got := opusSamples(c.p); got != c.want {
			t.Errorf("opusSamples(% x) = %d, want %d", c.p, got, c.want)
		}
	}
}

// BenchmarkSegmenterPush: the recorder's per-packet work besides SRTP (ADR-0181 §9 budgets
// 10–30 µs per packet in total). Speech with pauses, phrases written to memory.
func BenchmarkSegmenterPush(b *testing.B) {
	s := newSegmenter(defaultSegConfig())
	speech := make([]byte, 80)
	speech[0] = 0x78
	at, ts := time.Unix(0, 0), uint32(0)
	b.ReportAllocs()
	for i := range b.N {
		p := packet{TS: ts, At: at, Data: speech, Speech: i%250 < 200} // 4 s speech, 1 s pause
		if !p.Speech {
			p.Data = speech[:3]
		}
		for _, ph := range s.Push(p) {
			if _, err := writeOggOpus(io.Discard, 1, 1, ph.Frames); err != nil {
				b.Fatal(err)
			}
		}
		ts += frameSamples
		at = at.Add(20 * time.Millisecond)
	}
}

// The times-only mode (a room without audio) cuts the very same phrases — start, length, speech —
// without keeping a byte of Opus; leaving it, a phrase that began without data stays Bare.
func TestSegmenterTimesOnly(t *testing.T) {
	run := func(timesOnly bool) []phrase {
		a := newAuthor(t)
		a.s.SetTimesOnly(timesOnly)
		a.quiet(time.Second)
		a.speak(1500 * time.Millisecond)
		a.quiet(2 * time.Second)
		a.speak(30 * time.Second) // cut at the hard max
		a.dtx(2 * time.Second)
		a.ts += 5 * frameSamples // a lost stretch: filled with silence
		a.speak(time.Second)
		a.out = append(a.out, a.s.Flush()...)
		return a.out
	}
	audio, times := run(false), run(true)
	if len(audio) != len(times) || len(audio) < 3 {
		t.Fatalf("phrases: %d with audio, %d times only", len(audio), len(times))
	}
	for i := range audio {
		x, y := audio[i], times[i]
		if !x.StartedAt.Equal(y.StartedAt) || x.Samples != y.Samples || x.SpeechSamples != y.SpeechSamples ||
			x.Packets != y.Packets || x.Reason != y.Reason || x.Short != y.Short {
			t.Fatalf("phrase %d differs: %+v / %+v", i, x, y)
		}
		if x.Bare || len(x.Frames) == 0 || !y.Bare || y.Frames != nil {
			t.Fatalf("phrase %d: audio bare=%v frames=%d, times bare=%v frames=%d", i, x.Bare, len(x.Frames), y.Bare, len(y.Frames))
		}
	}
	// Leaving the mode mid-phrase: that phrase has no audio to send; the next one has.
	a := newAuthor(t)
	a.s.SetTimesOnly(true)
	a.quiet(time.Second)
	a.speak(time.Second)
	a.s.SetTimesOnly(false)
	a.speak(time.Second)
	a.quiet(2 * time.Second)
	a.speak(time.Second)
	a.out = append(a.out, a.s.Flush()...)
	if len(a.out) != 2 || !a.out[0].Bare || a.out[0].Frames != nil || a.out[1].Bare || len(a.out[1].Frames) == 0 {
		t.Fatalf("switch: %+v", a.out)
	}
	for _, f := range a.out[1].Frames {
		if len(f) == 0 {
			t.Fatal("an empty frame in a phrase with audio")
		}
	}
}

// BenchmarkSegmenterMode: the segmenter of a track with audio (mode A) and times only (a meeting,
// no_audio). Speech with pauses, 80-byte packets (32 kbit/s) and 1275-byte ones (510 kbit/s, the
// musician mode); the closed phrases are dropped (what the writer does is not measured here).
func BenchmarkSegmenterMode(b *testing.B) {
	for _, size := range []int{80, 1275} {
		for _, timesOnly := range []bool{false, true} {
			name := fmt.Sprintf("audio/%dB", size)
			if timesOnly {
				name = fmt.Sprintf("times/%dB", size)
			}
			b.Run(name, func(b *testing.B) {
				s := newSegmenter(defaultSegConfig())
				s.SetTimesOnly(timesOnly)
				speech := make([]byte, size)
				speech[0] = 0x78
				at, ts := time.Unix(0, 0), uint32(0)
				b.ReportAllocs()
				for i := range b.N {
					p := packet{TS: ts, At: at, Data: speech, Speech: i%250 < 200} // 4 s speech, 1 s pause
					if !p.Speech {
						p.Data = speech[:3]
					}
					_ = s.Push(p)
					ts += frameSamples
					at = at.Add(20 * time.Millisecond)
				}
			})
		}
	}
}

// TestSegmenterTimesOnlyHeld: what an open 20 s phrase holds — with audio its Opus, times only
// the frames' lengths (counted from the segmenter's own buffers: a heap reading is noisy).
func TestSegmenterTimesOnlyHeld(t *testing.T) {
	held := func(timesOnly bool, size int) int {
		s := newSegmenter(defaultSegConfig())
		s.SetTimesOnly(timesOnly)
		speech := make([]byte, size)
		speech[0] = 0x78
		at, ts := time.Unix(0, 0), uint32(0)
		for range 1000 { // 20 s of speech: one open phrase
			s.Push(packet{TS: ts, At: at, Data: speech, Speech: true})
			ts += frameSamples
			at = at.Add(20 * time.Millisecond)
		}
		if !s.Open() {
			t.Fatal("the phrase closed")
		}
		n := cap(s.cur.frames) * int(unsafe.Sizeof(frame{}))
		for _, f := range s.cur.frames {
			n += cap(f.data)
		}
		return n
	}
	for _, size := range []int{80, 1275} {
		a, b := held(false, size), held(true, size)
		t.Logf("an open 20 s phrase, %d-byte packets: %d KB with audio, %d KB times only", size, a>>10, b>>10)
		if b >= a || b > 64<<10 {
			t.Fatalf("times only holds %d bytes, with audio %d", b, a)
		}
	}
}

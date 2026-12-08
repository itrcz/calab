package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/pion/rtp"
)

// rb feeds a reorder buffer and keeps the released sequence (by timestamp / 960).
type rbFeed struct {
	t   *testing.T
	b   reorder
	t0  time.Time
	got []int
	rs  []bool
}

func newRB(t *testing.T) *rbFeed { return &rbFeed{t: t, t0: time.Unix(1_700_000_000, 0)} }

func (f *rbFeed) take(rs []released) {
	for _, r := range rs {
		f.got = append(f.got, int(r.TS/frameSamples))
		f.rs = append(f.rs, r.Resync)
	}
}

// push sends seq n (timestamp n×960) arriving at ms after t0.
func (f *rbFeed) push(n int, ms int) {
	f.pushS(uint16(n), uint32(n*frameSamples), 1, ms) //nolint:gosec // test numbers
}

func (f *rbFeed) pushS(seq uint16, ts, ssrc uint32, ms int) {
	f.take(f.b.Push(rtpIn{Seq: seq, TS: ts, SSRC: ssrc, At: f.t0.Add(time.Duration(ms) * time.Millisecond), Payload: []byte{0x78, 1}}))
}

func (f *rbFeed) want(seq ...int) {
	f.t.Helper()
	if !slices.Equal(f.got, seq) {
		f.t.Fatalf("released %v, want %v", f.got, seq)
	}
}

func TestReorderInOrderPassesAtOnce(t *testing.T) {
	f := newRB(t)
	for i := range 5 {
		f.push(i, i*20)
		f.want(seqs(0, i)...)
	}
	if f.b.held != 0 || f.b.Late+f.b.Reordered+f.b.Lost != 0 {
		t.Fatalf("counts %+v", f.b)
	}
}

func seqs(from, to int) []int {
	var out []int
	for i := from; i <= to; i++ {
		out = append(out, i)
	}
	return out
}

func TestReorderPutsSwappedPacketsBack(t *testing.T) {
	f := newRB(t)
	f.push(0, 0)
	f.push(2, 40) // 1 is late: 2 waits
	f.want(0)
	f.push(1, 45)
	f.push(3, 60)
	f.want(0, 1, 2, 3)
	if f.b.Reordered != 1 || f.b.Lost != 0 || f.b.Late != 0 {
		t.Fatalf("reordered %d lost %d late %d", f.b.Reordered, f.b.Lost, f.b.Late)
	}
	f.push(1, 70) // a duplicate of a released packet
	f.push(3, 70)
	if f.b.Late != 2 {
		t.Fatalf("late %d", f.b.Late)
	}
}

func TestReorderGivesUpAfterTheWait(t *testing.T) {
	f := newRB(t)
	f.push(0, 0)
	f.push(2, 40)
	f.push(3, 60)
	f.want(0)
	f.push(4, 139) // 2 has waited 99 ms
	f.want(0)
	f.push(5, 140) // 100 ms: 1 is lost
	f.want(0, 2, 3, 4, 5)
	if f.b.Lost != 1 {
		t.Fatalf("lost %d", f.b.Lost)
	}
	f.push(1, 150) // too late now
	if f.b.Late != 1 || len(f.got) != 5 {
		t.Fatalf("late %d, released %v", f.b.Late, f.got)
	}
	// the tick releases a quiet track's held packets
	f.push(7, 160)
	f.want(0, 2, 3, 4, 5)
	f.take(f.b.Tick(f.t0.Add(259 * time.Millisecond)))
	f.want(0, 2, 3, 4, 5)
	f.take(f.b.Tick(f.t0.Add(260 * time.Millisecond)))
	f.want(0, 2, 3, 4, 5, 7)
	// a flush releases everything held, in order
	f.push(10, 300)
	f.push(9, 301)
	f.take(f.b.Flush())
	f.want(0, 2, 3, 4, 5, 7, 9, 10)
	if f.b.held != 0 {
		t.Fatal("held after flush")
	}
}

func TestReorderBounded(t *testing.T) {
	f := newRB(t)
	f.push(0, 0)
	for i := 2; i < 2+reorderSlots; i++ { // 1 missing; the window fills within the wait
		f.push(i, i)
	}
	// seq 17 is 16 ahead of 1: the window is full, 1 is given up without waiting
	f.want(0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17)
	if f.b.held != 0 || f.b.Lost != 1 {
		t.Fatalf("held %d lost %d", f.b.held, f.b.Lost)
	}
	f.push(40, 50) // a long loss: no wait
	f.want(0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 40)
	if f.b.Lost != 1+22 {
		t.Fatalf("lost %d", f.b.Lost)
	}
}

func TestReorderSequenceWrap(t *testing.T) {
	f := newRB(t)
	f.pushS(65534, 0, 1, 0)
	f.pushS(0, 2*960, 1, 40)
	f.pushS(65535, 960, 1, 45)
	f.pushS(1, 3*960, 1, 60)
	f.want(0, 1, 2, 3)
	if f.b.Late+f.b.Lost != 0 || f.b.Reordered != 1 {
		t.Fatalf("%+v", f.b)
	}
}

// A new SSRC or a restarted sequence resyncs (RFC 3550: a big jump is taken when the next
// packet confirms it; a single stray packet is dropped).
func TestReorderResync(t *testing.T) {
	f := newRB(t)
	f.push(100, 0)
	f.push(101, 20)
	f.pushS(40000, 50*960, 1, 40) // a stray far packet: dropped
	f.push(102, 60)
	f.want(100, 101, 102)
	if f.b.Late != 1 || f.b.Resyncs != 0 {
		t.Fatalf("stray: late %d resyncs %d", f.b.Late, f.b.Resyncs)
	}
	f.pushS(9000, 7*960, 1, 80) // the sender restarted its sequence
	f.pushS(9001, 8*960, 1, 100)
	f.want(100, 101, 102, 8)
	if f.b.Resyncs != 1 || !f.rs[3] {
		t.Fatalf("restart: resyncs %d %v", f.b.Resyncs, f.rs)
	}
	f.pushS(9002, 9*960, 1, 120)
	f.pushS(5, 2*960, 2, 140) // a new SSRC
	f.want(100, 101, 102, 8, 9, 2)
	if f.b.Resyncs != 2 || f.rs[4] || !f.rs[5] {
		t.Fatalf("ssrc: resyncs %d %v", f.b.Resyncs, f.rs)
	}
}

// A backward timestamp jump of a packet in sequence (the sender's clock restarted) resyncs the
// segmenter instead of dropping every packet as late; a small step back is still a duplicate.
func TestSegmenterResyncsOnBackwardJump(t *testing.T) {
	a := newAuthor(t)
	a.speak(500 * time.Millisecond)
	a.ts -= 10 * opusRate // 10 s back
	a.speak(500 * time.Millisecond)
	if a.s.Late != 0 || a.s.Resyncs != 1 {
		t.Fatalf("late %d resyncs %d", a.s.Late, a.s.Resyncs)
	}
	p := a.s.Flush()[0]
	if ms(p.SpeechSamples) != 1000 || fill(p) != 0 {
		t.Fatalf("speech %d ms, filled %d: the phrase goes on", ms(p.SpeechSamples), fill(p))
	}
	a.speak(100 * time.Millisecond)
	a.ts -= 2 * frameSamples // a duplicate under a new sequence number
	a.push(80, frameSamples)
	if a.s.Late != 1 || a.s.Resyncs != 1 {
		t.Fatalf("small step back: late %d resyncs %d", a.s.Late, a.s.Resyncs)
	}
	// the reorder buffer's resync mark: a jump either way, no fill
	a.ts += 30 * frameSamples
	a.s.Push(packet{TS: a.ts, At: a.at, Data: []byte{0x78, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13}, Speech: true, Resync: true})
	if a.s.Resyncs != 2 {
		t.Fatalf("resync mark: %d", a.s.Resyncs)
	}
	if p := a.s.Flush()[0]; fill(p) != 0 {
		t.Fatalf("filled %d after a resync", fill(p))
	}
}

// A gap not a multiple of 20 ms is filled exactly (20 ms, then 10/5/2.5 ms silence frames).
func TestGapFillExact(t *testing.T) {
	for _, gap := range []int{120, 240, 480, 960 + 120, 3*960 + 480 + 240 + 120, 960 + 50} {
		a := newAuthor(t)
		a.speak(500 * time.Millisecond)
		a.ts += uint32(gap) //nolint:gosec // test numbers
		a.speak(500 * time.Millisecond)
		p := a.s.Flush()[0]
		want := 2*opusRate/2 + gap - gap%120 // a remainder below 2.5 ms cannot be a frame
		if p.Samples != want {
			t.Errorf("gap %d: %d samples, want %d", gap, p.Samples, want)
		}
		n := 0
		for _, f := range p.Frames {
			n += opusSamples(f)
		}
		if n != p.Samples {
			t.Errorf("gap %d: frames carry %d samples, phrase %d (granules)", gap, n, p.Samples)
		}
	}
	var sizes []int
	silenceFill(3*960+480+120+7, true, func(d []byte, n int) {
		if !opusStereo(d) || opusSamples(d) != n {
			t.Errorf("frame % x: %d samples, stereo %v", d, opusSamples(d), opusStereo(d))
		}
		sizes = append(sizes, n)
	})
	if !slices.Equal(sizes, []int{960, 960, 960, 480, 120}) {
		t.Errorf("sizes %v", sizes)
	}
}

// Every silence frame decodes to silence of its length (ffmpeg, when installed).
func TestSilenceFramesDecode(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not installed")
	}
	var frames [][]byte
	total := 0
	for range 10 {
		for i, n := range silenceSizes {
			frames = append(frames, silenceFrames[0][i])
			total += n
		}
	}
	var ogg bytes.Buffer
	if _, err := writeOggOpus(&ogg, 1, 1, frames); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "s.ogg")
	if err := os.WriteFile(path, ogg.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), ffmpeg, "-v", "error", "-i", path, "-f", "s16le", "-ac", "1", "-ar", "48000", "-") //nolint:gosec // test tool from PATH
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	pcm, err := cmd.Output()
	if err != nil || stderr.Len() > 0 {
		t.Fatalf("ffmpeg: %v %s", err, stderr.String())
	}
	if got, want := len(pcm)/2, total-oggPreSkip; got != want {
		t.Errorf("decoded %d samples, want %d", got, want)
	}
	for i, b := range pcm {
		if b != 0 {
			t.Fatalf("sample byte %d = %d, want silence", i, b)
		}
	}
}

// The ActiveSpeakers map holds only recent speakers and loses those who left.
func TestSpeakersCleaned(t *testing.T) {
	r := &room{speakers: map[string]speaker{}}
	t0 := time.Unix(1_700_000_000, 0)
	r.setSpeakers([]string{"a", "b"}, t0)
	r.setSpeakers([]string{"a"}, t0.Add(time.Second)) // b stops
	if s := r.speakers["b"]; s.active || len(r.speakers) != 2 {
		t.Fatalf("%v", r.speakers)
	}
	if !r.activeNear("b", t0.Add(time.Second+activeSpeakerWindow)) {
		t.Fatal("b counts within the window after it stopped")
	}
	r.setSpeakers(nil, t0.Add(time.Second+speakerKeep+time.Millisecond)) // a stops, b expired
	if _, ok := r.speakers["b"]; ok || len(r.speakers) != 1 {
		t.Fatalf("b not dropped: %v", r.speakers)
	}
	r.forgetSpeaker("a")
	if len(r.speakers) != 0 {
		t.Fatalf("a left: %v", r.speakers)
	}
}

// A track's whole path with reordering and loss: the phrase keeps RTP time, a swapped packet
// is not a hole.
func TestTrackPathReorders(t *testing.T) {
	tr := &trackRec{seg: newSegmenter(defaultSegConfig()), gate: 12}
	var c pathCounts
	t0 := time.Unix(1_700_000_000, 0)
	speech := bytes.Repeat([]byte{0x78}, 80)
	order := []int{}
	for i := range 50 {
		order = append(order, i)
	}
	order[10], order[11] = order[11], order[10] // swapped
	order = slices.Delete(order, 30, 31)        // 30 lost
	var out []phrase
	for _, n := range order {
		out = append(out, tr.push(rtpIn{Seq: uint16(n), TS: uint32(n * frameSamples), SSRC: 7, //nolint:gosec // test numbers
			At: t0.Add(time.Duration(n) * 20 * time.Millisecond), Payload: speech}, &c)...)
	}
	out = append(out, tr.flush(&c)...)
	if len(out) != 1 {
		t.Fatalf("%d phrases", len(out))
	}
	p := out[0]
	if p.Samples != 50*frameSamples || fill(p) != 1 || p.Packets != 49 {
		t.Fatalf("samples %d filled %d packets %d", p.Samples, fill(p), p.Packets)
	}
	if c.reordered != 1 || c.lost != 1 || c.late != 0 || c.speech != 49 {
		t.Fatalf("counts %+v", c)
	}
}

// A muted publication (the client's mute: the track disabled, LiveKit signals it) is never
// speech, whatever its packets carry; unmuted, the same packets are.
func TestTrackPathMuted(t *testing.T) {
	var muted bool
	tr := &trackRec{seg: newSegmenter(defaultSegConfig()), gate: 12, muted: func() bool { return muted }}
	var c pathCounts
	t0 := time.Unix(1_700_000_000, 0)
	speech := bytes.Repeat([]byte{0x78}, 80)
	var out []phrase
	send := func(from, to int) {
		for n := from; n < to; n++ {
			out = append(out, tr.push(rtpIn{Seq: uint16(n), TS: uint32(n * frameSamples), SSRC: 7, //nolint:gosec // test numbers
				At: t0.Add(time.Duration(n) * 20 * time.Millisecond), Payload: speech}, &c)...)
		}
	}
	muted = true
	send(0, 100)
	out = append(out, tr.tick(t0.Add(5*time.Second), &c)...)
	if len(out) != 0 || c.speech != 0 {
		t.Fatalf("muted: %d phrases, %d speech packets", len(out), c.speech)
	}
	muted = false
	send(100, 150)
	out = append(out, tr.flush(&c)...)
	if len(out) != 1 || ms(out[0].SpeechSamples) != 1000 {
		t.Fatalf("unmuted: %d phrases %+v", len(out), out)
	}
}

// BenchmarkPacketPath: the reader's per-packet work besides SRTP (ADR-0181 §9 budgets 10–30 µs
// per packet in total): RTP parsing into one reused packet, the reorder buffer (with a swapped
// pair every second), the gate and the segmenter; phrases are not written.
func BenchmarkPacketPath(b *testing.B) {
	tr := &trackRec{seg: newSegmenter(defaultSegConfig()), gate: 12}
	raws := benchRaw()
	for i := 0; i+1 < len(raws); i += 50 { // one swapped pair per second
		raws[i], raws[i+1] = raws[i+1], raws[i]
	}
	buf := make([]byte, 1500)
	var pkt rtp.Packet
	var c pathCounts
	at := time.Unix(0, 0)
	b.ReportAllocs()
	for i := range b.N {
		n := copy(buf, raws[i%len(raws)])
		if err := pkt.Unmarshal(buf[:n]); err != nil {
			b.Fatal(err)
		}
		round := uint32(i / len(raws))                                                                               //nolint:gosec // bench counter
		_ = tr.push(rtpIn{Seq: pkt.SequenceNumber + uint16(round*1000), TS: pkt.Timestamp + round*1000*frameSamples, //nolint:gosec // wraps
			SSRC: pkt.SSRC, At: at, Payload: pkt.Payload}, &c)
		at = at.Add(20 * time.Millisecond)
	}
}

// benchRaw: 20 s of RTP (4 s speech, 1 s pause) as received.
func benchRaw() [][]byte {
	out := make([][]byte, 0, 1000)
	for i := range 1000 {
		size := 80
		if i%250 >= 200 {
			size = 3
		}
		pl := make([]byte, size)
		pl[0] = 0x78
		h := rtp.Header{Version: 2, PayloadType: 111, SequenceNumber: uint16(i), Timestamp: uint32(i * frameSamples), SSRC: 1} //nolint:gosec // bench numbers
		raw, _ := (&rtp.Packet{Header: h, Payload: pl}).Marshal()
		out = append(out, raw)
	}
	return out
}

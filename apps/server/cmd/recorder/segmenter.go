package main

import "time"

// The speech gate and phrase cutting of one author's track (ADR-0181 §3.4–3.5). Pure: the
// caller feeds RTP packets (already classified as speech or not) and clock ticks and gets the
// closed phrases back. Lengths inside a phrase are measured in media samples (RTP timestamps,
// gaps filled with silence frames), the «no speech for gap» close also by the wall clock, so a
// track that stops sending (unpublished, network loss) still closes its phrase.

type segConfig struct {
	Preroll   time.Duration // ring of packets before the first speech packet (RECORDER_PREROLL_MS)
	Gap       time.Duration // a phrase closes after this long without speech (RECORDER_PHRASE_GAP_MS)
	Tail      time.Duration // kept after the last speech packet when a phrase closes on a pause
	SoftMax   time.Duration // after this, a phrase is cut on the first pause of SoftPause
	SoftPause time.Duration
	HardMax   time.Duration // a phrase is cut here unconditionally (RECORDER_PHRASE_MAX_SEC)
	MinSpeech time.Duration // a phrase with less speech is dropped (clicks, coughs)
	// MinRun: speech is a run of this many consecutive packets above the gate
	// (RECORDER_SPEECH_RUN); a shorter burst between small frames — the DTX refresh frame a
	// disabled or muted track sends every ~400 ms — is not. 1: every packet above the gate.
	MinRun int
}

func defaultSegConfig() segConfig {
	return segConfig{Preroll: 400 * time.Millisecond, Gap: time.Second, Tail: 300 * time.Millisecond,
		SoftMax: 20 * time.Second, SoftPause: 300 * time.Millisecond, HardMax: 25 * time.Second,
		MinSpeech: 400 * time.Millisecond, MinRun: 3}
}

// gateSpeech is the speech gate of one packet (ADR-0181 §3.4): a payload above gateBytes (Opus
// DTX and a disabled track send frames of a few bytes); for a track without the client's gate
// LiveKit must also count the author as an active speaker; a muted publication is never
// speech. The segmenter then takes only runs of such packets (segConfig.MinRun).
func gateSpeech(payload, gateBytes int, needActiveSpeaker, activeSpeaker, muted bool) bool {
	return !muted && payload > gateBytes && (!needActiveSpeaker || activeSpeaker)
}

func samplesOf(d time.Duration) int { return int(d * opusRate / time.Second) }

func durationOf(samples int) time.Duration { return time.Duration(samples) * time.Second / opusRate }

// packet is one RTP payload of a track.
type packet struct {
	TS            uint32    // RTP timestamp (48 kHz)
	At            time.Time // arrival on the recorder's clock
	Data          []byte    // the Opus packet (copied by the segmenter)
	Speech        bool      // passed the gate
	ActiveSpeaker bool      // LiveKit counted the author as an active speaker around At
	Resync        bool      // the stream restarted here (reorder): its timestamps start anew
}

// resyncSamples: a packet whose timestamp is behind the stream by more than the longest Opus
// packet (120 ms) is not a duplicate but a sender whose clock restarted; the stream resyncs to
// it instead of dropping every packet as late until the old position is reached again.
const resyncSamples = 5760

// Close reasons.
const (
	closeGap   = "gap"   // RECORDER_PHRASE_GAP_MS without speech
	closePause = "pause" // a pause after SoftMax
	closeMax   = "max"   // HardMax
	closeEnd   = "end"   // the track ended
)

// phrase is a closed phrase.
type phrase struct {
	StartedAt     time.Time
	Frames        [][]byte // Opus packets in order, gaps filled with silence frames
	Samples       int      // total length, 48 kHz
	SpeechSamples int      // in packets that passed the gate
	ASSamples     int      // speech samples while LiveKit saw the author as an active speaker
	Packets       int      // packets received (Frames minus the filling)
	Stereo        bool
	Reason        string
	Short         bool // less than MinSpeech of speech: dropped, only counted
	// Bare: some frames were taken in the times-only mode (SetTimesOnly) — the bounds are exact,
	// Frames is nil: the phrase can be a speech span, never audio.
	Bare bool
}

func (p *phrase) Duration() time.Duration { return durationOf(p.Samples) }

type frame struct {
	data    []byte // nil in the times-only mode
	samples int
	speech  bool
	as      bool
	filled  bool
}

type building struct {
	frames        []frame
	samples       int
	lastSpeechEnd int // position (samples) right after the last speech frame
	lastSpeechAt  time.Time
	startedAt     time.Time
}

type segmenter struct {
	preroll, gap, tail, softMax, softPause, hardMax, minSpeech int // samples
	gapWall                                                    time.Duration

	ring        []frame
	ringSamples int
	cur         *building

	// The run of speech packets not confirmed yet (shorter than minRun): before a phrase they
	// wait in pend, inside one they are the last run frames of cur; a frame that is not speech
	// ends the run and demotes them to silence.
	minRun int
	run    int
	pend   []frame

	haveTS bool
	nextTS uint32
	stereo bool
	// timesOnly: keep no Opus data, only the frames' lengths and flags (a room that sends no
	// audio, ADR-0181 addendum 2026-12-08: only the speech times leave the recorder).
	timesOnly bool

	Late      int // packets behind the stream position (reordered or duplicated), dropped
	Malformed int // packets that are not Opus
	Resyncs   int // timestamp discontinuities taken as a new stream position
}

func newSegmenter(c segConfig) *segmenter {
	return &segmenter{preroll: samplesOf(c.Preroll), gap: samplesOf(c.Gap), tail: samplesOf(c.Tail),
		softMax: samplesOf(c.SoftMax), softPause: samplesOf(c.SoftPause), hardMax: samplesOf(c.HardMax),
		minSpeech: samplesOf(c.MinSpeech), gapWall: c.Gap, minRun: max(c.MinRun, 1)}
}

// SetTimesOnly switches the times-only mode. Leaving it, the preroll without data is dropped
// (the next phrase starts without it) and an open phrase stays Bare.
func (s *segmenter) SetTimesOnly(v bool) {
	if s.timesOnly && !v {
		s.resetRing()
	}
	s.timesOnly = v
}

// Open reports whether a phrase is being recorded.
func (s *segmenter) Open() bool { return s.cur != nil }

// Push feeds one packet and returns the phrases it closed (usually none).
func (s *segmenter) Push(p packet) []phrase {
	n := opusSamples(p.Data)
	if n == 0 {
		s.Malformed++
		return nil
	}
	var out []phrase
	if s.haveTS && p.Resync {
		s.Resyncs++ // the time between is unknown: no fill; the wall clock closes a long pause
	} else if s.haveTS {
		d := int64(int32(p.TS - s.nextTS)) //nolint:gosec // RTP timestamps wrap: the signed distance
		switch {
		case d < -resyncSamples:
			s.Resyncs++
		case d < 0:
			s.Late++
			return nil
		case d > 0 && s.cur != nil && d > int64(s.gap):
			// a hole longer than the gap (the author stopped sending): the phrase ended before it
			out = append(out, s.close(closeGap))
			s.resetRing()
		case d > 0 && s.cur == nil && d > int64(s.preroll):
			s.resetRing()
		case d > 0:
			s.fill(int(d), p.At, &out)
		}
	}
	s.haveTS, s.nextTS = true, p.TS+uint32(n) //nolint:gosec // n ≤ 5760
	s.stereo = opusStereo(p.Data)
	f := frame{samples: n, speech: p.Speech, as: p.Speech && p.ActiveSpeaker}
	if !s.timesOnly {
		f.data = append([]byte(nil), p.Data...)
	}
	s.add(f, p.At, &out)
	return out
}

// fill adds silence for n samples of lost packets (exactly: 20 ms frames, then shorter ones).
func (s *segmenter) fill(n int, at time.Time, out *[]phrase) {
	silenceFill(n, s.stereo, func(data []byte, samples int) {
		if s.timesOnly {
			data = nil
		}
		s.add(frame{data: data, samples: samples, filled: true}, at, out)
	})
}

func (s *segmenter) add(f frame, at time.Time, out *[]phrase) {
	if !f.speech {
		s.demote()
	} else {
		s.run++
	}
	confirmed := f.speech && s.run >= s.minRun
	if s.cur == nil {
		switch {
		case !f.speech:
			s.pushRing(f)
			return
		case !confirmed:
			s.pend = append(s.pend, f)
			return
		}
		// The run is speech: the phrase starts with the preroll, then the whole run.
		lead := s.ringSamples
		for _, p := range s.pend {
			lead += p.samples
		}
		frames := append(append(make([]frame, 0, 64), s.ring...), s.pend...)
		s.resetRing()
		s.cur = &building{startedAt: at.Add(-durationOf(lead)), frames: frames, samples: lead}
		s.run = s.minRun // resetRing ended it; the run goes on in the phrase
	}
	b := s.cur
	b.frames = append(b.frames, f)
	b.samples += f.samples
	if confirmed {
		b.lastSpeechEnd, b.lastSpeechAt = b.samples, at
	}
	silence := b.samples - b.lastSpeechEnd
	switch {
	case silence >= s.gap:
		*out = append(*out, s.close(closeGap))
	case b.samples >= s.softMax && silence >= s.softPause:
		*out = append(*out, s.close(closePause))
	case b.samples >= s.hardMax:
		*out = append(*out, s.close(closeMax))
	}
}

// Tick closes a phrase whose author has been silent for the gap by the wall clock (no
// packets at all: a muted or vanished track).
func (s *segmenter) Tick(now time.Time) []phrase {
	if s.cur != nil && now.Sub(s.cur.lastSpeechAt) >= s.gapWall {
		return []phrase{s.close(closeGap)}
	}
	return nil
}

// Flush closes the open phrase (the track ended).
func (s *segmenter) Flush() []phrase {
	if s.cur == nil {
		return nil
	}
	return []phrase{s.close(closeEnd)}
}

// demote ends the run of speech packets: one shorter than minRun is silence after all.
func (s *segmenter) demote() {
	if s.run > 0 && s.run < s.minRun {
		if s.cur == nil {
			for _, f := range s.pend {
				f.speech, f.as = false, false
				s.pushRing(f)
			}
			s.pend = s.pend[:0]
		} else {
			fs := s.cur.frames[len(s.cur.frames)-s.run:]
			for i := range fs {
				fs[i].speech, fs[i].as = false, false
			}
		}
	}
	s.run = 0
}

func (s *segmenter) close(reason string) phrase {
	s.demote() // a run cut by the close starts anew in the next phrase
	b := s.cur
	s.cur = nil
	keep := len(b.frames)
	if reason != closeMax { // keep Tail after the last speech; the rest becomes the next preroll
		limit, pos := b.lastSpeechEnd+s.tail, 0
		for i, f := range b.frames {
			if pos >= limit {
				keep = i
				break
			}
			pos += f.samples
		}
	}
	p := phrase{StartedAt: b.startedAt, Reason: reason}
	if !s.timesOnly {
		p.Frames = make([][]byte, 0, keep)
	}
	for _, f := range b.frames[:keep] {
		if f.data == nil {
			p.Bare = true
		} else if !p.Bare {
			p.Frames = append(p.Frames, f.data)
		}
		p.Samples += f.samples
		if f.speech {
			p.SpeechSamples += f.samples
		}
		if f.as {
			p.ASSamples += f.samples
		}
		if !f.filled {
			p.Packets++
			p.Stereo = p.Stereo || opusStereo(f.data)
		}
	}
	if p.Bare {
		p.Frames = nil
	}
	p.Short = p.SpeechSamples < s.minSpeech
	s.resetRing()
	for _, f := range b.frames[keep:] {
		s.pushRing(f)
	}
	return p
}

func (s *segmenter) pushRing(f frame) {
	s.ring = append(s.ring, f)
	s.ringSamples += f.samples
	drop := 0
	for drop < len(s.ring) && s.ringSamples-s.ring[drop].samples >= s.preroll {
		s.ringSamples -= s.ring[drop].samples
		drop++
	}
	if drop > 0 {
		s.ring = append(s.ring[:0], s.ring[drop:]...)
	}
}

// resetRing forgets the preroll and a pending run (a hole in the stream, a new phrase).
func (s *segmenter) resetRing() {
	s.ring, s.ringSamples = s.ring[:0], 0
	s.pend, s.run = s.pend[:0], 0
}

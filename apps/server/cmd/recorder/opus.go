package main

// Opus packets are copied as they come from the SFU; the recorder only reads the TOC byte
// (RFC 6716 §3.1) to know how many samples a packet carries, so the Ogg granule positions
// stay exact without decoding.

// opusRate is the Opus clock: RTP timestamps and Ogg granules of Opus are 48 kHz.
const opusRate = 48000

// frameSamples is 20 ms, the usual Opus frame of WebRTC.
const frameSamples = 960

// opusSamples returns the number of 48 kHz samples in an Opus packet, 0 for a malformed one.
func opusSamples(p []byte) int {
	if len(p) == 0 {
		return 0
	}
	toc := p[0]
	cfg := toc >> 3
	var fs int
	switch {
	case cfg < 12: // SILK: 10, 20, 40, 60 ms
		fs = [...]int{480, 960, 1920, 2880}[cfg&3]
	case cfg < 16: // hybrid: 10, 20 ms
		fs = [...]int{480, 960}[cfg&1]
	default: // CELT: 2.5, 5, 10, 20 ms
		fs = [...]int{120, 240, 480, 960}[cfg&3]
	}
	var n int
	switch toc & 3 {
	case 0:
		n = 1
	case 1, 2:
		n = 2
	default:
		if len(p) < 2 {
			return 0
		}
		n = int(p[1] & 0x3f)
	}
	if n == 0 || n*fs > 5760 { // > 120 ms is not a valid packet
		return 0
	}
	return n * fs
}

// opusStereo reports the stereo flag of a packet's TOC byte.
func opusStereo(p []byte) bool { return len(p) > 0 && p[0]&0x04 != 0 }

// silenceFrames are CELT fullband frames of 20, 10, 5 and 2.5 ms that decode to digital
// silence: the TOC byte (config 31, 30, 29, 28; one frame) and the well-known 0xFF 0xFE, whose
// first range-coded symbol is CELT's silence flag whatever the frame size. Index [stereo][size].
var silenceFrames = [2][4][]byte{
	{{0xF8, 0xFF, 0xFE}, {0xF0, 0xFF, 0xFE}, {0xE8, 0xFF, 0xFE}, {0xE0, 0xFF, 0xFE}},
	{{0xFC, 0xFF, 0xFE}, {0xF4, 0xFF, 0xFE}, {0xEC, 0xFF, 0xFE}, {0xE4, 0xFF, 0xFE}},
}

// silenceSizes are the samples of silenceFrames' sizes, longest first.
var silenceSizes = [4]int{960, 480, 240, 120}

// silenceFrame is the 20 ms silence frame (0xFC for a stereo stream). Shared: never modified.
func silenceFrame(stereo bool) []byte { return silenceFrames[b2i(stereo)][0] }

// silenceFill calls add for the silence frames that fill n samples exactly: 20 ms frames, then
// 10/5/2.5 ms for the rest. Opus timestamps advance in multiples of 2.5 ms (120 samples, the
// shortest frame), so a remainder below that comes only from a broken sender and is dropped.
func silenceFill(n int, stereo bool, add func(data []byte, samples int)) {
	fs := &silenceFrames[b2i(stereo)]
	for i, size := range silenceSizes {
		for ; n >= size; n -= size {
			add(fs[i], size)
		}
	}
}

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

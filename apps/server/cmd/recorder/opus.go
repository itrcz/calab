package main

// Opus packets are copied as they come from the SFU; the recorder only reads the TOC byte
// (RFC 6716 §3.1) to know how many samples a packet carries, so the Ogg granule positions
// stay exact without decoding.

// opusRate is the Opus clock: RTP timestamps and Ogg granules of Opus are 48 kHz.
const opusRate = 48000

// frameSamples is the length of the silence frames that fill gaps inside a phrase (20 ms).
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

// silenceFrame is a 20 ms CELT fullband frame that decodes to digital silence (the well-known
// 0xF8 0xFF 0xFE; 0xFC for a stereo stream).
func silenceFrame(stereo bool) []byte {
	if stereo {
		return []byte{0xFC, 0xFF, 0xFE}
	}
	return []byte{0xF8, 0xFF, 0xFE}
}

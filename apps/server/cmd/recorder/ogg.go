package main

import (
	"encoding/binary"
	"errors"
	"io"
)

// An Ogg/Opus writer (RFC 3533, RFC 7845) for one phrase: the packets as they came, OpusHead
// and OpusTags pages first, audio pages of about one second. No transcoding.

// oggPreSkip is the decoder warm-up the stream declares: a phrase starts mid-stream, so RFC 7845
// §4.2 asks for at least 80 ms. The granules count it (they are the packets' samples), and a
// player drops it from the decoded start: a file plays 80 ms shorter than the phrase's
// duration_ms, all of it from the preroll.
const oggPreSkip = 3840

// oggPageSamples closes an audio page after about this much audio.
const oggPageSamples = opusRate

var oggCRC = func() (t [256]uint32) {
	for i := range t {
		r := uint32(i) << 24
		for range 8 {
			if r&0x80000000 != 0 {
				r = r<<1 ^ 0x04c11db7
			} else {
				r <<= 1
			}
		}
		t[i] = r
	}
	return t
}()

func oggChecksum(b []byte) uint32 {
	var c uint32
	for _, v := range b {
		c = c<<8 ^ oggCRC[byte(c>>24)^v]
	}
	return c
}

type oggWriter struct {
	w      io.Writer
	serial uint32
	seq    uint32
	n      int64 // bytes written
}

const (
	oggBOS = 0x02
	oggEOS = 0x04
)

// page writes one page of whole packets (each < 255*255 bytes, which Opus packets are).
func (o *oggWriter) page(flags byte, granule int64, packets [][]byte) error {
	var lacing []byte
	size := 0
	for _, p := range packets {
		for l := len(p); ; l -= 255 {
			if l < 255 {
				lacing = append(lacing, byte(l)) //nolint:gosec // l < 255
				break
			}
			lacing = append(lacing, 255)
		}
		size += len(p)
	}
	if len(lacing) > 255 {
		return errors.New("ogg: too many segments on a page")
	}
	b := make([]byte, 27+len(lacing), 27+len(lacing)+size)
	copy(b, "OggS")
	b[5] = flags
	binary.LittleEndian.PutUint64(b[6:], uint64(granule)) //nolint:gosec // granule ≥ 0
	binary.LittleEndian.PutUint32(b[14:], o.serial)
	binary.LittleEndian.PutUint32(b[18:], o.seq)
	b[26] = byte(len(lacing)) //nolint:gosec // ≤ 255, checked above
	copy(b[27:], lacing)
	for _, p := range packets {
		b = append(b, p...)
	}
	binary.LittleEndian.PutUint32(b[22:], oggChecksum(b))
	o.seq++
	n, err := o.w.Write(b)
	o.n += int64(n)
	return err
}

func segments(p []byte) int { return len(p)/255 + 1 }

// writeOggOpus writes a complete Ogg/Opus stream of frames (channels 1 or 2) and returns its
// size in bytes.
func writeOggOpus(w io.Writer, serial uint32, channels int, frames [][]byte) (int64, error) {
	if len(frames) == 0 {
		return 0, errors.New("ogg: no packets")
	}
	o := &oggWriter{w: w, serial: serial}
	head := make([]byte, 19)
	copy(head, "OpusHead")
	head[8] = 1
	head[9] = byte(channels) //nolint:gosec // 1 or 2
	binary.LittleEndian.PutUint16(head[10:], oggPreSkip)
	binary.LittleEndian.PutUint32(head[12:], opusRate)
	// output gain 0, mapping family 0
	if err := o.page(oggBOS, 0, [][]byte{head}); err != nil {
		return o.n, err
	}
	const vendor = "calab-recorder"
	tags := make([]byte, 8+4+len(vendor)+4)
	copy(tags, "OpusTags")
	binary.LittleEndian.PutUint32(tags[8:], uint32(len(vendor)))
	copy(tags[12:], vendor)
	if err := o.page(0, 0, [][]byte{tags}); err != nil {
		return o.n, err
	}
	var granule int64
	var page [][]byte
	segs, pageSamples := 0, 0
	for i, f := range frames {
		s := segments(f)
		if len(page) > 0 && (segs+s > 255 || pageSamples >= oggPageSamples) {
			if err := o.page(0, granule, page); err != nil {
				return o.n, err
			}
			page, segs, pageSamples = page[:0], 0, 0
		}
		page = append(page, f)
		segs += s
		n := opusSamples(f)
		pageSamples += n
		granule += int64(n)
		if i == len(frames)-1 {
			if err := o.page(oggEOS, granule, page); err != nil {
				return o.n, err
			}
		}
	}
	return o.n, nil
}

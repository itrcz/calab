package main

import "time"

// The RTP reorder buffer of one track: it hands the segmenter packets in sequence-number order.
// Without it a packet that overtook an earlier one made the earlier one «late» (dropped) and
// left a 20 ms hole of silence in the phrase.
//
// The common case costs nothing: an in-order packet is released at once. Only after a missing
// sequence number does the buffer hold the packets behind it, until the missing one comes or
// the first held one has waited reorderWait — then the missing ones count as lost and the
// segmenter fills their time with silence by the RTP timestamps.
//
// reorderWait = 100 ms. Recording is offline, so the wait costs no one latency; what bounds it
// is memory and how much a late packet can still be used. Reordering on the publisher's path
// (Wi-Fi, a VPN) is a few to tens of ms; LiveKit forwards packets as they come and may resend a
// lost one on NACK one round trip later — 100 ms takes the reordering and most retransmits of
// nearby publishers, while anything later is past the phrase's 300 ms pause cut and the wall
// clock tick (200 ms) anyway. Memory: reorderSlots slots of a reusable payload buffer
// (≈ 100–200 B of Opus speech each), ≈ 3 KB per track, ≈ 4 MB for 200 rooms × 6 speakers.

const (
	reorderWait = 100 * time.Millisecond
	// reorderSlots bounds the held packets (and the window ahead of the next expected
	// sequence number): 100 ms of 10 ms frames with room to spare. Power of two.
	reorderSlots = 16
	// RFC 3550 A.1: a packet up to maxMisorder behind is a duplicate or too late; a jump beyond
	// maxDropout ahead (or further behind) is a restarted sequence, accepted when the next
	// packet continues it.
	maxMisorder = 100
	maxDropout  = 3000
)

// rtpIn is one RTP packet as read; Payload is only borrowed for the call.
type rtpIn struct {
	Seq     uint16
	TS      uint32
	SSRC    uint32
	At      time.Time
	Payload []byte
}

// released is a packet in order. Data belongs to the buffer and is valid until its next call;
// Resync: the stream restarted here (a new SSRC or sequence), its timestamps start anew.
type released struct {
	TS     uint32
	At     time.Time
	Data   []byte
	Resync bool
}

type reorderSlot struct {
	used bool
	seq  uint16
	ts   uint32
	at   time.Time
	data []byte
}

type reorder struct {
	slots  [reorderSlots]reorderSlot
	held   int
	have   bool
	next   uint16 // the next sequence number to release
	top    uint16 // the highest sequence number taken
	ssrc   uint32
	resync bool // mark the next released packet

	haveBad bool
	badSeq  uint16 // a restarted sequence is accepted when its next packet comes (RFC 3550)

	Late      int // dropped: a duplicate or behind the released stream
	Reordered int // came out of order and were put back
	Lost      int // sequence numbers skipped after the wait
	Resyncs   int // the stream restarted (SSRC, a sequence jump)

	out []released
}

// Push takes a packet and returns the packets now in order (often just this one). The result
// is reused by the next call.
func (b *reorder) Push(p rtpIn) []released {
	b.out = b.out[:0]
	switch {
	case !b.have:
		b.have, b.next, b.ssrc = true, p.Seq, p.SSRC
	case p.SSRC != b.ssrc: // a new stream: what was held is released, the new one starts over
		b.restart(p)
	default:
		d := p.Seq - b.next
		switch {
		case d < maxDropout:
		case d <= 1<<16-maxMisorder: // a big jump either way
			if !b.haveBad || p.Seq != b.badSeq {
				b.haveBad, b.badSeq = true, p.Seq+1
				b.Late++
				return b.out
			}
			b.restart(p)
		default: // just behind: a duplicate or past the wait
			b.Late++
			return b.out
		}
	}
	b.haveBad = false
	d := int(p.Seq - b.next)
	if d >= reorderSlots { // a long loss: no use waiting for what is before this packet
		b.skip(p.Seq)
	}
	s := &b.slots[p.Seq%reorderSlots]
	if s.used { // the same sequence number again
		b.Late++
		return b.out
	}
	if b.held > 0 && int16(p.Seq-b.top) < 0 { //nolint:gosec // the signed distance of sequence numbers
		b.Reordered++ // it fills a hole behind a held packet
	} else {
		b.top = p.Seq
	}
	s.used, s.seq, s.ts, s.at = true, p.Seq, p.TS, p.At
	s.data = append(s.data[:0], p.Payload...)
	b.held++
	b.drain()
	b.expire(p.At)
	return b.out
}

// Tick releases what waited too long (a track that went quiet behind a loss). The result is
// reused by the next call.
func (b *reorder) Tick(now time.Time) []released {
	b.out = b.out[:0]
	b.expire(now)
	return b.out
}

// Flush releases everything held (the track ended).
func (b *reorder) Flush() []released {
	b.out = b.out[:0]
	b.releaseAll()
	return b.out
}

func (b *reorder) restart(p rtpIn) {
	b.releaseAll()
	b.next, b.ssrc, b.resync = p.Seq, p.SSRC, true
	b.Resyncs++
}

// drain releases the run of held packets from next on.
func (b *reorder) drain() {
	for b.held > 0 {
		s := &b.slots[b.next%reorderSlots]
		if !s.used || s.seq != b.next {
			return
		}
		b.out = append(b.out, released{TS: s.ts, At: s.at, Data: s.data, Resync: b.resync})
		b.resync = false
		s.used = false
		b.held--
		b.next++
	}
}

// expire gives up on the missing packets before the first held one once it has waited
// reorderWait, and releases what follows.
func (b *reorder) expire(now time.Time) {
	for b.held > 0 {
		first, ok := b.firstHeld()
		if !ok || now.Sub(b.slots[first%reorderSlots].at) < reorderWait {
			return
		}
		b.skip(first)
	}
}

// firstHeld is the lowest held sequence number ahead of next.
func (b *reorder) firstHeld() (uint16, bool) {
	for i := range uint16(reorderSlots) {
		if s := &b.slots[(b.next+i)%reorderSlots]; s.used && s.seq == b.next+i {
			return b.next + i, true
		}
	}
	return 0, false
}

// skip moves next to seq, releasing in order what is held before it (the rest is lost).
func (b *reorder) skip(seq uint16) {
	for b.next != seq {
		if b.held == 0 {
			b.Lost += int(seq - b.next)
			b.next = seq
			break
		}
		s := &b.slots[b.next%reorderSlots]
		if s.used && s.seq == b.next {
			b.drain()
			continue
		}
		b.Lost++
		b.next++
	}
	b.drain()
}

func (b *reorder) releaseAll() {
	for b.held > 0 {
		first, ok := b.firstHeld()
		if !ok { // cannot happen: every held packet is within the window
			for i := range b.slots {
				b.slots[i].used = false
			}
			b.held = 0
			return
		}
		b.skip(first)
	}
}

package main

import (
	"bufio"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
)

// What stage 1 measures (ADR-0181 §10.1, §11 «Метрики»): the share of speech in room hours,
// phrase lengths, dropped short phrases, packet rate, the process's CPU and RSS.
type metrics struct {
	reg *prometheus.Registry

	roomsRecording                       prometheus.Gauge
	tracksSubscribed                     prometheus.Gauge
	roomSeconds                          prometheus.Counter
	speechSeconds                        prometheus.Counter
	gateSeconds                          prometheus.Counter
	phrases                              *prometheus.CounterVec
	phraseSeconds                        prometheus.Histogram
	phraseBytes                          prometheus.Counter
	packets                              *prometheus.CounterVec
	pSpeech, pSilence, pLate, pMalformed prometheus.Counter // packets' children, resolved once
	rtpEvents                            *prometheus.CounterVec
	eReordered, eLost, eResync           prometheus.Counter
	speakerUpdates                       prometheus.Counter
	spoolBytes                           prometheus.Gauge
	joins                                *prometheus.CounterVec
	speechBatches                        *prometheus.CounterVec

	// mirrors for the periodic log line
	nPackets, nStored, nShort atomic.Int64
	speechMS, roomMS          atomic.Int64
}

func newMetrics() *metrics {
	m := &metrics{reg: prometheus.NewRegistry()}
	f := func(c prometheus.Collector) { m.reg.MustRegister(c) }
	m.roomsRecording = prometheus.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_rooms_recording",
		Help: "Rooms the recorder is in."})
	m.tracksSubscribed = prometheus.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_tracks_subscribed",
		Help: "Microphone tracks the recorder reads."})
	m.roomSeconds = prometheus.NewCounter(prometheus.CounterOpts{Name: "calaba_crr_room_seconds_total",
		Help: "Wall-clock seconds of recorded rooms with at least one person."})
	m.speechSeconds = prometheus.NewCounter(prometheus.CounterOpts{Name: "calaba_crr_speech_seconds_total",
		Help: "Seconds of stored phrases (what recognition would be paid for)."})
	m.gateSeconds = prometheus.NewCounter(prometheus.CounterOpts{Name: "calaba_crr_gate_speech_seconds_total",
		Help: "Seconds of packets that passed the speech gate."})
	m.phrases = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_phrases_total",
		Help: "Closed phrases by result: stored (the API took it; the prototype: on disk), spooled (waits for the API), short, spool_full, stale (the room was lost), rejected, error."}, []string{"result"})
	m.phraseSeconds = prometheus.NewHistogram(prometheus.HistogramOpts{Name: "calaba_crr_phrase_seconds",
		Help: "Length of stored phrases.", Buckets: []float64{0.5, 1, 1.5, 2, 3, 5, 8, 12, 16, 20, 23, 25, 26}})
	m.phraseBytes = prometheus.NewCounter(prometheus.CounterOpts{Name: "calaba_crr_phrase_bytes_total",
		Help: "Bytes of stored Ogg phrases."})
	m.packets = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_packets_total",
		Help: "RTP packets read, by gate decision (late: a duplicate, or behind the stream after the reorder buffer's wait)."}, []string{"kind"})
	m.rtpEvents = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_rtp_events_total",
		Help: "Reorder buffer: reordered (out-of-order packets put back in order), lost (sequence numbers skipped after the wait), resync (the stream restarted: SSRC, a sequence or timestamp jump)."}, []string{"event"})
	m.speakerUpdates = prometheus.NewCounter(prometheus.CounterOpts{Name: "calaba_crr_active_speaker_updates_total",
		Help: "ActiveSpeakersChanged events seen (the hidden participant gets them?)."})
	m.spoolBytes = prometheus.NewGauge(prometheus.GaugeOpts{Name: "calaba_crr_spool_bytes",
		Help: "Bytes in RECORDER_SPOOL_DIR."})
	m.joins = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_room_joins_total",
		Help: "Room joins by result."}, []string{"result"})
	m.speechBatches = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_speech_batches_total",
		Help: "Batches of speech times of recorded meetings (ADR-0181 addendum 2026-12-08) by result: sent, spooled, stale, rejected, spool_full, error."}, []string{"result"})
	for _, c := range []prometheus.Collector{m.roomsRecording, m.tracksSubscribed, m.roomSeconds, m.speechSeconds,
		m.gateSeconds, m.phrases, m.phraseSeconds, m.phraseBytes, m.packets, m.rtpEvents, m.speakerUpdates, m.spoolBytes, m.joins, m.speechBatches,
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}), collectors.NewGoCollector()} {
		f(c)
	}
	for _, r := range []string{"stored", "spooled", "short", "spool_full", "stale", "rejected", "error"} {
		m.phrases.WithLabelValues(r)
	}
	for _, r := range []string{"sent", "spooled", "stale", "rejected", "spool_full", "error"} {
		m.speechBatches.WithLabelValues(r)
	}
	m.pSpeech, m.pSilence = m.packets.WithLabelValues("speech"), m.packets.WithLabelValues("silence")
	m.pLate, m.pMalformed = m.packets.WithLabelValues("late"), m.packets.WithLabelValues("malformed")
	m.eReordered, m.eLost = m.rtpEvents.WithLabelValues("reordered"), m.rtpEvents.WithLabelValues("lost")
	m.eResync = m.rtpEvents.WithLabelValues("resync")
	return m
}

// path adds a track's packet counts and zeroes them.
func (m *metrics) path(c *pathCounts) {
	add := func(ctr prometheus.Counter, n int) {
		if n > 0 {
			ctr.Add(float64(n))
		}
	}
	add(m.pSpeech, c.speech)
	add(m.pSilence, c.silence)
	add(m.pLate, c.late)
	add(m.pMalformed, c.malformed)
	add(m.eReordered, c.reordered)
	add(m.eLost, c.lost)
	add(m.eResync, c.resyncs)
	if c.gateSamples > 0 {
		m.gateSeconds.Add(durationOf(c.gateSamples).Seconds())
	}
	if n := c.speech + c.silence + c.late + c.malformed; n > 0 {
		m.nPackets.Add(int64(n))
	}
	*c = pathCounts{}
}

func (m *metrics) stored(d time.Duration, bytes int64) {
	m.phrases.WithLabelValues("stored").Inc()
	m.phraseSeconds.Observe(d.Seconds())
	m.speechSeconds.Add(d.Seconds())
	m.phraseBytes.Add(float64(bytes))
	m.nStored.Add(1)
	m.speechMS.Add(d.Milliseconds())
}

func (m *metrics) roomTime(d time.Duration) {
	m.roomSeconds.Add(d.Seconds())
	m.roomMS.Add(d.Milliseconds())
}

// logStats writes one line per period: the numbers stage 1 is after, without Prometheus.
func (m *metrics) logStats(every time.Duration, done <-chan struct{}, rooms, tracks func() int) {
	t := time.NewTicker(every)
	defer t.Stop()
	lastCPU, lastAt, lastPkts := cpuTime(), time.Now(), m.nPackets.Load()
	for {
		select {
		case <-done:
			return
		case now := <-t.C:
			cpu, pkts := cpuTime(), m.nPackets.Load()
			el := now.Sub(lastAt).Seconds()
			roomMS, speechMS := m.roomMS.Load(), m.speechMS.Load()
			share := 0.0
			if roomMS > 0 {
				share = float64(speechMS) / float64(roomMS)
			}
			slog.Info("recorder: stats", "rooms", rooms(), "tracks", tracks(),
				"packets_per_s", round2(float64(pkts-lastPkts)/el), "cpu_pct", round2(100*(cpu-lastCPU).Seconds()/el),
				"rss_mb", round2(float64(rssBytes())/(1<<20)), "room_hours", round2(float64(roomMS)/3.6e6),
				"speech_hours", round2(float64(speechMS)/3.6e6), "speech_share", round2(share),
				"phrases", m.nStored.Load(), "short", m.nShort.Load())
			lastCPU, lastAt, lastPkts = cpu, now, pkts
		}
	}
}

func round2(v float64) float64 { return float64(int64(v*100+0.5)) / 100 }

func cpuTime() time.Duration {
	var ru syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &ru); err != nil {
		return 0
	}
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

// rssBytes is the current resident set on Linux (/proc), 0 elsewhere.
func rssBytes() int64 {
	f, err := os.Open("/proc/self/status")
	if err != nil {
		return 0
	}
	defer func() { _ = f.Close() }()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if v, ok := strings.CutPrefix(sc.Text(), "VmRSS:"); ok {
			kb, _ := strconv.ParseInt(strings.TrimSuffix(strings.TrimSpace(v), " kB"), 10, 64)
			return kb << 10
		}
	}
	return 0
}

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/recorderwire"
)

// Speech times of recorded meetings (ADR-0181 addendum 2026-12-08, option (a)): in a room whose
// command has speech, every phrase the segmenter closes is also a span — its bounds, no audio —
// and every recorderwire.SpeechEvery the room's spans go to the API as one batch with the window
// the recorder was subscribed for (an empty batch too: the API learns which part of the recording
// the recorder heard). With no_audio (a room outside mode A) the phrases themselves are dropped
// right after the segmenter. A batch the API cannot take now waits in the spool like a phrase.

// speechKey is a room under one generation: a batch belongs to one.
type speechKey struct {
	rid string
	gen int64
}

// speechPending is what a room under a generation has not sent yet.
type speechPending struct {
	room     string // the LiveKit name (logs, the spool directory)
	from, to time.Time
	open     bool // the window runs on (the recorder is in the room with speech on)
	spans    []recorderwire.Span
}

type speechBuf struct {
	mu      sync.Mutex
	pending map[speechKey]*speechPending
}

func newSpeechBuf() *speechBuf { return &speechBuf{pending: map[speechKey]*speechPending{}} }

func (b *speechBuf) get(k speechKey, room string) *speechPending {
	p := b.pending[k]
	if p == nil {
		p = &speechPending{room: room}
		b.pending[k] = p
	}
	return p
}

// open starts (or keeps) the window of a room under a generation at `at`.
func (b *speechBuf) open(k speechKey, room string, at time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	p := b.get(k, room)
	if !p.open {
		if p.from.IsZero() {
			p.from = at
		}
		p.open = true
	}
}

// close ends the window at `at` (left the room, speech off, a new generation); the spans still
// coming (the readers flush their open phrase) are sent with it.
func (b *speechBuf) close(k speechKey, at time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if p := b.pending[k]; p != nil && p.open {
		p.to, p.open = at, false
	}
}

func (b *speechBuf) add(k speechKey, room string, sp recorderwire.Span) {
	b.mu.Lock()
	defer b.mu.Unlock()
	p := b.get(k, room)
	if len(p.spans) < recorderwire.MaxSpeechSpans {
		p.spans = append(p.spans, sp)
	}
}

// speechBatch is a batch ready to send (or spooled).
type speechBatch struct {
	ID   string
	Room string // LiveKit name
	Body recorderwire.SpeechBatch
}

// take returns the batches due at now: every room's spans and window so far; an open window goes
// on from now, a closed one is done.
func (b *speechBuf) take(now time.Time) []speechBatch {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []speechBatch
	for k, p := range b.pending {
		to := p.to
		if p.open {
			to = now
		}
		from := p.from
		if from.IsZero() { // spans without a window (the room left before a tick): an empty window
			from = to
			if from.IsZero() {
				from, to = now, now
			}
		}
		if len(p.spans) > 0 || to.After(from) {
			id, err := uuid.NewV7()
			if err == nil {
				out = append(out, speechBatch{ID: id.String(), Room: p.room, Body: recorderwire.SpeechBatch{
					Room: k.rid, Generation: k.gen, Spans: p.spans,
					Window: recorderwire.Window{From: from.UTC().Format(time.RFC3339Nano), To: to.UTC().Format(time.RFC3339Nano)}}})
			}
		}
		if p.open {
			p.from, p.spans = now, nil
			continue
		}
		delete(b.pending, k)
	}
	return out
}

// speechMode is what a room's command asked for.
func (r *room) speechMode() (speech, noAudio bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.speech, r.noAudio
}

// spans hands closed phrases to the speech buffer as spans (the short ones are not speech).
func (r *room) spans(out []phrase, meta phraseMeta) {
	k := speechKey{rid: r.rid, gen: meta.Generation}
	for i := range out {
		p := &out[i]
		if p.Short {
			continue
		}
		kind := meta.Kind
		if kind != recorderwire.KindSIP {
			kind = recorderwire.KindUser
		}
		r.m.speech.add(k, r.name, recorderwire.Span{Identity: meta.Identity, Kind: kind, Track: meta.TrackSID,
			StartedAt: p.StartedAt.UTC().Format(time.RFC3339Nano), DurationMs: max(1, p.Duration().Milliseconds())})
	}
}

// runSpeech sends the speech batches every recorderwire.SpeechEvery until ctx ends.
func (m *manager) runSpeech(ctx context.Context) {
	t := time.NewTicker(recorderwire.SpeechEvery * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			for _, b := range m.speech.take(now) {
				m.deliverSpeech(ctx, b)
			}
		}
	}
}

// flushSpeech puts what is pending into the spool (shutdown: sent after the next start).
func (m *manager) flushSpeech() {
	for _, b := range m.speech.take(time.Now()) {
		m.spoolSpeech(b)
	}
}

func (m *manager) deliverSpeech(ctx context.Context, b speechBatch) {
	body, err := json.Marshal(b.Body)
	if err != nil {
		m.met.speechBatches.WithLabelValues("error").Inc()
		return
	}
	if !m.draining.Load() {
		res, err := m.api.postSpeech(ctx, b.ID, body)
		if m.settleSpeech(res, err, b) {
			return
		}
	}
	m.spoolSpeech(b)
}

func (m *manager) spoolSpeech(b speechBatch) {
	body, err := json.Marshal(b)
	if err == nil {
		err = m.spool.storeSpeech(b.ID, body)
	}
	switch {
	case err == errSpoolFull:
		m.met.speechBatches.WithLabelValues("spool_full").Inc()
		slog.Warn("recorder: spool full, speech batch dropped", "room", b.Room, "max_mb", m.cfg.spoolMaxMB)
	case err != nil:
		m.met.speechBatches.WithLabelValues("error").Inc()
		slog.Error("recorder: spool speech batch", "room", b.Room, "err", err)
	default:
		m.met.speechBatches.WithLabelValues("spooled").Inc()
		m.met.spoolBytes.Set(float64(m.spool.Size()))
	}
}

// settleSpeech counts a batch upload's outcome; false: it must wait in the spool.
func (m *manager) settleSpeech(res upResult, err error, b speechBatch) bool {
	switch res {
	case upStored:
		m.met.speechBatches.WithLabelValues("sent").Inc()
	case upStale:
		m.met.speechBatches.WithLabelValues("stale").Inc()
		m.lost(b.Body.Room, b.Body.Generation)
	case upRejected:
		m.met.speechBatches.WithLabelValues("rejected").Inc()
		slog.Debug("recorder: the API refused a speech batch", "room", b.Room, "err", err)
	default:
		slog.Debug("recorder: speech batch later", "room", b.Room, "err", err)
		return false
	}
	return true
}

// resendSpeech sends the spooled batches; true when the API did not take something.
func (m *manager) resendSpeech(ctx context.Context) bool {
	for _, path := range m.spool.waitingSpeech(resendBatch) {
		if ctx.Err() != nil {
			return false
		}
		var b speechBatch
		raw, err := m.spool.loadSpeech(path)
		if err == nil {
			err = json.Unmarshal(raw, &b)
		}
		if err != nil {
			m.spool.removeFile(path)
			continue
		}
		body, err := json.Marshal(b.Body)
		if err != nil {
			m.spool.removeFile(path)
			continue
		}
		res, err := m.api.postSpeech(ctx, b.ID, body)
		if !m.settleSpeech(res, err, b) {
			return true
		}
		m.spool.removeFile(path)
	}
	return false
}

// postSpeech sends one batch: POST /api/internal/recorder/speech/{id}.
func (a *apiClient) postSpeech(ctx context.Context, id string, body []byte) (upResult, error) {
	ctx, cancel := context.WithTimeout(ctx, uploadTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.base+recorderwire.SpeechPath+id, bytes.NewReader(body))
	if err != nil {
		return upRejected, err
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.hc.Do(req)
	if err != nil {
		return upRetry, err
	}
	defer func() { _ = resp.Body.Close() }()
	msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
	return uploadResult(resp.StatusCode, msg)
}

// uploadResult maps the API's answer to a phrase or a batch.
func uploadResult(status int, msg []byte) (upResult, error) {
	switch status {
	case http.StatusOK, http.StatusCreated:
		return upStored, nil
	case http.StatusConflict:
		return upStale, nil
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
		return upRejected, fmt.Errorf("%d %s", status, strings.TrimSpace(string(msg)))
	}
	return upRetry, fmt.Errorf("%d %s", status, strings.TrimSpace(string(msg)))
}

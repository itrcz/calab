package conversations

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/calaba/calaba/server/internal/blob"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

const (
	// asrLease: a leased phrase comes back to the queue after this (a crashed replica).
	asrLease = 2 * time.Minute
	// asrTimeout bounds one request (phrases are ≤ 25 s; Grom answers in about a second).
	asrTimeout = time.Minute
	// asrMaxAttempts: 5xx and network failures are retried at least this many times (ADR-0181
	// §5.2) — and, past them, until the phrase is CRR_ASR_MAX_LAG old: an outage of the
	// recognizer longer than the attempts' backoff (≈ 20 min) delays the text, it does not lose it.
	asrMaxAttempts = 8
	// asrPerWorkspace: phrases one claim takes of a workspace (round robin, ADR-0181 §5.1).
	asrPerWorkspace = 2
	// suspectPrompt steers the second ask of a suspect answer to Russian.
	suspectPrompt = "Разговор на русском языке."
)

// asrClient calls an OpenAI-compatible POST {url}/v1/audio/transcriptions (Grom Voice).
type asrClient struct {
	url, model, key string
	hc              *http.Client
}

func newASRClient(url, model, key string) *asrClient {
	if model == "" {
		model = "parakeet-tdt-0.6b-v3"
	}
	return &asrClient{url: strings.TrimRight(url, "/"), model: model, key: key, hc: &http.Client{Timeout: asrTimeout}}
}

// asrError is a failed request: Status 0 = no answer (network, timeout).
type asrError struct {
	Status  int
	Timeout bool
	Msg     string
}

func (e *asrError) Error() string { return fmt.Sprintf("asr: %d %s", e.Status, e.Msg) }

// overload: the service asks to slow down (429, 503) or does not answer in time — the AIMD halves.
func (e *asrError) overload() bool {
	return e.Timeout || e.Status == http.StatusTooManyRequests || e.Status == http.StatusServiceUnavailable
}

// permanent: a 4xx other than 408/429 — the file is bad, asking again will not help.
func (e *asrError) permanent() bool {
	return e.Status >= 400 && e.Status < 500 && e.Status != http.StatusRequestTimeout && e.Status != http.StatusTooManyRequests
}

func (e *asrError) code() string {
	if e.Status == 0 {
		return "network"
	}
	return strconv.Itoa(e.Status)
}

// transcribe sends one Ogg/Opus phrase (language ru) and returns the text.
func (c *asrClient) transcribe(ctx context.Context, audio []byte, prompt string) (string, error) {
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fields := [][2]string{{"model", c.model}, {"language", "ru"}, {"response_format", "json"}}
	if prompt != "" {
		fields = append(fields, [2]string{"prompt", prompt})
	}
	for _, f := range fields {
		if err := mw.WriteField(f[0], f[1]); err != nil {
			return "", err
		}
	}
	fw, err := mw.CreateFormFile("file", "phrase.ogg")
	if err != nil {
		return "", err
	}
	if _, err := fw.Write(audio); err != nil {
		return "", err
	}
	if err := mw.Close(); err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url+"/v1/audio/transcriptions", &body) //nolint:gosec // G704: CRR_ASR_URL is operator config
	if err != nil {
		return "", &asrError{Msg: "bad CRR_ASR_URL"}
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	resp, err := c.hc.Do(req) //nolint:gosec // G704: see above
	if err != nil {
		var ne net.Error
		return "", &asrError{Timeout: errors.As(err, &ne) && ne.Timeout() || errors.Is(err, context.DeadlineExceeded), Msg: "no answer"}
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", &asrError{Status: resp.StatusCode, Msg: "reading the answer"}
	}
	if resp.StatusCode/100 != 2 {
		return "", &asrError{Status: resp.StatusCode, Msg: http.StatusText(resp.StatusCode)}
	}
	var out struct {
		Text *string `json:"text"`
	}
	if json.Unmarshal(raw, &out) != nil || out.Text == nil {
		return "", &asrError{Status: http.StatusBadGateway, Msg: "not a transcription response"}
	}
	return strings.TrimSpace(*out.Text), nil
}

// aimd is the per-replica concurrency of recognition (ADR-0181 §5.2): it starts at the ceiling,
// halves on overload, grows by one on success.
type aimd struct {
	mu       sync.Mutex
	limit    float64
	max      float64
	inflight int
	gauge    prometheus.Gauge // the limit (recognition, embeddings)
}

func newAIMD(ceiling int, gauge prometheus.Gauge) *aimd {
	a := &aimd{limit: float64(ceiling), max: float64(ceiling), gauge: gauge}
	gauge.Set(a.limit)
	return a
}

// free is how many more requests may start now.
func (a *aimd) free() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return max(0, int(a.limit)-a.inflight)
}

func (a *aimd) take(n int) {
	a.mu.Lock()
	a.inflight += n
	a.mu.Unlock()
}

// done ends one request: ok grows the limit, overload halves it (never below 1).
func (a *aimd) done(ok, overload bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.inflight--
	switch {
	case overload:
		a.limit = max(1, a.limit/2)
	case ok:
		a.limit = min(a.max, a.limit+1)
	}
	a.gauge.Set(a.limit)
}

// Suspect is the guard against Parakeet leaving Russian (ADR-0181 §5.1 (a)): the answer has
// Ukrainian letters (і ї є ґ), or it has letters and almost none of them Cyrillic — on a
// Russian-speaking workspace that is the model drifting to another language, not English terms
// (they come inside Cyrillic speech). Short answers (a few Latin letters: «OK», «API») are not
// judged.
func Suspect(text string) bool {
	letters, cyr := 0, 0
	for _, r := range text {
		if !unicode.IsLetter(r) {
			continue
		}
		switch r {
		case 'і', 'ї', 'є', 'ґ', 'І', 'Ї', 'Є', 'Ґ':
			return true
		}
		letters++
		if unicode.Is(unicode.Cyrillic, r) {
			cyr++
		}
	}
	return letters >= suspectMinLetters && float64(cyr) < 0.3*float64(letters)
}

const suspectMinLetters = 8

const (
	// noiseShortDur: a phrase shorter than this with a non-Russian (or still suspect) answer is
	// breath, keyboard or a clipped «ага», not speech.
	noiseShortDur = 3 * time.Second
	// noiseMaxWords: a foreign-language answer of this many words or fewer is noise whatever the
	// phrase length (15-20 s of keyboard noise comes back as a lone «Yeah.»).
	noiseMaxWords = 3
	// noiseMaxCyrillic: Cyrillic share of letters below which an answer counts as non-Russian.
	noiseMaxCyrillic = 0.3
)

// Noise tells that a recognized phrase is not speech (ADR-0181 §5.1): on non-speech snippets
// Parakeet (language=ru) invents English fillers («Yeah.», «Okay.»), Czech numerals or Ukrainian
// words. Such text is stored as empty, like silence. finalSuspect: this is the answer of the
// second ask and it is still suspect. Text without letters is not judged; long multi-word
// foreign text stays as it is (a real foreign-language remark).
func Noise(text string, dur time.Duration, finalSuspect bool) bool {
	if finalSuspect && dur < noiseShortDur {
		return true
	}
	letters, ru := 0, 0
	for _, r := range text {
		if !unicode.IsLetter(r) {
			continue
		}
		letters++
		switch r {
		case 'і', 'ї', 'є', 'ґ', 'І', 'Ї', 'Є', 'Ґ':
			continue
		}
		if unicode.Is(unicode.Cyrillic, r) {
			ru++
		}
	}
	if letters == 0 || float64(ru) >= noiseMaxCyrillic*float64(letters) {
		return false
	}
	return dur < noiseShortDur || len(strings.Fields(text)) <= noiseMaxWords
}

// cyrillicShare is the share of Cyrillic among letters (1 without letters).
func cyrillicShare(text string) float64 {
	letters, cyr := 0, 0
	for _, r := range text {
		if unicode.IsLetter(r) {
			letters++
			if unicode.Is(unicode.Cyrillic, r) {
				cyr++
			}
		}
	}
	if letters == 0 {
		return 1
	}
	return float64(cyr) / float64(letters)
}

// asrBackoff is the delay before the n-th attempt (n ≥ 1): 10 s doubling, at most 10 min.
func asrBackoff(n int16) time.Duration {
	d := 10 * time.Second
	for i := int16(1); i < n && d < 10*time.Minute; i++ {
		d *= 2
	}
	return min(d, 10*time.Minute)
}

// asrLoop claims due phrases up to the AIMD's free slots and recognizes them until ctx ends.
func (s *Service) asrLoop(ctx context.Context) {
	var wg sync.WaitGroup
	defer wg.Wait()
	idle := time.NewTicker(2 * time.Second)
	defer idle.Stop()
	for ctx.Err() == nil {
		n := s.aimd.free()
		var ps []sqlc.CrrPhrase
		if n > 0 {
			cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			var err error
			ps, err = s.claim(cctx, n)
			cancel()
			if err != nil && ctx.Err() == nil {
				slog.WarnContext(ctx, "crr: claim phrases", "err", err)
			}
		}
		s.aimd.take(len(ps))
		for _, p := range ps {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ok, overload := s.recognize(ctx, p)
				s.aimd.done(ok, overload)
				s.wakeASR()
			}()
		}
		if len(ps) > 0 && len(ps) == n {
			continue // more may be due
		}
		select {
		case <-ctx.Done():
		case <-s.wake:
		case <-idle.C:
		}
	}
}

// claim leases up to n due phrases.
func (s *Service) claim(ctx context.Context, n int) ([]sqlc.CrrPhrase, error) {
	return db.GuardValue(ctx, s.db, func(q *sqlc.Queries) ([]sqlc.CrrPhrase, error) {
		return q.CrrClaimPhrases(ctx, sqlc.CrrClaimPhrasesParams{LeaseSeconds: asrLease.Seconds(),
			PerWorkspace: asrPerWorkspace, Lim: int32(n)}) //nolint:gosec // ≤ CRR_ASR_CONCURRENCY
	})
}

// RecognizeDue claims the due phrases the AIMD allows and recognizes them before returning (the
// loop runs them concurrently; tests and tools step through the queue with this). It returns
// how many it claimed.
func (s *Service) RecognizeDue(ctx context.Context) (int, error) {
	if s.asr == nil {
		return 0, nil
	}
	n := s.aimd.free()
	if n == 0 {
		return 0, nil
	}
	ps, err := s.claim(ctx, n)
	if err != nil {
		return 0, err
	}
	s.aimd.take(len(ps))
	var wg sync.WaitGroup
	for _, p := range ps {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ok, overload := s.recognize(ctx, p)
			s.aimd.done(ok, overload)
		}()
	}
	wg.Wait()
	return len(ps), nil
}

// recognize asks for one leased phrase's text and stores the outcome; ok / overload feed the
// AIMD.
func (s *Service) recognize(ctx context.Context, p sqlc.CrrPhrase) (ok, overload bool) {
	res := sqlc.CrrPhraseResultParams{ID: p.ID, StartedAt: p.StartedAt, Text: p.Text, AsrModel: p.AsrModel, AsrSuspect: p.AsrSuspect, NextAt: time.Now()}
	finish := func(status string) {
		res.Status = status
		empty := status == "done" && (res.Text == nil || strings.TrimSpace(*res.Text) == "")
		if status != "pending" {
			metricASRPhrases.WithLabelValues(status).Inc()
		}
		wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		var stored int64
		if err := s.write(wctx, func(q *sqlc.Queries) (err error) { stored, err = q.CrrPhraseResult(wctx, res); return err }); err != nil {
			slog.WarnContext(ctx, "crr: store recognition", "phrase", p.ID, "err", err)
			return
		}
		if stored == 0 { // the lease ran out and another replica took the phrase: its outcome counts
			return
		}
		if status == "done" {
			recognized(p, empty)
		}
		if empty {
			// Recognized as empty: of no use (ADR-0181, note of 2026-12-16) — the phrase goes with its
			// audio now that its result has committed; what fails here, its assembly takes again.
			if _, err := s.deleteEmpty(wctx, []emptyPhrase{{id: p.ID, started: p.StartedAt, key: p.BlobKey}}); err != nil {
				slog.WarnContext(ctx, "crr: delete empty phrase", "phrase", p.ID, "err", err)
			}
			return
		}
		if status == "done" && p.Bytes == 0 && p.BlobKey != nil { // audio kept outside the quota
			if err := s.store.Delete(wctx, *p.BlobKey); err == nil {
				_ = s.write(wctx, func(q *sqlc.Queries) error {
					return q.CrrForgetTransientAudio(wctx, sqlc.CrrForgetTransientAudioParams{ID: p.ID, StartedAt: p.StartedAt})
				})
			}
		}
	}
	retry := func(why error) {
		// Failed for good only when both the attempts and CRR_ASR_MAX_LAG ran out; until then the
		// phrase stays pending (every 10 min at most) and its conversation's summary waits for it.
		if p.AsrAttempts >= asrMaxAttempts && time.Since(p.CreatedAt) >= s.cfg.ASRMaxLag {
			slog.WarnContext(ctx, "crr: recognition failed for good", "phrase", p.ID, "attempts", p.AsrAttempts, "err", why)
			finish("failed")
			return
		}
		res.NextAt = time.Now().Add(asrBackoff(p.AsrAttempts))
		finish("pending")
		metricASRPhrases.WithLabelValues("retry").Inc()
	}
	if p.BlobKey == nil { // the audio is gone (retention outran the queue)
		finish("skipped")
		return true, false
	}
	audio, err := s.readAudio(ctx, *p.BlobKey)
	if errors.Is(err, blob.ErrNotFound) {
		finish("skipped")
		return true, false
	}
	if err != nil {
		retry(err)
		return false, false
	}
	second := p.AsrSuspect && p.Text != nil // a suspect first answer: this is the one more ask
	prompt := ""
	if second {
		prompt = suspectPrompt
	}
	start := time.Now()
	text, err := s.asr.transcribe(ctx, audio, prompt)
	var ae *asrError
	if errors.As(err, &ae) {
		metricASRRequests.WithLabelValues(ae.code()).Inc()
		if ae.permanent() {
			slog.WarnContext(ctx, "crr: recognition refused the phrase", "phrase", p.ID, "status", ae.Status)
			finish("failed")
			return false, false
		}
		retry(err)
		return false, ae.overload()
	}
	if err != nil {
		retry(err)
		return false, false
	}
	metricASRRequests.WithLabelValues("200").Inc()
	if el := time.Since(start); el > 0 {
		metricRTF.Observe(float64(p.DurationMs) / 1000 / el.Seconds())
	}
	model := s.asr.model
	res.AsrModel = &model
	sus := Suspect(text)
	switch {
	case sus && !second:
		// The first answer looks like another language: kept, asked once more (ADR-0181 §5.1).
		metricASRPhrases.WithLabelValues("suspect").Inc()
		res.Text, res.AsrSuspect = &text, true
		finish("pending")
		return true, false
	case second && sus && cyrillicShare(*p.Text) > cyrillicShare(text):
		res.Text = p.Text // the first answer was the better of two suspect ones
	default:
		res.Text = &text
	}
	if Noise(*res.Text, time.Duration(p.DurationMs)*time.Millisecond, second && sus) {
		metricASRPhrases.WithLabelValues("noise").Inc()
		empty := ""
		res.Text = &empty
	}
	finish("done")
	return true, false
}

func (s *Service) readAudio(ctx context.Context, key string) ([]byte, error) {
	rc, _, err := s.store.Get(ctx, key)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rc.Close() }()
	return io.ReadAll(io.LimitReader(rc, 16<<20))
}

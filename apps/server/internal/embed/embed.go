// Package embed is the client of an OpenAI-compatible embeddings API, POST {url}/v1/embeddings
// (ADR-0186 §2): our own model or a provider is configuration (CRR_EMBED_URL, CRR_EMBED_MODEL,
// CRR_EMBED_API_KEY), not code. The texts it sends are never logged — only counts, statuses and
// times.
package embed

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

// MaxBatch is the most texts one request carries (ADR-0186 §2).
const MaxBatch = 32

var (
	metricRequests = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_embed_requests_total",
		Help: "Requests to the embeddings API by HTTP status (network = no answer)."}, []string{"code"})
	metricSeconds = promauto.NewHistogram(prometheus.HistogramOpts{Name: "calaba_crr_embed_seconds",
		Help:    "Time of one request to the embeddings API.",
		Buckets: []float64{0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30}})
)

// Client calls POST {url}/v1/embeddings.
type Client struct {
	url, model, key string
	hc              *http.Client
}

// New is a client of base URL url (without /v1), model and key ("" = no Authorization);
// timeout bounds one request.
func New(url, model, key string, timeout time.Duration) *Client {
	return &Client{url: strings.TrimRight(url, "/"), model: model, key: key, hc: &http.Client{Timeout: timeout}}
}

// Model is the model the vectors come from (it names the collection).
func (c *Client) Model() string { return c.model }

// Error is a failed request: Status 0 = no answer (network, timeout).
type Error struct {
	Status  int
	Timeout bool
	Msg     string
}

func (e *Error) Error() string { return fmt.Sprintf("embed: %d %s", e.Status, e.Msg) }

// Overload reports that the service asks to slow down (429, 503) or does not answer in time.
func (e *Error) Overload() bool {
	return e.Timeout || e.Status == http.StatusTooManyRequests || e.Status == http.StatusServiceUnavailable
}

// Permanent reports that the texts themselves were refused (400, 413, 422): the same texts will be
// refused again. Other 4xx (a wrong or expired key, a wrong path, a missing model) are
// configuration, not the texts: they are retried, or one bad key would leave the whole archive
// failed for good.
func (e *Error) Permanent() bool {
	return e.Status == http.StatusBadRequest || e.Status == http.StatusRequestEntityTooLarge || e.Status == http.StatusUnprocessableEntity
}

func (e *Error) code() string {
	if e.Status == 0 {
		return "network"
	}
	return strconv.Itoa(e.Status)
}

// Embed returns one vector per text, in order (1..MaxBatch texts).
func (c *Client) Embed(ctx context.Context, texts []string) ([][]float32, error) {
	if len(texts) == 0 || len(texts) > MaxBatch {
		return nil, fmt.Errorf("embed: %d texts, want 1..%d", len(texts), MaxBatch)
	}
	start := time.Now()
	out, err := c.embed(ctx, texts)
	metricSeconds.Observe(time.Since(start).Seconds())
	var ee *Error
	switch {
	case errors.As(err, &ee):
		metricRequests.WithLabelValues(ee.code()).Inc()
	case err == nil:
		metricRequests.WithLabelValues("200").Inc()
	}
	return out, err
}

func (c *Client) embed(ctx context.Context, texts []string) ([][]float32, error) {
	body, err := json.Marshal(struct {
		Model          string   `json:"model,omitempty"`
		Input          []string `json:"input"`
		EncodingFormat string   `json:"encoding_format"`
	}{c.model, texts, "float"})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url+"/v1/embeddings", bytes.NewReader(body)) //nolint:gosec // G704: CRR_EMBED_URL is operator config
	if err != nil {
		return nil, &Error{Msg: "bad CRR_EMBED_URL"}
	}
	req.Header.Set("Content-Type", "application/json")
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	resp, err := c.hc.Do(req) //nolint:gosec // G704: see above
	if err != nil {
		var ne net.Error
		return nil, &Error{Timeout: errors.As(err, &ne) && ne.Timeout() || errors.Is(err, context.DeadlineExceeded), Msg: "no answer"}
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return nil, &Error{Status: resp.StatusCode, Msg: "reading the answer"}
	}
	if resp.StatusCode/100 != 2 {
		return nil, &Error{Status: resp.StatusCode, Msg: http.StatusText(resp.StatusCode)}
	}
	var res struct {
		Data []struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &res) != nil || len(res.Data) != len(texts) {
		return nil, &Error{Status: http.StatusBadGateway, Msg: "not an embeddings response"}
	}
	out := make([][]float32, len(texts))
	for _, d := range res.Data {
		if d.Index < 0 || d.Index >= len(texts) || out[d.Index] != nil || len(d.Embedding) == 0 {
			return nil, &Error{Status: http.StatusBadGateway, Msg: "not an embeddings response"}
		}
		out[d.Index] = d.Embedding
	}
	dim := len(out[0])
	for _, v := range out {
		if len(v) != dim {
			return nil, &Error{Status: http.StatusBadGateway, Msg: "vectors of different sizes"}
		}
	}
	return out, nil
}

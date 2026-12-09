// Package qdrant is a thin REST client of Qdrant (ADR-0186 §3): the handful of calls the vector
// index of the archive needs — collections, payload indexes and aliases; upsert, delete (by id
// and by filter), filtered query, scroll and retrieve of points. net/http and JSON only: no SDK,
// no gRPC. The key goes in the api-key header; address and key come from the environment
// (CRR_QDRANT_URL, CRR_QDRANT_API_KEY).
package qdrant

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

var (
	metricRequests = promauto.NewCounterVec(prometheus.CounterOpts{Name: "calaba_crr_qdrant_requests_total",
		Help: "Requests to Qdrant by operation and HTTP status (network = no answer)."}, []string{"op", "code"})
	metricSeconds = promauto.NewHistogramVec(prometheus.HistogramOpts{Name: "calaba_crr_qdrant_seconds",
		Help:    "Time of one request to Qdrant by operation.",
		Buckets: []float64{0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2}}, []string{"op"})
)

// Client calls one Qdrant instance.
type Client struct {
	url, key string
	hc       *http.Client
}

// New is a client of base URL u with key ("" = none); timeout bounds one request.
func New(u, key string, timeout time.Duration) *Client {
	return &Client{url: strings.TrimRight(u, "/"), key: key, hc: &http.Client{Timeout: timeout}}
}

// Error is a failed request: Status 0 = no answer. Msg is Qdrant's own message (it never
// carries texts: points hold ids and vectors only).
type Error struct {
	Status int
	Msg    string
}

func (e *Error) Error() string { return fmt.Sprintf("qdrant: %d %s", e.Status, e.Msg) }

// NotFound reports a missing collection (or alias).
func NotFound(err error) bool {
	var e *Error
	return errors.As(err, &e) && e.Status == http.StatusNotFound
}

// do sends one request (in: JSON body or nil) and decodes the envelope's result into out (nil:
// ignored).
func (c *Client) do(ctx context.Context, op, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		raw, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(raw)
	}
	start := time.Now()
	code := "network"
	defer func() {
		metricRequests.WithLabelValues(op, code).Inc()
		metricSeconds.WithLabelValues(op).Observe(time.Since(start).Seconds())
	}()
	req, err := http.NewRequestWithContext(ctx, method, c.url+path, body) //nolint:gosec // G704: CRR_QDRANT_URL is operator config
	if err != nil {
		return &Error{Msg: "bad CRR_QDRANT_URL"}
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.key != "" {
		req.Header.Set("api-key", c.key)
	}
	resp, err := c.hc.Do(req) //nolint:gosec // G704: see above
	if err != nil {
		return &Error{Msg: "no answer"}
	}
	defer func() { _ = resp.Body.Close() }()
	code = strconv.Itoa(resp.StatusCode)
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return &Error{Status: resp.StatusCode, Msg: "reading the answer"}
	}
	var env struct {
		Result json.RawMessage `json:"result"`
		Status json.RawMessage `json:"status"`
	}
	_ = json.Unmarshal(raw, &env)
	if resp.StatusCode/100 != 2 {
		var st struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(env.Status, &st)
		if st.Error == "" {
			st.Error = http.StatusText(resp.StatusCode)
		}
		if len(st.Error) > 300 {
			st.Error = st.Error[:300]
		}
		return &Error{Status: resp.StatusCode, Msg: st.Error}
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(env.Result, out); err != nil {
		return &Error{Status: http.StatusBadGateway, Msg: "not a Qdrant answer"}
	}
	return nil
}

func coll(name string) string { return "/collections/" + url.PathEscape(name) }

// Collections are the names of every collection.
func (c *Client) Collections(ctx context.Context) ([]string, error) {
	var res struct {
		Collections []struct {
			Name string `json:"name"`
		} `json:"collections"`
	}
	if err := c.do(ctx, "collections", http.MethodGet, "/collections", nil, &res); err != nil {
		return nil, err
	}
	out := make([]string, len(res.Collections))
	for i, x := range res.Collections {
		out[i] = x.Name
	}
	return out, nil
}

// VectorSize is the size of the vectors of collection name (NotFound: no such collection).
func (c *Client) VectorSize(ctx context.Context, name string) (int, error) {
	var res struct {
		Config struct {
			Params struct {
				Vectors struct {
					Size int `json:"size"`
				} `json:"vectors"`
			} `json:"params"`
		} `json:"config"`
	}
	if err := c.do(ctx, "collection", http.MethodGet, coll(name), nil, &res); err != nil {
		return 0, err
	}
	return res.Config.Params.Vectors.Size, nil
}

// CreateCollection creates collection name of dim-sized cosine vectors (an existing one is left
// as it is).
func (c *Client) CreateCollection(ctx context.Context, name string, dim int) error {
	err := c.do(ctx, "create_collection", http.MethodPut, coll(name), map[string]any{
		"vectors": map[string]any{"size": dim, "distance": "Cosine"},
	}, nil)
	var e *Error
	if errors.As(err, &e) && e.Status == http.StatusConflict {
		return nil
	}
	return err
}

// Field schemas of payload indexes.
var (
	// Tenant is a keyword index marked as the tenant key (points of one value kept together).
	Tenant  = map[string]any{"type": "keyword", "is_tenant": true}
	UUID    = map[string]any{"type": "uuid"}
	Integer = map[string]any{"type": "integer"}
)

// CreateIndex creates the payload index of field (idempotent).
func (c *Client) CreateIndex(ctx context.Context, name, field string, schema any) error {
	return c.do(ctx, "create_index", http.MethodPut, coll(name)+"/index?wait=true",
		map[string]any{"field_name": field, "field_schema": schema}, nil)
}

// DeleteCollection drops collection name with its points and aliases.
func (c *Client) DeleteCollection(ctx context.Context, name string) error {
	return c.do(ctx, "delete_collection", http.MethodDelete, coll(name), nil, nil)
}

// Aliases maps every alias to its collection.
func (c *Client) Aliases(ctx context.Context) (map[string]string, error) {
	var res struct {
		Aliases []struct {
			Alias      string `json:"alias_name"`
			Collection string `json:"collection_name"`
		} `json:"aliases"`
	}
	if err := c.do(ctx, "aliases", http.MethodGet, "/aliases", nil, &res); err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, a := range res.Aliases {
		out[a.Alias] = a.Collection
	}
	return out, nil
}

// SetAlias points alias at collection in one request (the old target, if any, atomically).
func (c *Client) SetAlias(ctx context.Context, alias, collection string, exists bool) error {
	var actions []any
	if exists {
		actions = append(actions, map[string]any{"delete_alias": map[string]any{"alias_name": alias}})
	}
	actions = append(actions, map[string]any{"create_alias": map[string]any{"collection_name": collection, "alias_name": alias}})
	return c.do(ctx, "aliases", http.MethodPost, "/collections/aliases", map[string]any{"actions": actions}, nil)
}

// Point is a point to upsert.
type Point struct {
	ID      uuid.UUID      `json:"id"`
	Vector  []float32      `json:"vector"`
	Payload map[string]any `json:"payload"`
}

// Upsert writes points (waits until they are searchable).
func (c *Client) Upsert(ctx context.Context, name string, points []Point) error {
	return c.do(ctx, "upsert", http.MethodPut, coll(name)+"/points?wait=true", map[string]any{"points": points}, nil)
}

// Delete deletes the points of ids (a missing one is no error).
func (c *Client) Delete(ctx context.Context, name string, ids []uuid.UUID) error {
	return c.do(ctx, "delete", http.MethodPost, coll(name)+"/points/delete?wait=true", map[string]any{"points": ids}, nil)
}

// DeleteWhere deletes the points that match f.
func (c *Client) DeleteWhere(ctx context.Context, name string, f Filter) error {
	return c.do(ctx, "delete", http.MethodPost, coll(name)+"/points/delete?wait=true", map[string]any{"filter": f}, nil)
}

// Filter is a Qdrant filter: every Must condition and, when Should is not empty, at least one of
// Should.
type Filter struct {
	Must   []any `json:"must,omitempty"`
	Should []any `json:"should,omitempty"`
}

// Any is the condition that payload field key is one of values.
func Any(key string, values []string) any {
	return map[string]any{"key": key, "match": map[string]any{"any": values}}
}

// Range is the condition gte ≤ key < lt on an integer field (nil: unbounded).
func Range(key string, gte, lt *int64) any {
	r := map[string]any{}
	if gte != nil {
		r["gte"] = *gte
	}
	if lt != nil {
		r["lt"] = *lt
	}
	return map[string]any{"key": key, "range": r}
}

// Scored is a point found and its similarity.
type Scored struct {
	ID    uuid.UUID `json:"id"`
	Score float64   `json:"score"`
}

// Query returns the points nearest to vector among those f lets through, best first, skipping
// offset of them.
func (c *Client) Query(ctx context.Context, name string, vector []float32, f Filter, limit, offset int) ([]Scored, error) {
	var res struct {
		Points []Scored `json:"points"`
	}
	err := c.do(ctx, "query", http.MethodPost, coll(name)+"/points/query", map[string]any{
		"query": vector, "filter": f, "limit": limit, "offset": offset, "with_payload": false, "with_vector": false,
	}, &res)
	return res.Points, err
}

// Scroll lists the ids of the points that f lets through, a page of limit at a time from offset
// (nil: the first); next is nil after the last page.
func (c *Client) Scroll(ctx context.Context, name string, f Filter, limit int, offset *uuid.UUID) (ids []uuid.UUID, next *uuid.UUID, err error) {
	in := map[string]any{"limit": limit, "with_payload": false, "with_vector": false}
	if len(f.Must) > 0 || len(f.Should) > 0 {
		in["filter"] = f
	}
	if offset != nil {
		in["offset"] = *offset
	}
	var res struct {
		Points []struct {
			ID uuid.UUID `json:"id"`
		} `json:"points"`
		Next *uuid.UUID `json:"next_page_offset"`
	}
	if err := c.do(ctx, "scroll", http.MethodPost, coll(name)+"/points/scroll", in, &res); err != nil {
		return nil, nil, err
	}
	for _, p := range res.Points {
		ids = append(ids, p.ID)
	}
	return ids, res.Next, nil
}

// Retrieve returns which of ids have a point.
func (c *Client) Retrieve(ctx context.Context, name string, ids []uuid.UUID) ([]uuid.UUID, error) {
	var res []struct {
		ID uuid.UUID `json:"id"`
	}
	if err := c.do(ctx, "retrieve", http.MethodPost, coll(name)+"/points", map[string]any{
		"ids": ids, "with_payload": false, "with_vector": false,
	}, &res); err != nil {
		return nil, err
	}
	out := make([]uuid.UUID, len(res))
	for i, p := range res {
		out[i] = p.ID
	}
	return out, nil
}

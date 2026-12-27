//go:build integration

package app_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

// The latency metric (and the request log, which shares the value) must name the route the
// mux matched. It did not while a middleware between httpx.Observe and the mux passed a copy
// of the request downstream (CBF-350), so this goes through the real chain of app.New.
func TestRequestMetricRouteLabel(t *testing.T) {
	const route = "/api/workspaces/{id}"
	// Samples of one series; no token, so 401 from the auth layer of the matched route.
	samples := func() uint64 {
		t.Helper()
		mfs, err := prometheus.DefaultGatherer.Gather()
		if err != nil {
			t.Fatal(err)
		}
		var n uint64
		for _, mf := range mfs {
			if mf.GetName() != "calaba_http_request_duration_seconds" {
				continue
			}
			for _, m := range mf.GetMetric() {
				labels := map[string]string{}
				for _, l := range m.GetLabel() {
					labels[l.GetName()] = l.GetValue()
				}
				if labels["method"] == http.MethodGet && labels["route"] == route && labels["status"] == "401" {
					n += m.GetHistogram().GetSampleCount()
				}
			}
		}
		return n
	}
	before := samples()
	(&client{t: t}).must(http.StatusUnauthorized, http.MethodGet, "/api/workspaces/00000000-0000-0000-0000-000000000001", nil, nil)
	// Observe records after the response is written, so the client may be back first.
	deadline := time.Now().Add(2 * time.Second)
	for samples() == before && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := samples(); got <= before {
		t.Fatalf("no sample with route=%q: %d before, %d after", route, before, got)
	}
}

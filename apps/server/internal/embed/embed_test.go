package embed

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestEmbed(t *testing.T) {
	var got struct {
		Model string   `json:"model"`
		Input []string `json:"input"`
	}
	var auth, path string
	status := http.StatusOK
	body := `{"data":[{"index":1,"embedding":[0,1]},{"index":0,"embedding":[1,0]}]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth, path = r.Header.Get("Authorization"), r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&got)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	defer srv.Close()
	c := New(srv.URL+"/", "bge-m3", "k", time.Second)
	v, err := c.Embed(context.Background(), []string{"а", "б"})
	if err != nil || len(v) != 2 || v[0][0] != 1 || v[1][1] != 1 {
		t.Fatalf("vectors by index: %v %v", v, err)
	}
	if path != "/v1/embeddings" || auth != "Bearer k" || got.Model != "bge-m3" || len(got.Input) != 2 {
		t.Fatalf("request: %s %q %+v", path, auth, got)
	}
	if _, err := c.Embed(context.Background(), make([]string, MaxBatch+1)); err == nil {
		t.Fatal("a batch over MaxBatch must be refused")
	}
	for _, c2 := range []struct {
		status         int
		body           string
		perm, overload bool
	}{
		{429, "", false, true},
		{503, "", false, true},
		{400, `{"error":"too long"}`, true, false},
		{413, "", true, false},
		{401, "", false, false}, // configuration, not the texts: retried
		{404, "", false, false},
		{500, "", false, false},
		{200, `{"data":[{"index":0,"embedding":[1]}]}`, false, false}, // one vector for two texts
		{200, `{"data":[{"index":0,"embedding":[1]},{"index":1,"embedding":[1,2]}]}`, false, false}, // different sizes
	} {
		status, body = c2.status, c2.body
		_, err := c.Embed(context.Background(), []string{"а", "б"})
		var e *Error
		if !errors.As(err, &e) || e.Permanent() != c2.perm || e.Overload() != c2.overload {
			t.Errorf("%d %s: %v", c2.status, c2.body, err)
		}
	}
	// No answer in time: an overload (the AIMD halves).
	slow := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { time.Sleep(200 * time.Millisecond) }))
	defer slow.Close()
	_, err = New(slow.URL, "m", "", 50*time.Millisecond).Embed(context.Background(), []string{"а"})
	var e *Error
	if !errors.As(err, &e) || !e.Overload() || e.Status != 0 {
		t.Fatalf("timeout: %v", err)
	}
}

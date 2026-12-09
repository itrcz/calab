package qdrant

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestClient: the requests the client sends and how it reads Qdrant's envelope.
func TestClient(t *testing.T) {
	type call struct{ method, path, key, body string }
	var calls []call
	answer := map[string]string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		calls = append(calls, call{r.Method, r.URL.RequestURI(), r.Header.Get("api-key"), string(b)})
		a, ok := answer[r.Method+" "+r.URL.Path]
		switch {
		case !ok:
			_, _ = w.Write([]byte(`{"result":true,"status":"ok"}`))
		case strings.HasPrefix(a, "!"):
			code := http.StatusNotFound
			if strings.HasPrefix(a, "!409") {
				code = http.StatusConflict
			}
			w.WriteHeader(code)
			_, _ = w.Write([]byte(`{"status":{"error":"` + a[4:] + `"}}`))
		default:
			_, _ = w.Write([]byte(`{"result":` + a + `,"status":"ok"}`))
		}
	}))
	defer srv.Close()
	c := New(srv.URL+"/", "secret", time.Second)
	ctx := context.Background()
	id1, id2 := uuid.New(), uuid.New()

	answer["PUT /collections/c_m"] = "!409already exists"
	if err := c.CreateCollection(ctx, "c_m", 4); err != nil {
		t.Fatalf("an existing collection is no error: %v", err)
	}
	if calls[0].key != "secret" || calls[0].method != "PUT" || !strings.Contains(calls[0].body, `"distance":"Cosine"`) || !strings.Contains(calls[0].body, `"size":4`) {
		t.Fatalf("create: %+v", calls[0])
	}
	answer["POST /collections/c_m/points/query"] = `{"points":[{"id":"` + id1.String() + `","score":0.9},{"id":"` + id2.String() + `","score":0.5}]}`
	f := Filter{Must: []any{Any("workspace_id", []string{"w"}), Range("started_at", ptr(int64(10)), nil), Filter{Should: []any{Any("room_id", []string{"r"})}}}}
	got, err := c.Query(ctx, "c_m", []float32{1, 0}, f, 50, 100)
	if err != nil || len(got) != 2 || got[0].ID != id1 {
		t.Fatalf("query: %v %v", got, err)
	}
	var q map[string]any
	_ = json.Unmarshal([]byte(calls[1].body), &q)
	if q["limit"] != float64(50) || q["offset"] != float64(100) || q["with_payload"] != false {
		t.Fatalf("query body: %s", calls[1].body)
	}
	if !strings.Contains(calls[1].body, `"must":[{"key":"workspace_id","match":{"any":["w"]}},{"key":"started_at","range":{"gte":10}},{"should":[{"key":"room_id","match":{"any":["r"]}}]}]`) {
		t.Fatalf("filter: %s", calls[1].body)
	}
	answer["POST /collections/gone/points/delete"] = "!404Collection `gone` doesn't exist!"
	if err := c.Delete(ctx, "gone", []uuid.UUID{id1}); !NotFound(err) {
		t.Fatalf("delete from a missing collection: %v", err)
	}
	if !strings.HasSuffix(calls[2].path, "?wait=true") {
		t.Fatalf("delete waits: %s", calls[2].path)
	}
	answer["POST /collections/c_m/points/scroll"] = `{"points":[{"id":"` + id1.String() + `"}],"next_page_offset":"` + id2.String() + `"}`
	ids, next, err := c.Scroll(ctx, "c_m", Filter{}, 1, nil)
	if err != nil || len(ids) != 1 || next == nil || *next != id2 {
		t.Fatalf("scroll: %v %v %v", ids, next, err)
	}
	answer["POST /collections/c_m/points"] = `[{"id":"` + id2.String() + `"}]`
	if have, err := c.Retrieve(ctx, "c_m", []uuid.UUID{id1, id2}); err != nil || len(have) != 1 || have[0] != id2 {
		t.Fatalf("retrieve: %v %v", have, err)
	}
	answer["GET /aliases"] = `{"aliases":[{"alias_name":"c","collection_name":"c_old"}]}`
	if a, err := c.Aliases(ctx); err != nil || a["c"] != "c_old" {
		t.Fatalf("aliases: %v %v", a, err)
	}
	n := len(calls)
	if err := c.SetAlias(ctx, "c", "c_m", true); err != nil || !strings.Contains(calls[n].body, `"delete_alias"`) || !strings.Contains(calls[n].body, `"create_alias"`) {
		t.Fatalf("switch the alias: %+v %v", calls[n], err)
	}
	// No answer: an error with status 0.
	if err := New("http://127.0.0.1:1", "", 100*time.Millisecond).DeleteCollection(ctx, "x"); err == nil || NotFound(err) {
		t.Fatalf("no answer: %v", err)
	}
}

func ptr[T any](v T) *T { return &v }

// Package qdranttest is an in-memory stand-in for Qdrant's REST API in tests — the calls package
// qdrant makes. It is deliberately hostile: a query IGNORES its filter and returns the nearest
// points of the whole collection (other workspaces, rooms the reader may not see, deleted
// chunks), so a test through it proves that nothing reaches the reader without the check in
// Postgres. Tests of the filter itself run against a real Qdrant (TEST_QDRANT_URL).
package qdranttest

import (
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
)

// Server is the fake Qdrant.
type Server struct {
	*httptest.Server
	mu      sync.Mutex
	colls   map[string]*collection
	aliases map[string]string
	down    bool
}

type collection struct {
	size   int
	points map[string]point
}

type point struct {
	vector  []float64
	payload map[string]any
}

// New starts the fake (closed by the caller).
func New() *Server {
	s := &Server{colls: map[string]*collection{}, aliases: map[string]string{}}
	s.Server = httptest.NewServer(http.HandlerFunc(s.serve))
	return s
}

// Down makes every request answer 503 (true) or work again (false).
func (s *Server) Down(down bool) {
	s.mu.Lock()
	s.down = down
	s.mu.Unlock()
}

// Points are the ids of the points of collection (or alias) name.
func (s *Server) Points(name string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.coll(name)
	if c == nil {
		return nil
	}
	var out []string
	for id := range c.points {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// Put stores a point directly (a test plants one: a point with no chunk, another workspace's…).
func (s *Server) Put(name, id string, vector []float32, payload map[string]any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.coll(name)
	v := make([]float64, len(vector))
	for i, x := range vector {
		v[i] = float64(x)
	}
	c.points[id] = point{v, payload}
}

func (s *Server) coll(name string) *collection {
	if a, ok := s.aliases[name]; ok {
		name = a
	}
	return s.colls[name]
}

func write(w http.ResponseWriter, status int, result any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if status/100 != 2 {
		_ = json.NewEncoder(w).Encode(map[string]any{"status": map[string]any{"error": result}})
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"result": result, "status": "ok"})
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.down {
		write(w, http.StatusServiceUnavailable, "down")
		return
	}
	var in map[string]json.RawMessage
	_ = json.NewDecoder(r.Body).Decode(&in)
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/aliases":
		var out []map[string]string
		for a, c := range s.aliases {
			out = append(out, map[string]string{"alias_name": a, "collection_name": c})
		}
		write(w, 200, map[string]any{"aliases": out})
	case r.Method == http.MethodGet && r.URL.Path == "/collections":
		var out []map[string]string
		for n := range s.colls {
			out = append(out, map[string]string{"name": n})
		}
		write(w, 200, map[string]any{"collections": out})
	case r.Method == http.MethodPost && r.URL.Path == "/collections/aliases":
		var actions []map[string]map[string]string
		_ = json.Unmarshal(in["actions"], &actions)
		for _, a := range actions {
			if d, ok := a["delete_alias"]; ok {
				delete(s.aliases, d["alias_name"])
			}
			if c, ok := a["create_alias"]; ok {
				s.aliases[c["alias_name"]] = c["collection_name"]
			}
		}
		write(w, 200, true)
	case len(parts) == 2 && parts[0] == "collections":
		s.collection(w, r, parts[1], in)
	case len(parts) >= 3 && parts[0] == "collections":
		c := s.coll(parts[1])
		if c == nil {
			write(w, http.StatusNotFound, "Collection `"+parts[1]+"` doesn't exist!")
			return
		}
		s.points(w, r, c, strings.Join(parts[2:], "/"), in)
	default:
		write(w, http.StatusNotFound, "no such route")
	}
}

func (s *Server) collection(w http.ResponseWriter, r *http.Request, name string, in map[string]json.RawMessage) {
	switch r.Method {
	case http.MethodPut:
		if s.colls[name] != nil {
			write(w, http.StatusConflict, "Collection `"+name+"` already exists!")
			return
		}
		var v struct {
			Size int `json:"size"`
		}
		_ = json.Unmarshal(in["vectors"], &v)
		s.colls[name] = &collection{size: v.Size, points: map[string]point{}}
		write(w, 200, true)
	case http.MethodGet:
		c := s.coll(name)
		if c == nil {
			write(w, http.StatusNotFound, "Collection `"+name+"` doesn't exist!")
			return
		}
		write(w, 200, map[string]any{"config": map[string]any{"params": map[string]any{"vectors": map[string]any{"size": c.size}}}})
	case http.MethodDelete:
		delete(s.colls, name)
		for a, c := range s.aliases {
			if c == name {
				delete(s.aliases, a)
			}
		}
		write(w, 200, true)
	}
}

func (s *Server) points(w http.ResponseWriter, r *http.Request, c *collection, op string, in map[string]json.RawMessage) {
	switch {
	case op == "index":
		write(w, 200, map[string]any{"status": "completed"})
	case op == "points" && r.Method == http.MethodPut:
		var pts []struct {
			ID      string         `json:"id"`
			Vector  []float64      `json:"vector"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.Unmarshal(in["points"], &pts)
		for _, p := range pts {
			if len(p.Vector) != c.size {
				write(w, http.StatusBadRequest, "wrong vector size")
				return
			}
			c.points[p.ID] = point{p.Vector, p.Payload}
		}
		write(w, 200, map[string]any{"status": "completed"})
	case op == "points" && r.Method == http.MethodPost: // retrieve
		var ids []string
		_ = json.Unmarshal(in["ids"], &ids)
		var out []map[string]string
		for _, id := range ids {
			if _, ok := c.points[id]; ok {
				out = append(out, map[string]string{"id": id})
			}
		}
		write(w, 200, out)
	case op == "points/delete":
		var ids []string
		_ = json.Unmarshal(in["points"], &ids)
		for _, id := range ids {
			delete(c.points, id)
		}
		var f struct {
			Must []struct {
				Key   string `json:"key"`
				Match struct {
					Any []string `json:"any"`
				} `json:"match"`
			} `json:"must"`
		}
		if raw, ok := in["filter"]; ok && json.Unmarshal(raw, &f) == nil && len(f.Must) == 1 && f.Must[0].Key == "workspace_id" {
			for id, p := range c.points {
				for _, ws := range f.Must[0].Match.Any {
					if p.payload["workspace_id"] == ws {
						delete(c.points, id)
					}
				}
			}
		}
		write(w, 200, map[string]any{"status": "completed"})
	case op == "points/query":
		// The filter is ignored on purpose (see the package comment).
		var q []float64
		var limit, offset int
		_ = json.Unmarshal(in["query"], &q)
		_ = json.Unmarshal(in["limit"], &limit)
		_ = json.Unmarshal(in["offset"], &offset)
		type scored struct {
			ID    string  `json:"id"`
			Score float64 `json:"score"`
		}
		var all []scored
		for id, p := range c.points {
			all = append(all, scored{id, cosine(q, p.vector)})
		}
		sort.Slice(all, func(i, j int) bool {
			if all[i].Score != all[j].Score {
				return all[i].Score > all[j].Score
			}
			return all[i].ID < all[j].ID
		})
		all = all[min(offset, len(all)):]
		write(w, 200, map[string]any{"points": all[:min(limit, len(all))]})
	case op == "points/scroll":
		var ids []string
		for id := range c.points {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		var out []map[string]string
		for _, id := range ids {
			out = append(out, map[string]string{"id": id})
		}
		write(w, 200, map[string]any{"points": out, "next_page_offset": nil})
	default:
		write(w, http.StatusNotFound, "no such route")
	}
}

func cosine(a, b []float64) float64 {
	var dot, na, nb float64
	for i := range min(len(a), len(b)) {
		dot += a[i] * b[i]
		na += a[i] * a[i]
		nb += b[i] * b[i]
	}
	if na == 0 || nb == 0 {
		return 0
	}
	return dot / math.Sqrt(na*nb)
}

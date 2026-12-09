// Package embedtest is a fake OpenAI-compatible embeddings API for tests: a bag of word stems
// hashed into Dim dimensions, so texts that share words are near and texts that share none are
// orthogonal — enough to tell what a search by meaning found.
package embedtest

import (
	"encoding/json"
	"hash/fnv"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"unicode"
)

// Dim is the size of the fake vectors.
const Dim = 256

// Server is the fake API (POST /v1/embeddings).
type Server struct {
	*httptest.Server
	mu     sync.Mutex
	inputs []string
	fail   int
}

// New starts the fake API (closed by the caller).
func New() *Server {
	s := &Server{}
	s.Server = httptest.NewServer(http.HandlerFunc(s.serve))
	return s
}

// Fail makes every request answer status (0: work again).
func (s *Server) Fail(status int) {
	s.mu.Lock()
	s.fail = status
	s.mu.Unlock()
}

// Inputs are the texts embedded since the last call, in order.
func (s *Server) Inputs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := s.inputs
	s.inputs = nil
	return out
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Input []string `json:"input"`
	}
	if r.Method != http.MethodPost || r.URL.Path != "/v1/embeddings" || json.NewDecoder(r.Body).Decode(&in) != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	fail := s.fail
	if fail == 0 {
		s.inputs = append(s.inputs, in.Input...)
	}
	s.mu.Unlock()
	if fail != 0 {
		http.Error(w, "fail", fail)
		return
	}
	type item struct {
		Index     int       `json:"index"`
		Embedding []float32 `json:"embedding"`
	}
	var out struct {
		Data []item `json:"data"`
	}
	for i, t := range in.Input {
		out.Data = append(out.Data, item{i, Vector(t)})
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(out)
}

// Vector is the fake vector of text: its word stems (the first 5 letters) hashed, normalized.
func Vector(text string) []float32 {
	v := make([]float64, Dim)
	for _, w := range strings.FieldsFunc(strings.ToLower(text), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }) {
		if r := []rune(w); len(r) > 5 {
			w = string(r[:5])
		}
		h := fnv.New32a()
		_, _ = h.Write([]byte(w))
		v[h.Sum32()%Dim]++
	}
	n := 0.0
	for _, x := range v {
		n += x * x
	}
	out := make([]float32, Dim)
	if n == 0 {
		out[0] = 1
		return out
	}
	for i, x := range v {
		out[i] = float32(x / math.Sqrt(n))
	}
	return out
}

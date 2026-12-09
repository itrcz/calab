package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The measures on a fake API: the asker's token goes with the question, recall@k / hit@k / MRR
// count expected remarks and conversations, a question without an answer counts as «empty».
func TestRAGEval(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req searchRequest
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &req)
		if r.URL.Path != "/api/conversations/search" || r.Header.Get("Authorization") != "Bearer tok-anna" || req.Limit != 12 {
			http.Error(w, "bad", http.StatusBadRequest)
			return
		}
		if req.Mode == "CONVERSATION_SEARCH_MODE_MEANING" { // the vector branch is down: by words
			_, _ = io.WriteString(w, `{"hits":[],"semantic":false}`)
			return
		}
		switch req.Query {
		case "релиз": // the expected remark at rank 2, the second expected one nowhere
			_, _ = io.WriteString(w, `{"hits":[{"conversation":{"id":"c1"},"remarks":[{"id":"r1"}]},{"conversation":{"id":"c2"},"remarks":[{"id":"r2"},{"id":"r3"}]}]}`)
		case "бюджет": // the expected conversation at rank 1
			_, _ = io.WriteString(w, `{"hits":[{"conversation":{"id":"c9"},"remarks":[{"id":"r9"}]}]}`)
		default:
			_, _ = io.WriteString(w, `{"hits":[]}`)
		}
	}))
	defer srv.Close()
	dir := t.TempDir()
	qpath := filepath.Join(dir, "q.jsonl")
	if err := os.WriteFile(qpath, []byte(strings.Join([]string{
		`# a comment`,
		`{"id":"a","type":"decision","asker":"anna","query":"релиз","expect":{"remarks":["r2","r7"]}}`,
		``,
		`{"id":"b","type":"fact","asker":"anna","query":"бюджет","expect":{"conversations":["c9"]}}`,
		`{"id":"c","type":"none","asker":"anna","query":"ничего","no_answer":true}`,
	}, "\n")), 0o600); err != nil {
		t.Fatal(err)
	}
	qs, err := readQuestions(qpath)
	if err != nil || len(qs) != 3 {
		t.Fatalf("%d %v", len(qs), err)
	}
	cuts, err := parseCuts("12,1")
	if err != nil || len(cuts) != 2 || cuts[0] != 1 {
		t.Fatalf("%v %v", cuts, err)
	}
	var rs []result
	for _, q := range qs {
		resp, err := search(srv.Client(), srv.URL, "tok-anna", q, 12, "hybrid")
		if err != nil {
			t.Fatal(err)
		}
		rs = append(rs, score(q, resp, cuts))
	}
	if r := rs[0]; r.Rank != 2 || r.Recall["1"] != 0 || r.Recall["12"] != 0.5 || r.Hit["1"] || !r.Hit["12"] {
		t.Fatalf("a: %+v", r)
	}
	if r := rs[1]; r.Rank != 1 || r.Recall["1"] != 1 || !r.Hit["1"] {
		t.Fatalf("b: %+v", r)
	}
	if r := rs[2]; r.Answerable || r.Hits != 0 {
		t.Fatalf("c: %+v", r)
	}
	var out strings.Builder
	report(&out, rs, cuts)
	// all: recall@1 (0+1)/2, hit@1 1/2, recall@12 (0.5+1)/2, hit@12 2/2, MRR (1/2+1)/2, 1 of 1 no-answer empty.
	if !strings.Contains(out.String(), "all\t3\t2\t0.500\t0.500\t0.750\t1.000\t0.750\t1/1\t0\t0") {
		t.Fatalf("report:\n%s", out.String())
	}
	// By meaning with the vector branch down: counted as lexical.
	if resp, err := search(srv.Client(), srv.URL, "tok-anna", qs[0], 12, "meaning"); err != nil || resp.Semantic {
		t.Fatalf("meaning: %v %v", resp, err)
	}
	if ms, err := parseModes("all"); err != nil || len(ms) != 3 {
		t.Fatalf("modes: %v %v", ms, err)
	}
	if _, err := parseModes("words,vectors"); err == nil {
		t.Fatal("an unknown mode")
	}
	if _, err := search(srv.Client(), srv.URL, "wrong", qs[0], 12, "words"); err == nil || !strings.Contains(err.Error(), "HTTP 400") {
		t.Fatalf("a refused request: %v", err)
	}
	if _, err := parseCuts("0,60"); err == nil {
		t.Fatal("cuts out of range")
	}
}

// Command rag-eval measures the search of RAG over recorded conversations (ADR-0186 §7): it asks
// POST /api/conversations/search every question of a set with the token of the person who wrote
// it (their rights take part in the measure) and reports recall@k, hit@k and MRR, overall and by
// question type, plus the latency — for each branch asked: by words, by meaning, or both merged
// (ADR-0186 step 3).
//
// The set holds other people's remarks: it is never kept in the repository. Usage:
//
//	go run ./cmd/rag-eval -base https://app.example -questions ~/rag/questions.jsonl -tokens ~/rag/tokens.json [-k 5,12,50] [-mode all] [-out results.jsonl]
//
// -mode: hybrid (default: both branches merged, as the app asks), words, meaning, or a comma list
// (all = words,meaning,hybrid) — one report per mode, the same questions. A mode with meaning
// whose answer says semantic = false (the vector branch is not configured or failed) is counted
// in the «lexical» column: its numbers are then those of words.
//
// questions.jsonl — one JSON object a line (blank lines and lines starting with # are skipped):
//
//	{"id": "q1", "type": "decision", "asker": "anna",
//	 "query": "что решили по релизу на прошлой неделе",
//	 "workspace_id": "…", "room_id": "…", "from": "2026-12-01T00:00:00Z", "to": "…", "people": ["<user id>"],
//	 "expect": {"remarks": ["<remark id>", …], "conversations": ["<conversation id>", …]}}
//
// Only id, asker and query are required. expect.remarks — the remarks that answer the question
// (ids from GET /api/conversations/{id}); expect.conversations — when the answer is a whole
// conversation rather than given remarks (a hit of that conversation counts). Neither (or
// "no_answer": true) — a question without an answer in the archive: it does not count in recall
// or MRR, the report gives the share of them that found nothing. type is free text (decision,
// promise, fact, person+period, paraphrase, none…): the report groups by it.
//
// tokens.json — the askers' tokens: {"anna": "<bearer token>", …} (a session token of the person;
// keep the file next to the other secrets).
//
// recall@k: the share of a question's expected items found in its top k hits, averaged over the
// answerable questions; hit@k: the share of them with at least one expected item in the top k;
// MRR: the mean of 1/rank of the first hit with an expected item (0 when none in the top
// max(k)). An item is a remark of a hit (expect.remarks) or the hit's conversation
// (expect.conversations).
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

type question struct {
	ID          string   `json:"id"`
	Type        string   `json:"type"`
	Asker       string   `json:"asker"`
	Query       string   `json:"query"`
	WorkspaceID string   `json:"workspace_id"`
	RoomID      string   `json:"room_id"`
	From        string   `json:"from"`
	To          string   `json:"to"`
	People      []string `json:"people"`
	NoAnswer    bool     `json:"no_answer"`
	Expect      struct {
		Remarks       []string `json:"remarks"`
		Conversations []string `json:"conversations"`
	} `json:"expect"`
}

func (q question) answerable() bool {
	return !q.NoAnswer && (len(q.Expect.Remarks) > 0 || len(q.Expect.Conversations) > 0)
}

// searchRequest is SearchConversationsRequest as JSON (lowerCamelCase, as the API reads it).
type searchRequest struct {
	Query       string   `json:"query"`
	WorkspaceID string   `json:"workspaceId,omitempty"`
	RoomID      string   `json:"roomId,omitempty"`
	From        string   `json:"from,omitempty"`
	To          string   `json:"to,omitempty"`
	People      []string `json:"people,omitempty"`
	Limit       int      `json:"limit"`
	Mode        string   `json:"mode,omitempty"`
}

// modes are the -mode values and their SearchConversationsRequest.mode.
var modes = map[string]string{"hybrid": "", "words": "CONVERSATION_SEARCH_MODE_WORDS", "meaning": "CONVERSATION_SEARCH_MODE_MEANING"}

func parseModes(s string) ([]string, error) {
	if s == "all" {
		return []string{"words", "meaning", "hybrid"}, nil
	}
	var out []string
	for _, f := range strings.Split(s, ",") {
		f = strings.TrimSpace(f)
		if _, ok := modes[f]; !ok {
			return nil, fmt.Errorf("-mode: %q is not hybrid, words, meaning or all", f)
		}
		if !slices.Contains(out, f) {
			out = append(out, f)
		}
	}
	return out, nil
}

type searchResponse struct {
	Hits []struct {
		Conversation struct {
			ID string `json:"id"`
		} `json:"conversation"`
		Remarks []struct {
			ID string `json:"id"`
		} `json:"remarks"`
		Score float64 `json:"score"`
	} `json:"hits"`
	Semantic bool `json:"semantic"`
}

// result is one question's outcome (written to -out).
type result struct {
	Mode       string             `json:"mode"`
	ID         string             `json:"id"`
	Type       string             `json:"type"`
	Answerable bool               `json:"answerable"`
	Hits       int                `json:"hits"`
	Recall     map[string]float64 `json:"recall,omitempty"`
	Hit        map[string]bool    `json:"hit,omitempty"`
	Rank       int                `json:"rank"` // of the first relevant hit, 0 = none
	Millis     float64            `json:"ms"`
	Lexical    bool               `json:"lexical,omitempty"` // asked by meaning, answered by words (semantic = false)
	Error      string             `json:"error,omitempty"`
}

func main() {
	base := flag.String("base", "", "the API origin, e.g. https://app.example")
	qpath := flag.String("questions", "", "the question set (JSON Lines), outside the repository")
	tpath := flag.String("tokens", "", "the askers' tokens (JSON object asker → token)")
	ks := flag.String("k", "5,12,50", "the cut-offs of recall@k and hit@k (at most 50)")
	out := flag.String("out", "", "write every question's result here (JSON Lines)")
	timeout := flag.Duration("timeout", 30*time.Second, "time of one request")
	mode := flag.String("mode", "hybrid", "the branches: hybrid, words, meaning, a comma list, or all")
	flag.Parse()
	if *base == "" || *qpath == "" || *tpath == "" {
		flag.Usage()
		os.Exit(2)
	}
	cuts, err := parseCuts(*ks)
	if err != nil {
		fail(err)
	}
	ms, err := parseModes(*mode)
	if err != nil {
		fail(err)
	}
	qs, err := readQuestions(*qpath)
	if err != nil {
		fail(err)
	}
	tokens := map[string]string{}
	if b, err := os.ReadFile(*tpath); err != nil {
		fail(err)
	} else if err := json.Unmarshal(b, &tokens); err != nil {
		fail(fmt.Errorf("%s: %w", *tpath, err))
	}
	client := &http.Client{Timeout: *timeout}
	var all []result
	for i, m := range ms {
		var results []result
		for _, q := range qs {
			tok, ok := tokens[q.Asker]
			if !ok {
				fail(fmt.Errorf("question %s: no token of asker %q", q.ID, q.Asker))
			}
			start := time.Now()
			resp, err := search(client, strings.TrimSuffix(*base, "/"), tok, q, cuts[len(cuts)-1], m)
			r := score(q, resp, cuts)
			r.Mode = m
			r.Millis = float64(time.Since(start).Microseconds()) / 1000
			r.Lexical = resp != nil && m != "words" && !resp.Semantic
			if err != nil {
				r.Error = err.Error()
			}
			results = append(results, r)
		}
		if i > 0 {
			_, _ = fmt.Fprintln(os.Stdout)
		}
		_, _ = fmt.Fprintf(os.Stdout, "mode %s\n", m)
		report(os.Stdout, results, cuts)
		all = append(all, results...)
	}
	if *out != "" {
		if err := writeResults(*out, all); err != nil {
			fail(err)
		}
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "rag-eval:", err)
	os.Exit(1)
}

func parseCuts(s string) ([]int, error) {
	var out []int
	for _, f := range strings.Split(s, ",") {
		k, err := strconv.Atoi(strings.TrimSpace(f))
		if err != nil || k < 1 || k > 50 {
			return nil, fmt.Errorf("-k: %q is not 1..50", f)
		}
		out = append(out, k)
	}
	slices.Sort(out)
	return slices.Compact(out), nil
}

func readQuestions(path string) ([]question, error) {
	f, err := os.Open(path) //nolint:gosec // the operator's own file
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	var out []question
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1<<20)
	for n := 1; sc.Scan(); n++ {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		var q question
		if err := json.Unmarshal([]byte(line), &q); err != nil {
			return nil, fmt.Errorf("%s:%d: %w", path, n, err)
		}
		if q.ID == "" || q.Asker == "" || strings.TrimSpace(q.Query) == "" {
			return nil, fmt.Errorf("%s:%d: id, asker and query are required", path, n)
		}
		if q.Type == "" {
			q.Type = "-"
		}
		out = append(out, q)
	}
	return out, sc.Err()
}

func search(c *http.Client, base, token string, q question, limit int, mode string) (*searchResponse, error) {
	body, _ := json.Marshal(searchRequest{Query: q.Query, WorkspaceID: q.WorkspaceID, RoomID: q.RoomID, From: q.From, To: q.To, People: q.People, Limit: limit, Mode: modes[mode]})
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, base+"/api/conversations/search", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "rag-eval")
	resp, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	var out searchResponse
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// score rates one question's answer (resp nil: the request failed — nothing found).
func score(q question, resp *searchResponse, cuts []int) result {
	r := result{ID: q.ID, Type: q.Type, Answerable: q.answerable()}
	if resp != nil {
		r.Hits = len(resp.Hits)
	}
	if !r.Answerable {
		return r
	}
	want := map[string]bool{}
	for _, id := range q.Expect.Remarks {
		want["r:"+id] = true
	}
	for _, id := range q.Expect.Conversations {
		want["c:"+id] = true
	}
	found := map[string]bool{}
	r.Recall, r.Hit = map[string]float64{}, map[string]bool{}
	next := 0
	for i := 0; i < cuts[len(cuts)-1]; i++ {
		if resp != nil && i < len(resp.Hits) {
			h := resp.Hits[i]
			items := []string{"c:" + h.Conversation.ID}
			for _, rm := range h.Remarks {
				items = append(items, "r:"+rm.ID)
			}
			for _, it := range items {
				if want[it] {
					found[it] = true
					if r.Rank == 0 {
						r.Rank = i + 1
					}
				}
			}
		}
		if next < len(cuts) && i+1 == cuts[next] {
			k := strconv.Itoa(cuts[next])
			r.Recall[k] = float64(len(found)) / float64(len(want))
			r.Hit[k] = len(found) > 0
			next++
		}
	}
	return r
}

func writeResults(path string, rs []result) error {
	f, err := os.Create(path) //nolint:gosec // the operator's own file
	if err != nil {
		return err
	}
	enc := json.NewEncoder(f)
	for _, r := range rs {
		if err := enc.Encode(r); err != nil {
			_ = f.Close()
			return err
		}
	}
	return f.Close()
}

// report prints the measures overall and by type.
func report(w io.Writer, rs []result, cuts []int) {
	groups := map[string][]result{"all": rs}
	var types []string
	for _, r := range rs {
		if _, ok := groups[r.Type]; !ok {
			types = append(types, r.Type)
		}
		groups[r.Type] = append(groups[r.Type], r)
	}
	sort.Strings(types)
	head := "group\tn\tanswerable"
	for _, k := range cuts {
		head += fmt.Sprintf("\trecall@%d\thit@%d", k, k)
	}
	_, _ = fmt.Fprintln(w, head+"\tMRR\tno-answer empty\terrors\tlexical")
	for _, g := range append([]string{"all"}, types...) {
		list := groups[g]
		var ans, noAns, empty, errs, lexical int
		var mrr float64
		rec := make([]float64, len(cuts))
		hit := make([]int, len(cuts))
		for _, r := range list {
			if r.Error != "" {
				errs++
			}
			if r.Lexical {
				lexical++
			}
			if !r.Answerable {
				noAns++
				if r.Hits == 0 {
					empty++
				}
				continue
			}
			ans++
			if r.Rank > 0 {
				mrr += 1 / float64(r.Rank)
			}
			for i, k := range cuts {
				rec[i] += r.Recall[strconv.Itoa(k)]
				if r.Hit[strconv.Itoa(k)] {
					hit[i]++
				}
			}
		}
		line := fmt.Sprintf("%s\t%d\t%d", g, len(list), ans)
		for i := range cuts {
			line += "\t" + ratio(rec[i], ans) + "\t" + ratio(float64(hit[i]), ans)
		}
		line += "\t" + ratio(mrr, ans)
		if noAns > 0 {
			line += fmt.Sprintf("\t%d/%d", empty, noAns)
		} else {
			line += "\t-"
		}
		_, _ = fmt.Fprintf(w, "%s\t%d\t%d\n", line, errs, lexical)
	}
	var ms []float64
	for _, r := range rs {
		if r.Error == "" {
			ms = append(ms, r.Millis)
		}
	}
	if len(ms) > 0 {
		slices.Sort(ms)
		_, _ = fmt.Fprintf(w, "latency ms: p50 %.0f, p95 %.0f, max %.0f\n", ms[len(ms)/2], ms[len(ms)*95/100], ms[len(ms)-1])
	}
	for _, r := range rs {
		if r.Error != "" {
			_, _ = fmt.Fprintf(w, "error %s: %s\n", r.ID, r.Error)
		}
	}
}

func ratio(sum float64, n int) string {
	if n == 0 {
		return "-"
	}
	return strconv.FormatFloat(sum/float64(n), 'f', 3, 64)
}

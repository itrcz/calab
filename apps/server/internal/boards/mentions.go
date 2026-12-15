package boards

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
)

// Task key mentions (CBF-311, ADR-0194): a key «DEV-12» (any case) or a /t/DEV-12 link of this
// server in a task's description or comment relates the two tasks as «Упоминания». The text is
// read here once per save; the client recognises the same keys only to draw links, and both
// follow the shared vectors proto/testdata/task_keys.json.

// MaxKeyMentions bounds the keys read from one text and the keys of one resolve request.
const MaxKeyMentions = 50

// MaxMentionPairs bounds the «Упоминания» of one task answer (the newest pairs).
const MaxMentionPairs = 200

// jsSpace: the members of JavaScript's \s, for a character class.
const jsSpace = `\s\x{0b}\x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

var (
	// Code is never read for keys (the same rule as messages.ParseMentions).
	keyCodeBlockRE = regexp.MustCompile("(?s)```.*?```")
	keyCodeSpanRE  = regexp.MustCompile("`[^`\n]*`")
	// A bare address as the clients link it (wiki-doc URL_RE): never read for keys; a task
	// link of our origins counts as its key.
	// White space as the clients' (JavaScript) \s reads it: Go's \s is ASCII only, and an address
	// must end at a no-break space on both sides.
	keyURLRE = regexp.MustCompile(`https?://[^` + jsSpace + `<>()]+[^` + jsSpace + `<>().,;:!?'"]`)
	// A key candidate; its boundaries are checked by hand (Go has no look-around).
	mentionKeyRE = regexp.MustCompile(`[A-Za-z][A-Za-z0-9]{1,5}-[0-9]+`)
)

// keyBlockedBefore: a key is not a key right after these (a part of a word, a path, an address,
// a version: «xDEV-1», «a-DEV-1», «/DEV-1», «v1.DEV-1», «mail@DEV-1»).
func keyBlockedBefore(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-' || r == '/' || r == '.' || r == '@'
}

// keyWordRune: a letter, a digit or «_».
func keyWordRune(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' }

// MentionKeys returns the task keys a text mentions, upper case («DEV-12»), in order, without
// duplicates, at most MaxKeyMentions: keys written as words outside code, and the keys of task
// links (https://<one of origins>/t/<KEY>) anywhere outside code. Pure: whether a key is a task
// is the caller's lookup.
func MentionKeys(text string, origins []string) []string {
	hosts := map[string]bool{}
	for _, o := range origins {
		if u, err := url.Parse(o); err == nil && u.Host != "" {
			hosts[strings.ToLower(u.Host)] = true
		}
	}
	var out []string
	add := func(k string) {
		if len(out) < MaxKeyMentions && !slices.Contains(out, k) {
			out = append(out, k)
		}
	}
	text = keyCodeSpanRE.ReplaceAllString(keyCodeBlockRE.ReplaceAllString(text, " "), " ")
	// The addresses out first (a key inside one is not a word); a task link counts as its key.
	// Links go before the words: the order only matters for the cap.
	var links []string
	text = keyURLRE.ReplaceAllStringFunc(text, func(raw string) string {
		if k, ok := taskLinkKey(raw, hosts); ok {
			links = append(links, k)
		}
		return " "
	})
	for _, k := range links {
		add(k)
	}
	for _, k := range wordKeys(text) {
		add(k)
	}
	return out
}

// wordKeys: the keys written as words in text (no code, no addresses left in it).
func wordKeys(text string) []string {
	var out []string
	for _, m := range mentionKeyRE.FindAllStringIndex(text, -1) {
		if m[0] > 0 {
			if r, _ := utf8.DecodeLastRuneInString(text[:m[0]]); keyBlockedBefore(r) {
				continue
			}
		}
		rest := text[m[1]:]
		if r, n := utf8.DecodeRuneInString(rest); n > 0 {
			if keyWordRune(r) {
				continue
			}
			// «ABC-123-XYZ», «DEV-1.5»: a longer token, not a key.
			if r == '-' || r == '.' {
				if r2, n2 := utf8.DecodeRuneInString(rest[n:]); n2 > 0 && keyWordRune(r2) {
					continue
				}
			}
		}
		if k, ok := normKey(text[m[0]:m[1]]); ok {
			out = append(out, k)
		}
	}
	return out
}

// normKey upper-cases a key and checks it: a board key (ValidKey) and a number 1..2^31-1
// without leading zeros.
func normKey(raw string) (string, bool) {
	p, n, ok := strings.Cut(strings.ToUpper(raw), "-")
	if !ok || !ValidKey(p) || n == "" || n[0] == '0' || len(n) > 9 {
		return "", false
	}
	if _, err := strconv.ParseInt(n, 10, 32); err != nil {
		return "", false
	}
	return p + "-" + n, true
}

// taskLinkKey: the key of https://<host>/t/<KEY> when host is one of ours.
func taskLinkKey(raw string, hosts map[string]bool) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || !hosts[strings.ToLower(u.Host)] {
		return "", false
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) != 2 || parts[0] != "t" {
		return "", false
	}
	return normKey(parts[1])
}

// rowsLoader loads task rows by id (queryTasks on a transaction or, for reads, the pool).
type rowsLoader func(ids []uuid.UUID) ([]taskRow, error)

func byIDs(ctx context.Context, dbtx sqlc.DBTX) rowsLoader {
	return func(ids []uuid.UUID) ([]taskRow, error) { return queryTasks(ctx, dbtx, "WHERE t.id = ANY($1)", ids) }
}

// splitKey: "DEV-12" → "DEV", 12 (a normKey result).
func splitKey(k string) (string, int32) {
	p, n, _ := strings.Cut(k, "-")
	x, _ := strconv.ParseInt(n, 10, 32)
	return p, int32(x)
}

// tasksByKeys loads the tasks of workspace ws with the given keys (normKey form) that user me
// sees (visibleTasks: the one access check of lists, ADR-0059), keyed by their key. keep (the
// write path only, nil for reads): tasks returned whether me sees them or not.
func tasksByKeys(ctx context.Context, q *sqlc.Queries, load rowsLoader, ws uuid.UUID, keys []string, me uuid.UUID, keep []uuid.UUID) (map[string]taskRow, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	var prefixes []string
	var numbers []int32
	want := map[string]bool{}
	for _, k := range keys {
		p, n := splitKey(k)
		want[k] = true
		if !slices.Contains(prefixes, p) {
			prefixes = append(prefixes, p)
		}
		if !slices.Contains(numbers, n) {
			numbers = append(numbers, n)
		}
	}
	cands, err := q.ListTasksByKeys(ctx, sqlc.ListTasksByKeysParams{WorkspaceID: ws, BoardKeys: prefixes, Numbers: numbers})
	if err != nil {
		return nil, err
	}
	var ids []uuid.UUID
	for _, c := range cands {
		if want[TaskKey(c.BoardKey, c.Number)] {
			ids = append(ids, c.ID)
		}
	}
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := load(ids)
	if err != nil {
		return nil, err
	}
	visible, err := visibleTasks(ctx, q, rows, me)
	if err != nil {
		return nil, err
	}
	out := make(map[string]taskRow, len(rows))
	for _, x := range visible {
		out[TaskKey(x.BoardKey, x.Number)] = x
	}
	for _, x := range rows {
		if slices.Contains(keep, x.ID) {
			out[TaskKey(x.BoardKey, x.Number)] = x
		}
	}
	return out, nil
}

// syncMentions rewrites the mentions of one text of task t (source: t.ID for the description,
// the comment's message id) in the caller's transaction: the keys of text that resolve, in t's
// workspace, to tasks the author sees now — never t itself. A target this text already had
// stays while its key stays in the text, whoever saves it: an editor who does not see that task
// must not unlink it by fixing a typo (the row is still shown only to those who see both
// tasks). An empty text clears them. Idempotent: a retry or a later save writes the same rows.
func (s *Service) syncMentions(ctx context.Context, q *sqlc.Queries, dbtx sqlc.DBTX, t taskRow, source uuid.UUID, text string, author uuid.UUID) error {
	had, err := q.DeleteTaskMentions(ctx, sqlc.DeleteTaskMentionsParams{TaskID: t.ID, SourceID: source})
	if err != nil {
		return err
	}
	keys := MentionKeys(text, s.LinkOrigins)
	if len(keys) == 0 {
		return nil
	}
	found, err := tasksByKeys(ctx, q, byIDs(ctx, dbtx), t.WorkspaceID, keys, author, had)
	if err != nil {
		return err
	}
	var targets []uuid.UUID
	for _, k := range keys {
		if x, ok := found[k]; ok && x.ID != t.ID && !slices.Contains(targets, x.ID) {
			targets = append(targets, x.ID)
		}
	}
	if len(targets) == 0 {
		return nil
	}
	by := &author
	if author == uuid.Nil {
		by = nil
	}
	return q.InsertTaskMentions(ctx, sqlc.InsertTaskMentionsParams{TaskID: t.ID, SourceID: source, CreatedBy: by, TargetIds: targets})
}

// taskMentions fills out.Mentions of a full task answer (ADR-0194): the pairs of t's mentions
// whose other task the caller sees, those tasks added to out.Related when not there yet. A
// task the caller does not see is left out entirely — no row, no LockedTask.
func taskMentions(ctx context.Context, q *sqlc.Queries, load rowsLoader, t taskRow, me uuid.UUID, out *v1.TaskResponse) error {
	pairs, err := q.ListTaskMentionPairs(ctx, sqlc.ListTaskMentionPairsParams{ID: t.ID, Max: MaxMentionPairs})
	if err != nil || len(pairs) == 0 {
		return err
	}
	var others []uuid.UUID
	for _, p := range pairs {
		o := p.TargetID
		if o == t.ID {
			o = p.TaskID
		}
		if !slices.Contains(others, o) {
			others = append(others, o)
		}
	}
	rows, err := load(others)
	if err != nil {
		return err
	}
	visible, err := visibleTasks(ctx, q, rows, me)
	if err != nil {
		return err
	}
	seen := map[uuid.UUID]bool{}
	var fresh []taskRow
	for _, x := range visible {
		seen[x.ID] = true
		if !slices.ContainsFunc(out.Related, func(p *v1.Task) bool { return p.GetId() == x.ID.String() }) &&
			(t.ParentID == nil || *t.ParentID != x.ID) {
			fresh = append(fresh, x)
		}
	}
	for _, p := range pairs {
		o := p.TargetID
		if o == t.ID {
			o = p.TaskID
		}
		if seen[o] {
			out.Mentions = append(out.Mentions, &v1.TaskRelation{TaskId: p.TaskID.String(), RelatedId: p.TargetID.String(),
				Kind: v1.TaskRelationKind_TASK_RELATION_KIND_MENTIONS})
		}
	}
	pbs, err := tasksProto(ctx, q, fresh, me)
	if err != nil {
		return err
	}
	out.Related = append(out.Related, pbs...)
	return nil
}

// taskKeys: GET /api/tasks/{id}/keys?keys=DEV-12,OPS-3 — the keys of the task's texts the
// caller may open, resolved in the task's workspace (ADR-0194). Anything else is just absent.
func (s *Service) taskKeys(w http.ResponseWriter, r *http.Request) error {
	t, _, err := s.loadTask(r, s.db.Pool, false)
	if err != nil {
		return err
	}
	var keys []string
	for _, raw := range strings.Split(r.URL.Query().Get("keys"), ",") {
		if k, ok := normKey(strings.TrimSpace(raw)); ok && !slices.Contains(keys, k) {
			keys = append(keys, k)
		}
	}
	if len(keys) > MaxKeyMentions {
		return httpx.Validation("keys", "at most 50 keys")
	}
	found, err := tasksByKeys(r.Context(), s.db.Q, func(ids []uuid.UUID) ([]taskRow, error) {
		return queryTasks(r.Context(), s.db.Pool, "WHERE t.id = ANY($1)", ids)
	}, t.WorkspaceID, keys, uid(r), nil)
	if err != nil {
		return err
	}
	out := &v1.TaskKeysResponse{}
	for _, k := range keys {
		if x, ok := found[k]; ok {
			out.Tasks = append(out.Tasks, &v1.TaskKeyRef{Key: k, Id: x.ID.String(), BoardId: x.BoardID.String(), Title: x.Title})
		}
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

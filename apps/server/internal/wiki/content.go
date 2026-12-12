package wiki

import (
	"net/http"
	"strings"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/wikiacl"
)

// Content writes without Yjs (CBF-276): an API writer — the MCP tools — puts a page's content as
// Markdown. The server still never executes Yjs: the write stores markdown / plain_text / preview
// and bumps content_rev (migration 00193); the page's editors import the Markdown into the
// document when they see the flag (the client, @calaba/wiki-doc setDocMarkdown), and their next
// SNAPSHOT_POST absorbs it — SetWikiPageContent resets the counter, so the document becomes the
// Markdown's home again. Readers without Yjs (open_link, search) read the columns either way.
//
// Concurrency is last-write-wins and says so: an editor's snapshot always replaces the stored
// Markdown with its own document's, and an API write always bumps past what any snapshot left.
// Whoever wrote last is whose text the next reader gets; a live editor's in-flight typing at the
// moment of an API write is overwritten by the import. The journal records every write ("content",
// with the byte sizes and the mode), and the version history keeps what the write overwrote.

var errNotWrite = httpx.Forbidden("WIKI_WRITE required")

// setContent: PUT /api/wiki/pages/{id}/content (WIKI_VIEW to find the page, WIKI_WRITE to change
// it; CBF-276). mode=append needs the page's stored Markdown (a snapshot carried none → 409: the
// server cannot append to text it does not have as Markdown).
func (s *Service) setContent(w http.ResponseWriter, r *http.Request) error {
	a, err := s.pathPage(r)
	if err != nil {
		return err
	}
	var req v1.UpdateWikiPageContentRequest
	if err := httpx.DecodeStrict(w, r, &req); err != nil {
		return err
	}
	if !a.bits.Has(perm.WikiWrite) {
		return errNotWrite
	}
	ctx := r.Context()
	md := strings.ReplaceAll(req.GetMarkdown(), "\x00", "")
	if len(md) > MaxText {
		return httpx.Validation("markdown", "must be at most 256 KiB")
	}
	if req.GetMode() == v1.WikiContentMode_WIKI_CONTENT_MODE_APPEND && strings.TrimSpace(md) == "" {
		return httpx.Validation("markdown", "is required to append")
	}
	plain := mdPlainText(md)
	var row sqlc.WikiPage
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		cur, err := q.GetWikiPageForUpdate(ctx, a.page.ID)
		if db.IsNotFound(err) {
			return errNoPage
		}
		if err != nil {
			return err
		}
		if cur.TrashedAt != nil {
			return errTrashed
		}
		if err := writable(ctx, q, cur.WorkspaceID); err != nil {
			return err
		}
		text, err := q.GetWikiPageText(ctx, a.page.ID) // the locked row's text columns
		if err != nil {
			return err
		}
		mode := "replace"
		if req.GetMode() == v1.WikiContentMode_WIKI_CONTENT_MODE_APPEND {
			mode = "append"
			if text.Markdown == nil {
				return httpx.Conflict("append needs the page's Markdown; its last editor saved without one — replace instead")
			}
			if base := strings.TrimRight(*text.Markdown, " \t\n"); base != "" {
				md = base + "\n\n" + strings.TrimLeft(md, " \t\n")
				plain = mdPlainText(md)
				if len(md) > MaxText {
					return httpx.Validation("markdown", "the page plus this append is over 256 KiB")
				}
			}
		}
		// What the write overwrites becomes a version (the caller is its author): the text that
		// was there, as the last snapshot left it. The write itself is the journal's to record.
		if text.PlainText != "" {
			_, state, err := loadSnapshot(ctx, q, a.page.ID)
			if err != nil {
				return err
			}
			if _, err := q.InsertWikiVersion(ctx, sqlc.InsertWikiVersionParams{PageID: a.page.ID, State: state,
				PlainText: text.PlainText, Title: cur.Title, Authors: []uuid.UUID{a.c.uid}}); err != nil {
				return err
			}
			if _, err := q.PruneWikiVersions(ctx, sqlc.PruneWikiVersionsParams{PageID: a.page.ID, Now: s.Now()}); err != nil {
				return err
			}
		}
		// An empty update under the page's next seq: the subscribers' change notices (CBF-303)
		// watch that counter, and an open editor's catch-up stays a no-op.
		if _, err := q.AppendWikiUpdate(ctx, sqlc.AppendWikiUpdateParams{PageID: a.page.ID, Data: emptyState, AuthorID: &a.c.uid}); err != nil {
			if db.IsNotFound(err) {
				return errTrashed
			}
			return err
		}
		row, err = q.WriteWikiPageContent(ctx, sqlc.WriteWikiPageContentParams{ID: a.page.ID, PlainText: plain,
			Markdown: &md, Preview: clip(strings.Join(strings.Fields(plain), " "), 200), UpdatedBy: &a.c.uid})
		if err != nil {
			if db.IsNotFound(err) {
				return errTrashed
			}
			return err
		}
		return s.journal(ctx, q, head(row), &a.c.uid, "content",
			snap{"bytes": float64(len(text.PlainText))}, snap{"bytes": float64(len(plain)), "mode": mode})
	})
	if err != nil {
		return err
	}
	s.upserted(ctx, a.page.ID, nil) // the flag the page's editors import the Markdown by
	ch, err := wikiacl.Load(ctx, s.db.Q, []uuid.UUID{a.page.ID})
	if err != nil {
		return err
	}
	a.page, a.chain, a.bits = ch.Page(a.page.ID), ch, ch.Bits(a.c.m, &a.page.ID)
	page, err := one(ctx, s.db.Q, a)
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.Write(w, http.StatusOK, &v1.WikiPageContentResponse{Page: page, Markdown: &md, PlainText: plain})
	return nil
}

// mdPlainText is a page's Markdown as plain text (the search column and the tree's preview): the
// block and inline markers off, the words themselves untouched. A coarse strip for readers, not a
// parser — the Markdown column stays the source of truth.
func mdPlainText(md string) string {
	var b strings.Builder
	inCode := false
	for _, line := range strings.Split(md, "\n") {
		t := strings.TrimSpace(line)
		if strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") {
			inCode = !inCode
			continue // the fence itself; the code inside stays
		}
		if inCode || t == "" {
			b.WriteString(line)
			b.WriteByte('\n')
			continue
		}
		if isHR(t) {
			continue
		}
		b.WriteString(inlinePlain(blockPlain(t)))
		b.WriteByte('\n')
	}
	return strings.TrimSpace(b.String())
}

// isHR: a horizontal rule (---, ***, ___).
func isHR(t string) bool {
	if len(t) < 3 {
		return false
	}
	c := t[0]
	if c != '-' && c != '*' && c != '_' {
		return false
	}
	for i := 0; i < len(t); i++ {
		if t[i] != c {
			return false
		}
	}
	return true
}

// blockPlain drops the block markers of one line: heading #'s, a quote >, a list bullet -, *, +,
// an ordered item 1. / 1), a table row's outer pipes.
func blockPlain(t string) string {
	for {
		u := strings.TrimLeft(t, " \t")
		switch {
		case strings.HasPrefix(u, "#"):
			t = strings.TrimLeft(u, "# \t")
		case strings.HasPrefix(u, ">"):
			t = strings.TrimLeft(u[1:], " \t")
		case strings.HasPrefix(u, "- ") || u == "-" || strings.HasPrefix(u, "* ") || u == "*" || strings.HasPrefix(u, "+ ") || u == "+":
			t = strings.TrimLeft(u[1:], " \t")
		default:
			if _, rest, ok := orderedItem(u); ok {
				t = rest
				continue
			}
			t = strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(t), "|"), "|")
			return strings.TrimSpace(t)
		}
	}
}

// orderedItem reads a "1." / "1)" list marker.
func orderedItem(s string) (int, string, bool) {
	i := 0
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
	}
	if i == 0 || i >= len(s) || (s[i] != '.' && s[i] != ')') {
		return 0, s, false
	}
	n := 0
	for _, c := range s[:i] {
		n = n*10 + int(c-'0')
	}
	return n, strings.TrimLeft(s[i+1:], " \t"), true
}

// inlinePlain drops the inline markers: `code`, **bold**, *italic*, __, ~~, [text](url) → text,
// ![alt](url) → alt. The words stay; a lone marker character stays too.
func inlinePlain(s string) string {
	var b strings.Builder
	r := []rune(s)
	for i := 0; i < len(r); i++ {
		switch r[i] {
		case '`':
			if j := indexRune(r, i+1, '`'); j > i {
				b.WriteString(string(r[i+1 : j]))
				i = j
				continue
			}
			b.WriteRune(r[i])
		case '!', '[':
			at := i
			if r[i] == '!' {
				if i+1 >= len(r) || r[i+1] != '[' {
					b.WriteRune(r[i])
					continue
				}
				at = i + 1
			}
			if text, next, ok := linkOf(r, at); ok {
				b.WriteString(text)
				i = next
				continue
			}
			b.WriteRune(r[i])
		case '*', '_', '~', '|':
			// an emphasis or strike marker, or a table pipe: the word it wrapped is what matters
		default:
			b.WriteRune(r[i])
		}
	}
	return b.String()
}

func indexRune(r []rune, from int, c rune) int {
	for j := from; j < len(r); j++ {
		if r[j] == c {
			return j
		}
	}
	return -1
}

// linkOf reads [text](url) at i (the opening '['): the text and the index of the closing ')'.
func linkOf(r []rune, i int) (string, int, bool) {
	j := indexRune(r, i+1, ']')
	if j < 0 || j+1 >= len(r) || r[j+1] != '(' {
		return "", i, false
	}
	k := indexRune(r, j+2, ')')
	if k < 0 {
		return "", i, false
	}
	return string(r[i+1 : j]), k, true
}

package push

import (
	"regexp"
	"strings"
)

// SpoilerMask stands in for a spoiler's content: the client's previews show the same
// (packages/wiki-doc/src/inline.ts SPOILER_MASK).
const SpoilerMask = "▒▒▒▒"

var (
	// Code spans and blocks keep their content as typed (markers inside them are text).
	codeRe = regexp.MustCompile("(?s)```.*?```|`[^`\n]+`")
	// A quote line: ">" then a space or the line end (">_<" is text).
	quoteRe = regexp.MustCompile(`(?m)^>(?: |$)`)
	linkRe  = regexp.MustCompile(`\[([^\]\n]+)\]\(https?://[^\s)]+\)`)
	// Markers bounded by non-word characters (as the client's parser: "C++11 and C++14" is text).
	spoilerRe = regexp.MustCompile(`(^|[^\p{L}\p{N}])\|\|(\S(?:[^\n]*?\S)??)\|\|($|[^\p{L}\p{N}])`)
	boundRes  = []*regexp.Regexp{
		regexp.MustCompile(`(^|[^\p{L}\p{N}])__(\S(?:[^\n]*?\S)??)__($|[^\p{L}\p{N}])`),
		regexp.MustCompile(`(^|[^\p{L}\p{N}])\+\+(\S(?:[^\n]*?\S)??)\+\+($|[^\p{L}\p{N}])`),
	}
	pairRes = []*regexp.Regexp{
		regexp.MustCompile(`\*\*(\S(?:[^\n]*?\S)??)\*\*`),
		regexp.MustCompile(`~~(\S(?:[^\n]*?\S)??)~~`),
	}
)

// plainMarkup is the push text of a message's markdown-lite (docs/08 «Разметка сообщений»,
// ADR-0172): a spoiler's content never leaves the app (SpoilerMask instead), quote prefixes and
// bold / underline / strike markers are dropped, a link keeps its text. A preview, not a
// renderer: single-character italics stay as typed.
func plainMarkup(s string) string {
	var b strings.Builder
	last := 0
	for _, m := range codeRe.FindAllStringIndex(s, -1) {
		b.WriteString(plainText(s[last:m[0]]))
		b.WriteString(s[m[0]:m[1]])
		last = m[1]
	}
	b.WriteString(plainText(s[last:]))
	return b.String()
}

func plainText(s string) string {
	s = quoteRe.ReplaceAllString(s, "")
	// A bounded match eats the character after it, which may start the next one: repeat.
	s = repeat(s, func(s string) string { return spoilerRe.ReplaceAllString(s, "${1}"+SpoilerMask+"${3}") })
	s = linkRe.ReplaceAllString(s, "$1")
	for _, re := range boundRes {
		s = repeat(s, func(s string) string { return re.ReplaceAllString(s, "${1}${2}${3}") })
	}
	for _, re := range pairRes {
		s = re.ReplaceAllString(s, "$1")
	}
	return s
}

func repeat(s string, f func(string) string) string {
	for range 4 {
		next := f(s)
		if next == s {
			break
		}
		s = next
	}
	return s
}

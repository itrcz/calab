package push

import "regexp"

// SpoilerMask stands in for a spoiler's content: the client's previews show the same
// (packages/wiki-doc/src/inline.ts SPOILER_MASK).
const SpoilerMask = "▒▒▒▒"

const (
	codeBase = 0xE000
	codeLast = 0xF8FF
)

var (
	// Code spans and blocks keep their content as typed (markers inside them are text).
	codeRe = regexp.MustCompile("(?s)```.*?```|`[^`\n]+`")
	// A quote line: ">" then a space or the line end (">_<" is text).
	quoteRe = regexp.MustCompile(`(?m)^>(?: |$)`)
	// Stand-ins for set-aside code (Unicode private use area).
	codeSlot = regexp.MustCompile(`[\x{E000}-\x{F8FF}]`)
	linkRe   = regexp.MustCompile(`\[([^\]\n]+)\]\(https?://[^\s)]+\)`)
	// Markers bounded by non-word characters (as the client's parser: "C++11 and C++14" is text).
	spoilerRe = regexp.MustCompile(`(^|[^\p{L}\p{N}])\|\|(\S(?:(?s:.)*?\S)??)\|\|($|[^\p{L}\p{N}])`)
	boundRes  = []*regexp.Regexp{
		regexp.MustCompile(`(^|[^\p{L}\p{N}])__(\S(?:(?s:.)*?\S)??)__($|[^\p{L}\p{N}])`),
		regexp.MustCompile(`(^|[^\p{L}\p{N}])\+\+(\S(?:(?s:.)*?\S)??)\+\+($|[^\p{L}\p{N}])`),
	}
	pairRes = []*regexp.Regexp{
		regexp.MustCompile(`\*\*(\S(?:(?s:.)*?\S)??)\*\*`),
		regexp.MustCompile(`~~(\S(?:(?s:.)*?\S)??)~~`),
	}
)

// plainMarkup is the push text of a message's markdown-lite (docs/08 «Разметка сообщений»,
// ADR-0172): a spoiler's content never leaves the app (SpoilerMask instead), quote prefixes and
// bold / underline / strike markers are dropped, a link keeps its text. A preview, not a
// renderer: single-character italics stay as typed.
func plainMarkup(s string) string {
	// Code is set aside as one private-use character each (a non-word character, like the
	// backtick), so markup around it still pairs up: `||a `b` c||` is one spoiler.
	var codes []string
	next := rune(codeBase)
	s = codeRe.ReplaceAllStringFunc(s, func(c string) string {
		if next > codeLast {
			return c
		}
		codes = append(codes, c)
		next++
		return string(next - 1)
	})
	s = plainText(s)
	if len(codes) == 0 {
		return s
	}
	return codeSlot.ReplaceAllStringFunc(s, func(m string) string {
		if i := int([]rune(m)[0] - codeBase); i < len(codes) {
			return codes[i]
		}
		return m
	})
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

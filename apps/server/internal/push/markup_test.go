package push

import "testing"

func TestPlainMarkup(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"plain text", "plain text"},
		{"see ||the end|| now", "see " + SpoilerMask + " now"},
		{"||a|| ||b||", SpoilerMask + " " + SpoilerMask},
		{"**||x||**", SpoilerMask},
		{"++under++ **bold** __bold__ ~~gone~~", "under bold bold gone"},
		{"> quoted\n> lines\nreply", "quoted\nlines\nreply"},
		{"[docs](https://a.test/x) here", "docs here"},
		// Not markup: word-bounded markers, spaced markers, emoticons, code.
		{"C++11 and C++14", "C++11 and C++14"},
		{"a||b||c", "a||b||c"},
		{"x || y || z", "x || y || z"},
		{">_< ok", ">_< ok"},
		{"`||keep||` and ```\n> code\n```", "`||keep||` and ```\n> code\n```"},
		{"||unclosed", "||unclosed"},
	} {
		if got := plainMarkup(tc.in); got != tc.want {
			t.Errorf("plainMarkup(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

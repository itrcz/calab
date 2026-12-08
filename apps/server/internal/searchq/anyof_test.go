package searchq

import (
	"errors"
	"strings"
	"testing"
)

// AnyOf: plain words OR-ed, each once, no operators — quotes, minus and OR are punctuation.
func TestAnyOf(t *testing.T) {
	got, err := AnyOf(`Что решили по "релизу" -с Иваном OR Петром? что`)
	if err != nil || got != `'что' | 'решили' | 'по' | 'релизу' | 'с' | 'иваном' | 'or' | 'петром'` {
		t.Fatalf("%q %v", got, err)
	}
	for _, q := range []string{"", " ?! ", strings.Repeat("я", MaxQuestion+1)} {
		if _, err := AnyOf(q); !errors.Is(err, ErrEmpty) {
			t.Errorf("%q: %v", q, err)
		}
	}
	if got, _ := AnyOf("it's"); got != `'it' | 's'` {
		t.Errorf("quote: %q", got)
	}
	if got, _ := AnyOf(strings.Repeat("а б в г д е ж з и к л м н о п р с т у ф х ц ч ш щ э ю я ab cd ef gh ij kl ", 2)); strings.Count(got, "|") != 2*MaxTerms-1 {
		t.Errorf("cap: %q", got)
	}
}

package users

import (
	"strings"
	"unicode/utf8"

	"github.com/calaba/calaba/server/internal/httpx"
)

// The boards sidebar items moved into «Ещё» (ADR-0180), users.board_sidebar_hidden.
const (
	MaxBoardSidebarHidden   = 100
	maxBoardSidebarKey      = 64
	boardSidebarHiddenField = "boardSidebarHidden.items"
)

// boardSidebarHidden validates a requested list and returns the column value: at most
// MaxBoardSidebarHidden distinct non-empty keys of ≤ maxBoardSidebarKey characters, trimmed, in
// the given order. The keys are the client's ("my_tasks", "search:<id>"…): unknown ones are kept.
func boardSidebarHidden(in []string) ([]string, error) {
	if len(in) > MaxBoardSidebarHidden {
		return nil, httpx.Validation(boardSidebarHiddenField, "at most 100 items")
	}
	out := make([]string, 0, len(in))
	for _, raw := range in {
		k := strings.TrimSpace(raw)
		if k == "" || utf8.RuneCountInString(k) > maxBoardSidebarKey || !utf8.ValidString(k) {
			return nil, httpx.Validation(boardSidebarHiddenField, "an item is 1..64 characters")
		}
		if !contains(out, k) {
			out = append(out, k)
		}
	}
	return out, nil
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

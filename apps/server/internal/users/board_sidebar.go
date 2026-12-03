package users

import (
	"strings"
	"unicode/utf8"

	"github.com/calaba/calaba/server/internal/httpx"
)

// The boards sidebar items of a person (ADR-0180): users.board_sidebar_hidden (in «Ещё»),
// users.board_sidebar_counted (shown only with a count) and users.board_sidebar_order (their
// order, "<workspace id>/<key>").
const (
	MaxBoardSidebarHidden = 100
	maxBoardSidebarKey    = 64
	MaxBoardSidebarOrder  = 400
	maxBoardSidebarOrder  = 128
)

// boardSidebarKeys validates a requested list and returns the column value: at most `limit`
// distinct non-empty keys of ≤ `size` characters, trimmed, in the given order. The keys are the
// client's ("my_tasks", "search:<id>"…): unknown ones are kept.
func boardSidebarKeys(in []string, field string, limit, size int) ([]string, error) {
	if len(in) > limit {
		return nil, httpx.Validation(field, "too many items")
	}
	out := make([]string, 0, len(in))
	seen := make(map[string]struct{}, len(in))
	for _, raw := range in {
		k := strings.TrimSpace(raw)
		if k == "" || !utf8.ValidString(k) || utf8.RuneCountInString(k) > size {
			return nil, httpx.Validation(field, "an item is too long or empty")
		}
		if _, dup := seen[k]; !dup {
			seen[k] = struct{}{}
			out = append(out, k)
		}
	}
	return out, nil
}

// boardSidebarHidden validates board_sidebar_hidden and board_sidebar_counted (≤ 100 keys of ≤ 64).
func boardSidebarHidden(in []string, field string) ([]string, error) {
	return boardSidebarKeys(in, field, MaxBoardSidebarHidden, maxBoardSidebarKey)
}

// boardSidebarOrder validates board_sidebar_order (≤ 400 keys of ≤ 128).
func boardSidebarOrder(in []string) ([]string, error) {
	return boardSidebarKeys(in, "boardSidebarOrder.items", MaxBoardSidebarOrder, maxBoardSidebarOrder)
}

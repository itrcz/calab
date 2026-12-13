package users

import (
	"context"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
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
//
// keep (nil = all) drops the keys of removed entities before the limit is applied: a list
// that grew stale must not be refused for the keys nobody can see any more.
func boardSidebarKeys(in []string, field string, limit, size int, keep func(string) bool) ([]string, error) {
	if len(in) > 4*limit { // a sanity bound on the work, not the limit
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
			if keep == nil || keep(k) {
				out = append(out, k)
			}
		}
	}
	if len(out) > limit {
		return nil, httpx.Validation(field, "too many items")
	}
	return out, nil
}

// boardSidebarHidden validates board_sidebar_hidden and board_sidebar_counted (≤ 100 keys of ≤ 64).
func boardSidebarHidden(in []string, field string, keep func(string) bool) ([]string, error) {
	return boardSidebarKeys(in, field, MaxBoardSidebarHidden, maxBoardSidebarKey, keep)
}

// boardSidebarOrder validates board_sidebar_order (≤ 400 keys of ≤ 128).
func boardSidebarOrder(in []string, keep func(string) bool) ([]string, error) {
	return boardSidebarKeys(in, "boardSidebarOrder.items", MaxBoardSidebarOrder, maxBoardSidebarOrder, keep)
}

// sidebarEntityKey is the «cat:<id>» / «folder:<id>» / «search:<id>» part of a stored key
// (an order key is «<workspace id>/<key>»); ok is false for the fixed keys («my_tasks»…).
// «folder:<id>» names no sidebar item any more (CBF-265), and liveBoardSidebarKeys never lists
// one as alive: such a stored key drops on the next PATCH.
func sidebarEntityKey(k string) (key string, id uuid.UUID, ok bool) {
	if i := strings.IndexByte(k, '/'); i >= 0 {
		k = k[i+1:]
	}
	kind, raw, found := strings.Cut(k, ":")
	if !found || (kind != "cat" && kind != "folder" && kind != "search") {
		return "", uuid.Nil, false
	}
	id, err := uuid.Parse(raw)
	if err != nil {
		return k, uuid.Nil, true // an entity key whose id is no id: nothing to keep
	}
	return kind + ":" + id.String(), id, true
}

// liveBoardSidebarKeys returns the filter that drops the keys of removed categories, folders
// and saved searches (they would otherwise stay for good and eat the 100-key limit) among all
// the requested lists; nil when none names an entity.
func liveBoardSidebarKeys(ctx context.Context, q *sqlc.Queries, user uuid.UUID, lists ...[]string) (func(string) bool, error) {
	var ids []uuid.UUID
	for _, l := range lists {
		for _, k := range l {
			if _, id, ok := sidebarEntityKey(strings.TrimSpace(k)); ok && id != uuid.Nil {
				ids = append(ids, id)
			}
		}
	}
	live := map[string]struct{}{}
	if len(ids) > 0 {
		keys, err := q.LiveBoardSidebarKeys(ctx, sqlc.LiveBoardSidebarKeysParams{Ids: ids, UserID: user})
		if err != nil {
			return nil, err
		}
		for _, k := range keys {
			live[k] = struct{}{}
		}
	}
	return func(k string) bool {
		key, _, ok := sidebarEntityKey(k)
		if !ok {
			return true
		}
		_, alive := live[key]
		return alive
	}, nil
}

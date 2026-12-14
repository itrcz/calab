package push

import (
	"testing"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// TestThreadFacts (ADR-0192 §5): with threads off the decision is the old one whatever the
// thread facts say; with them on a reply outside the feed reaches only the mentioned and the
// followers, and a follower is notified by the rules of a mention.
func TestThreadFacts(t *testing.T) {
	for _, c := range []struct {
		threads                         bool
		mentioned, threadOnly, followed bool
		mention, addressee              bool
	}{
		{false, false, true, true, false, true},
		{false, true, true, false, true, true},
		{false, false, false, false, false, true},
		{true, false, false, false, false, true}, // a message of the feed
		{true, false, true, false, false, false}, // a reply outside the feed, not followed
		{true, false, true, true, true, true},    // a follower
		{true, true, true, false, true, true},    // the mentioned (switched off)
		{true, false, false, true, true, true},   // a broadcast reply to a follower
	} {
		m, a := threadFacts(c.threads, sqlc.PushMessageFactsRow{Mentioned: c.mentioned, ThreadOnly: c.threadOnly, ThreadSubscribed: c.followed})
		if m != c.mention || a != c.addressee {
			t.Errorf("%+v: mention %v addressee %v", c, m, a)
		}
	}
}

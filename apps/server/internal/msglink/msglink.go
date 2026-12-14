// Package msglink builds the app's link to a message (ADR-0042, ADR-0192 §3): the one place that
// knows its form, so that every link the server writes (a task made from a message, a bot's
// delegation invite, MCP's open_link) opens the same way in the web, the desktop and the phone.
package msglink

import (
	"strings"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// Path is the app path of message msg in room: /m/<room>/<msg>. A reply outside the feed
// (threadRoot ≠ "") is /m/<room>/<root>?thread=<msg>: the path names the root, so a client that
// reads only the path (an older version) lands on the root in the feed, a newer one opens the
// thread on the reply.
func Path(room, msg, threadRoot string) string {
	if threadRoot != "" {
		return "/m/" + room + "/" + threadRoot + "?thread=" + msg
	}
	return "/m/" + room + "/" + msg
}

// URL is Path on the app's public origin base (PUBLIC_APP_URL; a trailing slash is ignored).
func URL(base, room, msg, threadRoot string) string {
	return strings.TrimRight(base, "/") + Path(room, msg, threadRoot)
}

// Of is the link to m on base: a reply outside the feed through its thread, anything else (a
// broadcast reply too — it is in the feed) directly.
func Of(base string, m sqlc.Message) string {
	return URL(base, m.RoomID.String(), m.ID.String(), ThreadRoot(m))
}

// ThreadRoot is the root id of a reply outside the feed, "" otherwise.
func ThreadRoot(m sqlc.Message) string {
	if m.ThreadRootID == nil || m.ThreadBroadcast || *m.ThreadRootID == uuid.Nil {
		return ""
	}
	return m.ThreadRootID.String()
}

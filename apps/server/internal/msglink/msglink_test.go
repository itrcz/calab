package msglink

import (
	"testing"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

func TestLinks(t *testing.T) {
	room, root, reply := uuid.New(), uuid.New(), uuid.New()
	base := "https://app.example.test/"
	if got, want := Of(base, sqlc.Message{ID: root, RoomID: room}), "https://app.example.test/m/"+room.String()+"/"+root.String(); got != want {
		t.Fatalf("feed message: %q, want %q", got, want)
	}
	if got, want := Of(base, sqlc.Message{ID: reply, RoomID: room, ThreadRootID: &root}),
		"https://app.example.test/m/"+room.String()+"/"+root.String()+"?thread="+reply.String(); got != want {
		t.Fatalf("thread reply: %q, want %q", got, want)
	}
	// A broadcast reply is in the feed: linked directly.
	if got, want := Of(base, sqlc.Message{ID: reply, RoomID: room, ThreadRootID: &root, ThreadBroadcast: true}),
		"https://app.example.test/m/"+room.String()+"/"+reply.String(); got != want {
		t.Fatalf("broadcast reply: %q, want %q", got, want)
	}
	if got, want := Path("r", "m", ""), "/m/r/m"; got != want {
		t.Fatalf("Path: %q, want %q", got, want)
	}
}

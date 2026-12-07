//go:build integration

package app_test

import (
	"bytes"
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/conversations"
)

// TestWorkspaceDeleteWaitsForPhraseIntake (ADR-0181 §12.1): a phrase whose intake commits while
// the workspace is being deleted leaves no object behind. The delete locks the workspace's
// conversations first: the intake's insert holds a KEY SHARE lock of its conversation (the FK)
// until its commit, the delete waits for that and then lists the phrase's audio with the rest.
func TestWorkspaceDeleteWaitsForPhraseIntake(t *testing.T) {
	crrOn(t)
	ctx := context.Background()
	o, bob, ws, room := setupTeam(t)
	wid, rid := ws.GetId(), room.GetId()
	conv, _ := crrSeed(t, wid, rid, []crrRemark{{bob.id, 1, "раз"}}, []crrPresence{{bob.id, 0, -1}})

	// The intake: the object is written, the phrase row inserted, the transaction still open.
	phrase := uuid.Must(uuid.NewV7())
	started := time.Now().Add(-30 * time.Minute)
	key := conversations.PhraseKey(uuid.MustParse(wid), conv, phrase, started)
	body := []byte("OggS-late")
	if err := testStore.Put(ctx, key, bytes.NewReader(body), int64(len(body)), "audio/ogg"); err != nil {
		t.Fatal(err)
	}
	tx, err := testDB.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `INSERT INTO crr_phrases (id, conversation_id, workspace_id, room_id, author_user_id, author_kind, track_sid, started_at, duration_ms, blob_key, bytes, asr_status, text)
		VALUES ($1, $2, $3, $4, $5, 'user', 'TR', $6, 5000, $7, $8, 'done', 'поздно')`, phrase, conv, wid, rid, bob.id, started, key, len(body)); err != nil {
		t.Fatal(err)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		o.must(204, "DELETE", "/api/workspaces/"+wid, nil, nil)
	}()
	select {
	case <-done:
		t.Fatal("the workspace was deleted under an uncommitted phrase intake")
	case <-time.After(500 * time.Millisecond):
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the delete did not finish after the intake committed")
	}
	waitFor(t, "the late phrase's object", func() bool {
		b, _, err := testStore.Get(ctx, key)
		if err == nil {
			_ = b.Close()
		}
		return err != nil
	})
}

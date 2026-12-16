package conversations

import (
	"context"
	"log/slog"
	"regexp"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

const (
	audioBatch        = 1000 // phrases whose audio one step deletes (≈ one DeleteObjects of S3)
	textBatch         = 200  // conversations one step deletes
	retentionMaxSteps = 50   // steps of a kind per pass; the next pass goes on
	partitionsAhead   = 2
)

// partitionName is the name crr_ensure_phrase_partitions gives a month (00172).
var partitionName = regexp.MustCompile(`^crr_phrases_[0-9]{6}$`)

// audioRow is a phrase whose audio goes.
type audioRow struct {
	id, conv uuid.UUID
	started  time.Time
	key      string
}

// Retention is the hourly pass of the archive's terms (ADR-0181 §7), on one replica at a time:
// the phrase partitions ahead exist; the audio older than the workspace keeps it goes (its quota
// back), then the text — whole conversations with their phrases and presence — and the empty
// phrases stored before they were deleted on recognition; an emptied monthly partition older than
// the previous month is dropped.
func (s *Service) Retention(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		ok, err := q.CrrTryLockNamed(ctx, "crr_retention")
		if err != nil || !ok {
			return err
		}
		return s.retention(ctx)
	})
	if err != nil && ctx.Err() == nil {
		slog.WarnContext(ctx, "crr: retention", "err", err)
	}
}

func (s *Service) retention(ctx context.Context) error {
	// Everything commits on its own (s.db.Q): the transaction of Retention only holds the lock — a
	// partition created inside it would lock crr_phrases against the intake for the whole pass.
	if _, err := s.db.Q.EnsurePhrasePartitions(ctx, partitionsAhead); err != nil {
		return err
	}
	for range retentionMaxSteps {
		rows, err := s.db.Q.CrrExpiredAudio(ctx, audioBatch)
		if err != nil {
			return err
		}
		batch := make([]audioRow, len(rows))
		for i, r := range rows {
			batch[i] = audioRow{id: r.ID, conv: r.ConversationID, started: r.StartedAt, key: r.BlobKey}
		}
		if err := s.deleteAudio(ctx, batch); err != nil {
			return err
		}
		if len(rows) < audioBatch {
			break
		}
	}
	if err := s.purgeDeleted(ctx); err != nil { // deleted by a person, an object was left then (archive.go)
		return err
	}
	for range retentionMaxSteps {
		ids, err := s.db.Q.CrrExpiredConversations(ctx, textBatch)
		if err != nil {
			return err
		}
		if len(ids) == 0 {
			break
		}
		n, err := s.deleteConversations(ctx, ids)
		if err != nil {
			return err
		}
		if len(ids) < textBatch || n < int64(len(ids)) { // the rest waits for its audio: next pass
			break
		}
	}
	// Empty phrases stored before they were deleted on recognition (empty.go). After the terms: a
	// long queue (an object delete per phrase) may use up the pass's time, and must not hold back
	// the deletions people and the terms asked for.
	if err := s.emptyBackfill(ctx); err != nil {
		return err
	}
	return s.dropEmptyPartitions(ctx)
}

// DeleteConversations removes conversations with their audio, phrases and presence — the one
// place every deletion goes through (ADR-0181 §12.1: RAG adds its index here). A conversation
// whose audio could not be deleted from the store stays whole (the retention pass takes it
// again; a caller deleting for a person marks it deleted first) — its objects must never
// outlive the rows that point at them.
func (s *Service) DeleteConversations(ctx context.Context, ids []uuid.UUID) error {
	_, err := s.deleteConversations(ctx, ids)
	return err
}

// Purge deletes conversations already marked deleted (a deleted room's, rooms.Handlers) in
// batches: their audio leaves the store and the quota, then their rows. What fails stays marked
// for the retention pass (purgeDeleted). Runs off the request: a 24/7 room has many objects.
func (s *Service) Purge(ctx context.Context, ids []uuid.UUID) {
	for len(ids) > 0 && ctx.Err() == nil {
		n := min(len(ids), textBatch)
		if err := s.DeleteConversations(ctx, ids[:n]); err != nil {
			slog.WarnContext(ctx, "crr: purge deleted conversations, left to the retention pass", "err", err)
		}
		ids = ids[n:]
	}
}

// deleteConversations is DeleteConversations telling how many are gone.
func (s *Service) deleteConversations(ctx context.Context, ids []uuid.UUID) (int64, error) {
	rows, err := s.db.Q.CrrConversationAudio(ctx, ids)
	if err != nil {
		return 0, err
	}
	batch := make([]audioRow, len(rows))
	for i, r := range rows {
		batch[i] = audioRow{id: r.ID, conv: r.ConversationID, started: r.StartedAt, key: r.BlobKey}
	}
	if err := s.deleteAudio(ctx, batch); err != nil {
		return 0, err
	}
	return db.GuardValue(ctx, s.db, func(q *sqlc.Queries) (int64, error) { return q.CrrDeleteConversations(ctx, ids) })
}

// deleteAudio removes the phrases' objects first, then forgets their keys and gives the counted
// bytes back to the workspaces' quota. A failed object delete keeps its row for the next pass.
func (s *Service) deleteAudio(ctx context.Context, rows []audioRow) error {
	if len(rows) == 0 {
		return nil
	}
	ids := make([]uuid.UUID, 0, len(rows))
	starts := make([]time.Time, 0, len(rows))
	convs := map[uuid.UUID]bool{}
	for _, r := range rows {
		if err := s.store.Delete(ctx, r.key); err != nil {
			slog.WarnContext(ctx, "crr: delete phrase audio", "key", r.key, "err", err)
			continue
		}
		ids, starts = append(ids, r.id), append(starts, r.started)
		convs[r.conv] = true
	}
	if len(ids) == 0 {
		return nil
	}
	conv := make([]uuid.UUID, 0, len(convs))
	for c := range convs {
		conv = append(conv, c)
	}
	return s.db.Tx(ctx, func(q *sqlc.Queries) error {
		// The bytes of the keys this pass forgot, not of the rows it read: another pass over the
		// same phrases (a deleted room's purge and retention) must not release them twice.
		gone, err := q.CrrForgetAudio(ctx, sqlc.CrrForgetAudioParams{Ids: ids, Starts: starts})
		if err != nil {
			return err
		}
		freed := map[uuid.UUID]int64{}
		for _, g := range gone {
			freed[g.WorkspaceID] += int64(g.Bytes)
		}
		for ws, n := range freed {
			if n == 0 {
				continue
			}
			if err := q.ReleaseQuota(ctx, sqlc.ReleaseQuotaParams{Size: n, ID: ws}); err != nil {
				return err
			}
		}
		return q.CrrMarkAudioDeleted(ctx, conv)
	})
}

// dropEmptyPartitions drops the monthly partitions of crr_phrases that are empty and older than
// the previous month (the text of a whole month is gone).
func (s *Service) dropEmptyPartitions(ctx context.Context) error {
	keep := "crr_phrases_" + time.Now().UTC().AddDate(0, -1, 0).Format("200601")
	var names []string
	err := s.db.ReadTx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT c.relname::text FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
			WHERE i.inhparent = 'crr_phrases'::regclass ORDER BY 1`)
		if err != nil {
			return err
		}
		names, err = pgx.CollectRows(rows, pgx.RowTo[string])
		return err
	})
	if err != nil {
		return err
	}
	for _, name := range names {
		if !partitionName.MatchString(name) || name >= keep {
			continue
		}
		table := pgx.Identifier{name}.Sanitize()
		dropped := false
		// One transaction: the emptiness check and the drop see the same partition (ACCESS
		// EXCLUSIVE once dropped; an intake into a month this old is refused anyway).
		err := s.db.TxRaw(ctx, func(_ *sqlc.Queries, tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, "SET LOCAL lock_timeout = '5s'"); err != nil {
				return err
			}
			var found bool
			if err := tx.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM "+table+")").Scan(&found); err != nil || found {
				return err
			}
			_, err := tx.Exec(ctx, "DROP TABLE IF EXISTS "+table)
			dropped = err == nil
			return err
		})
		if err != nil {
			return err
		}
		if dropped {
			slog.InfoContext(ctx, "crr: dropped an emptied phrase partition", "partition", name)
		}
	}
	return nil
}

package conversations

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// Phrases recognized as empty (ADR-0181, note of 2026-12-16): breath, clicks, a cough or keyboard
// noise the recorder cut as speech — the recognizer answers no text (or Noise blanks it). Such a
// phrase is of no use: it is deleted with its audio once its final outcome is stored (a suspect
// first answer asked again is not final). Its conversation is assembled from what is left; one
// left without a word is dropped (dropEmpty). The guard against a recognizer that answers empty
// text for real speech is no longer kept audio but the empty share per workspace
// (metricRecognized, metricRecognizedAudio): an alert on its sharp rise.

// emptyBatch: conversations of the backfill queue one step takes.
const emptyBatch = 50

// emptyPhrase is a phrase recognized as empty, to delete with its audio.
type emptyPhrase struct {
	id      uuid.UUID
	started time.Time
	key     *string
}

// blank reports a phrase recognized as empty: done, without text.
func blank(p sqlc.CrrPhrase) bool {
	return p.AsrStatus == "done" && (p.Text == nil || strings.TrimSpace(*p.Text) == "")
}

// Spoken is the condition that remark p (crr_phrases) is not one recognized as empty. Such
// phrases are deleted after recognition; the reads skip the ones still there (stored before,
// waiting for the backfill, or whose object delete failed).
func Spoken(p string) string {
	return "NOT (" + p + ".asr_status = 'done' AND btrim(coalesce(" + p + ".text, '')) = '')"
}

// deleteEmpty deletes phrases recognized as empty: their objects first, then their rows with the
// bytes back to the quota, in one transaction — the order of deleteAudio. A phrase whose object
// could not be deleted keeps its row (its assembly or the backfill takes it again): an object
// never outlives the row that points at it. The row change that made it empty has committed
// before (the recognition's result). Returns how many rows went.
func (s *Service) deleteEmpty(ctx context.Context, ps []emptyPhrase) (int, error) {
	ids := make([]uuid.UUID, 0, len(ps))
	starts := make([]time.Time, 0, len(ps))
	for _, p := range ps {
		if p.key != nil {
			if err := s.store.Delete(ctx, *p.key); err != nil {
				slog.WarnContext(ctx, "crr: delete empty phrase audio", "phrase", p.id, "key", *p.key, "err", err)
				continue
			}
		}
		ids, starts = append(ids, p.id), append(starts, p.started)
	}
	if len(ids) == 0 {
		return 0, nil
	}
	var n int
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		gone, err := q.CrrDeleteEmptyPhrases(ctx, sqlc.CrrDeleteEmptyPhrasesParams{Ids: ids, Starts: starts})
		if err != nil {
			return err
		}
		n = len(gone)
		freed := map[uuid.UUID]int64{}
		for _, g := range gone {
			freed[g.WorkspaceID] += int64(g.Bytes)
		}
		for ws, b := range freed {
			if b == 0 {
				continue
			}
			if err := q.ReleaseQuota(ctx, sqlc.ReleaseQuotaParams{Size: b, ID: ws}); err != nil {
				return err
			}
		}
		return nil
	})
	return n, err
}

// emptyBackfill deletes the empty phrases stored before they were deleted on recognition (the
// queue of 00200, a batch of conversations at a time, by the retention pass): their objects and
// rows, then a finished conversation left without a word is dropped like an empty one after
// recognition. A conversation still in the pipeline is assembled later (and dropped there if
// empty). A conversation leaves the queue once no empty phrase is left in it; one whose object
// could not be deleted waits for the next pass.
func (s *Service) emptyBackfill(ctx context.Context) error {
	after := uuid.Nil
	for range retentionMaxSteps {
		ids, err := s.db.Q.CrrEmptyBackfill(ctx, sqlc.CrrEmptyBackfillParams{After: after, Lim: emptyBatch})
		if err != nil || len(ids) == 0 {
			return err
		}
		after = ids[len(ids)-1]
		rows, err := s.db.Q.CrrEmptyPhrases(ctx, ids)
		if err != nil {
			return err
		}
		batch := make([]emptyPhrase, len(rows))
		for i, r := range rows {
			batch[i] = emptyPhrase{id: r.ID, started: r.StartedAt, key: r.BlobKey}
		}
		n, err := s.deleteEmpty(ctx, batch)
		if err != nil {
			return err
		}
		convs, err := s.db.Q.CrrConversationsByIDs(ctx, ids)
		if err != nil {
			return err
		}
		dropped := 0
		for _, c := range convs {
			// A finished conversation with a transcript has a word: CrrDropEmptyConversation keeps it.
			if c.DeletedAt != nil || (c.Status != "done" && c.Status != "failed") || (c.TranscriptText != nil && *c.TranscriptText != "") {
				continue
			}
			ok, err := s.dropEmpty(ctx, c)
			if err != nil {
				return err
			}
			if ok {
				dropped++
			}
		}
		if err := s.write(ctx, func(q *sqlc.Queries) error {
			_, err := q.CrrEmptyBackfillDone(ctx, ids)
			return err
		}); err != nil {
			return err
		}
		slog.InfoContext(ctx, "crr: empty phrases backfill", "conversations", len(ids), "phrases", n, "of", len(rows), "dropped", dropped)
		if len(ids) < emptyBatch {
			return nil
		}
	}
	return nil
}

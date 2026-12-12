package recording

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"

	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/pbconv"
)

// «Перезапустить транскрибацию и саммари» of a finished recording (CBF-280): the audio is sent
// to GPTunneL again as a new recording there (the device API has no re-run method, docs/17 §3),
// so the pipeline — upload, poll, the result job — runs exactly as it did the first time and the
// new summary / transcript replace the stored ones only when they arrive. Until then the old
// ones stay; the superseded GPTunneL recording (prev_gptunnel_id) is deleted there after the new
// result is stored (result.go), never before.

// errRestartBusy: the recording is still working (recording, uploading or processing); a re-run
// starts from a finished one only.
var errRestartBusy = httpx.Conflict("the recording is still being processed: wait for it to finish")

// retranscribe: POST /api/rooms/{id}/recordings/{rid}/retranscribe. Who may: the starter, the
// owner, MANAGE_MESSAGES in the room or MANAGE_RECORDINGS — as «Удалить запись» (the re-run is
// billed in GPTunneL like a new recording, so it is not a plain participant action).
func (s *Service) retranscribe(w http.ResponseWriter, r *http.Request) error {
	rec, acc, err := s.roomRecording(r)
	if err != nil {
		return err
	}
	me := uid(r)
	starter := rec.StartedBy != nil && *rec.StartedBy == me
	if !starter && !mayDeleteOthers(acc) {
		return httpx.Forbidden("only who started the recording, the owner, MANAGE_MESSAGES or MANAGE_RECORDINGS")
	}
	switch rec.Status {
	case "pending", "recording", "uploading", "processing":
		return errRestartBusy
	}
	if rec.FileID == nil && !pbconv.RecordingHasFile(rec) {
		return errFileGone
	}
	if err := s.checkAudioSource(r.Context(), rec); err != nil {
		return err
	}
	if tok, _, err := s.deviceToken(r.Context(), acc.WorkspaceID); err != nil {
		return err
	} else if tok == "" {
		return errNotPaired
	}
	// A re-run that never finished left the recording it superseded behind: it is older than the
	// one the row points at now, and its result (if any) is already stored here.
	if rec.PrevGptunnelID != "" && rec.PrevGptunnelID != rec.GptunnelID {
		old := rec
		old.GptunnelID = rec.PrevGptunnelID
		s.deleteRemote(context.WithoutCancel(r.Context()), old)
	}
	upd, err := db.GuardValue(r.Context(), s.db, func(guarded *sqlc.Queries) (sqlc.RoomRecording, error) {
		return guarded.RetranscribeRecording(r.Context(), rec.ID)
	})
	if db.IsNotFound(err) {
		return httpx.Conflict("the recording has changed meanwhile")
	}
	if err != nil {
		return err
	}
	slog.InfoContext(r.Context(), "recording: transcription restarted", "recording", upd.ID, "by", me, "reuploads", upd.Reuploads)
	s.retried(w, r, upd, "retranscription requested")
	return nil
}

// checkAudioSource checks that an audio the re-run can send is here, opening nothing: the kept
// attachment (a done recording's only copy once the result job removed the egress file), else
// the local file of the egress.
func (s *Service) checkAudioSource(ctx context.Context, rec sqlc.RoomRecording) error {
	if rec.FileID == nil {
		if _, err := s.store.stat(ctx, rec.File); err != nil {
			if errors.Is(err, errUnavailable) {
				return httpx.Unavailable(err)
			}
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
			s.forgetFile(ctx, rec)
			return errFileGone
		}
		return nil
	}
	if s.files == nil {
		return errFileGone
	}
	if _, err := s.db.Q.GetFile(ctx, *rec.FileID); err != nil {
		if db.IsNotFound(err) {
			return errFileGone
		}
		return err
	}
	return nil
}

// openUploadAudio opens the audio an upload sends (worker.upload): the kept attachment of a
// done recording (restarted from it, CBF-280), else the egress's file on the recordings volume
// or in the bucket. An error wrapping fs.ErrNotExist when there is none.
func (s *Service) openUploadAudio(ctx context.Context, rec sqlc.RoomRecording) (recordFile, int64, error) {
	if rec.FileID == nil || s.files == nil {
		return s.store.open(ctx, rec.File)
	}
	f, err := s.db.Q.GetFile(ctx, *rec.FileID)
	if db.IsNotFound(err) {
		return nil, 0, fmt.Errorf("recording: %w", fs.ErrNotExist)
	}
	if err != nil {
		return nil, 0, err
	}
	rc, size, err := s.files.Open(ctx, f)
	if err != nil {
		return nil, 0, err
	}
	rs, ok := rc.(io.ReadSeekCloser) // both blob drivers return one (fs: *os.File, s3: a ranged reader)
	if !ok {
		_ = rc.Close()
		return nil, 0, fmt.Errorf("recording: the kept audio of %s cannot be read at an offset", rec.ID)
	}
	return &keptAudio{r: rs}, size, nil
}

// keptAudio reads a stored audio file as a recordFile: the resumable upload asks for chunks at
// an offset, so ReadAt seeks and fills (as bucketFile does for the bucket).
type keptAudio struct {
	r io.ReadSeekCloser
}

func (a *keptAudio) Read(p []byte) (int, error) { return a.r.Read(p) }

func (a *keptAudio) ReadAt(p []byte, off int64) (int, error) {
	if _, err := a.r.Seek(off, io.SeekStart); err != nil {
		return 0, err
	}
	n, err := io.ReadFull(a.r, p)
	if errors.Is(err, io.ErrUnexpectedEOF) {
		err = io.EOF // the file ends inside p
	}
	return n, err
}

func (a *keptAudio) Close() error { return a.r.Close() }

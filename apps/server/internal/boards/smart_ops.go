package boards

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
)

// Idempotent smart tasks (CBF-340): a smart task with an operation_id is recorded once per
// caller, workspace and id (smart_task_operations, migration 00203), so an agent that lost the
// answer (a cut connection, a proxy timeout over a ~100 s request) retries with the same id and
// gets the first task back instead of a second card. The record is bound to the request by a
// fingerprint; the task and «done» are written in one transaction.
//
//	no record ──claim──▶ running ──task saved (same tx)──▶ done ──retry──▶ the same task (replayed)
//	                        │  └─AI error, refusal, timeout, limit──▶ failed ──retry──▶ claim again
//	                        └─lease runs out (the pod died)──────────────────────────▶ claim again
//	a retry while running (lease live) → OPERATION_RUNNING; another request under the id → OPERATION_CONFLICT
//
// A second request that comes while the first runs is answered at once (OPERATION_RUNNING) rather
// than held open: the first may take ~100 s, longer than the proxies in front of the API wait,
// and an agent retries anyway.

// Reasons of the idempotency errors (ApiError.reason).
const (
	ReasonOperationRunning  = "OPERATION_RUNNING"
	ReasonOperationConflict = "OPERATION_CONFLICT"
	ReasonOperationGone     = "OPERATION_TASK_GONE"
	reasonOperationTakenBy  = "OPERATION_TAKEN_OVER"
)

const (
	// smartLease bounds one attempt: SmartBudget for the files and the model, then the task's
	// creation. Another attempt may take the id over only after it.
	smartLease     = SmartBudget + 80*time.Second
	maxOperationID = 128
)

var operationIDRE = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// validOperationID checks an operation_id: "" (no idempotency) or 1..128 of A-Z a-z 0-9 . _ : -.
func validOperationID(s string) error {
	if s == "" || operationIDRE.MatchString(s) {
		return nil
	}
	return httpx.Validation("operationId", fmt.Sprintf("operation_id must be 1..%d characters of A-Z a-z 0-9 . _ : -", maxOperationID))
}

// smartFingerprint binds an operation to its request: the text as the server uses it, the
// priority and the attachments in any order.
func smartFingerprint(text string, prio v1.TaskPriority, attachments []string) []byte {
	ids := slices.Clone(attachments)
	slices.Sort(ids)
	h := sha256.New()
	h.Write([]byte("calaba/smart-task-operation/v1\x00"))
	h.Write([]byte(strconv.Itoa(len(text)) + ":" + text + "\x00"))
	h.Write([]byte(strconv.Itoa(int(prio)) + "\x00"))
	for _, id := range ids {
		h.Write([]byte(id + "\x00"))
	}
	return h.Sum(nil)
}

// opVerdict is what a request does with the record of its operation_id.
type opVerdict int

const (
	opRun      opVerdict = iota // no record, failed, or a running attempt whose lease ran out: claim and run
	opReplay                    // done: answer the first task
	opRunning                   // an attempt runs now: answer «still running»
	opConflict                  // another request under this id
)

// opRecord is the stored operation as the state machine reads it.
type opRecord struct {
	state       string // running | done | failed
	fingerprint []byte
	taskID      *uuid.UUID
	live        bool // a running attempt's lease has not run out
	leaseLeft   int  // seconds
}

// opDecide is the state machine of an operation_id (nil = no record yet).
func opDecide(rec *opRecord, fp []byte) opVerdict {
	if rec == nil {
		return opRun
	}
	if !bytes.Equal(rec.fingerprint, fp) {
		return opConflict // whatever its state: never another request's result, never a second task
	}
	switch rec.state {
	case "done":
		return opReplay
	case "running":
		if rec.live {
			return opRunning
		}
	}
	return opRun
}

func errOpRunning(left int) error {
	left = max(left, 5)
	e := httpx.Conflict(fmt.Sprintf("the first call with this operation_id is still running; call again with the same operation_id in about %d s", min(left, 60))).
		WithDetails(ReasonOperationRunning, 0, 0)
	e.RetryAfter = time.Duration(min(left, 60)) * time.Second
	return e
}

var (
	errOpConflict = httpx.Conflict("this operation_id was used for another request (other text, priority or files); a new request needs a new operation_id").
			WithDetails(ReasonOperationConflict, 0, 0)
	errOpGone = func() error {
		e := httpx.NotFound("the task of this operation_id")
		e.Message = "the operation is done, but its task was deleted or you no longer see it"
		return e.WithDetails(ReasonOperationGone, 0, 0)
	}()
	errOpTakenOver = httpx.Conflict("the operation was taken over by a later call with the same operation_id").
			WithDetails(reasonOperationTakenBy, 0, 0)
)

// smartOp is one request's hold on its operation_id.
type smartOp struct {
	s        *Service
	user, ws uuid.UUID
	id       string
	fp       []byte
	attempt  int32 // > 0 once claimed
	done     bool  // «done» was written in the task's transaction (committed only when create returned no error)
}

// lookup reads the record (nil = none).
func (o *smartOp) lookup(ctx context.Context) (*opRecord, error) {
	row, err := o.s.db.Q.GetSmartTaskOperation(ctx, sqlc.GetSmartTaskOperationParams{UserID: o.user, WorkspaceID: o.ws, OperationID: o.id})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &opRecord{state: row.State, fingerprint: row.Fingerprint, taskID: row.TaskID, live: row.Live, leaseLeft: int(row.LeaseLeft)}, nil
}

// claim takes the id for this attempt; when another holds it or it is done, the verdict says
// what to answer instead (opRun = claimed).
func (o *smartOp) claim(ctx context.Context) (opVerdict, *opRecord, error) {
	attempt, err := db.GuardValue(ctx, o.s.db, func(q *sqlc.Queries) (int32, error) {
		return q.ClaimSmartTaskOperation(ctx, sqlc.ClaimSmartTaskOperationParams{UserID: o.user, WorkspaceID: o.ws, OperationID: o.id,
			Fingerprint: o.fp, LeaseSeconds: smartLease.Seconds()})
	})
	if err == nil {
		o.attempt = attempt
		return opRun, nil, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return 0, nil, err
	}
	rec, err := o.lookup(ctx)
	if err != nil {
		return 0, nil, err
	}
	v := opDecide(rec, o.fp)
	if v == opRun { // the record changed between the two statements: treat it as running
		v = opRunning
	}
	return v, rec, nil
}

// finish marks the operation done with the task, in the task's transaction: when this attempt
// no longer holds the id, the task rolls back.
func (o *smartOp) finish(ctx context.Context, q *sqlc.Queries, taskID uuid.UUID) error {
	if o == nil || o.attempt == 0 {
		return nil
	}
	n, err := q.FinishSmartTaskOperation(ctx, sqlc.FinishSmartTaskOperationParams{UserID: o.user, WorkspaceID: o.ws, OperationID: o.id,
		Attempt: o.attempt, TaskID: &taskID})
	if err != nil {
		return err
	}
	if n != 1 {
		return errOpTakenOver
	}
	o.done = true
	return nil
}

// release marks a claimed attempt that saved nothing as failed (retryable at once). It runs
// after the request, so a client that went away still frees its id. An error after finish may
// mean the task's transaction rolled back (a later statement or the commit failed) and the
// record is still «running»: it is released too — the statement touches only a running record
// of this attempt, so a committed «done» stays.
func (o *smartOp) release(ctx context.Context, cause error) {
	if o == nil || o.attempt == 0 || (o.done && cause == nil) {
		return
	}
	reason := "refused"
	if cause != nil {
		reason = httpx.AsError(cause).Reason
		if reason == "" {
			reason = httpx.AsError(cause).Code.String()
		}
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := db.GuardExec(ctx, o.s.db, func(q *sqlc.Queries) error {
		return q.FailSmartTaskOperation(ctx, sqlc.FailSmartTaskOperationParams{UserID: o.user, WorkspaceID: o.ws, OperationID: o.id,
			Attempt: o.attempt, Error: clipRunes(reason, 64)})
	}); err != nil {
		// The lease frees the id later.
		slog.WarnContext(ctx, "boards: smart task operation not released", "workspace", o.ws, "by", o.user, "err", err)
	}
}

// errOpProceed: answerOperation's «go on, this request runs».
var errOpProceed = errors.New("boards: the operation proceeds")

// answerOperation answers a verdict other than opRun (errOpProceed for it).
func (s *Service) answerOperation(w http.ResponseWriter, r *http.Request, wsID uuid.UUID, v opVerdict, rec *opRecord) error {
	switch v {
	case opReplay:
		return s.replaySmartTask(w, r, wsID, rec)
	case opRunning:
		left := 0
		if rec != nil {
			left = rec.leaseLeft
		}
		return errOpRunning(left)
	case opConflict:
		return errOpConflict
	}
	return errOpProceed
}

// replay answers the first call's task, after checking that the caller sees it now (their rights
// in the workspace may have changed since): 404 OPERATION_TASK_GONE otherwise, without the key.
func (s *Service) replaySmartTask(w http.ResponseWriter, r *http.Request, wsID uuid.UUID, rec *opRecord) error {
	if rec.taskID == nil {
		return errOpGone
	}
	t, ok, err := taskByID(r.Context(), s.db.Pool, *rec.taskID, false)
	if err != nil {
		return err
	}
	if !ok || t.WorkspaceID != wsID {
		return errOpGone
	}
	if _, err := taskOf(r, s.db.Q, t); err != nil { // GET /api/tasks/{id}'s access, now
		if httpx.AsError(err).Status == http.StatusNotFound {
			return errOpGone
		}
		return err
	}
	out, err := s.taskResponse(r, t.ID, false)
	if err != nil {
		return err
	}
	slog.InfoContext(r.Context(), "boards: smart task replayed", "workspace", wsID, "by", uid(r), "task", t.ID)
	httpx.Write(w, http.StatusOK, &v1.CreateSmartTaskResponse{Task: out.GetTask(), Replayed: true})
	return nil
}

// SweepSmartOperations deletes the records 7 days after their last change (the query's
// retention; 1000 per statement, at most 10 statements a pass).
func (s *Service) SweepSmartOperations(ctx context.Context) (int64, error) {
	var total int64
	for range 10 {
		n, err := db.GuardValue(ctx, s.db, func(q *sqlc.Queries) (int64, error) { return q.DeleteOldSmartTaskOperations(ctx) })
		total += n
		if err != nil || n < 1000 {
			return total, err
		}
	}
	return total, nil
}

package boards

import (
	"bytes"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
)

// CBF-340: the operation_id state machine — a new, failed or abandoned id runs; a finished one
// replays; a running one says so; another request under the id is a conflict in any state.
func TestOpDecide(t *testing.T) {
	fp := smartFingerprint("text", v1.TaskPriority_TASK_PRIORITY_NONE, nil)
	other := smartFingerprint("text!", v1.TaskPriority_TASK_PRIORITY_NONE, nil)
	task := uuid.New()
	for _, c := range []struct {
		name string
		rec  *opRecord
		fp   []byte
		want opVerdict
	}{
		{"new", nil, fp, opRun},
		{"done", &opRecord{state: "done", fingerprint: fp, taskID: &task}, fp, opReplay},
		{"done, task deleted", &opRecord{state: "done", fingerprint: fp}, fp, opReplay}, // replay answers OPERATION_TASK_GONE
		{"running", &opRecord{state: "running", fingerprint: fp, live: true, leaseLeft: 90}, fp, opRunning},
		{"running, lease ran out", &opRecord{state: "running", fingerprint: fp}, fp, opRun},
		{"failed", &opRecord{state: "failed", fingerprint: fp}, fp, opRun},
		{"done, other request", &opRecord{state: "done", fingerprint: fp, taskID: &task}, other, opConflict},
		{"running, other request", &opRecord{state: "running", fingerprint: fp, live: true}, other, opConflict},
		{"failed, other request", &opRecord{state: "failed", fingerprint: fp}, other, opConflict},
	} {
		if got := opDecide(c.rec, c.fp); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

func TestSmartFingerprint(t *testing.T) {
	a := smartFingerprint("микрофон", v1.TaskPriority_TASK_PRIORITY_MEDIUM, []string{"f1", "f2"})
	if len(a) != 32 || !bytes.Equal(a, smartFingerprint("микрофон", v1.TaskPriority_TASK_PRIORITY_MEDIUM, []string{"f2", "f1"})) {
		t.Fatal("not stable or depends on the order of the files")
	}
	for name, b := range map[string][]byte{
		"text":     smartFingerprint("микрофоН", v1.TaskPriority_TASK_PRIORITY_MEDIUM, []string{"f1", "f2"}),
		"priority": smartFingerprint("микрофон", v1.TaskPriority_TASK_PRIORITY_NONE, []string{"f1", "f2"}),
		"files":    smartFingerprint("микрофон", v1.TaskPriority_TASK_PRIORITY_MEDIUM, []string{"f1"}),
		"split":    smartFingerprint("микрофон\x00f1", v1.TaskPriority_TASK_PRIORITY_MEDIUM, []string{"f2"}),
	} {
		if bytes.Equal(a, b) {
			t.Errorf("another %s, the same fingerprint", name)
		}
	}
}

func TestValidOperationID(t *testing.T) {
	for _, ok := range []string{"", "a", "mic-choice-test-001", "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", "job:42.retry_1", strings.Repeat("x", 128)} {
		if err := validOperationID(ok); err != nil {
			t.Errorf("%q: %v", ok, err)
		}
	}
	for _, bad := range []string{" ", "a b", "кириллица", "a/b", "a\nb", strings.Repeat("x", 129), "<script>"} {
		err := validOperationID(bad)
		var e *httpx.Error
		if !errors.As(err, &e) || e.Status != http.StatusUnprocessableEntity || e.Field != "operationId" {
			t.Errorf("%q: %v", bad, err)
		}
	}
}

// An agent never gets a board «Только люди» offered; a person in the app does.
func TestSmartForAgent(t *testing.T) {
	people := perm.BoardAccess{HumansOnly: true}
	if smartForAgent(people, true) || !smartForAgent(people, false) || !smartForAgent(perm.BoardAccess{}, true) {
		t.Fatal("humans-only boards for agents")
	}
}

func TestErrOpRunning(t *testing.T) {
	e := httpx.AsError(errOpRunning(500))
	if e.Status != http.StatusConflict || e.Reason != ReasonOperationRunning || e.RetryAfter.Seconds() != 60 || !strings.Contains(e.Message, "60 s") {
		t.Fatalf("running: %+v", e)
	}
	if e := httpx.AsError(errOpRunning(0)); e.RetryAfter.Seconds() != 5 {
		t.Fatalf("running, lease ended: %+v", e)
	}
}

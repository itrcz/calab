package boards

import (
	"testing"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// statusSpans folds the journal into the status periods of GET /tasks/{id}/status-spans. The
// rows are oldest first, as ListTaskStatusHistory returns them (id is uuidv7).

var (
	boardA = uuid.MustParse("01990000-0000-7000-8000-000000000001")
	boardB = uuid.MustParse("01990000-0000-7000-8000-000000000002")
	stBack = uuid.MustParse("01990000-0000-7000-8000-000000000011")
	stTodo = uuid.MustParse("01990000-0000-7000-8000-000000000012")
	stWork = uuid.MustParse("01990000-0000-7000-8000-000000000013")
)

const (
	id1 = "01990000-0000-7000-8000-000000000101"
	id2 = "01990000-0000-7000-8000-000000000102"
	id3 = "01990000-0000-7000-8000-000000000103"
)

func entry(id string, kind string, at time.Time, before, after string) sqlc.TaskActivity {
	return sqlc.TaskActivity{
		ID: uuid.MustParse(id), BoardID: boardA, Kind: kind,
		Before: []byte(before), After: []byte(after), CreatedAt: at,
	}
}

// wantSpan checks one folded period: status, board, from / to (to empty = the open one).
func wantSpan(t *testing.T, label string, s *v1.TaskStatusSpan, status, board string, from time.Time, to *time.Time) {
	t.Helper()
	if s.GetStatusId() != status || s.GetBoardId() != board {
		t.Fatalf("%s: %s/%s, want %s/%s", label, s.GetBoardId(), s.GetStatusId(), board, status)
	}
	if !s.GetFrom().AsTime().Equal(from) {
		t.Fatalf("%s: from %v, want %v", label, s.GetFrom().AsTime(), from)
	}
	if to == nil {
		if s.GetTo() != nil {
			t.Fatalf("%s: to %v, want open", label, s.GetTo().AsTime())
		}
		return
	}
	if s.GetTo() == nil || !s.GetTo().AsTime().Equal(*to) {
		t.Fatalf("%s: to %v, want %v", label, s.GetTo(), *to)
	}
}

func TestStatusSpansUsual(t *testing.T) {
	t0 := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	t1 := t0.Add(time.Hour)
	t2 := t0.Add(2 * time.Hour)
	rows := []sqlc.TaskActivity{
		entry(id1, "created", t0, ``, `{"title":"x","status_id":"`+stBack.String()+`"}`),
		entry(id2, "status", t1, `{"status_id":"`+stBack.String()+`"}`, `{"status_id":"`+stTodo.String()+`"}`),
		entry(id3, "status", t2, `{"status_id":"`+stTodo.String()+`"}`, `{"status_id":"`+stWork.String()+`"}`),
	}
	spans := statusSpans(rows, boardA, stWork, t0)
	if len(spans) != 3 {
		t.Fatalf("spans: %v", spans)
	}
	wantSpan(t, "first", spans[0], stBack.String(), boardA.String(), t0, &t1)
	wantSpan(t, "second", spans[1], stTodo.String(), boardA.String(), t1, &t2)
	wantSpan(t, "open", spans[2], stWork.String(), boardA.String(), t2, nil)
}

func TestStatusSpansNoOpMerges(t *testing.T) {
	t0 := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	t1 := t0.Add(time.Hour)
	t2 := t0.Add(2 * time.Hour)
	rows := []sqlc.TaskActivity{
		entry(id1, "created", t0, ``, `{"status_id":"`+stBack.String()+`"}`),
		entry(id2, "status", t1, `{"status_id":"`+stBack.String()+`"}`, `{"status_id":"`+stTodo.String()+`"}`),
		// A change whose after is the status it already shows: the period goes on.
		entry(id3, "status", t2, `{"status_id":"`+stTodo.String()+`"}`, `{"status_id":"`+stTodo.String()+`"}`),
	}
	spans := statusSpans(rows, boardA, stTodo, t0)
	if len(spans) != 2 {
		t.Fatalf("spans: %v", spans)
	}
	wantSpan(t, "open", spans[1], stTodo.String(), boardA.String(), t1, nil)
}

func TestStatusSpansCreatedWithoutStatus(t *testing.T) {
	// Old data: the "created" entry has no status_id, the first period comes from the first
	// change's before and starts at the task's creation.
	t0 := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	t1 := t0.Add(48 * time.Hour)
	rows := []sqlc.TaskActivity{
		entry(id1, "created", t0, ``, `{"title":"x"}`),
		entry(id2, "status", t1, `{"status_id":"`+stBack.String()+`"}`, `{"status_id":"`+stWork.String()+`"}`),
	}
	spans := statusSpans(rows, boardA, stWork, t0)
	if len(spans) != 2 {
		t.Fatalf("spans: %v", spans)
	}
	wantSpan(t, "prepended", spans[0], stBack.String(), boardA.String(), t0, &t1)
	wantSpan(t, "open", spans[1], stWork.String(), boardA.String(), t1, nil)
}

func TestStatusSpansMovedBoardPrepend(t *testing.T) {
	// The first usable entry is a move to another board: the prepended period keeps the old
	// board and the old status, from the task's creation to the move.
	t0 := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	t1 := t0.Add(time.Hour)
	rows := []sqlc.TaskActivity{
		entry(id1, "created", t0, ``, `{"title":"x"}`),
		{
			ID: uuid.MustParse(id2), BoardID: boardB, Kind: "moved_board", CreatedAt: t1,
			Before: []byte(`{"board_id":"` + boardA.String() + `","status_id":"` + stBack.String() + `"}`),
			After:  []byte(`{"board_id":"` + boardB.String() + `","status_id":"` + stTodo.String() + `"}`),
		},
	}
	spans := statusSpans(rows, boardB, stTodo, t0)
	if len(spans) != 2 {
		t.Fatalf("spans: %v", spans)
	}
	wantSpan(t, "prepended", spans[0], stBack.String(), boardA.String(), t0, &t1)
	wantSpan(t, "open", spans[1], stTodo.String(), boardB.String(), t1, nil)
}

func TestStatusSpansChangeWithoutBefore(t *testing.T) {
	// A change whose before carries no status: nothing to prepend, the story starts at the change.
	t0 := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	t1 := t0.Add(time.Hour)
	rows := []sqlc.TaskActivity{
		entry(id1, "status", t1, ``, `{"status_id":"`+stWork.String()+`"}`),
	}
	spans := statusSpans(rows, boardA, stWork, t0)
	if len(spans) != 1 {
		t.Fatalf("spans: %v", spans)
	}
	wantSpan(t, "open", spans[0], stWork.String(), boardA.String(), t1, nil)
}

func TestStatusSpansEmptyJournal(t *testing.T) {
	t0 := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	// No rows at all: one open period of the task's current status from its creation.
	spans := statusSpans(nil, boardA, stTodo, t0)
	if len(spans) != 1 {
		t.Fatalf("spans: %v", spans)
	}
	wantSpan(t, "open", spans[0], stTodo.String(), boardA.String(), t0, nil)
	// Rows, but none of them names a status (old data): the same single period.
	rows := []sqlc.TaskActivity{
		entry(id1, "created", t0, ``, `{"title":"x"}`),
		entry(id2, "title", t0.Add(time.Hour), `{"title":"x"}`, `{"title":"y"}`),
	}
	rest := statusSpans(rows, boardA, stTodo, t0)
	if len(rest) != 1 || rest[0].GetStatusId() != spans[0].GetStatusId() ||
		!rest[0].GetFrom().AsTime().Equal(spans[0].GetFrom().AsTime()) || rest[0].GetTo() != nil {
		t.Fatalf("rows without a status: %v", rest)
	}
}

package boards

import (
	"testing"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/notifications"
)

// TestLinkActivities (CBF-322): status and assignee notices point at the task's stored entry of
// their kind (the last one), never at another task's or at a dropped no-op; others get none.
func TestLinkActivities(t *testing.T) {
	task, other := uuid.New(), uuid.New()
	row := func(task uuid.UUID, kind string) *sqlc.TaskActivity {
		return &sqlc.TaskActivity{ID: uuid.New(), TaskID: task, Kind: kind}
	}
	created, status, assignees, otherStatus := row(task, "created"), row(task, "status"), row(task, "assignees"), row(other, "status")
	u := uuid.New()
	c := change{
		journal: []journalEntry{
			{task: task, row: created},
			{task: task, row: status},
			{task: other, row: otherStatus},
			{task: task, row: assignees},
			{task: task, replaced: uuid.New()}, // a no-op merge: no stored entry
		},
		notices: []notice{
			{user: u, kind: notifications.TaskStatus},
			{user: u, kind: notifications.TaskAssigned},
			{user: u, kind: notifications.TaskUnassigned},
			{user: u, kind: notifications.TaskComment, message: uuid.New()},
			{user: u, kind: notifications.TaskPriority},
		},
	}
	c.linkActivities(task)
	want := []uuid.UUID{status.ID, assignees.ID, assignees.ID, uuid.Nil, uuid.Nil}
	for i, n := range c.notices {
		if n.activity != want[i] {
			t.Fatalf("notice %d (%s): activity %v, want %v", i, n.kind, n.activity, want[i])
		}
	}

	// A new task's assignee: the "created" entry; a status notice without a status entry: none.
	c = change{journal: []journalEntry{{task: task, row: created}}, notices: []notice{{kind: notifications.TaskAssigned}, {kind: notifications.TaskStatus}}}
	c.linkActivities(task)
	if c.notices[0].activity != created.ID || c.notices[1].activity != uuid.Nil {
		t.Fatalf("created: %v", c.notices)
	}
}

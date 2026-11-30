package boards

import (
	"testing"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/httpx"
)

func TestPlanGate(t *testing.T) {
	est := int16(5)
	zero := int16(0)
	parent := uuid.New()
	cases := []struct {
		name     string
		on       bool
		parent   *uuid.UUID
		from, to string
		estimate *int16
		due      bool
		field    string // "" = passes
	}{
		{"off", false, nil, "unstarted", "started", nil, false, ""},
		{"no estimate", true, nil, "unstarted", "started", nil, true, "estimate"},
		{"zero estimate", true, nil, "backlog", "started", &zero, true, "estimate"},
		{"no due", true, nil, "unstarted", "started", &est, false, "dueOn"},
		{"planned", true, nil, "unstarted", "started", &est, true, ""},
		{"within started", true, nil, "started", "started", nil, false, ""},
		{"to completed", true, nil, "unstarted", "completed", nil, false, ""},
		{"subtask", true, &parent, "unstarted", "started", nil, false, ""},
	}
	for _, c := range cases {
		err := planGate(c.on, c.parent, c.from, c.to, c.estimate, c.due)
		switch {
		case c.field == "" && err != nil:
			t.Errorf("%s: %v", c.name, err)
		case c.field != "" && (err == nil || httpx.AsError(err).Field != c.field):
			t.Errorf("%s: %v, want field %s", c.name, err, c.field)
		}
	}
}

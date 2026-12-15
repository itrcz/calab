package boards

import (
	"encoding/json"
	"os"
	"slices"
	"strconv"
	"testing"
)

// TestMentionKeys: the shared vectors of the task key recogniser (CBF-311, ADR-0194); the
// desktop's lib/boards/taskKeys.test.ts reads the same file.
func TestMentionKeys(t *testing.T) {
	raw, err := os.ReadFile("../../../../proto/testdata/task_keys.json")
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Origins []string `json:"origins"`
		Cases   []struct {
			Name string   `json:"name"`
			Text string   `json:"text"`
			Keys []string `json:"keys"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range table.Cases {
		got := MentionKeys(c.Text, table.Origins)
		if len(got) == 0 && len(c.Keys) == 0 {
			continue
		}
		if !slices.Equal(got, c.Keys) {
			t.Errorf("%s: MentionKeys(%q) = %q, want %q", c.Name, c.Text, got, c.Keys)
		}
	}
}

func TestMentionKeysCap(t *testing.T) {
	text := ""
	for i := 1; i <= MaxKeyMentions+10; i++ {
		text += " DEV-" + strconv.Itoa(i)
	}
	if got := MentionKeys(text, nil); len(got) != MaxKeyMentions {
		t.Fatalf("got %d keys, want %d", len(got), MaxKeyMentions)
	}
}

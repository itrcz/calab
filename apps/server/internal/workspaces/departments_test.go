package workspaces

import (
	"strings"
	"testing"
)

// TestDepartmentName (ADR-0174): trimmed, 1..64 characters (runes, not bytes), no control characters.
func TestDepartmentName(t *testing.T) {
	for in, want := range map[string]string{
		"  Продажи ":            "Продажи",
		"R&D":                   "R&D",
		strings.Repeat("я", 64): strings.Repeat("я", 64),
	} {
		got, err := DepartmentName(in)
		if err != nil || got != want {
			t.Errorf("DepartmentName(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, in := range []string{"", "   ", strings.Repeat("я", 65), "a\nb", "tab\there"} {
		if _, err := DepartmentName(in); err == nil {
			t.Errorf("DepartmentName(%q) accepted", in)
		}
	}
}

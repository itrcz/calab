package config

import (
	"fmt"
	"strings"

	"github.com/google/uuid"
)

// CRR returns the deployment switches of continuous room recording (ADR-0181 §10): CRR_ENABLED
// (default off) and the rollout allowlist CRR_WORKSPACES (empty = every workspace).
func (c *Config) CRR() (enabled bool, workspaces []uuid.UUID) {
	enabled, _ = parseOff(c.CRREnabled)
	for _, raw := range c.CRRWorkspaces {
		if id, err := uuid.Parse(strings.TrimSpace(raw)); err == nil && id != uuid.Nil {
			workspaces = append(workspaces, id)
		}
	}
	return enabled, workspaces
}

func (c *Config) validateCRR() error {
	if _, ok := parseOff(c.CRREnabled); !ok {
		return fmt.Errorf("CRR_ENABLED must be on/off (or true/false/1/0), got %q", c.CRREnabled)
	}
	for _, raw := range c.CRRWorkspaces {
		if id, err := uuid.Parse(strings.TrimSpace(raw)); err != nil || id == uuid.Nil {
			return fmt.Errorf("CRR_WORKSPACES requires comma-separated nonzero workspace UUIDs, got %q", raw)
		}
	}
	return nil
}

// parseOff reads an on/off switch whose default is off: on/off/true/false/1/0, case- and
// space-insensitive; empty = off. ok is false for anything else.
func parseOff(v string) (on, ok bool) {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "on", "true", "1":
		return true, true
	case "", "off", "false", "0":
		return false, true
	}
	return false, false
}

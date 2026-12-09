package config

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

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
	if _, ok := c.CRRMeetingSpeechMode(); !ok {
		return fmt.Errorf("CRR_MEETING_SPEECH must be off, shadow or on, got %q", c.CRRMeetingSpeech)
	}
	if _, ok := parseOff(c.CRRRAG); !ok {
		return fmt.Errorf("CRR_RAG must be on/off (or true/false/1/0), got %q", c.CRRRAG)
	}
	if c.CRREmbedURL != "" && Origin(c.CRREmbedURL) == "" {
		return fmt.Errorf("CRR_EMBED_URL must be an absolute http(s) URL, got %q", c.CRREmbedURL)
	}
	if c.CRREmbedURL != "" && strings.TrimSpace(c.CRREmbedModel) == "" {
		return errors.New("CRR_EMBED_MODEL is required with CRR_EMBED_URL (it names the vectors' collection)")
	}
	if c.CRREmbedConcurrency < 0 || c.CRREmbedConcurrency > 64 { // 0 = 2
		return errors.New("CRR_EMBED_CONCURRENCY must be 1..64")
	}
	if c.CRRQdrantURL != "" && Origin(c.CRRQdrantURL) == "" {
		return fmt.Errorf("CRR_QDRANT_URL must be an absolute http(s) URL, got %q", c.CRRQdrantURL)
	}
	if n := c.CRRQdrantCollection; n != "" && !qdrantName.MatchString(n) {
		return fmt.Errorf("CRR_QDRANT_COLLECTION must be 1..64 of a-z, 0-9, _ and -, got %q", n)
	}
	if c.CRRAskPerMinute < 0 || c.CRRAskPerMinute > 600 { // 0 = 5
		return errors.New("CRR_ASK_PER_MINUTE must be 1..600")
	}
	if c.CRRAskDaily < 0 || c.CRRAskDaily > 1_000_000 { // 0 = 300
		return errors.New("CRR_ASK_DAILY must be 1..1000000")
	}
	if _, ok := parseOff(c.CRRASR); !ok {
		return fmt.Errorf("CRR_ASR must be on/off (or true/false/1/0), got %q", c.CRRASR)
	}
	// The recorder's token opens only its own socket: the IVR worker's or the registration
	// agent's must not (they get other secrets).
	if t := c.RecorderAgentToken; t != "" && (t == c.IVRAgentToken || t == c.SIPRegAgentToken) {
		return errors.New("RECORDER_AGENT_TOKEN must differ from IVR_AGENT_TOKEN and SIPREG_AGENT_TOKEN")
	}
	if c.CRRASRURL != "" && Origin(c.CRRASRURL) == "" {
		return fmt.Errorf("CRR_ASR_URL must be an absolute http(s) URL, got %q", c.CRRASRURL)
	}
	if c.CRRASRConcurrency < 0 || c.CRRASRConcurrency > 64 { // 0 = 4
		return errors.New("CRR_ASR_CONCURRENCY must be 1..64")
	}
	if c.CRRASRMaxLag != 0 && c.CRRASRMaxLag < time.Minute { // 0 = 6h
		return errors.New("CRR_ASR_MAX_LAG must be at least 1m")
	}
	if g := c.CRRConversationGap; g != 0 && (g < time.Minute || g > 3*time.Hour) { // 0 = 10m
		return errors.New("CRR_CONVERSATION_GAP must be between 1m and 3h")
	}
	return nil
}

var qdrantName = regexp.MustCompile(`^[a-z0-9_-]{1,64}$`)

// Modes of CRR_MEETING_SPEECH.
const (
	MeetingSpeechOff    = "off"
	MeetingSpeechShadow = "shadow"
	MeetingSpeechOn     = "on"
)

// CRRMeetingSpeechMode reads CRR_MEETING_SPEECH: off (default, also empty/false/0), shadow, on
// (also true/1); ok is false for anything else.
func (c *Config) CRRMeetingSpeechMode() (mode string, ok bool) {
	v := strings.ToLower(strings.TrimSpace(c.CRRMeetingSpeech))
	if v == MeetingSpeechShadow {
		return MeetingSpeechShadow, true
	}
	on, ok := parseOff(v)
	if !ok {
		return MeetingSpeechOff, false
	}
	if on {
		return MeetingSpeechOn, true
	}
	return MeetingSpeechOff, true
}

// CRRAskLimits are the limits of answers over the archive (ADR-0186 §5): questions a minute per
// person and a day per workspace (0 = the defaults, 5 and 300).
func (c *Config) CRRAskLimits() (perMinute, daily int) {
	perMinute, daily = c.CRRAskPerMinute, c.CRRAskDaily
	if perMinute <= 0 {
		perMinute = 5
	}
	if daily <= 0 {
		daily = 300
	}
	return perMinute, daily
}

// CRRAskModelName is the model of answers on GPTunneL: CRR_ASK_MODEL, else CRR_SUMMARY_MODEL
// (empty: the workspace's model).
func (c *Config) CRRAskModelName() string {
	if m := strings.TrimSpace(c.CRRAskModel); m != "" {
		return m
	}
	return c.CRRSummaryModel
}

// CRRRAGWorkspaces are the workspaces RAG over the archive runs in (ADR-0186 §8): those of
// CRR_WORKSPACES when CRR_RAG is on; none when it is off or the list is empty (until the decision
// about clients, stage 5 of ADR-0181, an empty list does not mean «every workspace» here).
func (c *Config) CRRRAGWorkspaces() []uuid.UUID {
	if on, _ := parseOff(c.CRRRAG); !on {
		return nil
	}
	_, ws := c.CRR()
	return ws
}

// CRRASROn reports CRR_ASR (default on).
func (c *Config) CRRASROn() bool {
	if strings.TrimSpace(c.CRRASR) == "" {
		return true
	}
	on, _ := parseOff(c.CRRASR)
	return on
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

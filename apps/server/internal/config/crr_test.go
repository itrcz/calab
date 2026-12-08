package config

import (
	"strings"
	"testing"
	"time"
)

// The pipeline's settings of continuous recording (ADR-0181 §11): zero values are the defaults,
// the recorder's token differs from the other agents', CRR_ASR is on unless switched off.
func TestValidateCRRPipeline(t *testing.T) {
	ok := Config{CRREnabled: "on", CRRASRURL: "https://grom.example/", CRRASRConcurrency: 4, CRRASRMaxLag: 6 * time.Hour,
		CRRConversationGap: 10 * time.Minute, RecorderAgentToken: "r", IVRAgentToken: "i"}
	if err := ok.validateCRR(); err != nil {
		t.Fatal(err)
	}
	if err := (&Config{}).validateCRR(); err != nil || !(&Config{}).CRRASROn() {
		t.Fatalf("zero values: %v", err)
	}
	for name, c := range map[string]Config{
		"CRR_ASR":              {CRRASR: "maybe"},
		"RECORDER_AGENT_TOKEN": {RecorderAgentToken: "x", IVRAgentToken: "x"},
		"CRR_ASR_URL":          {CRRASRURL: "grom:8000"},
		"CRR_ASR_CONCURRENCY":  {CRRASRConcurrency: 65},
		"CRR_ASR_MAX_LAG":      {CRRASRMaxLag: time.Second},
		"CRR_CONVERSATION_GAP": {CRRConversationGap: 4 * time.Hour},
		"CRR_MEETING_SPEECH":   {CRRMeetingSpeech: "maybe"},
		"CRR_RAG":              {CRRRAG: "maybe"},
		"CRR_ASK_PER_MINUTE":   {CRRAskPerMinute: -1},
		"CRR_ASK_DAILY":        {CRRAskDaily: 2_000_000},
	} {
		if err := c.validateCRR(); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if (&Config{CRRASR: "off"}).CRRASROn() {
		t.Error("CRR_ASR=off is on")
	}
	// CRR_MEETING_SPEECH (ADR-0181 addendum 2026-12-08): off by default, shadow, on.
	for in, want := range map[string]string{"": MeetingSpeechOff, "off": MeetingSpeechOff, " Shadow ": MeetingSpeechShadow,
		"on": MeetingSpeechOn, "true": MeetingSpeechOn} {
		if got, ok := (&Config{CRRMeetingSpeech: in}).CRRMeetingSpeechMode(); !ok || got != want {
			t.Errorf("CRR_MEETING_SPEECH=%q: %q %v", in, got, ok)
		}
	}
	// CRR_RAG (ADR-0186 §8): off by default; on only in the workspaces of CRR_WORKSPACES — an
	// empty list is nowhere.
	ws := "0193a6a8-7c4b-7000-8000-000000000001"
	for _, c := range []Config{{CRRWorkspaces: []string{ws}}, {CRRRAG: "on"}, {CRRRAG: "off", CRRWorkspaces: []string{ws}}} {
		if got := c.CRRRAGWorkspaces(); len(got) != 0 {
			t.Errorf("CRR_RAG=%q CRR_WORKSPACES=%v: %v", c.CRRRAG, c.CRRWorkspaces, got)
		}
	}
	if got := (&Config{CRRRAG: "on", CRRWorkspaces: []string{ws}}).CRRRAGWorkspaces(); len(got) != 1 || got[0].String() != ws {
		t.Errorf("CRR_RAG=on: %v", got)
	}
	// Answers (ADR-0186 §5): zero limits are the defaults; the model falls back to the summary's.
	if m, d := (&Config{}).CRRAskLimits(); m != 5 || d != 300 {
		t.Errorf("ask limits: %d %d", m, d)
	}
	if m := (&Config{CRRSummaryModel: "s"}).CRRAskModelName(); m != "s" {
		t.Errorf("ask model: %q", m)
	}
	if m := (&Config{CRRSummaryModel: "s", CRRAskModel: " a "}).CRRAskModelName(); m != "a" {
		t.Errorf("ask model: %q", m)
	}
}

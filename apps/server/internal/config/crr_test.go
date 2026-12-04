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
	} {
		if err := c.validateCRR(); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if (&Config{CRRASR: "off"}).CRRASROn() {
		t.Error("CRR_ASR=off is on")
	}
}

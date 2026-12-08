package main

import (
	"strings"
	"testing"
	"time"

	"github.com/livekit/protocol/livekit"

	"github.com/calaba/calaba/server/internal/rtc"
)

const (
	wsA   = "11111111-1111-4111-8111-111111111111"
	roomA = "22222222-2222-4222-8222-222222222222"
	roomB = "33333333-3333-4333-8333-333333333333"
	userA = "44444444-4444-4444-8444-444444444444"
	sessA = "55555555-5555-4555-8555-555555555555"
)

func envOf(kv map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) { v, ok := kv[k]; return v, ok }
}

func baseEnv() map[string]string {
	return map[string]string{"LIVEKIT_URL": "ws://127.0.0.1:7880", "LIVEKIT_API_KEY": "k", "LIVEKIT_API_SECRET": "s",
		"CRR_WORKSPACES": wsA, "CRR_ROOMS": "*"}
}

func TestConfigDefaultsAndValidation(t *testing.T) {
	c, err := loadConfig(envOf(baseEnv()))
	if err != nil {
		t.Fatal(err)
	}
	if c.sizeGate != 12 || c.seg.Preroll != 400*time.Millisecond || c.seg.Gap != time.Second ||
		c.seg.HardMax != 25*time.Second || c.seg.SoftMax != 20*time.Second || c.seg.MinSpeech != 400*time.Millisecond || c.seg.MinRun != 3 ||
		c.asGate != "auto" || c.spoolMaxMB != 2048 || c.metricsAddr != "127.0.0.1:9467" || c.recordSIP {
		t.Errorf("defaults %+v", c)
	}
	e := baseEnv()
	e["RECORDER_METRICS_ADDR"] = ""
	if c, _ := loadConfig(envOf(e)); c.metricsAddr != "" {
		t.Error("an empty RECORDER_METRICS_ADDR turns the listener off")
	}
	// No «every room» by default: without CRR_ROOMS the recorder does not start.
	for _, v := range []string{"", " ", ","} {
		e := baseEnv()
		e["CRR_ROOMS"] = v
		if _, err := loadConfig(envOf(e)); err == nil || !strings.Contains(err.Error(), "CRR_ROOMS is required") {
			t.Errorf("CRR_ROOMS=%q: err %v", v, err)
		}
	}
	for k, v := range map[string]string{"CRR_WORKSPACES": "", "RECORDER_SIZE_GATE_BYTES": "x", "CRR_ROOMS": "nope",
		"RECORDER_ACTIVE_SPEAKER_GATE": "maybe", "LIVEKIT_API_SECRET": "", "RECORDER_SPEECH_RUN": "0"} {
		e := baseEnv()
		e[k] = v
		if _, err := loadConfig(envOf(e)); err == nil || !strings.Contains(err.Error(), strings.Split(k, "_")[0]) {
			t.Errorf("%s=%q: err %v", k, v, err)
		}
	}
}

func TestConfigMatchesRooms(t *testing.T) {
	e := baseEnv()
	c, _ := loadConfig(envOf(e))
	name := "ws_" + wsA + "_room_" + roomA
	if ws, rid, ok := c.match(name); !ok || ws != wsA || rid != roomA {
		t.Fatalf("match(%s) = %s %s %v", name, ws, rid, ok)
	}
	for _, n := range []string{"dm:" + roomA, "ws_" + roomB + "_room_" + roomA, "sipin_" + roomA, "ws_" + wsA,
		"ws_" + wsA + "_room_..", "ws_" + wsA + "_room_" + roomA + "_room_" + roomB} {
		if _, _, ok := c.match(n); ok {
			t.Errorf("%s must not match", n)
		}
	}
	e["CRR_ROOMS"] = roomB
	c, _ = loadConfig(envOf(e))
	if _, _, ok := c.match(name); ok {
		t.Error("CRR_ROOMS limits the rooms")
	}
	if _, _, ok := c.match("ws_" + wsA + "_room_" + roomB); !ok {
		t.Error("the listed room must match")
	}
}

func TestConfigPerson(t *testing.T) {
	e := baseEnv()
	c, _ := loadConfig(envOf(e))
	std, sip := livekit.ParticipantInfo_STANDARD, livekit.ParticipantInfo_SIP
	cases := []struct {
		id   string
		kind livekit.ParticipantInfo_Kind
		want bool
	}{
		{userA + ":" + sessA, std, true},
		{userA + ":" + sessA + ":web", std, true},
		{userA + ":" + sessA, livekit.ParticipantInfo_EGRESS, false},
		{userA + ":" + sessA, livekit.ParticipantInfo_AGENT, false},
		{"rec:host", std, false},
		{"ivr:" + sessA, std, false},
		{"sip:" + sessA, sip, false}, // phone lines only with RECORDER_RECORD_SIP
		{userA, std, false},
	}
	for _, x := range cases {
		if _, ok := c.person(x.id, x.kind, nil); ok != x.want {
			t.Errorf("person(%s, %v) = %v", x.id, x.kind, ok)
		}
	}
	e["RECORDER_RECORD_SIP"] = "1"
	e["RECORDER_SKIP_USERS"] = userA
	c, _ = loadConfig(envOf(e))
	if k, ok := c.person("sip:"+sessA, sip, nil); !ok || k != "sip" {
		t.Error("RECORDER_RECORD_SIP=1 records phone lines")
	}
	if _, ok := c.person(userA+":"+sessA, std, nil); ok {
		t.Error("RECORDER_SKIP_USERS")
	}
}

// A bot's voice connection carries rtc.AttrBot: never recorded, never keeps the recorder in a
// room, without RECORDER_SKIP_USERS (ADR-0181 §3.2).
func TestConfigSkipsBots(t *testing.T) {
	if attrBot != rtc.AttrBot {
		t.Fatalf("attrBot %q != rtc.AttrBot %q", attrBot, rtc.AttrBot)
	}
	c, _ := loadConfig(envOf(baseEnv()))
	bot := map[string]string{rtc.AttrBot: "1"}
	std := livekit.ParticipantInfo_STANDARD
	if _, ok := c.person(userA+":"+sessA, std, bot); ok {
		t.Error("a bot is recorded")
	}
	if anyone(userA+":"+sessA, std, bot) {
		t.Error("a bot counts as a person in the room")
	}
	if _, ok := c.person(userA+":"+sessA, std, map[string]string{"other": "1"}); !ok {
		t.Error("other attributes are not a bot")
	}
	if !anyone(userA+":"+sessA, std, nil) {
		t.Error("a person")
	}
}

func TestConfigMetricsAddrLoopback(t *testing.T) {
	for addr, ok := range map[string]bool{
		"127.0.0.1:9467": true, "localhost:9467": true, "[::1]:9467": true, "": true,
		":9467": false, "0.0.0.0:9467": false, "10.0.0.5:9467": false, "[::]:9467": false, "9467": false,
	} {
		e := baseEnv()
		e["RECORDER_METRICS_ADDR"] = addr
		if _, err := loadConfig(envOf(e)); (err == nil) != ok {
			t.Errorf("RECORDER_METRICS_ADDR=%q: err = %v, want ok=%v", addr, err, ok)
		}
	}
	e := baseEnv()
	e["RECORDER_METRICS_ADDR"], e["RECORDER_METRICS_PUBLIC"] = ":9467", "1"
	if c, err := loadConfig(envOf(e)); err != nil || c.metricsAddr != ":9467" {
		t.Errorf("RECORDER_METRICS_PUBLIC=1: %v", err)
	}
}

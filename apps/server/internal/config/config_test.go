package config

import (
	"os"
	"strings"
	"testing"
	"time"
)

// THREADS_ENABLED (ADR-0192) is on unless switched off explicitly (owner decision 14.12.2026).
func TestThreadsEnabledDefault(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x@localhost/x")
	t.Setenv("REDIS_URL", "redis://localhost:6379/0")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	for _, tc := range []struct {
		val   string
		unset bool
		want  bool
	}{{unset: true, want: true}, {val: "true", want: true}, {val: "false"}, {val: "0"}} {
		t.Setenv("THREADS_ENABLED", tc.val) // registers the restore
		if tc.unset {
			if err := os.Unsetenv("THREADS_ENABLED"); err != nil {
				t.Fatal(err)
			}
		}
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ThreadsEnabled != tc.want {
			t.Errorf("THREADS_ENABLED=%q unset=%v: ThreadsEnabled = %v, want %v", tc.val, tc.unset, c.ThreadsEnabled, tc.want)
		}
	}
}

func TestAllowedOrigins(t *testing.T) {
	c := &Config{PublicAppURL: "https://App.Example.com/", PublicAppURLAlt: "https://app.example.ru:8443/x"}
	got := c.AllowedOrigins()
	if len(got) != 2 || got[0] != "https://app.example.com" || got[1] != "https://app.example.ru:8443" {
		t.Fatalf("%v", got)
	}
	for _, bad := range []string{"app.example.com", "ftp://x", "", "https://"} {
		if Origin(bad) != "" {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestPublicAppURLs(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x@localhost/x")
	t.Setenv("REDIS_URL", "redis://localhost:6379/0")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("PUBLIC_APP_URL", "https://app.calab.io")
	t.Setenv("PUBLIC_APP_URL_ALT", "https://colaba.gptunnel.ai")
	t.Setenv("PUBLIC_APP_URLS", "https://app.calab.io, https://App.Calab.ru/, https://Colaba.GPTunnel.ru/ ,https://colaba.gptunnel.ai")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	got := strings.Join(c.AllowedOrigins(), " ")
	if got != "https://app.calab.io https://colaba.gptunnel.ai https://app.calab.ru https://colaba.gptunnel.ru" {
		t.Fatalf("origins: %s", got)
	}
	t.Setenv("PUBLIC_APP_URLS", "https://ok.example, calab.io")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "PUBLIC_APP_URLS") {
		t.Fatalf("bad entry accepted: %v", err)
	}
}

// Token lifetimes: 24 h / 1 year by default (owner, 2026-09-29), tightened via env,
// access ≥ 1m and refresh ≥ access.
func TestTokenTTLs(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x@localhost/x")
	t.Setenv("REDIS_URL", "redis://localhost:6379/0")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.AccessTokenTTL != 24*time.Hour || c.RefreshTokenTTL != 8760*time.Hour {
		t.Fatalf("defaults: access %v refresh %v", c.AccessTokenTTL, c.RefreshTokenTTL)
	}
	// Set but empty (a compose/.env line without a value) = the default, not a parse error.
	t.Setenv("ACCESS_TOKEN_TTL", "")
	t.Setenv("REFRESH_TOKEN_TTL", "")
	if c, err = Load(); err != nil {
		t.Fatalf("empty TTLs: %v", err)
	}
	if c.AccessTokenTTL != 24*time.Hour || c.RefreshTokenTTL != 8760*time.Hour {
		t.Fatalf("empty TTLs: access %v refresh %v", c.AccessTokenTTL, c.RefreshTokenTTL)
	}
	t.Setenv("ACCESS_TOKEN_TTL", "15m")
	t.Setenv("REFRESH_TOKEN_TTL", "720h")
	if c, err = Load(); err != nil {
		t.Fatal(err)
	}
	if c.AccessTokenTTL != 15*time.Minute || c.RefreshTokenTTL != 720*time.Hour {
		t.Fatalf("tightened: access %v refresh %v", c.AccessTokenTTL, c.RefreshTokenTTL)
	}
	for _, bad := range [][2]string{{"30s", "720h"}, {"48h", "24h"}} {
		t.Setenv("ACCESS_TOKEN_TTL", bad[0])
		t.Setenv("REFRESH_TOKEN_TTL", bad[1])
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "ACCESS_TOKEN_TTL") {
			t.Fatalf("%v accepted: %v", bad, err)
		}
	}
}

// EMAIL_VERIFICATION (ADR-0065): required by default, optional on request, anything else
// is a startup error.
func TestEmailVerificationMode(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x@localhost/x")
	t.Setenv("REDIS_URL", "redis://localhost:6379/0")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.EmailVerification != EmailVerificationRequired {
		t.Fatalf("default: %q", c.EmailVerification)
	}
	t.Setenv("EMAIL_VERIFICATION", "optional")
	if c, err = Load(); err != nil || c.EmailVerification != EmailVerificationOptional {
		t.Fatalf("optional: %q %v", c.EmailVerification, err)
	}
	for _, bad := range []string{"off", "Optional", "none"} {
		t.Setenv("EMAIL_VERIFICATION", bad)
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "EMAIL_VERIFICATION") {
			t.Fatalf("%q accepted: %v", bad, err)
		}
	}
}

// MAILHOST_* (ADR-0101): off by default, all-or-nothing, domains and bot names normalized.
func TestMailHost(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x@localhost/x")
	t.Setenv("REDIS_URL", "redis://localhost:6379/0")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.MailHostEnabled() {
		t.Fatal("enabled by default")
	}
	t.Setenv("MAILHOST_ADMIN_URL", "https://mail.example.com")
	t.Setenv("MAILHOST_ADMIN_TOKEN", "s3cret")
	t.Setenv("MAILHOST_DOMAINS", "Mail.Calab.io, calab.ru ,")
	t.Setenv("MAILHOST_RESET_BOTS", "tunka_bot,HelpBot")
	if c, err = Load(); err != nil {
		t.Fatal(err)
	}
	if !c.MailHostEnabled() || c.MailHostAdminToken != "s3cret" {
		t.Fatalf("enabled: %+v", c.MailHostAdminURL)
	}
	if strings.Join(c.MailHostDomains, ",") != "mail.calab.io,calab.ru" {
		t.Fatalf("domains: %v", c.MailHostDomains)
	}
	if strings.Join(c.MailHostResetBots, ",") != "tunka_bot,helpbot" {
		t.Fatalf("reset bots: %v", c.MailHostResetBots)
	}
	for name, tc := range map[string]struct {
		url, token, domains, bots, want string
	}{
		"no token":     {"https://mail.example.com", "", "calab.io", "", "MAILHOST_ADMIN_TOKEN"},
		"no domains":   {"https://mail.example.com", "s", "", "", "MAILHOST_DOMAINS"},
		"relative url": {"mail.example.com", "s", "calab.io", "", "MAILHOST_ADMIN_URL"},
		"bad domain":   {"https://mail.example.com", "s", "calab, x.io", "", "MAILHOST_DOMAINS"},
		"domainless":   {"https://mail.example.com", "s", "calab", "", "MAILHOST_DOMAINS"},
		"space in bot": {"https://mail.example.com", "s", "calab.io", "tunka bot", "MAILHOST_RESET_BOTS"},
		"short bot":    {"https://mail.example.com", "s", "calab.io", "ab", "MAILHOST_RESET_BOTS"},
		"digit bot":    {"https://mail.example.com", "s", "calab.io", "1tunka", "MAILHOST_RESET_BOTS"},
		"bots may off": {"https://mail.example.com", "s", "calab.io", "", ""},
	} {
		t.Setenv("MAILHOST_ADMIN_URL", tc.url)
		t.Setenv("MAILHOST_ADMIN_TOKEN", tc.token)
		t.Setenv("MAILHOST_DOMAINS", tc.domains)
		t.Setenv("MAILHOST_RESET_BOTS", tc.bots)
		_, err := Load()
		if tc.want == "" {
			if err != nil {
				t.Errorf("%s: %v", name, err)
			}
			continue
		}
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// The registration agent's token (it gets the providers' passwords) is never the IVR worker's.
func TestSIPRegAgentTokenDiffers(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x@localhost/x")
	t.Setenv("REDIS_URL", "redis://localhost:6379/0")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("IVR_AGENT_TOKEN", "same-token")
	t.Setenv("SIPREG_AGENT_TOKEN", "same-token")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "SIPREG_AGENT_TOKEN") {
		t.Fatalf("the IVR token accepted as the registration agent's: %v", err)
	}
	t.Setenv("SIPREG_AGENT_TOKEN", "another-token")
	if _, err := Load(); err != nil {
		t.Fatal(err)
	}
}

func TestVoiceLostGrace(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x@localhost/x")
	t.Setenv("REDIS_URL", "redis://localhost:6379/0")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.VoiceLostGrace != time.Minute {
		t.Fatalf("default VOICE_LOST_GRACE = %v, want 1m (ADR-0150)", c.VoiceLostGrace)
	}
	for in, want := range map[string]time.Duration{"0": 0, "0s": 0, "90s": 90 * time.Second, "10m": 10 * time.Minute} {
		t.Setenv("VOICE_LOST_GRACE", in)
		if c, err = Load(); err != nil || c.VoiceLostGrace != want {
			t.Fatalf("VOICE_LOST_GRACE=%s: %v, %v", in, c.VoiceLostGrace, err)
		}
	}
	for _, bad := range []string{"-1s", "11m"} {
		t.Setenv("VOICE_LOST_GRACE", bad)
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "VOICE_LOST_GRACE") {
			t.Fatalf("VOICE_LOST_GRACE=%s accepted: %v", bad, err)
		}
	}
}

func TestVoiceMuteCheckDelay(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x@localhost/x")
	t.Setenv("REDIS_URL", "redis://localhost:6379/0")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.VoiceMuteCheckDelay != 3*time.Second {
		t.Fatalf("default VOICE_MUTE_CHECK_DELAY = %v, want 3s (CBF-330)", c.VoiceMuteCheckDelay)
	}
	t.Setenv("VOICE_MUTE_CHECK_DELAY", "0")
	if c, err = Load(); err != nil || c.VoiceMuteCheckDelay != 0 {
		t.Fatalf("VOICE_MUTE_CHECK_DELAY=0: %v, %v", c.VoiceMuteCheckDelay, err)
	}
	for _, bad := range []string{"-1s", "2m"} {
		t.Setenv("VOICE_MUTE_CHECK_DELAY", bad)
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "VOICE_MUTE_CHECK_DELAY") {
			t.Fatalf("VOICE_MUTE_CHECK_DELAY=%s accepted: %v", bad, err)
		}
	}
}

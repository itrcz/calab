package config

import "testing"

// TestMCPOAuthRedirectEnvIgnored (CBF-326, ADR-0196): the removed MCP_OAUTH_REDIRECT_URIS may still
// be set in a deployed environment; it is ignored and does not break startup.
func TestMCPOAuthRedirectEnvIgnored(t *testing.T) {
	billingEnv(t)
	t.Setenv("MCP_OAUTH_REDIRECT_URIS", "https://claude.ai/api/mcp/auth_callback,not a url")
	if _, err := Load(); err != nil {
		t.Fatal(err)
	}
}

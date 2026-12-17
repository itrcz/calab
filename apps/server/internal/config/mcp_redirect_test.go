package config

import (
	"slices"
	"testing"
)

// TestMCPOAuthRedirectDefaults (CBF-326): the default list holds the web connectors' callbacks,
// ChatGPT's stable one included.
func TestMCPOAuthRedirectDefaults(t *testing.T) {
	billingEnv(t)
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"https://claude.ai/api/mcp/auth_callback",
		"https://claude.com/api/mcp/auth_callback",
		"https://chatgpt.com/connector_platform_oauth_redirect",
	}
	if !slices.Equal(c.MCPOAuthRedirectURIs, want) {
		t.Fatalf("defaults: %v", c.MCPOAuthRedirectURIs)
	}
}

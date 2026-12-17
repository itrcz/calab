package mcpauth

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

// TestAnyHTTPSRedirect (CBF-326, ADR-0196): registration takes any http or https URI with a host,
// ChatGPT's stable and per-connector callbacks included, and still refuses credentials, fragments
// and other schemes. The authorize/token step stays exact: another
// path, query or port on the same host does not match a registered URI.
func TestAnyHTTPSRedirect(t *testing.T) {
	for raw, want := range map[string]bool{
		"https://chatgpt.com/connector_platform_oauth_redirect":      true,
		"https://chatgpt.com/connector/oauth/abc123":                 true,
		"https://claude.ai/api/mcp/auth_callback":                    true,
		"https://mcp-client.example.org:8443/cb?x=1":                 true,
		"https://chatgpt.com":                                        true,
		"http://chatgpt.com/connector_platform_oauth_redirect":       false,
		"http://example.com/cb":                                      false,
		"http://localhost.evil.com/cb":                               false,
		"http://127.0.0.1.evil.com/cb":                               false,
		"https://user@chatgpt.com/cb":                                false,
		"https://user:pw@chatgpt.com/cb":                             false,
		"https://chatgpt.com/cb#frag":                                false,
		"https://chatgpt.com/cb#":                                    false,
		"https:chatgpt.com/cb":                                       false,
		"https:///cb":                                                false,
		"https://:443/cb":                                            false,
		"chatgpt.com/cb":                                             false,
		"//chatgpt.com/cb":                                           false,
		"chatgpt://oauth/cb":                                         false,
		"javascript:alert(1)":                                        false,
		"data:text/html,x":                                           false,
		"ftp://chatgpt.com/cb":                                       false,
		"https://chatgpt.com/" + strings.Repeat("a", maxRedirectLen): false,
	} {
		if _, ok := redirectKind(raw); ok != want {
			t.Errorf("redirectKind(%q) = %v, want %v", raw, ok, want)
		}
	}
	for _, raw := range []string{"http://localhost:1234/cb", "http://127.0.0.1:1234/cb", "http://[::1]:1234/cb"} {
		if loop, ok := redirectKind(raw); !ok || !loop {
			t.Errorf("redirectKind(%q) = %v,%v, want loopback", raw, loop, ok)
		}
	}
	reg := []string{"https://chatgpt.com/connector/oauth/abc123"}
	for raw, want := range map[string]bool{
		"https://chatgpt.com/connector/oauth/abc123":            true,
		"https://chatgpt.com/connector/oauth/other":             false,
		"https://chatgpt.com/connector/oauth/abc123/":           false,
		"https://chatgpt.com/connector/oauth/abc123?x=1":        false,
		"https://chatgpt.com:8443/connector/oauth/abc123":       false,
		"https://evil.chatgpt.com/connector/oauth/abc123":       false,
		"http://chatgpt.com/connector/oauth/abc123":             false,
		"https://chatgpt.com/connector_platform_oauth_redirect": false,
	} {
		if got := redirectMatches(reg, raw); got != want {
			t.Errorf("redirectMatches(%q) = %v, want %v", raw, got, want)
		}
	}
}

// TestIssuerInAuthorizationResponses (CBF-326, RFC 9207): the success and the error redirect
// both carry iss, byte-equal to the metadata issuer; ChatGPT rejects a response otherwise.
func TestIssuerInAuthorizationResponses(t *testing.T) {
	s := New(Config{Origins: []string{"https://app.example.com"}})
	r := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "https://app.example.com/api/mcp/oauth/authorize", nil)
	w := httptest.NewRecorder()
	s.serverMetadata(w, r)
	var m map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
		t.Fatal(err)
	}
	issuer, _ := m["issuer"].(string)
	if issuer != "https://app.example.com" || m["authorization_response_iss_parameter_supported"] != true {
		t.Fatalf("metadata: %v", m)
	}
	cb := "https://chatgpt.com/connector_platform_oauth_redirect"
	for _, params := range []map[string]string{{"code": "c"}, {"error": "access_denied"}} {
		u, err := url.Parse(redirectWith(cb, "st", s.origin(r), params))
		if err != nil || u.Query().Get("iss") != issuer || u.Query().Get("state") != "st" {
			t.Errorf("redirect %v: %v %v", params, u, err)
		}
	}
}

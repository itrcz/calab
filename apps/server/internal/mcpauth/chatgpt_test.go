package mcpauth

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

// TestChatGPTRedirect (CBF-326): ChatGPT's stable connector callback is registrable by exact
// match only; no other path or the bare host of chatgpt.com is.
func TestChatGPTRedirect(t *testing.T) {
	s := New(Config{RedirectURIs: []string{
		"https://claude.ai/api/mcp/auth_callback",
		"https://claude.com/api/mcp/auth_callback",
		"https://chatgpt.com/connector_platform_oauth_redirect",
	}})
	for raw, want := range map[string]bool{
		"https://chatgpt.com/connector_platform_oauth_redirect":      true,
		"https://chatgpt.com/connector_platform_oauth_redirect/":     false,
		"https://chatgpt.com/connector_platform_oauth_redirect?x=1":  false,
		"https://chatgpt.com/connector/oauth/abc":                    false,
		"https://chatgpt.com/":                                       false,
		"https://chatgpt.com":                                        false,
		"https://evil.chatgpt.com/connector_platform_oauth_redirect": false,
		"http://chatgpt.com/connector_platform_oauth_redirect":       false,
		"https://chatgpt.com:8443/connector_platform_oauth_redirect": false,
	} {
		if _, ok := s.redirectKind(raw); ok != want {
			t.Errorf("redirectKind(%q) = %v, want %v", raw, ok, want)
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

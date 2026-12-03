//go:build integration

package app_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
)

// CBF-209 (ADR-0159): the desktop answers a web app's «Sign in with Calab» by repeating the
// site's request with prompt=none and the bearer of the Calab session, no cookies. A session
// with a password sign-in and a remembered consent gets a code. A session opened before 2.0
// (migration 00055 left its local_authenticated_at NULL) got login_required on every silent
// request, so the web app fell back to the provider's sign-in form inside the app's view. With
// the authentication time the backfill (migration 00157) gives it — its created_at — it signs in.
func TestIdentityWebAppSilentSignInWithBearer(t *testing.T) {
	f := identitySetup(t, "optional")
	_, base := identityHTTP(t)
	const origin = "https://app.example.com"
	const redirect = "https://analytics.example/callback"
	issuerPath := "/oidc/workspaces/" + f.a.Id
	o := owner(t)
	status, raw, _ := identityRequest(t, base, "POST", "/api/workspaces/"+f.a.Id+"/oauth/clients", o.token, origin, nil, &v1.CreateOAuthClientRequest{Name: "Analytics", Type: v1.OAuthClientType_OAUTH_CLIENT_TYPE_CONFIDENTIAL_WEB, RedirectUris: []string{redirect}, Scopes: []string{"openid", "profile", "email"}})
	var client v1.OAuthClientSecretResponse
	if status != 201 || protojson.Unmarshal(raw, &client) != nil || client.Client == nil {
		t.Fatalf("client creation: HTTP %d %s", status, raw)
	}
	challenge := sha256.Sum256([]byte(strings.Repeat("w", 43)))
	args := url.Values{"client_id": {client.Client.ClientId}, "redirect_uri": {redirect}, "response_type": {"code"}, "scope": {"openid profile email"}, "state": {"webapp-state"}, "nonce": {"webapp-nonce"}, "code_challenge": {base64.RawURLEncoding.EncodeToString(challenge[:])}, "code_challenge_method": {"S256"}}
	// authorize as the desktop main process sends it: bearer only, redirects not followed.
	bearer := f.local.token
	authorize := func(q url.Values, cookies []*http.Cookie) (*url.URL, []*http.Cookie) {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), "GET", base+issuerPath+"/authorize?"+q.Encode(), http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		req.Header.Set("X-Forwarded-For", "10.96.9.1")
		for _, c := range cookies {
			req.AddCookie(c)
		}
		hc := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		res, err := hc.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		loc, err := url.Parse(res.Header.Get("Location"))
		if res.StatusCode != http.StatusSeeOther || err != nil {
			t.Fatalf("authorize: HTTP %d %v", res.StatusCode, err)
		}
		return loc, res.Cookies()
	}
	silent := func() string {
		t.Helper()
		q := url.Values{}
		for k, v := range args {
			q[k] = v
		}
		q.Set("prompt", "none")
		loc, _ := authorize(q, nil)
		if loc.Scheme+"://"+loc.Host+loc.Path != redirect || loc.Query().Get("state") != "webapp-state" {
			t.Fatalf("silent answer went elsewhere: %s", loc)
		}
		if loc.Query().Get("code") != "" {
			return "code"
		}
		return loc.Query().Get("error")
	}
	if got := silent(); got != "consent_required" {
		t.Fatalf("first silent sign-in: %s, want consent_required", got)
	}
	// No Calab session at all (signed out, no cookie): login_required, the site's own sign-in.
	bearer = ""
	if got := silent(); got != "login_required" {
		t.Fatalf("no session: %s, want login_required", got)
	}
	bearer = f.local.token
	// The one-time consent (the desktop's Calab dialog): authorize without prompt, bind, decision.
	loc, cookies := authorize(args, nil)
	handle := loc.Query().Get("request")
	if loc.Path != "/oauth/consent" || handle == "" {
		t.Fatalf("consent request: %s", loc)
	}
	// bind and decision accept only the provider's public origin: a desktop whose session lives on
	// an alias (app.calab.ru since 1.7) posts them to the issuer's origin, not its own (CBF-209).
	status, raw, _ = identityRequest(t, base, "POST", "/api/oauth/requests/"+handle+"/bind", f.local.token, "https://app.calab.ru", cookies, &v1.BindOAuthRequest{CsrfToken: handle})
	if status == 200 {
		t.Fatalf("bind from an alias origin: HTTP %d %s", status, raw)
	}
	status, raw, _ = identityRequest(t, base, "POST", "/api/oauth/requests/"+handle+"/bind", f.local.token, origin, cookies, &v1.BindOAuthRequest{CsrfToken: handle})
	var snapshot v1.OAuthConsentSnapshot
	if status != 200 || protojson.Unmarshal(raw, &snapshot) != nil || snapshot.CsrfToken == "" {
		t.Fatalf("bind: HTTP %d %s", status, raw)
	}
	status, raw, _ = identityRequest(t, base, "POST", "/api/oauth/requests/"+handle+"/decision", f.local.token, origin, cookies, &v1.DecideOAuthRequest{Allow: true, CsrfToken: snapshot.CsrfToken})
	if status != 200 {
		t.Fatalf("decision: HTTP %d %s", status, raw)
	}
	if got := silent(); got != "code" {
		t.Fatalf("silent sign-in after consent: %s", got)
	}

	// A session from before 2.0: no local authentication time.
	ctx := context.Background()
	sid := uuid.MustParse(f.local.session)
	if _, err := testDB.Pool.Exec(ctx, `UPDATE sessions SET local_authenticated_at=NULL WHERE id=$1`, sid); err != nil {
		t.Fatal(err)
	}
	if got := silent(); got != "login_required" {
		t.Fatalf("legacy session: %s, want login_required (the CBF-209 fallback)", got)
	}
	// What migration 00157 gives it: the time the session was opened by the password sign-in.
	if _, err := testDB.Pool.Exec(ctx, `UPDATE sessions SET local_authenticated_at=created_at WHERE id=$1`, sid); err != nil {
		t.Fatal(err)
	}
	if got := silent(); got != "code" {
		t.Fatalf("backfilled legacy session: %s, want code", got)
	}
}

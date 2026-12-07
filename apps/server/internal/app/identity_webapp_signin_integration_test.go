//go:build integration

package app_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
)

// webAppSignIn is a workspace with a web app client and the requests the desktop main process
// sends for its «Sign in with Calab» (ADR-0159): bearer only, redirects not followed.
type webAppSignIn struct {
	t        *testing.T
	f        identityFixture
	base     string
	issuer   string
	args     url.Values
	bearer   string
	redirect string
}

const webAppOrigin = "https://app.example.com"

func newWebAppSignIn(t *testing.T) *webAppSignIn {
	t.Helper()
	f := identitySetup(t, "optional")
	_, base := identityHTTP(t)
	const redirect = "https://analytics.example/callback"
	o := owner(t)
	status, raw, _ := identityRequest(t, base, "POST", "/api/workspaces/"+f.a.Id+"/oauth/clients", o.token, webAppOrigin, nil, &v1.CreateOAuthClientRequest{Name: "Analytics", Type: v1.OAuthClientType_OAUTH_CLIENT_TYPE_CONFIDENTIAL_WEB, RedirectUris: []string{redirect}, Scopes: []string{"openid", "profile", "email"}})
	var client v1.OAuthClientSecretResponse
	if status != 201 || protojson.Unmarshal(raw, &client) != nil || client.Client == nil {
		t.Fatalf("client creation: HTTP %d %s", status, raw)
	}
	challenge := sha256.Sum256([]byte(strings.Repeat("w", 43)))
	args := url.Values{"client_id": {client.Client.ClientId}, "redirect_uri": {redirect}, "response_type": {"code"}, "scope": {"openid profile email"}, "state": {"webapp-state"}, "nonce": {"webapp-nonce"}, "code_challenge": {base64.RawURLEncoding.EncodeToString(challenge[:])}, "code_challenge_method": {"S256"}}
	return &webAppSignIn{t: t, f: f, base: base, issuer: "/oidc/workspaces/" + f.a.Id, args: args, bearer: f.local.token, redirect: redirect}
}

// query is the site's request with `over` set.
func (w *webAppSignIn) query(over map[string]string) url.Values {
	q := url.Values{}
	for k, v := range w.args {
		q[k] = v
	}
	for k, v := range over {
		q.Set(k, v)
	}
	return q
}

func (w *webAppSignIn) authorize(q url.Values) (*url.URL, []*http.Cookie) {
	w.t.Helper()
	req, err := http.NewRequestWithContext(w.t.Context(), "GET", w.base+w.issuer+"/authorize?"+q.Encode(), http.NoBody)
	if err != nil {
		w.t.Fatal(err)
	}
	if w.bearer != "" {
		req.Header.Set("Authorization", "Bearer "+w.bearer)
	}
	req.Header.Set("X-Forwarded-For", "10.96.9.1")
	hc := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := hc.Do(req)
	if err != nil {
		w.t.Fatal(err)
	}
	_ = res.Body.Close()
	loc, err := url.Parse(res.Header.Get("Location"))
	if res.StatusCode != http.StatusSeeOther || err != nil {
		w.t.Fatalf("authorize: HTTP %d %v", res.StatusCode, err)
	}
	return loc, res.Cookies()
}

// silent is the desktop's prompt=none request with the site's other parameters: "code" or the error.
func (w *webAppSignIn) silent(over map[string]string) string {
	w.t.Helper()
	q := w.query(over)
	q.Set("prompt", "none")
	loc, _ := w.authorize(q)
	if loc.Scheme+"://"+loc.Host+loc.Path != w.redirect || loc.Query().Get("state") != "webapp-state" {
		w.t.Fatalf("silent answer went elsewhere: %s", loc)
	}
	if loc.Query().Get("code") != "" {
		return "code"
	}
	return loc.Query().Get("error")
}

// consent opens the consent request the desktop's Calab dialog answers: its handle and cookie.
func (w *webAppSignIn) consent(over map[string]string) (string, []*http.Cookie) {
	w.t.Helper()
	loc, cookies := w.authorize(w.query(over))
	handle := loc.Query().Get("request")
	if loc.Path != "/oauth/consent" || handle == "" {
		w.t.Fatalf("consent request: %s", loc)
	}
	return handle, cookies
}

func (w *webAppSignIn) bind(handle string, cookies []*http.Cookie, origin string) (int, *v1.OAuthConsentSnapshot) {
	w.t.Helper()
	status, raw, _ := identityRequest(w.t, w.base, "POST", "/api/oauth/requests/"+handle+"/bind", w.f.local.token, origin, cookies, &v1.BindOAuthRequest{CsrfToken: handle})
	var snapshot v1.OAuthConsentSnapshot
	if status == 200 && (protojson.Unmarshal(raw, &snapshot) != nil || snapshot.CsrfToken == "") {
		w.t.Fatalf("bind: HTTP %d %s", status, raw)
	}
	return status, &snapshot
}

func (w *webAppSignIn) allow(handle string, cookies []*http.Cookie) {
	w.t.Helper()
	status, snapshot := w.bind(handle, cookies, webAppOrigin)
	if status != 200 {
		w.t.Fatalf("bind: HTTP %d", status)
	}
	status, raw, _ := identityRequest(w.t, w.base, "POST", "/api/oauth/requests/"+handle+"/decision", w.f.local.token, webAppOrigin, cookies, &v1.DecideOAuthRequest{Allow: true, CsrfToken: snapshot.CsrfToken})
	if status != 200 {
		w.t.Fatalf("decision: HTTP %d %s", status, raw)
	}
}

// setAuthTime sets when the session last authenticated locally (NULL: a session from before 2.0).
func (w *webAppSignIn) setAuthTime(expr string) {
	w.t.Helper()
	if _, err := testDB.Pool.Exec(context.Background(), `UPDATE sessions SET local_authenticated_at=`+expr+` WHERE id=$1`, uuid.MustParse(w.f.local.session)); err != nil {
		w.t.Fatal(err)
	}
}

// CBF-209 (ADR-0159): the desktop answers a web app's «Sign in with Calab» by repeating the
// site's request with prompt=none and the bearer of the Calab session, no cookies. A session
// with a password sign-in and a remembered consent gets a code. A session opened before 2.0
// (migration 00055 left its local_authenticated_at NULL) got login_required on every silent
// request, so the web app fell back to the provider's sign-in form inside the app's view. With
// the authentication time the backfill (migration 00157) gives it — its created_at — it signs in.
func TestIdentityWebAppSilentSignInWithBearer(t *testing.T) {
	w := newWebAppSignIn(t)
	if got := w.silent(nil); got != "consent_required" {
		t.Fatalf("first silent sign-in: %s, want consent_required", got)
	}
	// No Calab session at all (signed out, no cookie): login_required, the site's own sign-in.
	w.bearer = ""
	if got := w.silent(nil); got != "login_required" {
		t.Fatalf("no session: %s, want login_required", got)
	}
	w.bearer = w.f.local.token
	// The one-time consent (the desktop's Calab dialog): authorize without prompt, bind, decision.
	handle, cookies := w.consent(nil)
	// bind and decision accept only the provider's public origin: a desktop whose session lives on
	// an alias (app.calab.ru since 1.7) posts them to the issuer's origin, not its own (CBF-209).
	// Another origin is refused as cross-site: exactly 403, not a validation error.
	if status, _ := w.bind(handle, cookies, "https://app.calab.ru"); status != http.StatusForbidden {
		t.Fatalf("bind from an alias origin: HTTP %d, want 403", status)
	}
	status, snapshot := w.bind(handle, cookies, webAppOrigin)
	if status != 200 {
		t.Fatalf("bind: HTTP %d", status)
	}
	decide := func(origin string) (int, []byte) {
		status, raw, _ := identityRequest(t, w.base, "POST", "/api/oauth/requests/"+handle+"/decision", w.f.local.token, origin, cookies, &v1.DecideOAuthRequest{Allow: true, CsrfToken: snapshot.CsrfToken})
		return status, raw
	}
	if status, raw := decide("https://app.calab.ru"); status != http.StatusForbidden {
		t.Fatalf("decision from an alias origin: HTTP %d %s, want 403", status, raw)
	}
	if status, raw := decide(webAppOrigin); status != 200 {
		t.Fatalf("decision: HTTP %d %s", status, raw)
	}
	if got := w.silent(nil); got != "code" {
		t.Fatalf("silent sign-in after consent: %s", got)
	}

	// A session from before 2.0: no local authentication time.
	w.setAuthTime("NULL")
	if got := w.silent(nil); got != "login_required" {
		t.Fatalf("legacy session: %s, want login_required (the CBF-209 fallback)", got)
	}
	// What migration 00157 gives it: the time the session was opened by the password sign-in.
	w.setAuthTime("created_at")
	if got := w.silent(nil); got != "code" {
		t.Fatalf("backfilled legacy session: %s, want code", got)
	}
}

// CBF-209: the desktop sends the Calab token only to its session's server and to the issuer that
// server names in its discovery document, not to every origin of the deployment's alias list.
// The issuer is the provider's public origin whatever host the document is asked on, so a session
// kept on an alias (app.calab.ru since 1.7) still signs in at the issuer, and no other alias of
// the list (meet.gptunnel.ru) ever becomes a receiver of the token.
func TestIdentityWebAppIssuerFromSessionServer(t *testing.T) {
	w := newWebAppSignIn(t)
	for _, host := range []string{"", "app.calab.ru", "meet.gptunnel.ru"} {
		req, err := http.NewRequestWithContext(t.Context(), "GET", w.base+w.issuer+"/.well-known/openid-configuration", http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		if host != "" {
			req.Host = host
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Issuer string `json:"issuer"`
		}
		err = json.NewDecoder(res.Body).Decode(&doc)
		_ = res.Body.Close()
		if res.StatusCode != 200 || err != nil || doc.Issuer != webAppOrigin+w.issuer {
			t.Fatalf("issuer asked on %q: HTTP %d %q %v, want %s", host, res.StatusCode, doc.Issuer, err, webAppOrigin+w.issuer)
		}
	}
}

// CBF-209: a site that shapes its request itself (OIDC prompt / max_age) gets the answer OIDC
// asks for. The desktop keeps the site's max_age in the silent request and the server decides by
// the session's authentication time; prompt=consent goes straight to the Calab consent dialog;
// prompt=login (and max_age=0) needs a sign-in after the request, which a bearer never is: the
// desktop leaves it to the provider's own form.
func TestIdentityWebAppSignInSiteOptions(t *testing.T) {
	w := newWebAppSignIn(t)
	handle, cookies := w.consent(nil)
	w.allow(handle, cookies)
	w.setAuthTime("now() - interval '1 hour'")
	// max_age: the server compares it with the session's authentication time.
	if got := w.silent(map[string]string{"max_age": "86400"}); got != "code" {
		t.Fatalf("max_age within the authentication age: %s, want code", got)
	}
	if got := w.silent(map[string]string{"max_age": "60"}); got != "login_required" {
		t.Fatalf("max_age below the authentication age: %s, want login_required", got)
	}
	// prompt=consent: a consent request even with a remembered consent, answerable with the bearer.
	handle, cookies = w.consent(map[string]string{"prompt": "consent"})
	if status, _ := w.bind(handle, cookies, webAppOrigin); status != 200 {
		t.Fatalf("bind of prompt=consent: HTTP %d", status)
	}
	// prompt=login and max_age=0: no bearer is a sign-in after the request.
	for _, over := range []map[string]string{{"prompt": "login"}, {"max_age": "0"}} {
		handle, cookies = w.consent(over)
		if status, _ := w.bind(handle, cookies, webAppOrigin); status == 200 {
			t.Fatalf("bind of %v accepted a session that signed in before the request", over)
		}
	}
	// The site's own prompt=none: every error goes back to the site, the desktop loads it as it is.
	w.bearer = ""
	if got := w.silent(nil); got != "login_required" {
		t.Fatalf("site's silent request without a session: %s, want login_required", got)
	}
}

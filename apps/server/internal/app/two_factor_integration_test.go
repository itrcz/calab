//go:build integration

package app_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base32"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/app"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/events"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/identitypolicy"
	"github.com/calaba/calaba/server/internal/mail"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/redisx"
	"github.com/calaba/calaba/server/internal/rtc"
	"github.com/calaba/calaba/server/internal/twofactor"
	"github.com/calaba/calaba/server/internal/voice"
)

// Two-factor authentication (ADR-0178).

var tfSeq int

// tfFresh gives c its own rate-limit buckets (the per-IP auth limiter: 5 at once in tests).
func tfFresh(c *client) *client {
	tfSeq++
	c.ip = fmt.Sprintf("10.226.%d.%d", tfSeq/250, tfSeq%250+1)
	return c
}

func tfSecret(t *testing.T, b32 string) []byte {
	t.Helper()
	s, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(b32)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// tfCode is the TOTP code of secret at the current step + d.
func tfCode(secret []byte, d int64) string {
	return twofactor.HOTP(secret, uint64(twofactor.Step(time.Now())+d)) //nolint:gosec // positive
}

// tfSettle delivers the identity notices queued so far (the switch of the requirement, earlier
// role changes) and lets the gateway take them in. A connection opened after it holds a fresh
// lease (identitypolicy.ReadLeaseTTL, re-checked in its second half), so within gw.wait only a
// notice of its own closes it: a test of "at once" then fails without that notice instead of
// passing on a late notice of something else.
func tfSettle(t *testing.T) {
	t.Helper()
	if err := testApp.DeliverIdentityInvalidations(context.Background()); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
}

// tfReset forgets the last accepted step and the account's code-check bucket, so a test can use
// the current code again without waiting for the next 30-second step.
func tfReset(t *testing.T, uid string) {
	t.Helper()
	if _, err := testDB.Pool.Exec(context.Background(), "UPDATE user_two_factor SET last_step = 0 WHERE user_id = $1", uid); err != nil {
		t.Fatal(err)
	}
	if err := testRedis.Do(context.Background(), testRedis.B().Del().Key(redisx.Key("rl:2fa:"+uid)).Build()).Error(); err != nil {
		t.Fatal(err)
	}
}

func apiError(t *testing.T, c *client) *v1.ApiError {
	t.Helper()
	var e v1.ApiError
	if err := protojson.Unmarshal(c.lastBody, &e); err != nil {
		t.Fatalf("api error %s: %v", c.lastBody, err)
	}
	return &e
}

// tfEnable turns two-factor authentication on for u in u's own session (fresh from
// registration, so the password confirmation is recent) and returns the secret and the codes.
func tfEnable(t *testing.T, u *user) ([]byte, []string) {
	t.Helper()
	tfFresh(u.client)
	var setup v1.TwoFactorSetupResponse
	u.must(200, "POST", "/api/me/two-factor/setup", nil, &setup)
	secret := tfSecret(t, setup.GetSecret())
	var conf v1.TwoFactorConfirmResponse
	u.must(200, "POST", "/api/me/two-factor/confirm", &v1.TwoFactorCodeRequest{Code: tfCode(secret, 0)}, &conf)
	if len(conf.GetRecoveryCodes()) != 10 || !conf.GetStatus().GetEnabled() {
		t.Fatalf("confirm: %v", &conf)
	}
	tfReset(t, u.id)
	return secret, conf.GetRecoveryCodes()
}

// tfChallenge signs in with the password and returns the challenge of the second step.
func tfChallenge(t *testing.T, email, password string) string {
	t.Helper()
	c := tfFresh(&client{t: t})
	c.must(401, "POST", "/api/auth/login", &v1.LoginRequest{Email: email, Password: password}, nil)
	e := apiError(t, c)
	if e.GetCode() != v1.ErrorCode_ERROR_CODE_TWO_FACTOR_REQUIRED || len(e.GetTwoFactorChallenge()) != 43 {
		t.Fatalf("first step: %v", e)
	}
	return e.GetTwoFactorChallenge()
}

func sessionCount(t *testing.T, uid string) int {
	t.Helper()
	var n int
	if err := testDB.Pool.QueryRow(context.Background(), "SELECT count(*) FROM sessions WHERE user_id = $1", uid).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func securityEvents(t *testing.T, uid, kind string) int {
	t.Helper()
	var n int
	if err := testDB.Pool.QueryRow(context.Background(), "SELECT count(*) FROM account_security_events WHERE user_id = $1 AND kind = $2", uid, kind).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// Setup needs a fresh password confirmation; a new setup replaces only a pending one; confirm
// turns the factor on, revokes the other sessions and returns the recovery codes; nothing
// secret is stored in the clear; sign-in takes two steps, a wrong password reveals nothing,
// codes are single-use (TOTP replay, recovery code), the challenge is single-use, expires and
// dies after 5 wrong codes; the per-account limit holds; a password reset keeps the factor; the
// web refresh cookie is set only by the second step.
func TestTwoFactorEnrolAndSignIn(t *testing.T) {
	o, bob, _, _ := setupTeam(t)
	_ = o
	ctx := context.Background()
	tfFresh(bob.client)
	second := tfFresh(&client{t: t})
	var l v1.LoginResponse
	second.must(200, "POST", "/api/auth/login", &v1.LoginRequest{Email: bob.email, Password: "password123"}, &l)
	second.token = l.GetTokens().GetAccessToken()

	var st v1.TwoFactorStatus
	bob.must(200, "GET", "/api/me/two-factor", nil, &st)
	if st.GetEnabled() || len(st.GetRequiredBy()) != 0 {
		t.Fatalf("status: %v", &st)
	}
	// An old password confirmation: 403 RECENT_AUTH_REQUIRED.
	if _, err := testDB.Pool.Exec(ctx, "UPDATE sessions SET local_authenticated_at = now() - interval '10 minutes' WHERE id = $1", bob.session); err != nil {
		t.Fatal(err)
	}
	bob.must(403, "POST", "/api/me/two-factor/setup", nil, nil)
	if apiError(t, bob.client).GetCode() != v1.ErrorCode_ERROR_CODE_RECENT_AUTH_REQUIRED {
		t.Fatalf("setup without recent auth: %s", bob.lastBody)
	}
	if _, err := testDB.Pool.Exec(ctx, "UPDATE sessions SET local_authenticated_at = now() WHERE id = $1", bob.session); err != nil {
		t.Fatal(err)
	}
	bob.must(409, "POST", "/api/me/two-factor/confirm", &v1.TwoFactorCodeRequest{Code: "123456"}, nil) // nothing pending
	var first, setup v1.TwoFactorSetupResponse
	bob.must(200, "POST", "/api/me/two-factor/setup", nil, &first)
	tfFresh(bob.client)
	bob.must(200, "POST", "/api/me/two-factor/setup", nil, &setup)
	if setup.GetSecret() == first.GetSecret() || !strings.HasPrefix(setup.GetOtpauthUri(), "otpauth://totp/Calab:") || !strings.Contains(setup.GetOtpauthUri(), setup.GetSecret()) {
		t.Fatalf("setup: %v", &setup)
	}
	secret := tfSecret(t, setup.GetSecret())
	// The replaced pending secret no longer confirms.
	bob.must(422, "POST", "/api/me/two-factor/confirm", &v1.TwoFactorCodeRequest{Code: tfCode(tfSecret(t, first.GetSecret()), 0)}, nil)
	var conf v1.TwoFactorConfirmResponse
	bob.must(200, "POST", "/api/me/two-factor/confirm", &v1.TwoFactorCodeRequest{Code: tfCode(secret, 0)}, &conf)
	codes := conf.GetRecoveryCodes()
	if len(codes) != 10 || conf.GetStatus().GetRecoveryCodesLeft() != 10 || !conf.GetStatus().GetEnabled() {
		t.Fatalf("confirm: %v", &conf)
	}
	second.must(401, "GET", "/api/me", nil, nil) // other sessions revoked
	bob.must(200, "GET", "/api/me", nil, nil)    // this one stays, marked
	var mark *time.Time
	if err := testDB.Pool.QueryRow(ctx, "SELECT second_factor_at FROM sessions WHERE id = $1", bob.session).Scan(&mark); err != nil || mark == nil {
		t.Fatalf("confirming session not marked: %v", err)
	}
	tfFresh(bob.client)
	bob.must(409, "POST", "/api/me/two-factor/setup", nil, nil)
	if apiError(t, bob.client).GetReason() != auth.ReasonTwoFactorAlreadyEnabled {
		t.Fatalf("re-enrolment over a confirmed factor: %s", bob.lastBody)
	}
	// Nothing secret in the clear: the sealed secret and the recovery hashes.
	var sealed []byte
	if err := testDB.Pool.QueryRow(ctx, "SELECT secret_sealed FROM user_two_factor WHERE user_id = $1", bob.id).Scan(&sealed); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(sealed, secret) || bytes.Contains(sealed, []byte(setup.GetSecret())) {
		t.Fatal("secret stored in the clear")
	}
	rows, err := testDB.Pool.Query(ctx, "SELECT code_hash FROM user_recovery_codes WHERE user_id = $1", bob.id)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var h []byte
		if err := rows.Scan(&h); err != nil {
			t.Fatal(err)
		}
		for _, c := range codes {
			if bytes.Contains(h, []byte(strings.ReplaceAll(c, "-", ""))) {
				t.Fatal("recovery code stored in the clear")
			}
		}
	}
	rows.Close()
	if securityEvents(t, bob.id, "enabled") != 1 {
		t.Fatal("no enabled journal entry")
	}
	if m := nthMail(t, 1, mail.TemplateSecurityNotice, bob.email); m.Params["event"] != "enabled" {
		t.Fatalf("security notice: %v", m.Params)
	}

	// Sign-in: a wrong password is the old answer (no challenge, nothing about 2FA).
	anon := tfFresh(&client{t: t})
	anon.must(401, "POST", "/api/auth/login", &v1.LoginRequest{Email: bob.email, Password: "wrong-password"}, nil)
	if e := apiError(t, anon); e.GetCode() != v1.ErrorCode_ERROR_CODE_INVALID_CREDENTIALS || e.TwoFactorChallenge != nil || strings.Contains(string(anon.lastBody), "twoFactor") {
		t.Fatalf("wrong password reveals 2FA: %s", anon.lastBody)
	}
	before := sessionCount(t, bob.id)
	challenge := tfChallenge(t, bob.email, "password123")
	if sessionCount(t, bob.id) != before {
		t.Fatal("the first step created a session")
	}
	step2 := tfFresh(&client{t: t})
	tfReset(t, bob.id)
	tfFresh(step2).must(422, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: challenge, Code: "000000"}, nil)
	if apiError(t, step2).GetCode() != v1.ErrorCode_ERROR_CODE_CODE_INVALID {
		t.Fatalf("wrong code: %s", step2.lastBody)
	}
	var signed v1.LoginResponse
	code := tfCode(secret, 0)
	tfFresh(step2).must(200, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: challenge, Code: code, DeviceName: "laptop"}, &signed)
	if signed.GetTokens().GetAccessToken() == "" || signed.GetMe().GetUser().GetId() != bob.id {
		t.Fatalf("second step: %v", &signed)
	}
	if err := testDB.Pool.QueryRow(ctx, "SELECT second_factor_at FROM sessions WHERE id = $1", signed.GetTokens().GetSessionId()).Scan(&mark); err != nil || mark == nil {
		t.Fatalf("2FA session not marked: %v", err)
	}
	(&client{t: t, token: signed.GetTokens().GetAccessToken()}).must(200, "GET", "/api/me", nil, nil)
	// The challenge is single-use; the same TOTP code is not accepted twice (replay).
	tfFresh(step2).must(422, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: challenge, Code: tfCode(secret, 1)}, nil)
	if apiError(t, step2).GetCode() != v1.ErrorCode_ERROR_CODE_CODE_EXPIRED {
		t.Fatalf("challenge reuse: %s", step2.lastBody)
	}
	again := tfChallenge(t, bob.email, "password123")
	tfFresh(step2).must(422, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: again, Code: code}, nil)
	if apiError(t, step2).GetCode() != v1.ErrorCode_ERROR_CODE_CODE_INVALID {
		t.Fatalf("replayed code: %s", step2.lastBody)
	}

	// A recovery code works once (any case, dashes optional), journaled and mailed.
	tfReset(t, bob.id)
	rc := strings.ToLower(strings.ReplaceAll(codes[0], "-", ""))
	tfFresh(step2).must(200, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: again, Code: rc}, nil)
	if securityEvents(t, bob.id, "recovery_used") != 1 {
		t.Fatal("no recovery_used journal entry")
	}
	if m := nthMail(t, 2, mail.TemplateSecurityNotice, bob.email); m.Params["event"] != "recovery_used" {
		t.Fatalf("security notice: %v", m.Params)
	}
	third := tfChallenge(t, bob.email, "password123")
	tfFresh(step2).must(422, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: third, Code: codes[0]}, nil)
	var stat v1.TwoFactorStatus
	tfFresh(bob.client)
	bob.must(200, "GET", "/api/me/two-factor", nil, &stat)
	if stat.GetRecoveryCodesLeft() != 9 {
		t.Fatalf("codes left %d", stat.GetRecoveryCodesLeft())
	}

	// 5 wrong codes end the challenge; the account limit (5 per 15 minutes) then answers 429.
	tfReset(t, bob.id)
	dead := tfChallenge(t, bob.email, "password123")
	for range 5 {
		tfFresh(step2).must(422, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: dead, Code: "999999"}, nil)
	}
	tfFresh(step2).must(422, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: dead, Code: tfCode(secret, 0)}, nil)
	if apiError(t, step2).GetCode() != v1.ErrorCode_ERROR_CODE_CODE_EXPIRED {
		t.Fatalf("exhausted challenge: %s", step2.lastBody)
	}
	limited := tfChallenge(t, bob.email, "password123")
	tfFresh(step2).must(429, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: limited, Code: tfCode(secret, 0)}, nil)
	if securityEvents(t, bob.id, "failed") < 5 {
		t.Fatal("failures not journaled")
	}
	// An expired challenge (5 minutes in Valkey).
	tfReset(t, bob.id)
	expiring := tfChallenge(t, bob.email, "password123")
	sum := sha256.Sum256([]byte(expiring))
	if err := testRedis.Do(ctx, testRedis.B().Pexpire().Key(redisx.Key("auth:2fa:challenge:"+hex.EncodeToString(sum[:]))).Milliseconds(1).Build()).Error(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	tfFresh(step2).must(422, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: expiring, Code: tfCode(secret, 0)}, nil)
	if apiError(t, step2).GetCode() != v1.ErrorCode_ERROR_CODE_CODE_EXPIRED {
		t.Fatalf("expired challenge: %s", step2.lastBody)
	}

	// A password reset does not remove the factor; a challenge from before it dies.
	stale := tfChallenge(t, bob.email, "password123")
	// The security notices used the address's hourly mail budget (3 in tests).
	_ = testRedis.Do(ctx, testRedis.B().Del().Key(redisx.Key("rl:mail-addr:"+strings.ToLower(bob.email))).Build()).Error()
	tfFresh(anon).must(200, "POST", "/api/auth/password/forgot", &v1.ForgotPasswordRequest{Email: bob.email}, nil)
	resetCode := nthMail(t, 1, mail.TemplatePasswordReset, bob.email).Params["code"]
	tfFresh(anon).must(204, "POST", "/api/auth/password/reset", &v1.ResetPasswordRequest{Email: bob.email, Code: resetCode, Password: "password456"}, nil)
	tfReset(t, bob.id)
	tfFresh(step2).must(422, "POST", "/api/auth/login/two-factor", &v1.LoginTwoFactorRequest{Challenge: stale, Code: tfCode(secret, 0)}, nil)
	after := tfChallenge(t, bob.email, "password456")

	// Web: the refresh cookie only with the created session (ADR-0015). identityRequest's fixed
	// address shares the per-IP buckets with other tests.
	for _, k := range []string{"rl:auth:login:10.81.0.1", "rl:auth:login2fa:10.81.0.1"} {
		_ = testRedis.Do(ctx, testRedis.B().Del().Key(redisx.Key(k)).Build()).Error()
	}
	status, raw, cookies := identityRequest(t, srv.URL, "POST", "/api/auth/login", "", "https://app.example.com", nil, &v1.LoginRequest{Email: bob.email, Password: "password456"})
	if status != 401 || len(cookies) != 0 {
		t.Fatalf("web first step: %d %s cookies %d", status, raw, len(cookies))
	}
	tfReset(t, bob.id)
	status, raw, cookies = identityRequest(t, srv.URL, "POST", "/api/auth/login/two-factor", "", "https://app.example.com", nil, &v1.LoginTwoFactorRequest{Challenge: after, Code: tfCode(secret, 0)})
	var web v1.LoginResponse
	if status != 200 || protojson.Unmarshal(raw, &web) != nil || web.GetTokens().GetRefreshToken() != "" {
		t.Fatalf("web second step: %d %s", status, raw)
	}
	found := false
	for _, c := range cookies {
		found = found || c.Name == auth.RefreshCookie && c.Value != "" && c.HttpOnly
	}
	if !found {
		t.Fatal("web second step set no refresh cookie")
	}
	// A web first step from another origin is refused before anything (login CSRF).
	if status, _, _ := identityRequest(t, srv.URL, "POST", "/api/auth/login/two-factor", "", "https://evil.example", nil, &v1.LoginTwoFactorRequest{Challenge: after, Code: "000000"}); status != 403 {
		t.Fatalf("cross-origin second step: %d", status)
	}
}

// Two requests racing with the same code (on two challenges) sign in once; two codes racing on
// one challenge sign in once.
func TestTwoFactorReplayRace(t *testing.T) {
	o := owner(t)
	ws := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	u := register(t, invite(t, o, ws.GetId()))
	secret, _ := tfEnable(t, u)
	race := func(reqs []*v1.LoginTwoFactorRequest) int {
		var wg sync.WaitGroup
		var mu sync.Mutex
		ok := 0
		for _, r := range reqs {
			c := tfFresh(&client{t: t})
			wg.Add(1)
			go func() {
				defer wg.Done()
				if c.do("POST", "/api/auth/login/two-factor", r, nil) == 200 {
					mu.Lock()
					ok++
					mu.Unlock()
				}
			}()
		}
		wg.Wait()
		return ok
	}
	for range 3 {
		tfReset(t, u.id)
		a, b := tfChallenge(t, u.email, "password123"), tfChallenge(t, u.email, "password123")
		code := tfCode(secret, 0)
		if n := race([]*v1.LoginTwoFactorRequest{{Challenge: a, Code: code}, {Challenge: b, Code: code}}); n != 1 {
			t.Fatalf("same code on two challenges: %d sign-ins", n)
		}
		tfReset(t, u.id)
		c := tfChallenge(t, u.email, "password123")
		if n := race([]*v1.LoginTwoFactorRequest{{Challenge: c, Code: tfCode(secret, 0)}, {Challenge: c, Code: tfCode(secret, 1)}}); n != 1 {
			t.Fatalf("two codes on one challenge: %d sign-ins", n)
		}
	}
}

// The workspace switch: MANAGE_WORKSPACE with a fresh password and the caller's own factor;
// members without the factor lose the workspace at once (REST, READY / lease update, voice) and
// get it back after confirming in the same session; disable is refused while required; bots pass,
// a bot on behalf of a person without the factor does not; the operator reset.
func TestTwoFactorWorkspaceRequirement(t *testing.T) {
	ctx := context.Background()
	o := owner(t)
	base := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	admin := register(t, invite(t, o, base.GetId()))
	ws := createWorkspace(t, admin, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	wid := ws.GetId()
	member := register(t, invite(t, admin, wid))
	room := textRoom(t, admin, wid, "secrets", false)
	b := createBot(t, admin, wid, "Helper")
	tfFresh(admin.client)
	tfFresh(member.client)
	on, off := true, false

	// Without the caller's own factor: 409 TWO_FACTOR_NOT_ENABLED; a member: 403.
	admin.must(409, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &on}, nil)
	if apiError(t, admin.client).GetReason() != auth.ReasonTwoFactorNotEnabled {
		t.Fatalf("switch without own factor: %s", admin.lastBody)
	}
	member.must(403, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &on}, nil)
	adminSecret, _ := tfEnable(t, admin)
	// A bot (even with the rights) cannot switch it: no password confirmation.
	b.must(403, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &on}, nil)
	// An old password confirmation: 403 RECENT_AUTH_REQUIRED.
	if _, err := testDB.Pool.Exec(ctx, "UPDATE sessions SET local_authenticated_at = now() - interval '10 minutes' WHERE id = $1", admin.session); err != nil {
		t.Fatal(err)
	}
	admin.must(403, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &on}, nil)
	if _, err := testDB.Pool.Exec(ctx, "UPDATE sessions SET local_authenticated_at = now() WHERE id = $1", admin.session); err != nil {
		t.Fatal(err)
	}

	// The member is connected: the switch closes the workspace at once (no 30 s lease wait).
	g := dialGW(t)
	defer func() { _ = g.ws.CloseNow() }()
	ready := g.identify(member.token)
	listed := false
	for _, s := range ready.GetWorkspaces() {
		listed = listed || s.GetWorkspace().GetId() == wid
	}
	if !listed {
		t.Fatal("member READY without the workspace")
	}
	var upd v1.UpdateWorkspaceResponse
	admin.must(200, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &on}, &upd)
	if !upd.GetWorkspace().GetRequireTwoFactor() {
		t.Fatalf("switch: %v", &upd)
	}
	g.wait("access update TWO_FACTOR_REQUIRED", func(e *v1.DispatchEvent) bool {
		a := e.GetWorkspaceIdentityAccessUpdate().GetAccess()
		return a.GetWorkspaceId() == wid && a.GetReason() == v1.IdentityAccessReason_IDENTITY_ACCESS_REASON_TWO_FACTOR_REQUIRED
	})
	var audit v1.ListWorkspaceAuditResponse
	admin.must(200, "GET", "/api/workspaces/"+wid+"/audit", nil, &audit)
	if len(audit.GetEntries()) == 0 || audit.GetEntries()[0].GetKind() != v1.WorkspaceAuditKind_WORKSPACE_AUDIT_KIND_TWO_FACTOR_REQUIRED_ON {
		t.Fatalf("audit: %v", &audit)
	}
	var sum v1.WorkspaceTwoFactorSummary
	admin.must(200, "GET", "/api/workspaces/"+wid+"/two-factor/summary", nil, &sum)
	if sum.GetMembersWithout() != 1 || len(sum.GetUserIdsWithout()) != 1 || sum.GetUserIdsWithout()[0] != member.id || sum.GetMembersTotal() != 2 {
		t.Fatalf("summary: %v", &sum)
	}

	// REST: 403 TWO_FACTOR_SETUP_REQUIRED; the account routes stay open.
	member.must(403, "GET", "/api/rooms/"+room, nil, nil)
	if apiError(t, member.client).GetCode() != v1.ErrorCode_ERROR_CODE_TWO_FACTOR_SETUP_REQUIRED {
		t.Fatalf("member REST: %s", member.lastBody)
	}
	member.must(403, "GET", "/api/workspaces/"+wid+"/two-factor/summary", nil, nil)
	var list v1.ListWorkspacesResponse
	member.must(200, "GET", "/api/workspaces", nil, &list)
	for _, w := range list.GetWorkspaces() {
		if w.GetId() == wid {
			t.Fatal("required workspace listed for a member without the factor")
		}
	}
	var st v1.TwoFactorStatus
	member.must(200, "GET", "/api/me/two-factor", nil, &st)
	if len(st.GetRequiredBy()) != 1 || st.GetRequiredBy()[0] != wid {
		t.Fatalf("requiredBy: %v", &st)
	}
	// READY of a new connection (it replaces the first): the workspace is denied with the reason.
	_ = g.ws.CloseNow()
	g2 := dialGW(t)
	defer func() { _ = g2.ws.CloseNow() }()
	ready2 := g2.identify(member.token)
	reason := v1.IdentityAccessReason_IDENTITY_ACCESS_REASON_UNSPECIFIED
	for _, a := range ready2.GetIdentityAccess() {
		if a.GetWorkspaceId() == wid {
			reason = a.GetReason()
		}
	}
	for _, s := range ready2.GetWorkspaces() {
		if s.GetWorkspace().GetId() == wid {
			t.Fatal("READY delivered the required workspace")
		}
	}
	if reason != v1.IdentityAccessReason_IDENTITY_ACCESS_REASON_TWO_FACTOR_REQUIRED {
		t.Fatalf("READY identity access reason %v", reason)
	}
	// Bots pass; a bot on behalf of a person with the factor passes.
	b.must(200, "GET", "/api/rooms/"+room, nil, nil)
	if st, _ := setActsAsOwner(admin, wid, b.id, true); st != 200 {
		t.Fatalf("acts_as_owner: %d", st)
	}
	asOwner(b).must(200, "GET", "/api/rooms/"+room, nil, nil)
	admin.must(200, "GET", "/api/rooms/"+room, nil, nil)

	// The member sets the factor up on the lock screen: the same session (and socket) opens.
	memberSecret, _ := tfEnable(t, member)
	member.must(200, "GET", "/api/rooms/"+room, nil, nil)
	g2.wait("workspace reopened", func(e *v1.DispatchEvent) bool {
		return e.GetWorkspaceCreate().GetSnapshot().GetWorkspace().GetId() == wid
	})
	// Disable is refused while required.
	tfFresh(member.client)
	member.must(409, "POST", "/api/me/two-factor/disable", &v1.DisableTwoFactorRequest{Password: "password123", Code: tfCode(memberSecret, 0)}, nil)
	if apiError(t, member.client).GetReason() != auth.ReasonTwoFactorRequiredByWorkspace {
		t.Fatalf("disable while required: %s", member.lastBody)
	}

	// Off again: the member may disable — the password and a code are both required.
	tfFresh(admin.client)
	admin.must(200, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &off}, nil)
	tfReset(t, member.id)
	tfFresh(member.client)
	member.must(403, "POST", "/api/me/two-factor/disable", &v1.DisableTwoFactorRequest{Password: "wrong-pass", Code: tfCode(memberSecret, 0)}, nil)
	member.must(422, "POST", "/api/me/two-factor/disable", &v1.DisableTwoFactorRequest{Password: "password123", Code: "000000"}, nil)
	tfReset(t, member.id)
	tfFresh(member.client)
	var disabled v1.TwoFactorStatus
	member.must(200, "POST", "/api/me/two-factor/disable", &v1.DisableTwoFactorRequest{Password: "password123", Code: tfCode(memberSecret, 0)}, &disabled)
	if disabled.GetEnabled() || securityEvents(t, member.id, "disabled") != 1 {
		t.Fatalf("disable: %v", &disabled)
	}
	if m := nthMail(t, 2, mail.TemplateSecurityNotice, member.email); m.Params["event"] != "disabled" {
		t.Fatalf("security notice: %v", m.Params)
	}
	var none int
	if err := testDB.Pool.QueryRow(ctx, "SELECT (SELECT count(*) FROM user_two_factor WHERE user_id = $1) + (SELECT count(*) FROM user_recovery_codes WHERE user_id = $1)", member.id).Scan(&none); err != nil || none != 0 {
		t.Fatalf("disable left rows: %d %v", none, err)
	}

	// The operator reset (ADR-0178 §11): the admin loses the factor and every session; a bot on
	// behalf of a person without the factor is refused, the bot itself is not.
	tfFresh(admin.client)
	tfReset(t, admin.id)
	admin.must(200, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &on}, nil)
	_ = adminSecret
	member.must(404, "DELETE", "/api/admin/users/"+admin.id+"/two-factor", nil, nil) // not an operator
	sa := superadminUser(t)
	sa.must(204, "DELETE", "/api/admin/users/"+admin.id+"/two-factor", nil, nil)
	sa.must(404, "DELETE", "/api/admin/users/"+admin.id+"/two-factor", nil, nil) // nothing left
	admin.must(401, "GET", "/api/me", nil, nil)
	if securityEvents(t, admin.id, "operator_reset") != 1 {
		t.Fatal("no operator_reset journal entry")
	}
	if m := nthMail(t, 2, mail.TemplateSecurityNotice, admin.email); m.Params["event"] != "operator_reset" {
		t.Fatalf("security notice: %v", m.Params)
	}
	ob := asOwner(b)
	ob.must(403, "GET", "/api/rooms/"+room, nil, nil)
	if apiError(t, ob).GetCode() != v1.ErrorCode_ERROR_CODE_TWO_FACTOR_SETUP_REQUIRED {
		t.Fatalf("on behalf without the factor: %s", ob.lastBody)
	}
	b.must(200, "GET", "/api/rooms/"+room, nil, nil)
}

// The guest exemption is by the role in the workspace (ADR-0178 §8, owner's clarification
// 2026-12-02): a registered account with the guest role and a room-link guest pass REST and
// READY, are not counted in the summary and the workspace is not in their requiredBy (so it does
// not block disabling their own factor); a promoted guest account (member role) is denied. A role
// change across guest re-decides the person's open connection at once, both ways. Guests can
// neither flip the switch nor read the summary.
func TestTwoFactorGuestRole(t *testing.T) {
	o := owner(t)
	base := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	admin := register(t, invite(t, o, base.GetId()))
	ws := createWorkspace(t, admin, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	wid := ws.GetId()
	member := register(t, invite(t, admin, wid))
	visitor := register(t, invite(t, o, base.GetId())) // a registered account, a guest of ws below
	lobby := textRoom(t, admin, wid, "lobby", false)
	var link v1.CreateRoomInviteResponse
	admin.must(201, "POST", "/api/rooms/"+lobby+"/invites", &v1.CreateRoomInviteRequest{}, &link)
	code := link.GetInvite().GetCode()
	tfFresh(visitor.client).must(200, "POST", "/api/room-invites/"+code+"/join", nil, nil)
	if m := isMember(t, admin, wid, visitor.id); m.GetRole() != v1.WorkspaceRole_WORKSPACE_ROLE_GUEST {
		t.Fatalf("visitor role %v", m.GetRole())
	}
	roomGuest := func(nick string) (*client, string) {
		var gj v1.JoinRoomInviteResponse
		tfFresh(&client{t: t}).must(201, "POST", "/api/room-invites/"+code+"/join", &v1.JoinRoomInviteRequest{Nickname: nick}, &gj)
		return tfFresh(&client{t: t, token: gj.GetTokens().GetAccessToken()}), gj.GetMe().GetUser().GetId()
	}
	anon, _ := roomGuest("Гость")
	promoted, promotedID := roomGuest("Повышенный")
	tfEnable(t, admin)
	on := true
	admin.must(200, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &on}, nil)
	tfFresh(admin.client)

	// A registered account with the guest role and a room-link guest pass; a member does not.
	visitor.must(200, "GET", "/api/rooms/"+lobby, nil, nil)
	anon.must(200, "GET", "/api/rooms/"+lobby, nil, nil)
	member.must(403, "GET", "/api/rooms/"+lobby, nil, nil)
	// Guests can neither flip the switch nor read the summary.
	off := false
	visitor.must(403, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &off}, nil)
	visitor.must(403, "GET", "/api/workspaces/"+wid+"/two-factor/summary", nil, nil)
	anon.must(403, "GET", "/api/workspaces/"+wid+"/two-factor/summary", nil, nil)
	// A promoted guest account (users.is_guest stays true, the role is member): denied.
	admin.must(200, "POST", "/api/workspaces/"+wid+"/members/"+promotedID+"/promote", nil, nil)
	promoted.must(403, "GET", "/api/rooms/"+lobby, nil, nil)
	if apiError(t, promoted).GetCode() != v1.ErrorCode_ERROR_CODE_TWO_FACTOR_SETUP_REQUIRED {
		t.Fatalf("promoted guest: %s", promoted.lastBody)
	}
	// The summary counts the people it applies to: admin, member, the promoted guest account.
	summary := func() *v1.WorkspaceTwoFactorSummary {
		var sum v1.WorkspaceTwoFactorSummary
		admin.must(200, "GET", "/api/workspaces/"+wid+"/two-factor/summary", nil, &sum)
		return &sum
	}
	without := func(s *v1.WorkspaceTwoFactorSummary) map[string]bool {
		out := map[string]bool{}
		for _, id := range s.GetUserIdsWithout() {
			out[id] = true
		}
		return out
	}
	if s := summary(); s.GetMembersTotal() != 3 || s.GetMembersWithout() != 2 || !without(s)[member.id] || !without(s)[promotedID] {
		t.Fatalf("summary: %v", s)
	}
	// requiredBy of a guest of ws: empty; it may enable and disable its own factor.
	requiredBy := func(c *client) []string {
		var st v1.TwoFactorStatus
		c.must(200, "GET", "/api/me/two-factor", nil, &st)
		return st.GetRequiredBy()
	}
	if r := requiredBy(visitor.client); len(r) != 0 {
		t.Fatalf("guest requiredBy: %v", r)
	}
	if r := requiredBy(member.client); len(r) != 1 || r[0] != wid {
		t.Fatalf("member requiredBy: %v", r)
	}
	secret, _ := tfEnable(t, visitor)
	tfFresh(visitor.client)
	visitor.must(200, "POST", "/api/me/two-factor/disable", &v1.DisableTwoFactorRequest{Password: "password123", Code: tfCode(secret, 0)}, nil)

	listed := func(r *v1.Ready) bool {
		for _, s := range r.GetWorkspaces() {
			if s.GetWorkspace().GetId() == wid {
				return true
			}
		}
		return false
	}
	// guest → member: the open connection of the visitor (no factor) is closed out at once.
	tfSettle(t)
	g := dialGW(t)
	defer func() { _ = g.ws.CloseNow() }()
	if !listed(g.identify(visitor.token)) {
		t.Fatal("guest READY without the workspace")
	}
	admin.must(200, "POST", "/api/workspaces/"+wid+"/members/"+visitor.id+"/promote", nil, nil)
	g.wait("access update TWO_FACTOR_REQUIRED", func(e *v1.DispatchEvent) bool {
		a := e.GetWorkspaceIdentityAccessUpdate().GetAccess()
		return a.GetWorkspaceId() == wid && a.GetReason() == v1.IdentityAccessReason_IDENTITY_ACCESS_REASON_TWO_FACTOR_REQUIRED
	})
	visitor.must(403, "GET", "/api/rooms/"+lobby, nil, nil)
	if r := requiredBy(visitor.client); len(r) != 1 || r[0] != wid {
		t.Fatalf("promoted requiredBy: %v", r)
	}

	// member → guest: the open connection of the member (denied in READY) is let in at once.
	g2 := dialGW(t)
	defer func() { _ = g2.ws.CloseNow() }()
	if listed(g2.identify(member.token)) {
		t.Fatal("member READY with the required workspace")
	}
	guestRole := v1.WorkspaceRole_WORKSPACE_ROLE_GUEST
	admin.must(200, "PATCH", "/api/workspaces/"+wid+"/members/"+member.id, &v1.UpdateMemberRequest{Role: &guestRole}, nil)
	g2.wait("workspace opened", func(e *v1.DispatchEvent) bool {
		return e.GetWorkspaceCreate().GetSnapshot().GetWorkspace().GetId() == wid
	})
	var list v1.ListWorkspacesResponse
	member.must(200, "GET", "/api/workspaces", nil, &list)
	found := false
	for _, w := range list.GetWorkspaces() {
		found = found || w.GetId() == wid
	}
	if !found {
		t.Fatal("workspace not listed for its new guest")
	}
	if r := requiredBy(member.client); len(r) != 0 {
		t.Fatalf("demoted requiredBy: %v", r)
	}
	if s := summary(); s.GetMembersTotal() != 3 || without(s)[member.id] || !without(s)[visitor.id] {
		t.Fatalf("summary after the transitions: %v", s)
	}
}

// The guest exemption covers a guest only while its roles carry nothing beyond the guest set
// (perm.GuestMax): a role given to a guest may hold any bit (MANAGE_WORKSPACE passes
// requireManage for a guest, ADMINISTRATOR opens every public room), and such a person is not
// "a guest who sees little" — the requirement applies like to a member: REST, the switch itself
// (an exempt guest must never turn the requirement off), the summary, requiredBy and the open
// connection, re-decided at once when the roles of a guest change.
func TestTwoFactorGuestWithRoles(t *testing.T) {
	o := owner(t)
	base := createWorkspace(t, o, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	admin := register(t, invite(t, o, base.GetId()))
	ws := createWorkspace(t, admin, v1.WorkspaceVisibility_WORKSPACE_VISIBILITY_PRIVATE)
	wid := ws.GetId()
	visitor := register(t, invite(t, o, base.GetId()))
	lobby := textRoom(t, admin, wid, "lobby", false)
	var link v1.CreateRoomInviteResponse
	admin.must(201, "POST", "/api/rooms/"+lobby+"/invites", &v1.CreateRoomInviteRequest{}, &link)
	tfFresh(visitor.client).must(200, "POST", "/api/room-invites/"+link.GetInvite().GetCode()+"/join", nil, nil)
	tag := newRole(t, admin, wid, "подрядчик", perm.SendMessages|perm.AttachFiles)
	ops := newRole(t, admin, wid, "настройки", perm.ManageWorkspace)
	if st, _ := setMemberRoles(admin, wid, visitor.id, tag.GetId()); st != 200 {
		t.Fatalf("tag role: %d %s", st, admin.lastBody)
	}
	tfEnable(t, admin)
	on, off := true, false
	admin.must(200, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &on}, nil)
	tfFresh(admin.client)
	requiredBy := func() []string {
		var st v1.TwoFactorStatus
		visitor.must(200, "GET", "/api/me/two-factor", nil, &st)
		return st.GetRequiredBy()
	}
	summary := func() *v1.WorkspaceTwoFactorSummary {
		var sum v1.WorkspaceTwoFactorSummary
		admin.must(200, "GET", "/api/workspaces/"+wid+"/two-factor/summary", nil, &sum)
		return &sum
	}
	// A guest with a role inside the guest set stays exempt.
	visitor.must(200, "GET", "/api/rooms/"+lobby, nil, nil)
	if r, s := requiredBy(), summary(); len(r) != 0 || s.GetMembersTotal() != 1 {
		t.Fatalf("plain guest: requiredBy %v, summary %v", r, s)
	}
	tfSettle(t)
	g := dialGW(t)
	defer func() { _ = g.ws.CloseNow() }()
	g.identify(visitor.token)

	// A role beyond the guest set: the requirement applies, at once.
	if st, _ := setMemberRoles(admin, wid, visitor.id, tag.GetId(), ops.GetId()); st != 200 {
		t.Fatalf("ops role: %d %s", st, admin.lastBody)
	}
	g.wait("access update TWO_FACTOR_REQUIRED", func(e *v1.DispatchEvent) bool {
		a := e.GetWorkspaceIdentityAccessUpdate().GetAccess()
		return a.GetWorkspaceId() == wid && a.GetReason() == v1.IdentityAccessReason_IDENTITY_ACCESS_REASON_TWO_FACTOR_REQUIRED
	})
	visitor.must(403, "GET", "/api/rooms/"+lobby, nil, nil)
	if apiError(t, visitor.client).GetCode() != v1.ErrorCode_ERROR_CODE_TWO_FACTOR_SETUP_REQUIRED {
		t.Fatalf("guest with MANAGE_WORKSPACE: %s", visitor.lastBody)
	}
	// It cannot turn the requirement off or read who lacks the factor.
	visitor.must(403, "PATCH", "/api/workspaces/"+wid, &v1.UpdateWorkspaceRequest{RequireTwoFactor: &off}, nil)
	visitor.must(403, "GET", "/api/workspaces/"+wid+"/two-factor/summary", nil, nil)
	var got v1.GetWorkspaceResponse
	admin.must(200, "GET", "/api/workspaces/"+wid, nil, &got)
	if !got.GetWorkspace().GetRequireTwoFactor() {
		t.Fatal("an exempt guest turned the requirement off")
	}
	if r, s := requiredBy(), summary(); len(r) != 1 || r[0] != wid || s.GetMembersTotal() != 2 || s.GetMembersWithout() != 1 || s.GetUserIdsWithout()[0] != visitor.id {
		t.Fatalf("guest with MANAGE_WORKSPACE: requiredBy %v, summary %v", r, s)
	}
	// The role taken away: a plain guest again, let in at once.
	if st, _ := setMemberRoles(admin, wid, visitor.id, tag.GetId()); st != 200 {
		t.Fatalf("role removal: %d %s", st, admin.lastBody)
	}
	g.wait("workspace opened", func(e *v1.DispatchEvent) bool {
		return e.GetWorkspaceCreate().GetSnapshot().GetWorkspace().GetId() == wid
	})
	visitor.must(200, "GET", "/api/rooms/"+lobby, nil, nil)
	if r := requiredBy(); len(r) != 0 {
		t.Fatalf("plain guest again: requiredBy %v", r)
	}
}

// identitypolicy.Evaluate through the real channels (ADR-0178 §8): a local session without the
// factor, with the factor but no mark, with the mark; an MCP session inheriting its consent's
// mark; the workspace_sso session in its own workspace; a room-link guest; a bot — over REST,
// the LiveKit grant (the voice join route and the SFU gate) and the RTC sweep.
func TestTwoFactorEvaluateMatrix(t *testing.T) {
	ctx := context.Background()
	f := identitySetup(t, "optional")
	ws, uid := uuid.MustParse(f.a.Id), uuid.MustParse(f.local.id)
	ra, _ := identityVoiceRooms(t, f)
	rid := uuid.MustParse(ra)
	o := owner(t)
	var link v1.CreateRoomInviteResponse
	o.must(201, "POST", "/api/rooms/"+ra+"/invites", &v1.CreateRoomInviteRequest{}, &link)
	var gj v1.JoinRoomInviteResponse
	tfFresh(&client{t: t}).must(201, "POST", "/api/room-invites/"+link.GetInvite().GetCode()+"/join", &v1.JoinRoomInviteRequest{Nickname: "Гость"}, &gj)
	guest := tfFresh(&client{t: t, token: gj.GetTokens().GetAccessToken()})
	bt := createBot(t, o, f.a.Id, "Matrix")
	if st, _ := setActsAsOwner(o, f.a.Id, bt.id, true); st != 200 {
		t.Fatalf("acts_as_owner: %d", st)
	}
	if _, err := testDB.Pool.Exec(ctx, "UPDATE workspaces SET require_two_factor = true WHERE id = $1", ws); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_, _ = testDB.Pool.Exec(ctx, "UPDATE workspaces SET require_two_factor = false WHERE id = $1", ws)
	}()
	sfu := &identitySFU{LiveKit: lkRec, people: map[string]map[string]rtc.Participant{}}
	a := app.New(app.Deps{Config: testCfg, DB: testDB, Redis: testRedis, LiveKit: sfu, Events: events.Nop{}, Blob: testStore, Mail: testMail})
	server := httptest.NewServer(a.Handler)
	defer server.Close()
	join := func(token string) int {
		status, _, _ := identityRequest(t, server.URL, "POST", "/api/rooms/"+ra+"/join", token, "https://app.example.com", nil, nil)
		return status
	}
	local := uuid.MustParse(f.local.session)

	// A local session without the factor: denied everywhere, B untouched.
	f.local.must(403, "GET", "/api/rooms/"+f.roomA, nil, nil)
	if apiError(t, f.local.client).GetCode() != v1.ErrorCode_ERROR_CODE_TWO_FACTOR_SETUP_REQUIRED {
		t.Fatalf("local without factor: %s", f.local.lastBody)
	}
	f.local.must(200, "GET", "/api/rooms/"+f.roomB, nil, nil)
	if st := join(f.local.token); st != 403 {
		t.Fatalf("voice join without factor: %d", st)
	}
	if err := a.RTC.IdentityAccess(ctx, ws, rid, uid, local); err == nil {
		t.Fatal("SFU gate admitted a session without the factor")
	}
	// The workspace_sso session passes in its own workspace (the IdP owns the second factor).
	f.scoped.must(200, "GET", "/api/rooms/"+f.roomA, nil, nil)
	if err := a.RTC.IdentityAccess(ctx, ws, rid, uid, f.scopedSession.ID); err != nil {
		t.Fatalf("SFU gate refused the SSO session: %v", err)
	}

	// The factor confirmed, but this session signed in without it: still denied.
	sealedRow := func() {
		if _, err := testDB.Pool.Exec(ctx, "INSERT INTO user_two_factor (user_id, secret_sealed, confirmed_at) VALUES ($1, '\\x5300', now())", uid); err != nil {
			t.Fatal(err)
		}
	}
	sealedRow()
	f.local.must(403, "GET", "/api/rooms/"+f.roomA, nil, nil)
	// A mark older than the confirmation (an earlier enrolment) does not count.
	if _, err := testDB.Pool.Exec(ctx, "UPDATE sessions SET second_factor_at = now() - interval '1 day' WHERE id = $1", local); err != nil {
		t.Fatal(err)
	}
	f.local.must(403, "GET", "/api/rooms/"+f.roomA, nil, nil)
	if _, err := testDB.Pool.Exec(ctx, "UPDATE sessions SET second_factor_at = now() WHERE id = $1", local); err != nil {
		t.Fatal(err)
	}
	f.local.must(200, "GET", "/api/rooms/"+f.roomA, nil, nil)
	if err := a.RTC.IdentityAccess(ctx, ws, rid, uid, local); err != nil {
		t.Fatalf("SFU gate refused the marked session: %v", err)
	}

	// MCP: the connection inherits the mark of the session that consented.
	cid := "calab_mc_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, err := testDB.Q.CreateMCPClient(ctx, sqlc.CreateMCPClientParams{ID: cid, Name: "Test MCP", RedirectUris: []string{"https://claude.ai/api/mcp/auth_callback"}}); err != nil {
		t.Fatal(err)
	}
	mcpSession := func(consent uuid.UUID) uuid.UUID {
		var sid uuid.UUID
		err := testDB.Tx(ctx, func(q *sqlc.Queries) error {
			_, s, _, err := testApp.Auth.MCPSessionTokens(ctx, q, uid, consent, cid, "Test MCP", auth.Client{})
			sid = s
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return sid
	}
	marked := mcpSession(local)
	if err := testApp.Auth.CheckWorkspace(ctx, auth.Identity{UserID: uid, SessionID: marked}, ws, identitypolicy.WorkspaceRead); err != nil {
		t.Fatalf("MCP session of a marked consent: %v", err)
	}
	// A consent given in another, unmarked session of the person: denied.
	second := tfFresh(&client{t: t})
	var l v1.LoginResponse
	if _, err := testDB.Pool.Exec(ctx, "DELETE FROM user_two_factor WHERE user_id = $1", uid); err != nil {
		t.Fatal(err)
	}
	second.must(200, "POST", "/api/auth/login", &v1.LoginRequest{Email: f.local.email, Password: "password123"}, &l)
	sealedRow()
	unmarked := mcpSession(uuid.MustParse(l.GetTokens().GetSessionId()))
	err := testApp.Auth.CheckWorkspace(ctx, auth.Identity{UserID: uid, SessionID: unmarked}, ws, identitypolicy.WorkspaceRead)
	if err == nil || httpx.AsError(err).Code != v1.ErrorCode_ERROR_CODE_TWO_FACTOR_SETUP_REQUIRED {
		t.Fatalf("MCP session of an unmarked consent: %v", err)
	}

	// A room-link guest passes (no account, nothing beyond the room); a bot passes; a bot on
	// behalf of a person without the factor does not.
	if _, err := testDB.Pool.Exec(ctx, "DELETE FROM user_two_factor WHERE user_id = $1", uid); err != nil {
		t.Fatal(err)
	}
	guest.must(200, "GET", "/api/rooms/"+ra, nil, nil)
	bt.must(200, "GET", "/api/rooms/"+f.roomA, nil, nil)
	ob := asOwner(bt)
	ob.must(403, "GET", "/api/rooms/"+f.roomA, nil, nil)
	if apiError(t, ob).GetCode() != v1.ErrorCode_ERROR_CODE_TWO_FACTOR_SETUP_REQUIRED {
		t.Fatalf("bot on behalf of a person without the factor: %s", ob.lastBody)
	}

	// The RTC sweep evicts a device without the factor once the workspace requires it.
	identity := voice.Identity(uid, local)
	room := voice.RoomName(ws, rid)
	sfu.put(room, identity)
	if err := a.RTC.EnforceIdentity(ctx); err != nil {
		t.Fatal(err)
	}
	if !sfu.wasRemoved(room, identity) {
		t.Fatal("RTC sweep kept a device without the factor")
	}
}

// Review (CBF-226): an MCP token exchange in flight while the account's other sessions are being
// revoked (confirming the factor in another session, a password change) must not leave a
// connection behind. The revocation holds the users row; the exchange takes it shared before it
// checks that the consent's session is live, so it waits and then sees the session revoked.
// Without the lock the exchange read the session as live, waited only at its INSERT and
// committed an MCP session after the revocation — one «revoke every other session» never saw.
func TestTwoFactorRevocationStopsMCPExchangeInFlight(t *testing.T) {
	_, bob, _, _ := setupTeam(t)
	ctx := context.Background()
	f := mcpAuthorize(t, mcpRegister(t, mcpTestRedirect))
	code := codeOf(t, f.consent(t, bob.token, f.cookie, true, 200))

	// The revocation in flight: the row lock of the account, the consent's session revoked.
	tx, err := testDB.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck // a no-op after Commit
	if _, err := tx.Exec(ctx, "SELECT id FROM users WHERE id = $1 FOR UPDATE", bob.id); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "UPDATE sessions SET revoked_at = now(), revoked_reason = 'TWO_FACTOR_ENABLED' WHERE id = $1", bob.session); err != nil {
		t.Fatal(err)
	}
	done := make(chan int, 1)
	go func() {
		r := oaDo(t, "POST", "/api/mcp/oauth/token", strings.NewReader(url.Values{"grant_type": {"authorization_code"}, "code": {code}, "client_id": {f.client},
			"redirect_uri": {mcpTestRedirect}, "code_verifier": {f.verifier}, "resource": {f.resource}}.Encode()), http.Header{"Content-Type": {"application/x-www-form-urlencoded"}})
		done <- r.status
	}()
	select {
	case status := <-done:
		t.Fatalf("the exchange finished (%d) while the revocation was in flight", status)
	case <-time.After(700 * time.Millisecond):
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if status := <-done; status == 200 {
		t.Fatal("an MCP session was created from a consent whose session was revoked meanwhile")
	}
	var live int
	if err := testDB.Pool.QueryRow(ctx, "SELECT count(*) FROM sessions WHERE user_id = $1 AND scope = 'mcp' AND revoked_at IS NULL", bob.id).Scan(&live); err != nil {
		t.Fatal(err)
	}
	if live != 0 {
		t.Fatalf("%d live MCP sessions after the revocation", live)
	}
}

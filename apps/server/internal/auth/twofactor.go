package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/redis/rueidis"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/identitypolicy"
	"github.com/calaba/calaba/server/internal/mail"
	"github.com/calaba/calaba/server/internal/redisx"
	"github.com/calaba/calaba/server/internal/twofactor"
)

// Two-factor authentication (ADR-0178). The factor belongs to the account (TOTP + recovery
// codes, internal/twofactor); a session that presented it carries sessions.second_factor_at; a
// workspace may require it (identitypolicy.TwoFactorSatisfied). No code, secret, recovery code or
// challenge is ever logged, put into an error message, an audit row or an event.

// Revocation reasons of two-factor changes (sessions.revoked_reason, SESSION_REVOKED reason).
const (
	// RevokeTwoFactorEnabled: the account turned two-factor authentication on in another session.
	RevokeTwoFactorEnabled = "TWO_FACTOR_ENABLED"
	// RevokeTwoFactorReset: an operator reset the account's factor (ADR-0178 §11).
	RevokeTwoFactorReset = "TWO_FACTOR_RESET"
)

// account_security_events.kind values.
const (
	securityEnabled             = "enabled"
	securityDisabled            = "disabled"
	securityFailed              = "failed"
	securityRecoveryUsed        = "recovery_used"
	securityRecoveryRegenerated = "recovery_regenerated"
	securityOperatorReset       = "operator_reset"
)

// ApiError.reason values of two-factor conflicts.
const (
	ReasonTwoFactorRequiredByWorkspace = "TWO_FACTOR_REQUIRED_BY_WORKSPACE"
	ReasonTwoFactorAlreadyEnabled      = "TWO_FACTOR_ALREADY_ENABLED"
	ReasonTwoFactorNotPending          = "TWO_FACTOR_NOT_PENDING"
	ReasonTwoFactorNotEnabled          = "TWO_FACTOR_NOT_ENABLED"
)

// IdentityReasonTwoFactor is the identity_invalidation_outbox reason of a two-factor change: the
// gateway re-evaluates the leases of the workspace (or of the user in it) at once, without a
// version bump that would void SSO proofs.
const IdentityReasonTwoFactor = "two_factor"

var (
	// ErrTwoFactorSetupRequired is identitypolicy.TwoFactorRequired on a REST route (ADR-0178 §8).
	ErrTwoFactorSetupRequired = httpx.Coded(http.StatusForbidden, v1.ErrorCode_ERROR_CODE_TWO_FACTOR_SETUP_REQUIRED, "the workspace requires two-factor authentication")
	// ErrTwoFactorNotEnabled means a confirmed factor is needed (the workspace switch: also this
	// session's mark).
	ErrTwoFactorNotEnabled = httpx.Conflict("two-factor authentication is not enabled").WithDetails(ReasonTwoFactorNotEnabled, 0, 0)

	errTwoFactorCode             = &httpx.Error{Status: http.StatusUnprocessableEntity, Code: v1.ErrorCode_ERROR_CODE_CODE_INVALID, Message: "invalid code", Field: "code"}
	errTwoFactorChallenge        = httpx.Coded(http.StatusUnprocessableEntity, v1.ErrorCode_ERROR_CODE_CODE_EXPIRED, "the sign-in step expired: sign in again")
	errTwoFactorAlreadyEnabled   = httpx.Conflict("two-factor authentication is already enabled: disable it first").WithDetails(ReasonTwoFactorAlreadyEnabled, 0, 0)
	errTwoFactorNotPending       = httpx.Conflict("no two-factor setup in progress").WithDetails(ReasonTwoFactorNotPending, 0, 0)
	errTwoFactorRequiredByWS     = httpx.Conflict("a workspace requires two-factor authentication").WithDetails(ReasonTwoFactorRequiredByWorkspace, 0, 0)
	errTwoFactorSecretUnreadable = errors.New("two-factor secret cannot be opened")
)

// errTwoFactorRequired is 401 TWO_FACTOR_REQUIRED with the sign-in challenge.
func errTwoFactorRequired(challenge string) error {
	e := httpx.Coded(http.StatusUnauthorized, v1.ErrorCode_ERROR_CODE_TWO_FACTOR_REQUIRED, "two-factor code required")
	e.TwoFactorChallenge = challenge
	return e
}

// Sign-in challenge (ADR-0178 §5): 256 random bits; Valkey keeps only its sha256 for 5 minutes;
// single use; 5 wrong codes end it.
const (
	challengeTTL      = 5 * time.Minute
	challengeMaxFails = 5
	// Code checks of one account: 5 per 15 minutes, on every route that checks a code.
	twoFactorBurst     = 5
	twoFactorPerMinute = 5.0 / 15
)

type loginChallenge struct {
	User uuid.UUID `json:"user"`
	IP   string    `json:"ip"`
	// Password: sha256 of the password hash the first step verified: a password change or reset
	// in between ends the challenge.
	Password string `json:"pw"`
}

func challengeKeys(challenge string) (key, fails string) {
	sum := sha256.Sum256([]byte(challenge))
	h := hex.EncodeToString(sum[:])
	return redisx.Key("auth:2fa:challenge:" + h), redisx.Key("auth:2fa:fails:" + h)
}

func passwordFingerprint(hash string) string {
	sum := sha256.Sum256([]byte(hash))
	return hex.EncodeToString(sum[:])
}

// newLoginChallenge stores the challenge of a verified first sign-in step.
func (s *Service) newLoginChallenge(ctx context.Context, u sqlc.User, c Client) (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	challenge := base64.RawURLEncoding.EncodeToString(b)
	key, _ := challengeKeys(challenge)
	val, err := json.Marshal(loginChallenge{User: u.ID, IP: clip(c.IP, 64), Password: passwordFingerprint(deref(u.PasswordHash))})
	if err != nil {
		return "", err
	}
	if err := s.redis.Do(ctx, s.redis.B().Set().Key(key).Value(string(val)).Nx().Ex(challengeTTL).Build()).Error(); err != nil {
		return "", httpx.Unavailable(err)
	}
	return challenge, nil
}

// readChallenge loads a live challenge; errTwoFactorChallenge when unknown, used, expired or
// exhausted; 503 when Valkey fails.
func (s *Service) readChallenge(ctx context.Context, challenge string) (loginChallenge, error) {
	var out loginChallenge
	if len(challenge) != 43 { // base64url of 32 bytes
		return out, errTwoFactorChallenge
	}
	key, failsKey := challengeKeys(challenge)
	res := s.redis.DoMulti(ctx, s.redis.B().Get().Key(key).Build(), s.redis.B().Get().Key(failsKey).Build())
	raw, err := res[0].ToString()
	if rueidis.IsRedisNil(err) {
		return out, errTwoFactorChallenge
	}
	if err != nil {
		return out, httpx.Unavailable(err)
	}
	fails, err := res[1].AsInt64()
	if err != nil && !rueidis.IsRedisNil(err) {
		return out, httpx.Unavailable(err)
	}
	if fails >= challengeMaxFails || json.Unmarshal([]byte(raw), &out) != nil || out.User == uuid.Nil {
		return out, errTwoFactorChallenge
	}
	return out, nil
}

// failChallenge counts a wrong code; the fifth ends the challenge.
func (s *Service) failChallenge(ctx context.Context, challenge string) {
	key, failsKey := challengeKeys(challenge)
	ctx = context.WithoutCancel(ctx)
	res := s.redis.DoMulti(ctx, s.redis.B().Incr().Key(failsKey).Build(), s.redis.B().Expire().Key(failsKey).Seconds(int64(challengeTTL/time.Second)).Build())
	n, err := res[0].AsInt64()
	if err != nil || n >= challengeMaxFails {
		// Unknown count (Valkey failed): end the challenge rather than allow more guesses.
		s.redis.DoMulti(ctx, s.redis.B().Del().Key(key).Build(), s.redis.B().Del().Key(failsKey).Build())
	}
}

// consumeChallenge ends the challenge; true only for the one request that removed it.
func (s *Service) consumeChallenge(ctx context.Context, challenge string) (bool, error) {
	key, failsKey := challengeKeys(challenge)
	n, err := s.redis.Do(ctx, s.redis.B().Del().Key(key).Build()).AsInt64()
	if err != nil {
		return false, httpx.Unavailable(err)
	}
	s.redis.Do(ctx, s.redis.B().Del().Key(failsKey).Build())
	return n == 1, nil
}

// takeTwoFactorAttempt spends one of the account's code checks (429, 503 without Valkey).
func (s *Service) takeTwoFactorAttempt(ctx context.Context, user uuid.UUID) error {
	return s.twoFactorLimiter.Take(ctx, user.String())
}

// checkSecondFactor checks code against user's confirmed factor inside q: a TOTP code (its step
// is recorded atomically: a code is accepted once, also in a race) or, with allowRecovery, a
// recovery code (burned atomically). errTwoFactorCode when wrong; ErrTwoFactorNotEnabled when the
// account has no confirmed factor.
func (s *Service) checkSecondFactor(ctx context.Context, q *sqlc.Queries, user uuid.UUID, code string, allowRecovery bool) (recovery bool, err error) {
	row, err := q.GetUserTwoFactor(ctx, user)
	if db.IsNotFound(err) || err == nil && row.ConfirmedAt == nil {
		return false, ErrTwoFactorNotEnabled
	}
	if err != nil {
		return false, err
	}
	if twofactor.IsTOTPCode(code) {
		secret, err := s.twoFactor.Open(user, row.SecretSealed)
		if err != nil {
			return false, errTwoFactorSecretUnreadable
		}
		step, ok := twofactor.VerifyTOTP(secret, code, s.now())
		clear(secret)
		if !ok {
			return false, errTwoFactorCode
		}
		n, err := q.AcceptTwoFactorStep(ctx, sqlc.AcceptTwoFactorStepParams{UserID: user, Step: step})
		if err != nil {
			return false, err
		}
		if n != 1 {
			return false, errTwoFactorCode // replayed (or an older step after a newer one)
		}
		return false, nil
	}
	norm, ok := twofactor.NormalizeRecoveryCode(code)
	if !allowRecovery || !ok {
		return false, errTwoFactorCode
	}
	n, err := q.UseRecoveryCode(ctx, sqlc.UseRecoveryCodeParams{UserID: user, CodeHash: s.twoFactor.RecoveryHash(user, norm)})
	if err != nil {
		return false, err
	}
	if n != 1 {
		return false, errTwoFactorCode
	}
	return true, nil
}

// securityEvent writes the account journal; session may be nil.
func securityEvent(ctx context.Context, q *sqlc.Queries, user uuid.UUID, kind string, session *uuid.UUID, c Client) error {
	return q.InsertAccountSecurityEvent(ctx, sqlc.InsertAccountSecurityEventParams{UserID: user, Kind: kind, SessionID: session, Ip: clip(c.IP, 64), UserAgent: clip(c.UserAgent, 256)})
}

// recordFailure journals a wrong code outside the failed transaction (best effort).
func (s *Service) recordFailure(ctx context.Context, user uuid.UUID, session *uuid.UUID, c Client) {
	ctx = context.WithoutCancel(ctx)
	if err := db.GuardExec(ctx, s.db, func(q *sqlc.Queries) error { return securityEvent(ctx, q, user, securityFailed, session, c) }); err != nil {
		slog.WarnContext(ctx, "two-factor: failure journal not written", "user_id", user, "err", err)
	}
}

// securityNotice queues the security_notice mail in q (no mail without SMTP or an address).
func (s *Service) securityNotice(ctx context.Context, q *sqlc.Queries, u sqlc.User, event string) error {
	if !s.mailOn() || u.Email == nil || *u.Email == "" {
		return nil
	}
	err := s.Mail.Enqueue(ctx, q, mail.Mail{To: *u.Email, Template: mail.TemplateSecurityNotice, Locale: locale(u),
		Priority: mail.PriorityNotice, TTL: mail.MaxRetry, Params: mail.Params{"event": event, "url": s.appURL}})
	var limited *httpx.Error
	if errors.As(err, &limited) {
		// The address's mail budget (429) or Valkey (503) refused it before any database write:
		// the notice is best effort and must never block the change itself (someone flooding
		// the address with reset codes must not stop a sign-in with a recovery code).
		slog.WarnContext(ctx, "two-factor: security notice not queued", "user_id", u.ID, "event", event, "status", limited.Status)
		return nil
	}
	return err
}

func (s *Service) wakeMail() {
	if s.mailOn() {
		s.Mail.Wake()
	}
}

// reevaluateTwoFactor queues an identity notice for each workspace of user that requires two
// factors (user-scoped: confirm opens them at once), or for ws alone (workspace-wide: the
// switch closes / opens every session of it at once). Current versions: nothing is invalidated
// by version, the gateway re-evaluates on the reason.
func reevaluateTwoFactor(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, user *uuid.UUID) error {
	targets := []uuid.UUID{ws}
	if ws == uuid.Nil {
		var err error
		if targets, err = q.TwoFactorRequiredBy(ctx, *user); err != nil {
			return err
		}
	}
	for _, w := range targets {
		policy := int64(1)
		if p, err := q.GetIdentityPolicy(ctx, w); err == nil {
			policy = p.Version
		} else if !db.IsNotFound(err) {
			return err
		}
		access := int64(0)
		if user != nil {
			access = 1
			if a, err := q.GetIdentityAccess(ctx, sqlc.GetIdentityAccessParams{WorkspaceID: w, UserID: *user}); err == nil {
				access = a.Version
			} else if !db.IsNotFound(err) {
				return err
			}
		}
		if _, err := q.CreateIdentityInvalidation(ctx, sqlc.CreateIdentityInvalidationParams{WorkspaceID: w, UserID: user, PolicyVersion: policy, AccessVersion: access, Reason: IdentityReasonTwoFactor}); err != nil {
			return err
		}
	}
	return nil
}

// ReevaluateWorkspaceTwoFactor queues the workspace-wide notice of a change of
// Workspace.require_two_factor in q's transaction.
func ReevaluateWorkspaceTwoFactor(ctx context.Context, q *sqlc.Queries, ws uuid.UUID) error {
	return reevaluateTwoFactor(ctx, q, ws, nil)
}

// ReevaluateMemberTwoFactor queues, in q's transaction, the notice of user's exemption in ws
// changing (identitypolicy.TwoFactorExempt: the built-in role across guest, or the roles given to
// a guest) while ws requires two-factor authentication: the gateway and the RTC sweep decide that
// person's sessions of ws again at once — a guest made a member without a factor is closed out, a
// member made a guest is let in. Nothing otherwise.
func ReevaluateMemberTwoFactor(ctx context.Context, q *sqlc.Queries, ws, user uuid.UUID) error {
	w, err := q.GetWorkspace(ctx, ws)
	if err != nil || !w.RequireTwoFactor {
		return err
	}
	return reevaluateTwoFactor(ctx, q, ws, &user)
}

// TwoFactorStatus is GET /api/me/two-factor.
func (s *Service) TwoFactorStatus(ctx context.Context, user uuid.UUID) (*v1.TwoFactorStatus, error) {
	return twoFactorStatus(ctx, s.db.Q, user)
}

func twoFactorStatus(ctx context.Context, q *sqlc.Queries, user uuid.UUID) (*v1.TwoFactorStatus, error) {
	out := &v1.TwoFactorStatus{RequiredBy: []string{}}
	row, err := q.GetUserTwoFactor(ctx, user)
	if err != nil && !db.IsNotFound(err) {
		return nil, err
	}
	if err == nil && row.ConfirmedAt != nil {
		out.Enabled, out.ConfirmedAt = true, timestamppb.New(*row.ConfirmedAt)
		left, err := q.CountRecoveryCodesLeft(ctx, user)
		if err != nil {
			return nil, err
		}
		out.RecoveryCodesLeft = uint32(max(left, 0)) //nolint:gosec // a count
	}
	ws, err := q.TwoFactorRequiredBy(ctx, user)
	if err != nil {
		return nil, err
	}
	for _, w := range ws {
		out.RequiredBy = append(out.RequiredBy, w.String())
	}
	return out, nil
}

// SetupTwoFactor starts a setup (a password confirmation within 5 minutes). A confirmed factor
// is never replaced here: disable first.
func (s *Service) SetupTwoFactor(ctx context.Context, id Identity) (*v1.TwoFactorSetupResponse, error) {
	if err := s.CheckGlobal(ctx, id, identitypolicy.AccountSecurity); err != nil {
		return nil, err
	}
	u, err := s.db.Q.GetUser(ctx, id.UserID)
	if err != nil {
		return nil, err
	}
	if u.IsGuest || u.IsBot || u.PasswordHash == nil {
		return nil, httpx.Forbidden("this account has no password sign-in")
	}
	secret, err := twofactor.NewSecret()
	if err != nil {
		return nil, err
	}
	defer clear(secret)
	sealed, err := s.twoFactor.Seal(u.ID, secret)
	if err != nil {
		return nil, err
	}
	n, err := db.GuardValue(ctx, s.db, func(q *sqlc.Queries) (int64, error) {
		return q.PutPendingTwoFactor(ctx, sqlc.PutPendingTwoFactorParams{UserID: u.ID, SecretSealed: sealed})
	})
	if err != nil {
		return nil, err
	}
	if n != 1 {
		return nil, errTwoFactorAlreadyEnabled
	}
	account := u.DisplayName
	if u.Email != nil && *u.Email != "" {
		account = *u.Email
	}
	return &v1.TwoFactorSetupResponse{Secret: twofactor.EncodeSecret(secret), OtpauthUri: twofactor.OTPAuthURI(secret, account)}, nil
}

// newRecoveryCodes replaces user's recovery codes in q and returns the new ones (shown once).
func (s *Service) newRecoveryCodes(ctx context.Context, q *sqlc.Queries, user uuid.UUID) ([]string, error) {
	codes, err := twofactor.NewRecoveryCodes()
	if err != nil {
		return nil, err
	}
	if err := q.DeleteRecoveryCodes(ctx, user); err != nil {
		return nil, err
	}
	for _, c := range codes {
		norm, _ := twofactor.NormalizeRecoveryCode(c)
		if err := q.InsertRecoveryCode(ctx, sqlc.InsertRecoveryCodeParams{UserID: user, CodeHash: s.twoFactor.RecoveryHash(user, norm)}); err != nil {
			return nil, err
		}
	}
	return codes, nil
}

// ConfirmTwoFactor turns the factor on with a code of the setup in progress: marks this session,
// revokes every other session of the account (MCP connections included) and returns the
// recovery codes.
func (s *Service) ConfirmTwoFactor(ctx context.Context, id Identity, code string, c Client) (*v1.TwoFactorConfirmResponse, error) {
	if err := s.CheckGlobal(ctx, id, identitypolicy.GlobalWrite); err != nil {
		return nil, err
	}
	if err := s.takeTwoFactorAttempt(ctx, id.UserID); err != nil {
		return nil, err
	}
	var (
		codes   []string
		revoked []uuid.UUID
		status  *v1.TwoFactorStatus
	)
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		row, err := q.GetUserTwoFactorForUpdate(ctx, id.UserID)
		if db.IsNotFound(err) {
			return errTwoFactorNotPending
		}
		if err != nil {
			return err
		}
		if row.ConfirmedAt != nil {
			return errTwoFactorAlreadyEnabled
		}
		secret, err := s.twoFactor.Open(id.UserID, row.SecretSealed)
		if err != nil {
			return errTwoFactorSecretUnreadable
		}
		step, ok := twofactor.VerifyTOTP(secret, code, s.now())
		clear(secret)
		if !ok {
			return errTwoFactorCode
		}
		n, err := q.ConfirmTwoFactor(ctx, sqlc.ConfirmTwoFactorParams{UserID: id.UserID, SecretSealed: row.SecretSealed, Step: step})
		if err != nil {
			return err
		}
		if n != 1 {
			return errTwoFactorCode
		}
		if codes, err = s.newRecoveryCodes(ctx, q, id.UserID); err != nil {
			return err
		}
		if _, err := q.MarkSessionSecondFactor(ctx, sqlc.MarkSessionSecondFactorParams{ID: id.SessionID, UserID: id.UserID}); db.IsNotFound(err) {
			return httpx.Unauthenticated("session invalid")
		} else if err != nil {
			return err
		}
		if revoked, err = q.RevokeOtherUserSessions(ctx, sqlc.RevokeOtherUserSessionsParams{UserID: id.UserID, ID: id.SessionID, Reason: RevokeTwoFactorEnabled}); err != nil {
			return err
		}
		sid := id.SessionID
		if err := securityEvent(ctx, q, id.UserID, securityEnabled, &sid, c); err != nil {
			return err
		}
		u, err := q.GetUser(ctx, id.UserID)
		if err != nil {
			return err
		}
		if err := s.securityNotice(ctx, q, u, securityEnabled); err != nil {
			return err
		}
		uid := id.UserID
		if err := reevaluateTwoFactor(ctx, q, uuid.Nil, &uid); err != nil {
			return err
		}
		status, err = twoFactorStatus(ctx, q, id.UserID)
		return err
	})
	if errors.Is(err, errTwoFactorCode) {
		sid := id.SessionID
		s.recordFailure(ctx, id.UserID, &sid, c)
	}
	if err != nil {
		return nil, err
	}
	liveSessions.drop(id.SessionID)
	s.afterRevokeMany(ctx, revoked, RevokeTwoFactorEnabled)
	s.wakeMail()
	return &v1.TwoFactorConfirmResponse{RecoveryCodes: codes, Status: status}, nil
}

// RegenerateRecoveryCodes replaces the recovery codes; a current TOTP code is required.
func (s *Service) RegenerateRecoveryCodes(ctx context.Context, id Identity, code string, c Client) (*v1.TwoFactorConfirmResponse, error) {
	if err := s.CheckGlobal(ctx, id, identitypolicy.GlobalWrite); err != nil {
		return nil, err
	}
	if err := s.takeTwoFactorAttempt(ctx, id.UserID); err != nil {
		return nil, err
	}
	var (
		codes  []string
		status *v1.TwoFactorStatus
	)
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		if _, err := s.checkSecondFactor(ctx, q, id.UserID, code, false); err != nil {
			return err
		}
		var err error
		if codes, err = s.newRecoveryCodes(ctx, q, id.UserID); err != nil {
			return err
		}
		sid := id.SessionID
		if err := securityEvent(ctx, q, id.UserID, securityRecoveryRegenerated, &sid, c); err != nil {
			return err
		}
		status, err = twoFactorStatus(ctx, q, id.UserID)
		return err
	})
	if errors.Is(err, errTwoFactorCode) {
		sid := id.SessionID
		s.recordFailure(ctx, id.UserID, &sid, c)
	}
	if err != nil {
		return nil, err
	}
	return &v1.TwoFactorConfirmResponse{RecoveryCodes: codes, Status: status}, nil
}

// DisableTwoFactor removes the factor: the password and a code (TOTP or recovery), refused while
// a workspace of the account requires it.
func (s *Service) DisableTwoFactor(ctx context.Context, id Identity, password, code string, c Client) (*v1.TwoFactorStatus, error) {
	if err := s.CheckGlobal(ctx, id, identitypolicy.GlobalWrite); err != nil {
		return nil, err
	}
	if err := s.takeTwoFactorAttempt(ctx, id.UserID); err != nil {
		return nil, err
	}
	u, err := s.checkCurrent(ctx, id.UserID, password)
	if err != nil {
		return nil, err
	}
	var status *v1.TwoFactorStatus
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		row, err := q.GetUserTwoFactorForUpdate(ctx, id.UserID)
		if db.IsNotFound(err) || err == nil && row.ConfirmedAt == nil {
			return ErrTwoFactorNotEnabled
		}
		if err != nil {
			return err
		}
		cur, err := q.LockPasswordHash(ctx, id.UserID)
		if err != nil {
			return err
		}
		if cur == nil || u.PasswordHash == nil || *cur != *u.PasswordHash {
			return errWrongPassword
		}
		required, err := q.TwoFactorRequiredBy(ctx, id.UserID)
		if err != nil {
			return err
		}
		if len(required) > 0 {
			return errTwoFactorRequiredByWS
		}
		if _, err := s.checkSecondFactor(ctx, q, id.UserID, code, true); err != nil {
			return err
		}
		if _, err := q.DeleteUserTwoFactor(ctx, id.UserID); err != nil {
			return err
		}
		if err := q.DeleteRecoveryCodes(ctx, id.UserID); err != nil {
			return err
		}
		sid := id.SessionID
		if err := securityEvent(ctx, q, id.UserID, securityDisabled, &sid, c); err != nil {
			return err
		}
		if err := s.securityNotice(ctx, q, u, securityDisabled); err != nil {
			return err
		}
		status, err = twoFactorStatus(ctx, q, id.UserID)
		return err
	})
	if errors.Is(err, errTwoFactorCode) {
		sid := id.SessionID
		s.recordFailure(ctx, id.UserID, &sid, c)
	}
	if err != nil {
		return nil, err
	}
	s.wakeMail()
	return status, nil
}

// LoginTwoFactor is the second sign-in step: the challenge of the first and a TOTP or recovery
// code. The session is created only here, marked as having presented the second factor.
func (s *Service) LoginTwoFactor(ctx context.Context, req *v1.LoginTwoFactorRequest, c Client) (*v1.LoginResponse, error) {
	ch, err := s.readChallenge(ctx, req.GetChallenge())
	if err != nil {
		return nil, err
	}
	if err := s.takeTwoFactorAttempt(ctx, ch.User); err != nil {
		return nil, err
	}
	var (
		tokens   *v1.AuthTokens
		user     sqlc.User
		recovery bool
	)
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		cur, err := q.LockPasswordHash(ctx, ch.User)
		if db.IsNotFound(err) {
			return errTwoFactorChallenge
		}
		if err != nil {
			return err
		}
		if cur == nil || subtle.ConstantTimeCompare([]byte(passwordFingerprint(*cur)), []byte(ch.Password)) != 1 {
			return errTwoFactorChallenge // the password changed since the first step
		}
		if user, err = q.GetUser(ctx, ch.User); err != nil {
			return err
		}
		if user.DisabledAt != nil || user.IsGuest || user.IsBot {
			return errTwoFactorChallenge
		}
		if recovery, err = s.checkSecondFactor(ctx, q, ch.User, req.GetCode(), true); err != nil {
			if errors.Is(err, ErrTwoFactorNotEnabled) {
				return errTwoFactorChallenge // disabled since the first step: sign in again
			}
			return err
		}
		// Only the request that ends the challenge signs in (two codes racing on one challenge).
		ok, err := s.consumeChallenge(ctx, req.GetChallenge())
		if err != nil {
			return err
		}
		if !ok {
			return errTwoFactorChallenge
		}
		if tokens, err = s.newSessionMarked(ctx, q, user.ID, c, true); err != nil {
			return err
		}
		if recovery {
			sid, err := uuid.Parse(tokens.GetSessionId())
			if err != nil {
				return err
			}
			if err := securityEvent(ctx, q, user.ID, securityRecoveryUsed, &sid, c); err != nil {
				return err
			}
			return s.securityNotice(ctx, q, user, securityRecoveryUsed)
		}
		return nil
	})
	if errors.Is(err, errTwoFactorCode) {
		s.failChallenge(ctx, req.GetChallenge())
		s.recordFailure(ctx, ch.User, nil, c)
	}
	if err != nil {
		return nil, err
	}
	if recovery {
		s.wakeMail()
	}
	return s.loginResponse(ctx, user, tokens)
}

// ResetTwoFactor is the operator's reset (ADR-0178 §11; the caller checked ProductAdmin with a
// fresh sign-in): removes the factor and the recovery codes, revokes every session of the
// account, journals operator_reset and mails the person.
func (s *Service) ResetTwoFactor(ctx context.Context, operator Identity, target uuid.UUID, c Client) error {
	var revoked []uuid.UUID
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		// Sign-ins of the target in flight hold its row shared until their session is committed
		// (LockPasswordHash): wait for them, so the revocation below sees every session.
		if _, err := q.LockIdentityUserExclusive(ctx, target); db.IsNotFound(err) {
			return httpx.NotFound("user")
		} else if err != nil {
			return err
		}
		u, err := q.GetUser(ctx, target)
		if db.IsNotFound(err) {
			return httpx.NotFound("user")
		}
		if err != nil {
			return err
		}
		n, err := q.DeleteUserTwoFactor(ctx, target)
		if err != nil {
			return err
		}
		if n == 0 {
			return httpx.NotFound("two-factor")
		}
		if err := q.DeleteRecoveryCodes(ctx, target); err != nil {
			return err
		}
		if revoked, err = q.RevokeAllUserSessions(ctx, sqlc.RevokeAllUserSessionsParams{UserID: target, Reason: RevokeTwoFactorReset}); err != nil {
			return err
		}
		if err := securityEvent(ctx, q, target, securityOperatorReset, nil, c); err != nil {
			return err
		}
		return s.securityNotice(ctx, q, u, securityOperatorReset)
	})
	if err != nil {
		return err
	}
	slog.InfoContext(ctx, "admin: two-factor reset", "user", target, "operator", operator.UserID)
	s.afterRevokeMany(ctx, revoked, RevokeTwoFactorReset)
	s.wakeMail()
	return nil
}

// RequireRecentAuth is the password confirmation within 5 minutes of a person's local session
// (403 RECENT_AUTH_REQUIRED; bots and requests on behalf are refused).
func (s *Service) RequireRecentAuth(ctx context.Context, id Identity) error {
	return s.CheckGlobal(ctx, id, identitypolicy.AccountSecurity)
}

// SessionHasSecondFactor reports whether the person's own session presented the second factor
// after the account's factor was confirmed (the workspace switch must not lock its caller out).
func SessionHasSecondFactor(ctx context.Context, q *sqlc.Queries, id Identity) (bool, error) {
	if id.Machine() {
		return false, nil
	}
	tf, err := q.GetUserTwoFactor(ctx, id.UserID)
	if db.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	sess, err := q.GetSession(ctx, id.SessionID)
	if db.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if sess.UserID != id.UserID || tf.ConfirmedAt == nil {
		return false, nil
	}
	p := SessionPrincipal(sess)
	return identitypolicy.TwoFactorSatisfied(identitypolicy.State{RequireTwoFactor: true, TwoFactorConfirmedAt: *tf.ConfirmedAt}, p) && p.Authority == identitypolicy.LocalAccount, nil
}

// Package identitypolicy evaluates session authority before existing resource permissions.
// A successful decision never substitutes for computePermissions or a resource scope lookup.
package identitypolicy

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/perm"
)

// Authority records how a session authenticated and which trust domain it owns.
type Authority string

// Session authority kinds.
const (
	LocalAccount Authority = "local_account"
	WorkspaceSSO Authority = "workspace_sso"
	Recovery     Authority = "recovery"
)

// Mode is the persisted workspace SSO requirement.
type Mode string

// Workspace SSO modes.
const (
	Off      Mode = "off"
	Optional Mode = "optional"
	Enforced Mode = "enforced"
)

// Operation is a closed access classification from release contract section 2.
type Operation string

// Closed operation classes; resource permissions remain a separate gate.
const (
	WorkspaceRead   Operation = "read"
	WorkspaceWrite  Operation = "mutate"
	Realtime        Operation = "realtime"
	RTC             Operation = "rtc"
	ManageDirectory Operation = "manage_directory"
	BootstrapLink   Operation = "bootstrap_link"
	ManageSSO       Operation = "manage_sso"
	ManageOAuth     Operation = "manage_oauth"
	OAuthAuthorize  Operation = "oauth_authorize"
	OAuthExchange   Operation = "oauth_exchange"
	OAuthRefresh    Operation = "oauth_refresh"
	OAuthUserInfo   Operation = "oauth_userinfo"
	RepairPolicy    Operation = "recover_policy"
	GlobalRead      Operation = "global_read"
	GlobalWrite     Operation = "global_write"
	LinkIdentity    Operation = "link_identity"
	ProductAdmin    Operation = "product_admin"
	// AccountSecurity: changing the account's own sign-in security (ADR-0178: starting a
	// two-factor setup, the workspace two-factor switch) — a local account with a password
	// confirmation within ManagementMaxAge.
	AccountSecurity Operation = "account_security"
	// BillingRead / BillingWrite: the owner's billing recovery scope (ADR-0080 §12): the
	// /api/workspaces/{id}/billing routes and the workspace's own metadata. Otherwise they are
	// WorkspaceRead / WorkspaceWrite; under a billing suspension they stay open to the owner
	// only, while every other operation of the workspace is closed.
	BillingRead  Operation = "billing_read"
	BillingWrite Operation = "billing_write"
)

// Feature names a separately granted workspace identity entitlement.
type Feature string

// Identity entitlement features.
const (
	SSO           Feature = "corporate_sso"
	DirectorySync Feature = "directory_sync"
	OAuthProvider Feature = "oauth_provider"
)

// Maximum identity lifetimes; operator configuration may only tighten them.
const (
	CorporateProofMaxAge  = time.Hour
	RecoveryMaxAge        = 10 * time.Minute
	ManagementMaxAge      = 5 * time.Minute
	AccessTokenTTL        = 5 * time.Minute
	AuthorizationCodeTTL  = time.Minute
	RefreshAbsoluteTTL    = 8 * time.Hour
	RefreshIdleTTL        = 30 * time.Minute
	ReadLeaseTTL          = 30 * time.Second
	DirectorySyncInterval = 5 * time.Minute
	DirectoryMaxStaleness = time.Hour
)

// Principal contains authoritative session fields, never unverified token claims.
type Principal struct {
	UserID, SessionID                                        uuid.UUID
	Authority                                                Authority
	WorkspaceID, ConnectionID                                uuid.UUID
	LocalAuthenticatedAt, RecoveryAuthenticatedAt, ExpiresAt time.Time
	// SecondFactorAt: when this session presented the second factor (ADR-0178); zero = never.
	SecondFactorAt time.Time
	Revoked        bool
	Guest, Bot     bool
	Version        int64
}

// Versions binds a decision or proof to durable invalidation epochs.
type Versions struct {
	Policy, Access, Connection, Identity, Entitlement, Session int64
}

// Grant is a positive feature grant resolved against the current plan or operator edition.
type Grant struct {
	WorkspaceID                    uuid.UUID
	Feature                        Feature
	Source                         string
	Enabled, PlanEligible, Revoked bool
	ValidUntil                     time.Time // zero only for a perpetual grant; never an access lease
	Version                        int64
}

// EntitlementConfig is trusted operator configuration, never request input.
type EntitlementConfig struct {
	Edition                string
	EnterpriseWorkspaceIDs map[uuid.UUID]bool
	// BillingEnforcement: BILLING_ENABLED && BILLING_ENFORCEMENT_ENABLED. Off, a billing
	// suspension (billing_accounts.status = 'suspended') is not applied (kill switch).
	BillingEnforcement bool
}

// Eligible checks the current Business plan or exact operator Enterprise allowlist.
func (c EntitlementConfig) Eligible(ws uuid.UUID, source string, business bool) bool {
	switch source {
	case "cloud_business":
		return c.Edition == "cloud" && business
	case "onprem_enterprise":
		return c.Edition == "enterprise" && c.EnterpriseWorkspaceIDs[ws]
	default:
		return false
	}
}

// PlanGrantsIdentity reports whether a workspace_plans row (plan, limits, valid_until) is a
// current plan with corporate identity (ADR-0054 §5, ADR-0113): the boolean corporate_identity
// key of the stored limits when present (a custom plan, or a superadmin override of Team /
// Business), else Business (enterprise) only; never once valid_until has passed. It is the
// "business" argument of EntitlementConfig.Eligible and mirrors business_eligible of the
// GetIdentityGateState(s) queries; plans.Limits.CorporateIdentity is the same flag.
func PlanGrantsIdentity(plan string, limits []byte, validUntil *time.Time, now time.Time) bool {
	if validUntil != nil && !now.Before(*validUntil) {
		return false
	}
	if len(limits) > 0 {
		var keys map[string]json.RawMessage
		if json.Unmarshal(limits, &keys) == nil {
			var granted *bool
			if raw, ok := keys["corporate_identity"]; ok && json.Unmarshal(raw, &granted) == nil && granted != nil {
				return *granted
			}
		}
	}
	return plan == "enterprise"
}

// Policy supplies a versioned SSO requirement and a bounded proof age.
type Policy struct {
	Mode    Mode
	Version int64
	MaxAge  time.Duration
}

// Assurance is the workspace proof issued by a verified corporate callback.
type Assurance struct {
	WorkspaceID, UserID, SessionID, ConnectionID, IdentityID uuid.UUID
	AuthenticatedAt, ValidUntil                              time.Time
	Versions                                                 Versions
	Revoked                                                  bool
}

// Connection describes the currently linked configuration and test state.
type Connection struct {
	ID              uuid.UUID
	Version         int64
	Enabled, Tested bool
}

// Identity describes the immutable external binding and its suspension epoch.
type Identity struct {
	ID, ConnectionID uuid.UUID
	Version          int64
	Active           bool
}

// Directory is the current eligibility and complete-sync deadline of a managed member.
type Directory struct {
	Required, Active, Enabled bool
	ValidUntil                time.Time
}

// State is a coherent database snapshot. Membership is checked independently of tombstones.
type State struct {
	Principal   Principal
	WorkspaceID uuid.UUID
	Member      bool
	BuiltinRole string
	// RolePermissions: the OR of the permissions of the member's roles in the workspace
	// (perm.Member.Raw); TwoFactorExempt reads it.
	RolePermissions                              perm.Bits
	Suspended, WorkspaceSuspended, RecoveryReady bool
	AccessVersion                                int64
	Policy                                       Policy
	Grants                                       map[Feature]Grant
	EntitlementVersion                           int64
	Assurance                                    *Assurance
	Connection                                   Connection
	Identity                                     Identity
	Directory                                    Directory
	ProductAdminGranted                          bool

	// BillingSuspended: the debt deadline passed (ADR-0080 §8) and enforcement is on. A full
	// close, unlike the moderation WorkspaceSuspended: no read exception, only the owner's
	// BillingRead / BillingWrite. Neither suspension lifts the other.
	BillingSuspended bool
	// BillingPayer: one of the member's roles carries BILLING_TOPUP or BILLING_MANAGE (ADR-0087):
	// like the owner they keep BillingRead / BillingWrite under a billing suspension (the billing
	// handlers still check the exact bit of each route).
	BillingPayer bool

	// RequireTwoFactor: the workspace requires two-factor authentication (ADR-0178 §8);
	// TwoFactorConfirmedAt: when the account's factor was confirmed (zero = no factor).
	RequireTwoFactor     bool
	TwoFactorConfirmedAt time.Time
}

// Reason is a closed internal denial classification; consumers map it to wire errors.
type Reason string

// Policy decision reasons.
const (
	Allowed             Reason = "allowed"
	InvalidSession      Reason = "invalid_session"
	ScopeDenied         Reason = "authority_scope_denied"
	MembershipRequired  Reason = "membership_required"
	MembershipSuspended Reason = "membership_suspended"
	PolicyInvalid       Reason = "identity_policy_invalid"
	EntitlementRequired Reason = "identity_entitlement_required"
	SSORequired         Reason = "sso_required"
	WorkspaceSuspended  Reason = "workspace_suspended"
	BillingSuspended    Reason = "workspace_billing_suspended"
	DirectoryStale      Reason = "directory_stale"
	RoleRequired        Reason = "builtin_role_required"
	RecentAuthRequired  Reason = "recent_auth_required"
	UnknownOperation    Reason = "unknown_operation"
	StateUnavailable    Reason = "identity_state_unavailable"
	// TwoFactorRequired: the workspace requires two-factor authentication and the session has
	// not presented it (ADR-0178 §8).
	TwoFactorRequired Reason = "two_factor_required"
)

// Decision authorizes only its checked scope until an absolute deadline.
type Decision struct {
	Allowed    bool
	Reason     Reason
	ValidUntil time.Time
	Versions   Versions
}

func deny(r Reason) Decision { return Decision{Reason: r} }
func minimum(a, b time.Time) time.Time {
	if a.IsZero() || b.Before(a) {
		return b
	}
	return a
}
func recent(now, at time.Time, maxAge time.Duration) bool {
	return !at.IsZero() && !at.After(now) && now.Before(at.Add(maxAge))
}

// CheckSession rejects missing/unknown authority. Refresh must preserve these fields.
func CheckSession(now time.Time, p Principal) Decision {
	if p.UserID == uuid.Nil || p.SessionID == uuid.Nil || p.Revoked || p.Version < 1 || !now.Before(p.ExpiresAt) {
		return deny(InvalidSession)
	}
	switch p.Authority {
	case LocalAccount:
		if p.WorkspaceID != uuid.Nil || p.ConnectionID != uuid.Nil {
			return deny(InvalidSession)
		}
	case WorkspaceSSO:
		if p.WorkspaceID == uuid.Nil || p.ConnectionID == uuid.Nil || !p.LocalAuthenticatedAt.IsZero() {
			return deny(InvalidSession)
		}
	case Recovery:
		if p.WorkspaceID == uuid.Nil || p.ConnectionID != uuid.Nil || !p.LocalAuthenticatedAt.IsZero() {
			return deny(InvalidSession)
		}
	default:
		return deny(InvalidSession)
	}
	return Decision{Allowed: true, Reason: Allowed, ValidUntil: p.ExpiresAt, Versions: Versions{Session: p.Version}}
}

// RequireEntitlement is independent of permissive legacy plans.Limits feature flags.
func RequireEntitlement(now time.Time, workspaceID uuid.UUID, g Grant, f Feature) Decision {
	if workspaceID == uuid.Nil || g.WorkspaceID != workspaceID || g.Feature != f || !g.Enabled || g.Revoked || g.Version < 1 || (!g.ValidUntil.IsZero() && !now.Before(g.ValidUntil)) || !g.PlanEligible {
		return deny(EntitlementRequired)
	}
	if g.Source != "cloud_business" && g.Source != "onprem_enterprise" {
		return deny(EntitlementRequired)
	}
	switch f {
	case SSO, DirectorySync, OAuthProvider:
	default:
		return deny(EntitlementRequired)
	}
	until := now.Add(RefreshAbsoluteTTL)
	if !g.ValidUntil.IsZero() {
		until = minimum(until, g.ValidUntil)
	}
	return Decision{Allowed: true, Reason: Allowed, ValidUntil: until, Versions: Versions{Entitlement: g.Version}}
}

// CheckGlobal requires independently authenticated account authority. ProductAdmin also
// needs an operator grant; upstream email claims are never considered here.
func CheckGlobal(now time.Time, p Principal, op Operation, productAdminGranted bool) Decision {
	d := CheckSession(now, p)
	if !d.Allowed {
		return d
	}
	if p.Authority != LocalAccount {
		return deny(ScopeDenied)
	}
	switch op {
	case GlobalRead, GlobalWrite:
	case LinkIdentity, ProductAdmin, AccountSecurity:
		if op == ProductAdmin && !productAdminGranted {
			return deny(RoleRequired)
		}
		if !recent(now, p.LocalAuthenticatedAt, ManagementMaxAge) {
			return deny(RecentAuthRequired)
		}
		d.ValidUntil = minimum(d.ValidUntil, p.LocalAuthenticatedAt.Add(ManagementMaxAge))
	default:
		return deny(UnknownOperation)
	}
	return d
}

// Evaluate rejects unknown values and never changes an enforced policy when a grant expires.
// Caller still checks existing permission bits after this gate.
func Evaluate(now time.Time, s State, op Operation) Decision {
	p := s.Principal
	d := CheckSession(now, p)
	if !d.Allowed {
		return d
	}
	if s.WorkspaceID == uuid.Nil {
		return deny(ScopeDenied)
	}
	if p.Authority != LocalAccount && p.WorkspaceID != s.WorkspaceID {
		return deny(ScopeDenied)
	}
	if p.Authority == Recovery && op != RepairPolicy {
		return deny(ScopeDenied)
	}
	// Preserve the legacy read-only suspension contract without skipping any
	// membership, directory, identity-version or resource permission checks. The owner's
	// billing scope is not content: a moderation suspension neither blocks paying nor is
	// lifted by it.
	localRead := p.Authority == LocalAccount && !p.Bot &&
		(s.Policy.Mode == Off || s.Policy.Mode == Optional) && (op == WorkspaceRead || op == BillingRead || op == BillingWrite)
	if s.WorkspaceSuspended && !localRead {
		return deny(WorkspaceSuspended)
	}
	if !s.Member {
		return deny(MembershipRequired)
	}
	if s.Suspended {
		return deny(MembershipSuspended)
	}
	if p.Bot {
		return deny(ScopeDenied)
	}
	// Billing suspension after membership, so it reveals nothing to non-members. The recovery
	// scope of the owner and of a BILLING_TOPUP / MANAGE holder (ADR-0087; not a guest) still
	// passes every identity check below (SSO proof, directory).
	if s.BillingSuspended && ((op != BillingRead && op != BillingWrite) || (s.BuiltinRole != "owner" && !s.BillingPayer) || p.Guest) {
		return deny(BillingSuspended)
	}
	if !TwoFactorSatisfied(s, p) {
		return deny(TwoFactorRequired)
	}
	if s.EntitlementVersion < 1 || s.AccessVersion < 1 || s.Policy.Version < 1 || (s.Policy.Mode != Off && s.Policy.Mode != Optional && s.Policy.Mode != Enforced) || s.Policy.MaxAge < ManagementMaxAge || s.Policy.MaxAge > CorporateProofMaxAge {
		return deny(PolicyInvalid)
	}
	d.Versions = Versions{Policy: s.Policy.Version, Access: s.AccessVersion, Connection: s.Connection.Version, Identity: s.Identity.Version, Entitlement: s.EntitlementVersion, Session: p.Version}
	if op == RepairPolicy {
		if s.BuiltinRole != "owner" {
			return deny(RoleRequired)
		}
		at := p.LocalAuthenticatedAt
		maxAge := ManagementMaxAge
		if p.Authority == Recovery {
			at = p.RecoveryAuthenticatedAt
			maxAge = RecoveryMaxAge
		}
		if p.Authority == WorkspaceSSO || !recent(now, at, maxAge) {
			return deny(RecentAuthRequired)
		}
		d.ValidUntil = minimum(d.ValidUntil, at.Add(maxAge))
		return d
	}
	feature := Feature("")
	switch op {
	case WorkspaceRead, WorkspaceWrite, Realtime, RTC, BillingRead, BillingWrite:
	case ManageDirectory:
		if s.BuiltinRole != "owner" {
			return deny(RoleRequired)
		}
		feature = DirectorySync
	case BootstrapLink:
		if p.Guest {
			return deny(ScopeDenied)
		}
		feature = SSO
	case ManageSSO:
		if s.BuiltinRole != "owner" {
			return deny(RoleRequired)
		}
		feature = SSO
	case ManageOAuth:
		if s.BuiltinRole != "owner" && s.BuiltinRole != "admin" {
			return deny(RoleRequired)
		}
		feature = OAuthProvider
	case OAuthAuthorize, OAuthExchange, OAuthRefresh, OAuthUserInfo:
		feature = OAuthProvider
	default:
		return deny(UnknownOperation)
	}
	if p.Guest && feature != "" {
		return deny(ScopeDenied)
	}
	// A registered account let in by a room link is a member with the guest role (users.is_guest
	// stays false): «Sign in with Calab» of the workspace is for its people, not its guests.
	if feature == OAuthProvider && s.BuiltinRole == "guest" {
		return deny(ScopeDenied)
	}
	// ManageOAuth needs no fresh password (ADR-0102): the bearer session already
	// authenticates the admin, consent stays explicit per user, secrets are shown once and
	// every mutation is audited. A local account passes without recency; a workspace_sso
	// session passes only through the SSO proof below; recovery was denied above.
	if op == ManageSSO || op == ManageDirectory || op == BootstrapLink {
		if p.Authority != LocalAccount || !recent(now, p.LocalAuthenticatedAt, ManagementMaxAge) {
			return deny(RecentAuthRequired)
		}
		d.ValidUntil = minimum(d.ValidUntil, p.LocalAuthenticatedAt.Add(ManagementMaxAge))
	}
	if feature != "" {
		e := RequireEntitlement(now, s.WorkspaceID, s.Grants[feature], feature)
		if !e.Allowed {
			return e
		}
		d.ValidUntil = minimum(d.ValidUntil, e.ValidUntil)
	}
	needProof := (s.Policy.Mode == Enforced && op != BootstrapLink) || p.Authority == WorkspaceSSO
	if needProof {
		e := RequireEntitlement(now, s.WorkspaceID, s.Grants[SSO], SSO)
		if !e.Allowed {
			return e
		}
		d.ValidUntil = minimum(d.ValidUntil, e.ValidUntil)
		proofAge := s.Policy.MaxAge
		if op == ManageSSO || op == ManageOAuth || op == ManageDirectory {
			proofAge = ManagementMaxAge
		}
		a := s.Assurance
		if s.Connection.ID == uuid.Nil || s.Identity.ID == uuid.Nil || s.Connection.Version < 1 || s.Identity.Version < 1 || s.BuiltinRole == "guest" || a == nil || a.Revoked || !s.Connection.Enabled || !s.Connection.Tested || !s.Identity.Active || s.Identity.ConnectionID != s.Connection.ID || a.IdentityID != s.Identity.ID || a.ConnectionID != s.Connection.ID || (p.Authority == WorkspaceSSO && p.ConnectionID != a.ConnectionID) || a.WorkspaceID != s.WorkspaceID || a.UserID != p.UserID || a.SessionID != p.SessionID || a.AuthenticatedAt.After(now) || !now.Before(a.ValidUntil) || !recent(now, a.AuthenticatedAt, proofAge) || a.ValidUntil.After(a.AuthenticatedAt.Add(CorporateProofMaxAge)) || a.Versions.Policy != s.Policy.Version || a.Versions.Access != s.AccessVersion || a.Versions.Connection != s.Connection.Version || a.Versions.Identity != s.Identity.Version || a.Versions.Entitlement != s.EntitlementVersion || a.Versions.Session != p.Version {
			return deny(SSORequired)
		}
		d.ValidUntil = minimum(d.ValidUntil, minimum(a.ValidUntil, a.AuthenticatedAt.Add(proofAge)))
	}
	if s.Directory.Required && op != BootstrapLink {
		e := RequireEntitlement(now, s.WorkspaceID, s.Grants[DirectorySync], DirectorySync)
		if !e.Allowed {
			return e
		}
		d.ValidUntil = minimum(d.ValidUntil, e.ValidUntil)
		dir := s.Directory
		if !dir.Active || !dir.Enabled || !now.Before(dir.ValidUntil) {
			return deny(DirectoryStale)
		}
		d.ValidUntil = minimum(d.ValidUntil, dir.ValidUntil)
	}
	return d
}

// TwoFactorSatisfied is the two-factor rule of a workspace session (ADR-0178 §8), the one place
// it is decided. Without Workspace.require_two_factor everyone passes. With it: a guest of the
// workspace whose roles stay within the guest set passes (TwoFactorExempt); a local-account session (an MCP session too: it inherits the
// mark of its consent) passes only when the account has a confirmed factor and this session
// presented the second factor after that confirmation; a workspace_sso session passes in its own
// workspace (the IdP owns the second factor; Evaluate has already confined it to that workspace);
// the owner's recovery session passes (the repair key). Bots never reach Evaluate as sessions
// (auth.CheckWorkspace); a bot on behalf of a person uses MachineTwoFactorSatisfied.
func TwoFactorSatisfied(s State, p Principal) bool {
	if !s.RequireTwoFactor || TwoFactorExempt(s.BuiltinRole, s.RolePermissions) {
		return true
	}
	switch p.Authority {
	case WorkspaceSSO, Recovery:
		return true
	case LocalAccount:
		confirmed := s.TwoFactorConfirmedAt
		return !confirmed.IsZero() && !p.SecondFactorAt.IsZero() && !p.SecondFactorAt.Before(confirmed)
	default:
		return false
	}
}

// TwoFactorExempt reports whether a person with this highest built-in role in a workspace
// (workspace_members.role, perm.Member.Role) and this OR of the permissions of their roles there
// (perm.Member.Raw) is outside its two-factor requirement: a guest of the workspace is (ADR-0178
// §8, owner's clarification 2026-12-02) — a room-link guest account or a registered account
// alike, it sees only the rooms it was let into — while its roles carry nothing beyond the guest
// set (perm.GuestMax). A role given to a guest may hold any bit, and a guest passes
// MANAGE_WORKSPACE checks with one (the switch of the requirement itself among them) and sees
// every public room with ADMINISTRATOR: such a person is covered like a member. Decided by the
// role and its bits, never by users.is_guest: a promoted guest account (the role is member or
// above) is covered. Only MANAGE_MEMBERS / MANAGE_ROLES change them (nobody their own built-in
// role, and a guest never assigns roles), and a change re-evaluates the person's sessions at once
// (auth.ReevaluateMemberTwoFactor); an edit of a role's own permissions is seen by REST at once
// and by open connections when their lease is next checked (ReadLeaseTTL). The SQL of
// TwoFactorRequiredBy and WorkspaceTwoFactorSummary repeats this rule.
func TwoFactorExempt(builtinRole string, rolePermissions perm.Bits) bool {
	return perm.Role(builtinRole) == perm.RoleGuest && rolePermissions&^perm.GuestMax == 0
}

// MachineTwoFactorSatisfied is the rule for a bot acting on behalf of a person (ADR-0106,
// ADR-0111): in a workspace that requires two-factor authentication the person must have a
// confirmed factor (the bot itself has no session to mark), unless the person is an exempt guest
// of the workspace (TwoFactorExempt; personRole and personPermissions are the person's
// workspace_members.role and the OR of their roles' permissions there).
func MachineTwoFactorSatisfied(required bool, personRole string, personPermissions perm.Bits, personHasFactor bool) bool {
	return !required || TwoFactorExempt(personRole, personPermissions) || personHasFactor
}

// EvaluateEnforcement checks the proofs and recovery kit needed before enabling enforced.
func EvaluateEnforcement(now time.Time, s State) Decision {
	if !s.RecoveryReady {
		return deny(RecentAuthRequired)
	}
	s.Policy.Mode = Enforced
	return Evaluate(now, s, ManageSSO)
}

// Loader must return a fresh coherent snapshot, including session revocation and all versions.
// Use a transaction-bound sqlc.Queries for code exchange, refresh, and sensitive mutations.
type Loader interface {
	LoadIdentityState(context.Context, uuid.UUID, uuid.UUID, uuid.UUID) (State, error)
}

// Service obtains fresh authoritative state before evaluating workspace access.
type Service struct {
	Loader Loader
	Now    func() time.Time
}

// ErrDenied signals a policy denial without disclosing any resource data.
var ErrDenied = errors.New("identity policy denied")

// CheckWorkspace checks the database principal and returns a typed scoped decision.
func (s *Service) CheckWorkspace(ctx context.Context, p Principal, ws uuid.UUID, op Operation) (Decision, error) {
	if s == nil || s.Loader == nil {
		return deny(StateUnavailable), ErrDenied
	}
	state, err := s.Loader.LoadIdentityState(ctx, p.SessionID, p.UserID, ws)
	if err != nil {
		return deny(StateUnavailable), err
	}
	if state.Principal.SessionID != p.SessionID || state.Principal.UserID != p.UserID || state.WorkspaceID != ws {
		return deny(StateUnavailable), ErrDenied
	}
	now := time.Now()
	if s.Now != nil {
		now = s.Now()
	}
	d := Evaluate(now, state, op)
	if !d.Allowed {
		return d, ErrDenied
	}
	return d, nil
}

// Lease caps cached read/fan-out decisions; mutations must use a fresh database check.
func (d Decision) Lease(now time.Time) time.Time {
	if !d.Allowed {
		return time.Time{}
	}
	return minimum(d.ValidUntil, now.Add(ReadLeaseTTL))
}

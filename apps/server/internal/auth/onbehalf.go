package auth

import (
	"context"
	"net/http"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/identitypolicy"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/google/uuid"
)

// A bot acts on behalf of its owner (ADR-0106): a REST request with a bot token and the header
// "Calab-On-Behalf: owner", when the owner turned bots.acts_as_owner on, runs as the owner
// (Identity.ViaBot = the bot). "Calab-On-Behalf: <user id>" runs as a member who consented
// themselves (ADR-0111, bot_delegations; Identity.ForMember). Any refusal is an error: never a
// silent fallback to the bot.
const (
	// OnBehalfHeader asks for the request to run on behalf of the bot's owner or of a member.
	OnBehalfHeader = "Calab-On-Behalf"
	// OnBehalfOwner is the value of OnBehalfHeader for the bot's owner; any other value is a
	// member's user id.
	OnBehalfOwner = "owner"
)

// Reasons (ApiError.reason) of the refusals of a request on behalf of the owner.
const (
	ReasonOnBehalfInvalid        = "ON_BEHALF_INVALID"
	ReasonOnBehalfNotBot         = "ON_BEHALF_NOT_BOT"
	ReasonOnBehalfDisabled       = "ON_BEHALF_DISABLED"
	ReasonOnBehalfOwnerInactive  = "ON_BEHALF_OWNER_INACTIVE"
	ReasonOnBehalfOwnerNotMember = "ON_BEHALF_OWNER_NOT_MEMBER"
	ReasonOnBehalfIdentity       = "ON_BEHALF_IDENTITY_POLICY"
	ReasonOnBehalfRoute          = "ON_BEHALF_ROUTE"
	ReasonOnBehalfOwnerOnly      = "ON_BEHALF_OWNER_ONLY"
	// ADR-0111: the member has no consent for this bot (here); a consent is the member's own.
	ReasonOnBehalfNoConsent = "ON_BEHALF_NO_CONSENT"
	ReasonOnBehalfSelfOnly  = "ON_BEHALF_SELF_ONLY"
)

// Errors of requests on behalf of the owner (ADR-0106).
var (
	ErrOnBehalfInvalid        = httpx.BadRequest(OnBehalfHeader+` must be "owner" or a member's user id`).WithDetails(ReasonOnBehalfInvalid, 0, 0)
	ErrOnBehalfNotBot         = httpx.Forbidden(OnBehalfHeader+" needs a bot token").WithDetails(ReasonOnBehalfNotBot, 0, 0)
	ErrOnBehalfDisabled       = httpx.Forbidden("the bot may not act on behalf of its owner").WithDetails(ReasonOnBehalfDisabled, 0, 0)
	ErrOnBehalfOwnerInactive  = httpx.Forbidden("the bot's owner cannot act").WithDetails(ReasonOnBehalfOwnerInactive, 0, 0)
	ErrOnBehalfOwnerNotMember = httpx.Forbidden("the bot's owner is not an active member of the workspace").WithDetails(ReasonOnBehalfOwnerNotMember, 0, 0)
	ErrOnBehalfIdentity       = httpx.Forbidden("the workspace identity policy needs the person's own sign-in").WithDetails(ReasonOnBehalfIdentity, 0, 0)
	// ErrOnBehalfTwoFactor (ADR-0178 §8): the workspace requires two-factor authentication and the
	// person the bot acts for has no confirmed factor.
	ErrOnBehalfTwoFactor = httpx.Coded(http.StatusForbidden, v1.ErrorCode_ERROR_CODE_TWO_FACTOR_SETUP_REQUIRED, "the person has no two-factor authentication the workspace requires").WithDetails(ReasonOnBehalfIdentity, 0, 0)
	ErrOnBehalfRoute     = httpx.Forbidden("not available on behalf of the owner").WithDetails(ReasonOnBehalfRoute, 0, 0)
	// ErrOnBehalfOwnerOnly: only the bot's owner turns acts_as_owner on or off.
	ErrOnBehalfOwnerOnly = httpx.Forbidden("only the bot's owner changes this").WithDetails(ReasonOnBehalfOwnerOnly, 0, 0)
	// ErrOnBehalfNoConsent (ADR-0111): the member has not allowed this bot to act for them (in
	// this workspace), or revoked it, or may not consent (a guest, a bot, a disabled account).
	ErrOnBehalfNoConsent = httpx.Forbidden("the member has not allowed this bot to act on their behalf").WithDetails(ReasonOnBehalfNoConsent, 0, 0)
	// ErrOnBehalfSelfOnly (ADR-0111): a consent is given and revoked only by the member.
	ErrOnBehalfSelfOnly = httpx.Forbidden("only the member gives or revokes their consent").WithDetails(ReasonOnBehalfSelfOnly, 0, 0)
)

// onBehalf turns the authenticated bot identity of r into its owner's when r asks for it
// (OnBehalfHeader). Without the header it returns id unchanged.
func (s *Service) onBehalf(r *http.Request, id Identity) (Identity, error) {
	vals := r.Header.Values(OnBehalfHeader)
	if len(vals) == 0 {
		return id, nil
	}
	if len(vals) != 1 {
		return Identity{}, ErrOnBehalfInvalid
	}
	var member uuid.UUID
	if vals[0] != OnBehalfOwner {
		var err error
		if member, err = uuid.Parse(vals[0]); err != nil || member == uuid.Nil || member.String() != vals[0] {
			return Identity{}, ErrOnBehalfInvalid
		}
	}
	if !id.IsBot {
		return Identity{}, ErrOnBehalfNotBot
	}
	if member != uuid.Nil {
		if member == id.UserID {
			return Identity{}, ErrOnBehalfInvalid
		}
		return s.delegateMember(r.Context(), s.db.Q, id, member)
	}
	return s.delegate(r.Context(), s.db.Q, id)
}

// delegateMember checks that bot may act on behalf of member now (ADR-0111): the bot's token is
// the current one, member is a live person with a counting consent for it in some workspace
// (each workspace the request touches is checked again, checkOnBehalfWorkspace).
func (s *Service) delegateMember(ctx context.Context, q *sqlc.Queries, bot Identity, member uuid.UUID) (Identity, error) {
	d, err := q.GetMemberDelegation(ctx, sqlc.GetMemberDelegationParams{UserID: member, BotID: bot.UserID})
	if db.IsNotFound(err) {
		return Identity{}, httpx.Unauthenticated("session revoked")
	}
	if err != nil {
		return Identity{}, httpx.Unavailable(err)
	}
	if d.Revoked || d.BotDisabled || d.TokenID == nil || *d.TokenID != bot.SessionID {
		return Identity{}, httpx.Unauthenticated("session revoked")
	}
	if !d.MemberActive || !d.Consented {
		return Identity{}, ErrOnBehalfNoConsent
	}
	return Identity{UserID: member, SessionID: bot.SessionID, ViaBot: bot.UserID, ForMember: true}, nil
}

// delegate checks that bot may act on behalf of its owner now and returns the owner's identity.
func (s *Service) delegate(ctx context.Context, q *sqlc.Queries, bot Identity) (Identity, error) {
	d, err := q.GetOnBehalfDelegation(ctx, bot.UserID)
	if db.IsNotFound(err) {
		return Identity{}, httpx.Unauthenticated("session revoked")
	}
	if err != nil {
		return Identity{}, httpx.Unavailable(err)
	}
	if err := checkDelegation(d.ActsAsOwner, d.Revoked, d.BotDisabled, d.OwnerActive, d.TokenID, bot); err != nil {
		return Identity{}, err
	}
	return Identity{UserID: d.OwnerUserID, SessionID: bot.SessionID, ViaBot: bot.UserID}, nil
}

// checkDelegation: the bot's current token is the one of the request (a replaced or revoked
// token is 401, like any bot request), the owner turned the switch on, the owner is a live
// person. Shared by the gate (delegate) and the commit admission (WithMutation).
func checkDelegation(actsAsOwner, revoked, botDisabled, ownerActive bool, tokenID *uuid.UUID, bot Identity) error {
	if revoked || botDisabled || tokenID == nil || *tokenID != bot.SessionID {
		return httpx.Unauthenticated("session revoked")
	}
	if !actsAsOwner {
		return ErrOnBehalfDisabled
	}
	if !ownerActive {
		return ErrOnBehalfOwnerInactive
	}
	return nil
}

// checkOnBehalfWorkspace is CheckWorkspace of a request on behalf of the owner: the bot is a
// member of ws (else 404, as for any non-member: no existence oracle), ws is neither suspended
// nor closed for debt, the owner is a member there and neither banned nor suspended by the
// directory, and the workspace does not require a person's own sign-in (enforced SSO, or a
// directory-managed owner whose directory is not current).
func (s *Service) checkOnBehalfWorkspace(ctx context.Context, q *sqlc.Queries, id Identity, ws uuid.UUID) error {
	st, err := q.GetOnBehalfWorkspaceState(ctx, sqlc.GetOnBehalfWorkspaceStateParams{WorkspaceID: ws, OwnerID: id.UserID, BotID: id.ViaBot})
	if db.IsNotFound(err) {
		return httpx.NotFound("workspace")
	}
	if err != nil {
		return httpx.Unavailable(err)
	}
	if !st.BotMember {
		return httpx.NotFound("workspace")
	}
	if st.WorkspaceSuspended {
		return httpx.Coded(http.StatusForbidden, v1.ErrorCode_ERROR_CODE_WORKSPACE_SUSPENDED, "workspace suspended")
	}
	if err := s.CheckBillingOpen(ctx, q, ws); err != nil {
		return err
	}
	if !st.OwnerMember || st.OwnerSuspended {
		return ErrOnBehalfOwnerNotMember
	}
	if st.PolicyMode == "enforced" || (st.DirectoryRequired && (!st.DirectoryActive || !st.DirectoryFresh)) {
		return ErrOnBehalfIdentity
	}
	if !identitypolicy.MachineTwoFactorSatisfied(st.RequireTwoFactor, st.OwnerRole, perm.Bits(uint64(st.OwnerRolePermissions)), st.OwnerTwoFactor) { //nolint:gosec // bit mask round-trip
		return ErrOnBehalfTwoFactor
	}
	if id.ForMember { // ADR-0111: the member's own consent for this bot in this very workspace
		ok, err := q.BotDelegationCounts(ctx, sqlc.BotDelegationCountsParams{WorkspaceID: ws, BotID: id.ViaBot, UserID: id.UserID})
		if err != nil {
			return httpx.Unavailable(err)
		}
		if !ok {
			return ErrOnBehalfNoConsent
		}
	}
	return nil
}

// ViaBot returns the bot of a request on behalf of its owner (ADR-0106), nil otherwise: what
// via_bot_id of the owner's message or journal entry records.
func ViaBot(ctx context.Context) *uuid.UUID {
	if id, ok := FromContext(ctx); ok && id.OnBehalf() {
		v := id.ViaBot
		return &v
	}
	return nil
}

package identitypolicy

import (
	"testing"
	"time"

	"github.com/calaba/calaba/server/internal/perm"
)

// The two-factor rule of a workspace (ADR-0178 §8) inside Evaluate.
func TestTwoFactorRequirement(t *testing.T) {
	confirmed := testNow.Add(-time.Hour)
	required := func(change func(*State)) State {
		s := validState()
		s.Policy.Mode = Off
		s.Assurance = nil
		s.RequireTwoFactor = true
		s.TwoFactorConfirmedAt = confirmed
		s.Principal.SecondFactorAt = testNow.Add(-time.Minute)
		if change != nil {
			change(&s)
		}
		return s
	}
	cases := []struct {
		name  string
		state State
		op    Operation
		allow bool
	}{
		{"local session with the mark", required(nil), WorkspaceRead, true},
		{"local session with the mark: writes and RTC", required(nil), RTC, true},
		{"not required: no factor, no mark", required(func(s *State) {
			s.RequireTwoFactor, s.TwoFactorConfirmedAt, s.Principal.SecondFactorAt = false, time.Time{}, time.Time{}
		}), WorkspaceWrite, true},
		{"local session without the mark", required(func(s *State) { s.Principal.SecondFactorAt = time.Time{} }), WorkspaceRead, false},
		{"account without a factor", required(func(s *State) { s.TwoFactorConfirmedAt = time.Time{} }), WorkspaceRead, false},
		{"mark older than the confirmation", required(func(s *State) { s.Principal.SecondFactorAt = confirmed.Add(-time.Second) }), WorkspaceRead, false},
		{"mark at the confirmation", required(func(s *State) { s.Principal.SecondFactorAt = confirmed }), WorkspaceRead, true},
		{"management ops too", required(func(s *State) { s.Principal.SecondFactorAt = time.Time{} }), ManageOAuth, false},
		{"recovery-policy repair by a local owner without the mark", required(func(s *State) { s.Principal.SecondFactorAt = time.Time{} }), RepairPolicy, false},
		// A guest of the workspace passes by its role (owner's clarification 2026-12-02): a
		// room-link guest account and a registered account with the guest role alike.
		{"room-link guest account", required(func(s *State) {
			s.Principal.Guest, s.BuiltinRole = true, "guest"
			s.TwoFactorConfirmedAt, s.Principal.SecondFactorAt = time.Time{}, time.Time{}
		}), WorkspaceRead, true},
		{"registered account with the guest role", required(func(s *State) {
			s.BuiltinRole = "guest"
			s.TwoFactorConfirmedAt, s.Principal.SecondFactorAt = time.Time{}, time.Time{}
		}), WorkspaceRead, true},
		{"registered account with the guest role: RTC", required(func(s *State) {
			s.BuiltinRole = "guest"
			s.TwoFactorConfirmedAt, s.Principal.SecondFactorAt = time.Time{}, time.Time{}
		}), RTC, true},
		// A promoted guest account (users.is_guest stays true, the workspace role is member): the
		// role decides, not the account flag.
		{"promoted guest account", required(func(s *State) {
			s.Principal.Guest, s.BuiltinRole = true, "member"
			s.TwoFactorConfirmedAt, s.Principal.SecondFactorAt = time.Time{}, time.Time{}
		}), WorkspaceRead, false},
		// A guest with a role beyond the guest set is covered like a member; within it — exempt.
		{"guest with MANAGE_WORKSPACE", required(func(s *State) {
			s.BuiltinRole, s.RolePermissions = "guest", perm.GuestMax|perm.ManageWorkspace
			s.TwoFactorConfirmedAt, s.Principal.SecondFactorAt = time.Time{}, time.Time{}
		}), WorkspaceRead, false},
		{"room-link guest account with ADMINISTRATOR", required(func(s *State) {
			s.Principal.Guest, s.BuiltinRole, s.RolePermissions = true, "guest", perm.Administrator
			s.TwoFactorConfirmedAt, s.Principal.SecondFactorAt = time.Time{}, time.Time{}
		}), RTC, false},
		{"guest with the whole guest set", required(func(s *State) {
			s.BuiltinRole, s.RolePermissions = "guest", perm.GuestMax
			s.TwoFactorConfirmedAt, s.Principal.SecondFactorAt = time.Time{}, time.Time{}
		}), WorkspaceRead, true},
		{"admin without the mark", required(func(s *State) {
			s.BuiltinRole = "admin"
			s.Principal.SecondFactorAt = time.Time{}
		}), WorkspaceRead, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			d := Evaluate(testNow, c.state, c.op)
			if d.Allowed != c.allow {
				t.Fatalf("allowed=%v reason=%s", d.Allowed, d.Reason)
			}
			if !c.allow && d.Reason != TwoFactorRequired {
				t.Fatalf("reason %s", d.Reason)
			}
		})
	}

	// workspace_sso in its own workspace passes without a local factor (the IdP owns it).
	s := validState()
	s.RequireTwoFactor = true
	s.Principal.Authority = WorkspaceSSO
	s.Principal.LocalAuthenticatedAt = time.Time{}
	s.Principal.WorkspaceID = s.WorkspaceID
	s.Principal.ConnectionID = s.Connection.ID
	if d := Evaluate(testNow, s, WorkspaceRead); !d.Allowed {
		t.Fatalf("workspace_sso: %s", d.Reason)
	}
	// The owner's recovery session passes (the repair key).
	r := validState()
	r.RequireTwoFactor = true
	r.Principal.Authority = Recovery
	r.Principal.LocalAuthenticatedAt = time.Time{}
	r.Principal.WorkspaceID = r.WorkspaceID
	r.Principal.RecoveryAuthenticatedAt = testNow.Add(-time.Minute)
	if d := Evaluate(testNow, r, RepairPolicy); !d.Allowed {
		t.Fatalf("recovery: %s", d.Reason)
	}
	// A bot session never passes Evaluate (machines are checked by auth.CheckWorkspace); a bot on
	// behalf of a person needs that person's factor.
	b := required(nil)
	b.Principal.Bot = true
	if d := Evaluate(testNow, b, WorkspaceRead); d.Allowed {
		t.Fatal("bot through Evaluate")
	}
	if !MachineTwoFactorSatisfied(false, "member", 0, false) || !MachineTwoFactorSatisfied(true, "member", 0, true) || MachineTwoFactorSatisfied(true, "member", 0, false) {
		t.Fatal("MachineTwoFactorSatisfied")
	}
	// A guest of the workspace is exempt on behalf too; a non-member ("") or any other role is not.
	if !MachineTwoFactorSatisfied(true, "guest", perm.GuestMax, false) || MachineTwoFactorSatisfied(true, "", 0, false) || MachineTwoFactorSatisfied(true, "owner", 0, false) {
		t.Fatal("MachineTwoFactorSatisfied: guest exemption")
	}
	// Not with a role beyond the guest set (review of CBF-226: a guest with MANAGE_WORKSPACE could
	// turn the requirement off): every such bit ends the exemption, the guest set itself does not.
	if MachineTwoFactorSatisfied(true, "guest", perm.GuestMax|perm.ManageWorkspace, false) || !MachineTwoFactorSatisfied(true, "guest", perm.ManageWorkspace, true) {
		t.Fatal("MachineTwoFactorSatisfied: a guest with a role beyond the guest set")
	}
	for bit := perm.Bits(1); bit != 0; bit <<= 1 {
		if got, want := TwoFactorExempt("guest", bit), bit&perm.GuestMax != 0; got != want {
			t.Fatalf("TwoFactorExempt(guest, %#x) = %v", uint64(bit), got)
		}
		if TwoFactorExempt("member", bit) || TwoFactorExempt("", bit) {
			t.Fatalf("TwoFactorExempt(not a guest, %#x)", uint64(bit))
		}
	}
	// The SQL of TwoFactorRequiredBy and WorkspaceTwoFactorSummary spells the guest set as a number.
	if perm.GuestMax != 16503 {
		t.Fatalf("perm.GuestMax = %d: update ~16503 in db/queries/two_factor.sql", uint64(perm.GuestMax))
	}
}

package workspaces

import (
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// Every former-member reason of the contract has its stored value (ADR-0097, ADR-0197): a reason
// missing here would reach the client as UNSPECIFIED («ушёл»).
func TestReasonPBCoversContract(t *testing.T) {
	seen := map[v1.FormerMemberReason]bool{}
	for _, r := range reasonPB {
		seen[r] = true
	}
	for n := range v1.FormerMemberReason_name {
		r := v1.FormerMemberReason(n)
		if r != v1.FormerMemberReason_FORMER_MEMBER_REASON_UNSPECIFIED && !seen[r] {
			t.Errorf("no stored reason for %v", r)
		}
	}
	if reasonPB[ReasonDeactivated] != v1.FormerMemberReason_FORMER_MEMBER_REASON_DEACTIVATED {
		t.Fatal("deactivated")
	}
}

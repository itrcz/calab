//go:build integration

package app_test

import (
	"context"
	"testing"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// TestSnapshotPlanOfItsApp (CI shard app-4): a READY reads crr_available through its own app's
// plans service, never the process default (the most recently built app's crr policy). Before,
// the test app's READY cached the free plan in a second app's plans service; the superadmin's
// plan change invalidated only the test app's cache, and the second app refused telephony with a
// stale «free» (409 PLAN_LIMIT).
func TestSnapshotPlanOfItsApp(t *testing.T) {
	// Built last, with CRR_ENABLED=on (testCfg): its crr policy is the process default now.
	second, server, _, _ := inboundApp(t)
	o, _, ws, _ := setupTeam(t)
	wid := ws.GetId()
	g := dialGW(t)
	for _, s := range g.identify(o.token).GetWorkspaces() { // the test app's READY of a free workspace
		if s.GetWorkspace().GetId() == wid && s.GetCrrAvailable() {
			t.Fatal("crr_available on the free plan")
		}
	}
	setPlan(t, wid, &v1.AdminSetPlanRequest{Plan: v1.Plan_PLAN_ENTERPRISE})
	if l, err := second.Plans.Effective(context.Background(), uuid.MustParse(wid)); err != nil || l.TelephonyDisabled {
		t.Fatalf("the second app's plan after the change: %+v %v", l, err)
	}
	pw := "s3cret" //nolint:gosec // G101: a test fixture
	pushHTTP(t, server, o, 200, "PUT", "/api/workspaces/"+wid+"/sip", &v1.PutSipSettingsRequest{Enabled: true, Provider: "Zadarma", Host: "203.0.113.10:5060",
		Transport: v1.SipTransport_SIP_TRANSPORT_TCP, Username: "u100", Password: &pw, CallerId: "8 (495) 123-45-67"}, nil)
}

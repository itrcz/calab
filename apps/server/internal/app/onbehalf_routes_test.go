package app

import (
	"regexp"
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/auth"
)

// TestOnBehalfRouteTable (ADR-0106 §3): the on-behalf tag only adjusts the bot table — an open
// route was botDeny, a closed one botAllow — and no route of the person's account, bot
// management, billing, superadmin, workspace deletion or voice is ever open on behalf of the
// owner. The integration test of the same name checks the server enforces it.
func TestOnBehalfRouteTable(t *testing.T) {
	var open []string
	for p, a := range onBehalfRoutes {
		switch a {
		case onBehalfOpen:
			if botRoutes[p] != botDeny {
				t.Errorf("%q is opened on behalf but is not botDeny (%v)", p, botRoutes[p])
			}
			open = append(open, p)
		case onBehalfClosed:
			if botRoutes[p] != botAllow {
				t.Errorf("%q is closed on behalf but is not botAllow: drop the line", p)
			}
		default:
			t.Errorf("%q: unknown on-behalf access %d", p, a)
		}
	}
	slices.Sort(open)
	if want := []string{"GET /api/conversations/{id}", "GET /api/rooms/{id}/conversations", "POST /api/conversations/search", "POST /api/tasks/{id}/approval"}; !slices.Equal(open, want) {
		t.Errorf("opened on behalf: %v, want %v (a new one needs ADR-0106 §3 updated)", open, want)
	}

	never := regexp.MustCompile(`^PATCH /api/me$|^POST /api/me/avatar$|/api/me/(password|email|sessions|push|oauth|caldav|status|external-events|blocked-bots)` +
		`|/api/auth/|/oidc/|/oauth/|/identity|/bots|/billing|^[A-Z]+ /api/admin/|^DELETE /api/workspaces/\{id\}$|/take-over` +
		`|/join$|/voice|/camera/|/stream/|/sounds/play|/calls|/recording/|/mailbox/|^POST /api/workspaces$|/invites/lookup` +
		`|^POST /api/workspaces/\{id\}/members$|/sip|/apps|/webhook|/notes`)
	for p := range botRoutes {
		if never.MatchString(p) && onBehalfAllowed(p) {
			t.Errorf("%q must not be open on behalf of the owner", p)
		}
	}
	// Spot checks of the decision itself.
	for p, want := range map[string]bool{
		"POST /api/tasks/{id}/approval":                  true,
		"POST /api/rooms/{id}/messages":                  true,
		"PATCH /api/tasks/{id}":                          true,
		"GET /api/me":                                    true,
		"PATCH /api/me":                                  false,
		"PATCH /api/workspaces/{id}/bots/{botId}":        false,
		"POST /api/workspaces/{id}/bots/{botId}/token":   false,
		"DELETE /api/workspaces/{id}":                    false,
		"GET /api/me/sessions":                           false,
		"POST /api/rooms/{id}/join":                      false,
		"PUT /api/events/{id}/rsvp":                      false,
		"POST /api/messages/{id}/interactions":           false,
		"GET /api/workspaces/{id}/billing":               false,
		"unlisted":                                       false,
		"POST /api/workspaces/{id}/bots/{botId}/avatar":  false,
		"DELETE /api/workspaces/{id}/bots/{botId}/token": false,
	} {
		if got := onBehalfAllowed(p); got != want {
			t.Errorf("onBehalfAllowed(%q) = %v, want %v", p, got, want)
		}
	}
}

// TestHiddenRemarkRoutes (ADR-0200 §7, §8): hiding a remark, bringing it back, the owner's view of
// the hidden text and the file of a migrated recording are people's alone — closed to a bot as
// itself, on behalf of its owner and on behalf of a member, and resolved
// to the conversation's workspace by the identity gate.
func TestHiddenRemarkRoutes(t *testing.T) {
	for _, p := range []string{
		"POST /api/conversations/{id}/remarks/{rid}/hide",
		"DELETE /api/conversations/{id}/remarks/{rid}/hide",
		"GET /api/conversations/{id}/remarks/{rid}/hidden",
		"GET /api/conversations/{id}/audio",
	} {
		if a, ok := botRoutes[p]; !ok || a != botDeny {
			t.Errorf("%q: bot access %v (listed %v), want botDeny", p, a, ok)
		}
		if onBehalfAllowed(p) {
			t.Errorf("%q is open on behalf of a person", p)
		}
		if scope, ok := identityRoutes[p]; !ok || scope != scopeConversation {
			t.Errorf("%q: identity scope %v (listed %v), want scopeConversation", p, scope, ok)
		}
		if _, ok := planInactiveRoutes[p]; ok {
			t.Errorf("%q is restricted by an inactive plan: hiding must stay possible, like deletion", p)
		}
	}
}

// TestMemberClosedRoutes (ADR-0111 §3): the member-only closures narrow routes that are open on
// behalf of the owner (else the line is dead), and the workspace's access control stays closed
// on behalf of a member who consented.
func TestMemberClosedRoutes(t *testing.T) {
	owner, member := auth.Identity{ViaBot: uuid.New()}, auth.Identity{ViaBot: uuid.New(), ForMember: true}
	for p := range memberClosed {
		if !onBehalfAllowed(p) {
			t.Errorf("%q is in memberClosed but not open on behalf at all: drop the line", p)
		}
		if onBehalfAllowedFor(member, p) || !onBehalfAllowedFor(owner, p) {
			t.Errorf("%q: member closure not applied", p)
		}
	}
	for p, want := range map[string]bool{
		"PUT /api/workspaces/{id}/members/{userId}/roles": false,
		"POST /api/workspaces/{id}/bans":                  false,
		"POST /api/workspaces/{id}/invites":               false,
		"PUT /api/rooms/{id}/permissions":                 false,
		"POST /api/boards/{id}/tasks":                     true,
		"POST /api/rooms/{id}/messages":                   true,
		"POST /api/workspaces/{id}/files":                 true,
	} {
		if got := onBehalfAllowedFor(member, p); got != want {
			t.Errorf("onBehalfAllowedFor(member, %q) = %v, want %v", p, got, want)
		}
	}
}

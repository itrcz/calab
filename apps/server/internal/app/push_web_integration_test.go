//go:build integration

package app_test

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net/http/httptest"
	"sync"
	"testing"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/app"
	"github.com/calaba/calaba/server/internal/events"
	"github.com/calaba/calaba/server/internal/push"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

// ADR-0173: Web Push is a provider of the same registry and fan-out as FCM.

type webPushRecorder struct {
	mu        sync.Mutex
	endpoints []push.Endpoint
	payloads  []push.Payload
	result    push.Result
}

func (r *webPushRecorder) Send(_ context.Context, e push.Endpoint, p push.Payload) push.Result {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.endpoints = append(r.endpoints, e)
	r.payloads = append(r.payloads, p)
	return r.result
}
func (r *webPushRecorder) sent() ([]push.Endpoint, []push.Payload) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]push.Endpoint(nil), r.endpoints...), append([]push.Payload(nil), r.payloads...)
}
func (r *webPushRecorder) set(result push.Result) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.result = result
}

const webTestApp = "web-0123456789abcdef"

func webPushHarness(t *testing.T) (*push.Service, *httptest.Server, *webPushRecorder) {
	t.Helper()
	rec := &webPushRecorder{result: push.Result{Accepted: true}}
	a := app.New(app.Deps{Config: testCfg, DB: testDB, Redis: testRedis, Events: events.Redis{C: testRedis}, Blob: testStore, LiveKit: lkRec,
		Push: map[v1.PushProvider]push.Provider{v1.PushProvider_PUSH_PROVIDER_WEB: {AppID: webTestApp, Environment: "production", PublicKey: "test-vapid-public", Sender: rec}}})
	server := httptest.NewServer(a.Handler)
	t.Cleanup(server.Close)
	return a.Push, server, rec
}

func webSubscription(t *testing.T, endpoint string) *v1.RegisterPushDeviceRequest {
	t.Helper()
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	_, _ = rand.Read(auth)
	return &v1.RegisterPushDeviceRequest{Provider: v1.PushProvider_PUSH_PROVIDER_WEB, Environment: "production", AppId: webTestApp, InstallationId: uuid.NewString(),
		Token: endpoint, WebP256Dh: base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()), WebAuth: base64.RawURLEncoding.EncodeToString(auth),
		NotificationsEnabled: true, CallsEnabled: true, MentionsEnabled: proto.Bool(true), AllEnabled: true}
}

func registerWeb(t *testing.T, server *httptest.Server, u *user, request *v1.RegisterPushDeviceRequest, status int) *v1.RegisterPushDeviceResponse {
	t.Helper()
	result := &v1.RegisterPushDeviceResponse{}
	var out proto.Message
	if status == 200 {
		out = result
	}
	pushHTTP(t, server, u, status, "POST", "/api/me/push-devices", request, out)
	if status == 200 {
		t.Cleanup(func() {
			_, _ = testDB.Pool.Exec(context.Background(), "DELETE FROM push_devices WHERE id=$1", result.Id)
		})
	}
	return result
}

func TestWebPushRegistryValidationOwnershipLimitAndLogout(t *testing.T) {
	_, server, _ := webPushHarness(t)
	u := owner(t)
	other := secondDevice(t, u)
	_, stranger, _, _ := setupTeam(t)

	var caps v1.PushCapabilitiesResponse
	pushHTTP(t, server, u, 200, "GET", "/api/me/push-capabilities", nil, &caps)
	if len(caps.Providers) != 1 || caps.Providers[0].Provider != v1.PushProvider_PUSH_PROVIDER_WEB || caps.Providers[0].PublicKey != "test-vapid-public" || caps.Providers[0].AppId != webTestApp {
		t.Fatalf("web capability %v", caps.Providers)
	}

	endpoint := "https://fcm.googleapis.com/fcm/send/" + uuid.NewString()
	request := webSubscription(t, endpoint)
	first := registerWeb(t, server, u, request, 200)
	again := registerWeb(t, server, u, request, 200)
	if again.Id != first.Id || again.Version != first.Version {
		t.Fatal("idempotent web registration rotated")
	}
	var label *string
	var p256dh, auth []byte
	if err := testDB.Pool.QueryRow(context.Background(), "SELECT user_agent, web_p256dh, web_auth FROM push_devices WHERE id=$1", first.Id).Scan(&label, &p256dh, &auth); err != nil {
		t.Fatal(err)
	}
	if label == nil || *label == "" || len(p256dh) != 65 || len(auth) != 16 {
		t.Fatalf("subscription keys/label not stored: %v %d %d", label, len(p256dh), len(auth))
	}

	// The same endpoint is one subscription: another live session cannot take it over,
	// another user cannot unregister it.
	taken := webSubscription(t, endpoint)
	registerWeb(t, server, other, taken, 409)
	pushHTTP(t, server, stranger, 404, "DELETE", "/api/me/push-devices/"+first.Id, &v1.UnregisterPushDeviceRequest{Version: first.Version}, nil)
	pushHTTP(t, server, other, 404, "DELETE", "/api/me/push-devices/"+first.Id, &v1.UnregisterPushDeviceRequest{Version: first.Version}, nil)

	// Only https endpoints of known push services; keys must be a curve point and 16 bytes.
	for _, bad := range []string{"http://fcm.googleapis.com/fcm/send/x1234567", "https://169.254.169.254/latest/meta", "https://fcm.googleapis.com:444/fcm/send/abc", "https://calab.example/push/abcdef"} {
		registerWeb(t, server, u, webSubscription(t, bad), 422)
	}
	badKeys := webSubscription(t, "https://fcm.googleapis.com/fcm/send/"+uuid.NewString())
	badKeys.WebAuth = base64.RawURLEncoding.EncodeToString([]byte("short"))
	registerWeb(t, server, u, badKeys, 422)
	badKeys = webSubscription(t, "https://fcm.googleapis.com/fcm/send/"+uuid.NewString())
	badKeys.WebP256Dh = base64.RawURLEncoding.EncodeToString(make([]byte, 65))
	registerWeb(t, server, u, badKeys, 422)
	foreign := webSubscription(t, "https://fcm.googleapis.com/fcm/send/"+uuid.NewString())
	foreign.AppId = "web-rotatedkey00000"
	registerWeb(t, server, u, foreign, 503)

	// Logout (session revocation) removes the session's subscriptions.
	owner(t)
	mine := registerWeb(t, server, other, webSubscription(t, "https://web.push.apple.com/"+uuid.NewString()), 200)
	other.must(204, "POST", "/api/auth/logout", &v1.LogoutRequest{RefreshToken: other.refresh}, nil)
	var count int
	if err := testDB.Pool.QueryRow(context.Background(), "SELECT count(*) FROM push_devices WHERE id=$1", mine.Id).Scan(&count); err != nil || count != 0 {
		t.Fatalf("logout kept web subscription: %d %v", count, err)
	}
	// At most ten browser subscriptions per user (owner() resets the registration rate limit).
	owner(t)
	for i := 1; i < 10; i++ {
		registerWeb(t, server, u, webSubscription(t, fmt.Sprintf("https://updates.push.services.mozilla.com/wpush/v2/%d-%s", i, uuid.NewString())), 200)
	}
	registerWeb(t, server, u, webSubscription(t, "https://web.push.apple.com/"+uuid.NewString()), 429)

	pushHTTP(t, server, u, 204, "DELETE", "/api/me/push-devices/"+first.Id, &v1.UnregisterPushDeviceRequest{Version: first.Version}, nil)
}

func TestWebPushFanoutPrivacyAndGoneCleanup(t *testing.T) {
	s, server, rec := webPushHarness(t)
	o, bob, _, room := setupTeam(t)
	pushAll(t, bob, room.Id)
	request := webSubscription(t, "https://fcm.googleapis.com/fcm/send/"+uuid.NewString())
	endpoint := registerWeb(t, server, bob, request, 200)

	msg := dmPost(t, o, room.Id, "web push hello")
	observePush(t, s, msg)
	settlePush(t, s, msg)
	endpoints, sent := rec.sent()
	if len(sent) != 1 || sent[0].Binding != endpoint.Id || sent[0].Kind != "message" || sent[0].RoomID != room.Id || sent[0].Body != "web push hello" {
		t.Fatalf("web fan-out: %+v", sent)
	}
	if endpoints[0].Provider != v1.PushProvider_PUSH_PROVIDER_WEB || endpoints[0].Token != request.Token || len(endpoints[0].WebP256dh) != 65 || len(endpoints[0].WebAuth) != 16 {
		t.Fatalf("web endpoint keys not passed: %+v", endpoints[0])
	}
	var success bool
	if err := testDB.Pool.QueryRow(context.Background(), "SELECT last_success_at IS NOT NULL FROM push_devices WHERE id=$1", endpoint.Id).Scan(&success); err != nil || !success {
		t.Fatalf("last_success_at not recorded: %v", err)
	}

	// The same privacy option as APNs/FCM (ADR-0072).
	if _, err := testDB.Pool.Exec(context.Background(), "UPDATE users SET hide_message_text_in_notifications=true WHERE id=$1", bob.id); err != nil {
		t.Fatal(err)
	}
	hidden := dmPost(t, o, room.Id, "secret text")
	observePush(t, s, hidden)
	settlePush(t, s, hidden)
	if _, sent = rec.sent(); len(sent) != 2 || sent[1].Body == "secret text" || sent[1].Body == "" {
		t.Fatalf("hidden preview leaked: %+v", sent)
	}

	// The same mute/DND policy: a muted room is not pushed.
	if _, err := testDB.Pool.Exec(context.Background(), "UPDATE room_notification_settings SET muted_until=now()+interval '1 hour' WHERE user_id=$1 AND room_id=$2", bob.id, room.Id); err != nil {
		t.Fatal(err)
	}
	muted := dmPost(t, o, room.Id, "muted")
	observePush(t, s, muted)
	settlePush(t, s, muted)
	if _, sent = rec.sent(); len(sent) != 2 {
		t.Fatal("muted room pushed to the browser")
	}
	if _, err := testDB.Pool.Exec(context.Background(), "UPDATE room_notification_settings SET muted_until=NULL WHERE user_id=$1 AND room_id=$2", bob.id, room.Id); err != nil {
		t.Fatal(err)
	}

	// 404/410 from the push service deletes the subscription.
	rec.set(push.Result{Invalid: true})
	gone := dmPost(t, o, room.Id, "after unsubscribe")
	observePush(t, s, gone)
	settlePush(t, s, gone)
	var count int
	if err := testDB.Pool.QueryRow(context.Background(), "SELECT count(*) FROM push_devices WHERE id=$1", endpoint.Id).Scan(&count); err != nil || count != 0 {
		t.Fatalf("gone subscription kept: %d %v", count, err)
	}
}

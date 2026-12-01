package push

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

func b64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := decodeB64URL(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// RFC 8291 Appendix A.
func TestWebPushRFC8291Vector(t *testing.T) {
	local, err := ecdh.P256().NewPrivateKey(b64(t, "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
	if err != nil {
		t.Fatal(err)
	}
	got, err := encryptWebRecord(local, b64(t, "DGv6ra1nlYgDCS1FRnbzlw"),
		b64(t, "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
		b64(t, "BTBZMqHH6r4Tts7J_aSIgg"), []byte("When I grow up, I want to be a watermelon"), 0)
	if err != nil {
		t.Fatal(err)
	}
	want := "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
	if base64.RawURLEncoding.EncodeToString(got) != want {
		t.Fatalf("RFC 8291 vector mismatch:\n%s", base64.RawURLEncoding.EncodeToString(got))
	}
}

// decryptWebPush is the browser side of RFC 8291, for round trips.
func decryptWebPush(t *testing.T, ua *ecdh.PrivateKey, auth, body []byte) []byte {
	t.Helper()
	salt, rs, idlen := body[:16], binary.BigEndian.Uint32(body[16:20]), int(body[20])
	asPublic := body[21 : 21+idlen]
	if rs != webRecordSize || idlen != 65 {
		t.Fatalf("header rs=%d idlen=%d", rs, idlen)
	}
	remote, err := ecdh.P256().NewPublicKey(asPublic)
	if err != nil {
		t.Fatal(err)
	}
	shared, _ := ua.ECDH(remote)
	prkKey, _ := hkdf.Extract(sha256.New, shared, auth)
	ikm, _ := hkdf.Expand(sha256.New, prkKey, "WebPush: info\x00"+string(ua.PublicKey().Bytes())+string(asPublic), 32)
	prk, _ := hkdf.Extract(sha256.New, ikm, salt)
	cek, _ := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	nonce, _ := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	block, _ := aes.NewCipher(cek)
	gcm, _ := cipher.NewGCM(block)
	plain, err := gcm.Open(nil, nonce, body[21+idlen:], nil)
	if err != nil {
		t.Fatal(err)
	}
	end := bytes.LastIndexByte(plain, 2)
	if end < 0 || len(bytes.Trim(plain[end+1:], "\x00")) != 0 {
		t.Fatal("record delimiter/padding invalid")
	}
	if len(plain)%128 != 0 {
		t.Fatalf("plaintext length %d not padded", len(plain))
	}
	return plain[:end]
}

func TestWebEndpointAllowsKnownPushServicesOnly(t *testing.T) {
	for raw, want := range map[string]bool{
		"https://fcm.googleapis.com/fcm/send/abc:def":                      true,
		"https://updates.push.services.mozilla.com/wpush/v2/gAAAA":         true,
		"https://web.push.apple.com/QGx_abc":                               true,
		"https://wns2-par02p.notify.windows.com/w/?token=BQYAAAB":          true,
		"http://fcm.googleapis.com/fcm/send/abc":                           false,
		"https://fcm.googleapis.com:8443/fcm/send/abc":                     false,
		"https://user@fcm.googleapis.com/fcm/send/abc":                     false,
		"https://evilfcm.googleapis.com.attacker.test/x":                   false,
		"https://notfcm.googleapis.com.evil/x":                             false,
		"https://169.254.169.254/latest/meta-data":                         false,
		"https://localhost/push":                                           false,
		"https://fcm.googleapis.com:/fcm/send/abc":                         false,
		"https://fcm.googleapis.com./fcm/send/abc":                         false,
		"https://fcm.googleapis.com.evil.test/fcm/send/abc":                false,
		"https://evil.test/https://fcm.googleapis.com/":                    false,
		"https://evil.test%2f.fcm.googleapis.com/x":                        false,
		"https://[::1]/push":                                               false,
		"https://FCM.googleapis.com/fcm/send/abc":                          false,
		"https://fcm.googleapis.com/fcm/send/abc#frag":                     false,
		"https://fcm.googleapis.com/fcm/send/" + strings.Repeat("a", 2100): false,
	} {
		if webEndpoint(raw) != want {
			t.Errorf("webEndpoint(%.60q) = %v", raw, !want)
		}
	}
}

func vapidPair(t *testing.T) (string, string, *ecdh.PrivateKey) {
	t.Helper()
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()), base64.RawURLEncoding.EncodeToString(key.Bytes()), key
}

func TestNewWebProviderValidatesVAPID(t *testing.T) {
	public, private, _ := vapidPair(t)
	other, _, _ := vapidPair(t)
	provider, err := NewWebProvider(public, private, "mailto:ops@example.com")
	if err != nil || provider.PublicKey != public || !strings.HasPrefix(provider.AppID, "web-") || len(provider.AppID) != 20 || provider.Environment != "production" {
		t.Fatalf("valid VAPID rejected: %v %+v", err, provider)
	}
	if _, err := NewWebProvider(public+"==", private, "https://calab.example"); err != nil {
		t.Fatalf("padded key or https subject rejected: %v", err)
	}
	for name, args := range map[string][3]string{
		"mismatch":     {other, private, "mailto:ops@example.com"},
		"short public": {public[:40], private, "mailto:ops@example.com"},
		"bad private":  {public, "AAAA", "mailto:ops@example.com"},
		"subject":      {public, private, "ops@example.com"},
		"http subject": {public, private, "http://calab.example"},
	} {
		if _, err := NewWebProvider(args[0], args[1], args[2]); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestWebKeysRejectInvalidPoints(t *testing.T) {
	ua, _ := ecdh.P256().GenerateKey(rand.Reader)
	point := base64.RawURLEncoding.EncodeToString(ua.PublicKey().Bytes())
	auth := base64.RawURLEncoding.EncodeToString(make([]byte, 16))
	if _, _, ok := webKeys(point, auth); !ok {
		t.Fatal("valid keys rejected")
	}
	bad := ua.PublicKey().Bytes()
	bad[64] ^= 1
	if _, _, ok := webKeys(base64.RawURLEncoding.EncodeToString(bad), auth); ok {
		t.Fatal("point off the curve accepted")
	}
	if _, _, ok := webKeys(point, base64.RawURLEncoding.EncodeToString(make([]byte, 8))); ok {
		t.Fatal("short auth accepted")
	}
}

func TestWebSenderEncryptsSignsAndClassifies(t *testing.T) {
	public, private, _ := vapidPair(t)
	provider, err := NewWebProvider(public, private, "mailto:ops@example.com")
	if err != nil {
		t.Fatal(err)
	}
	ua, _ := ecdh.P256().GenerateKey(rand.Reader)
	auth := make([]byte, 16)
	_, _ = rand.Read(auth)
	status := http.StatusCreated
	var got struct {
		header http.Header
		body   []byte
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.header = r.Header.Clone()
		got.body, _ = io.ReadAll(r.Body)
		w.WriteHeader(status)
	}))
	defer server.Close()
	sender := provider.Sender.(*webSender)
	sender.client = server.Client()
	sender.allow = func(string) bool { return true }
	endpoint := Endpoint{Provider: v1.PushProvider_PUSH_PROVIDER_WEB, Token: server.URL + "/push/abc", AppID: provider.AppID, Environment: "production", WebP256dh: ua.PublicKey().Bytes(), WebAuth: auth}
	room := uuid.NewString()
	payload := Payload{Version: 1, Binding: uuid.NewString(), EventID: uuid.NewString(), Kind: "message", ReferenceID: uuid.NewString(), RoomID: room, ExpiresAt: time.Now().Add(7 * 24 * time.Hour).UnixMilli(), DeliveryExpiresAt: time.Now().Add(5 * time.Minute).UnixMilli(), Title: "Илья", Subtitle: "general", Body: "Привет"}
	if r := sender.Send(context.Background(), endpoint, payload); !r.Accepted || r.Invalid || r.Retry {
		t.Fatalf("201 not accepted: %+v", r)
	}
	if got.header.Get("Content-Encoding") != "aes128gcm" || got.header.Get("Urgency") != "high" || got.header.Get("Topic") != "" {
		t.Fatalf("headers: %v", got.header)
	}
	if ttl := got.header.Get("TTL"); ttl != "299" && ttl != "300" {
		t.Fatalf("TTL follows the delivery expiry, got %s", ttl)
	}
	authorization := got.header.Get("Authorization")
	token, key, ok := strings.Cut(strings.TrimPrefix(authorization, "vapid t="), ", k=")
	if !ok || key != public {
		t.Fatalf("authorization %q", authorization)
	}
	verify, _ := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), b64(t, public))
	claims := jwt.MapClaims{}
	if _, err := jwt.ParseWithClaims(token, claims, func(*jwt.Token) (any, error) { return verify, nil }, jwt.WithValidMethods([]string{"ES256"})); err != nil {
		t.Fatalf("VAPID JWT: %v", err)
	}
	if claims["aud"] != server.URL || claims["sub"] != "mailto:ops@example.com" {
		t.Fatalf("claims %v", claims)
	}
	var message map[string]any
	if err := json.Unmarshal(decryptWebPush(t, ua, auth, got.body), &message); err != nil {
		t.Fatal(err)
	}
	if message["tag"] != room || message["title"] != "Илья" || message["body"] != "Привет" || message["kind"] != "message" || message["binding"] != payload.Binding {
		t.Fatalf("message %v", message)
	}
	for _, private := range []string{payload.ReferenceID} {
		if strings.Contains(string(decryptWebPush(t, ua, auth, got.body)), private) {
			t.Fatal("message id leaked into payload")
		}
	}

	call := Payload{Version: 1, Binding: uuid.NewString(), EventID: uuid.NewString(), Kind: callCancelKind, ReferenceID: uuid.NewString(), ExpiresAt: time.Now().Add(time.Minute).UnixMilli()}
	sender.Send(context.Background(), endpoint, call)
	if got.header.Get("Topic") == "" || len(got.header.Get("Topic")) > 32 {
		t.Fatalf("call topic %q", got.header.Get("Topic"))
	}
	if err := json.Unmarshal(decryptWebPush(t, ua, auth, got.body), &message); err != nil || message["tag"] != "call:"+call.ReferenceID {
		t.Fatalf("cancel tag %v", message)
	}

	for code, want := range map[int]Result{http.StatusGone: {Invalid: true}, http.StatusNotFound: {Invalid: true}, http.StatusBadRequest: {}, http.StatusForbidden: {}} {
		status = code
		if r := sender.Send(context.Background(), endpoint, payload); r.Invalid != want.Invalid || r.Retry || r.Accepted {
			t.Errorf("%d classified %+v", code, r)
		}
	}
	status = http.StatusServiceUnavailable
	if r := sender.Send(context.Background(), endpoint, payload); !r.Retry {
		t.Error("503 not retried")
	}
	before := got.body
	if r := sender.Send(context.Background(), Endpoint{Provider: v1.PushProvider_PUSH_PROVIDER_FCM, Token: endpoint.Token, AppID: provider.AppID}, payload); r != (Result{}) {
		t.Error("foreign provider endpoint sent")
	}
	if r := sender.Send(context.Background(), endpoint, Payload{Version: 1, Binding: payload.Binding, EventID: payload.EventID, ReferenceID: payload.ReferenceID, Kind: "badge", ExpiresAt: payload.ExpiresAt}); r != (Result{}) {
		t.Error("badge sent to web")
	}
	if !bytes.Equal(before, got.body) {
		t.Error("rejected sends reached the push service")
	}
	sender.allow = webEndpoint
	if r := sender.Send(context.Background(), endpoint, payload); r != (Result{}) {
		t.Error("non-push-service endpoint contacted")
	}
}

func TestWebBodyDropsAvatarBeforeLimit(t *testing.T) {
	p := Payload{Version: 1, Kind: "message", Binding: uuid.NewString(), EventID: uuid.NewString(), ReferenceID: uuid.NewString(), Title: "a", Body: "b", AvatarJPEG: strings.Repeat("A", 5000)}
	body, err := webBody(p)
	if err != nil || len(body) > webBodyLimit || strings.Contains(string(body), "avatarJpeg") {
		t.Fatalf("avatar not dropped: %d %v", len(body), err)
	}
	p.AvatarJPEG = strings.Repeat("A", 2000)
	if body, _ := webBody(p); !strings.Contains(string(body), "avatarJpeg") {
		t.Fatal("small avatar dropped")
	}
	enc, err := encryptWebPush(body, mustKey(t).PublicKey().Bytes(), make([]byte, 16))
	if err != nil || len(enc) > 4096 {
		t.Fatalf("encrypted body %d %v", len(enc), err)
	}
}

func mustKey(t *testing.T) *ecdh.PrivateKey {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// DND rings silently on every transport: the browser gets the flag sw.js maps to `silent`.
func TestWebBodyCarriesSilent(t *testing.T) {
	quiet, err := webBody(Payload{Version: 1, Kind: "call", ReferenceID: "c", Silent: true})
	if err != nil || !strings.Contains(string(quiet), `"silent":true`) {
		t.Fatalf("silent flag lost: %s %v", quiet, err)
	}
	loud, err := webBody(Payload{Version: 1, Kind: "call", ReferenceID: "c"})
	if err != nil || strings.Contains(string(loud), "silent") {
		t.Fatalf("silent flag invented: %s %v", loud, err)
	}
}

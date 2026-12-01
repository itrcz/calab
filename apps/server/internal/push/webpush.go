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
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/golang-jwt/jwt/v5"
)

// Web Push (ADR-0173): RFC 8030 delivery, RFC 8291 aes128gcm content encryption and RFC 8292
// VAPID, on the standard library. The endpoint is user supplied, so only known push services
// are ever contacted (webEndpoint).

// webRecordSize is the single aes128gcm record size; push services accept 4096 bytes of body.
const webRecordSize = 4096

// webBodyLimit bounds the JSON before padding: header 86 + JSON + delimiter + padding + tag 16
// stays within the 4096 bytes every push service must accept.
const webBodyLimit = 3800

// webPushHosts are the push services browsers subscribe to. Exact host or a subdomain of it.
var webPushHosts = []string{"fcm.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com"}

// webEndpoint accepts only an https URL on a known push service: the server POSTs to it.
func webEndpoint(raw string) bool {
	if len(raw) < 16 || len(raw) > 2048 || strings.IndexFunc(raw, func(r rune) bool { return r <= 32 || r >= 127 }) >= 0 {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" || u.Fragment != "" || u.Opaque != "" {
		return false
	}
	host := u.Hostname()
	// u.Host == host also rejects an empty port ("host:") and bracketed literals.
	if u.Host != host || host != strings.ToLower(host) {
		return false
	}
	for _, known := range webPushHosts {
		if host == known || strings.HasSuffix(host, "."+known) {
			return true
		}
	}
	return false
}

func decodeB64URL(raw string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(strings.TrimRight(raw, "="))
}

// webKeys validates subscription keys: an uncompressed P-256 point and a 16-byte secret.
func webKeys(p256dh, auth string) ([]byte, []byte, bool) {
	point, err := decodeB64URL(p256dh)
	if err != nil || len(point) != 65 {
		return nil, nil, false
	}
	if _, err := ecdh.P256().NewPublicKey(point); err != nil {
		return nil, nil, false
	}
	secret, err := decodeB64URL(auth)
	if err != nil || len(secret) != 16 {
		return nil, nil, false
	}
	return point, secret, true
}

// webAppID binds subscriptions to one VAPID key: a rotated key leaves old ones inert.
func webAppID(public []byte) string {
	sum := sha256.Sum256(public)
	return "web-" + hex.EncodeToString(sum[:8])
}

// NewWebProvider validates the VAPID env (ADR-0173) without contacting anything.
func NewWebProvider(publicKey, privateKey, subject string) (Provider, error) {
	public, err := decodeB64URL(publicKey)
	if err != nil || len(public) != 65 || public[0] != 4 {
		return Provider{}, errors.New("VAPID_PUBLIC_KEY must be a base64url uncompressed P-256 point")
	}
	private, err := decodeB64URL(privateKey)
	if err != nil || len(private) != 32 {
		return Provider{}, errors.New("VAPID_PRIVATE_KEY must be a base64url 32-byte P-256 key")
	}
	exchange, err := ecdh.P256().NewPrivateKey(private)
	if err != nil || !bytes.Equal(exchange.PublicKey().Bytes(), public) {
		return Provider{}, errors.New("VAPID_PUBLIC_KEY does not match VAPID_PRIVATE_KEY")
	}
	key, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), private)
	if err != nil {
		return Provider{}, errors.New("VAPID_PRIVATE_KEY invalid")
	}
	contact, err := url.Parse(subject)
	if err != nil || len(subject) > 255 || (contact.Scheme != "mailto" && contact.Scheme != "https") || (contact.Scheme == "mailto" && !strings.Contains(contact.Opaque, "@")) || (contact.Scheme == "https" && contact.Host == "") {
		return Provider{}, errors.New("VAPID_SUBJECT must be a mailto: or https: URL")
	}
	encoded := base64.RawURLEncoding.EncodeToString(public)
	app := webAppID(public)
	sender := &webSender{key: key, public: encoded, subject: subject, app: app, client: providerHTTP(), allow: webEndpoint, tokens: map[string]vapidToken{}}
	return Provider{AppID: app, Environment: "production", PublicKey: encoded, Sender: sender}, nil
}

type vapidToken struct {
	value string
	until time.Time
}

type webSender struct {
	key                  *ecdsa.PrivateKey
	public, subject, app string
	client               *http.Client
	allow                func(string) bool // webEndpoint; tests point it at a local server
	mu                   sync.Mutex
	tokens               map[string]vapidToken
}

// vapid signs one JWT per push-service origin and reuses it for an hour of its 12.
func (s *webSender) vapid(audience string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if t, ok := s.tokens[audience]; ok && t.until.After(time.Now()) {
		return t.value, nil
	}
	now := time.Now()
	signed, err := jwt.NewWithClaims(jwt.SigningMethodES256, jwt.MapClaims{"aud": audience, "exp": now.Add(12 * time.Hour).Unix(), "sub": s.subject}).SignedString(s.key)
	if err != nil {
		return "", err
	}
	if len(s.tokens) >= 64 {
		clear(s.tokens)
	}
	s.tokens[audience] = vapidToken{value: signed, until: now.Add(time.Hour)}
	return signed, nil
}

// webMessage is what sw.js reads (vite.web.config.ts). Encrypted for the browser only.
type webMessage struct {
	Version    int    `json:"v"`
	Kind       string `json:"kind"`
	Binding    string `json:"binding"`
	EventID    string `json:"eventId"`
	ExpiresAt  int64  `json:"expiresAt"`
	Tag        string `json:"tag"`
	Title      string `json:"title,omitempty"`
	Subtitle   string `json:"subtitle,omitempty"`
	Body       string `json:"body,omitempty"`
	CallerName string `json:"callerName,omitempty"`
	MissedCall bool   `json:"missedCall,omitempty"`
	Silent     bool   `json:"silent,omitempty"` // DND: the notification is shown without a sound
	Avatar     string `json:"avatarJpeg,omitempty"`
}

func webBody(p Payload) ([]byte, error) {
	return fitPicture(p, webBodyLimit, func(p Payload) ([]byte, error) {
		m := webMessage{Version: p.Version, Kind: p.Kind, Binding: p.Binding, EventID: p.EventID, ExpiresAt: p.ExpiresAt, CallerName: p.CallerName, MissedCall: p.MissedCall, Silent: p.Silent, Avatar: p.AvatarJPEG}
		switch p.Kind {
		case "message":
			m.Tag = p.RoomID // the tag an open tab uses (services/notify.ts): one notification per chat
			m.Title, m.Subtitle, m.Body = previewLine(p.Title, 80), previewLine(p.Subtitle, 80), previewLine(p.Body, 240)
		case "call", callCancelKind:
			m.Tag = "call:" + p.ReferenceID // services/call.ts
		}
		return json.Marshal(m)
	})
}

func (s *webSender) Send(ctx context.Context, e Endpoint, p Payload) Result {
	if e.Provider != v1.PushProvider_PUSH_PROVIDER_WEB || e.AppID != s.app || !routingValid(p) || p.Kind == "badge" || !s.allow(e.Token) {
		return Result{}
	}
	if p.Kind != "message" && p.Kind != "call" && p.Kind != callCancelKind {
		return Result{}
	}
	remaining := min(max(time.Until(time.UnixMilli(deliveryExpiry(p))), 0), 10*time.Minute)
	if remaining < time.Second {
		return Result{}
	}
	plain, err := webBody(p)
	if err != nil {
		return Result{}
	}
	body, err := encryptWebPush(plain, e.WebP256dh, e.WebAuth)
	if err != nil {
		return Result{}
	}
	target, _ := url.Parse(e.Token)
	token, err := s.vapid(target.Scheme + "://" + target.Host)
	if err != nil {
		return Result{}
	}
	request, err := http.NewRequestWithContext(ctx, "POST", e.Token, bytes.NewReader(body))
	if err != nil {
		return Result{}
	}
	request.Header.Set("Authorization", "vapid t="+token+", k="+s.public)
	request.Header.Set("Content-Encoding", "aes128gcm")
	request.Header.Set("Content-Type", "application/octet-stream")
	request.Header.Set("TTL", strconv.FormatInt(int64(remaining/time.Second), 10))
	request.Header.Set("Urgency", "high")
	if p.Kind != "message" {
		// A cancel replaces a ring the push service still holds (RFC 8030 §5.4).
		sum := sha256.Sum256([]byte("call:" + p.ReferenceID))
		request.Header.Set("Topic", base64.RawURLEncoding.EncodeToString(sum[:24]))
	}
	response, err := s.client.Do(request)
	if err != nil {
		return retryResult(p, 0, "")
	}
	defer func() { _ = response.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 65536))
	switch {
	case response.StatusCode >= 200 && response.StatusCode < 300:
		return Result{Accepted: true}
	case response.StatusCode == http.StatusNotFound || response.StatusCode == http.StatusGone:
		return Result{Invalid: true} // the subscription expired or the user revoked it
	case response.StatusCode == 429 || response.StatusCode >= 500:
		return retryResult(p, response.StatusCode, response.Header.Get("Retry-After"))
	}
	return Result{}
}

// encryptWebPush is RFC 8291 with a fresh sender key and salt; the plaintext is padded to a
// multiple of 128 bytes so the push service does not learn the text length.
func encryptWebPush(data, uaPublic, authSecret []byte) ([]byte, error) {
	local, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	pad := (128 - (len(data)+1)%128) % 128
	pad = min(pad, webRecordSize-16-1-len(data))
	return encryptWebRecord(local, salt, uaPublic, authSecret, data, max(pad, 0))
}

func encryptWebRecord(local *ecdh.PrivateKey, salt, uaPublic, authSecret, data []byte, pad int) ([]byte, error) {
	if len(data)+1+pad+16 > webRecordSize || len(salt) != 16 || len(authSecret) != 16 {
		return nil, errors.New("web push record invalid")
	}
	remote, err := ecdh.P256().NewPublicKey(uaPublic)
	if err != nil {
		return nil, err
	}
	shared, err := local.ECDH(remote)
	if err != nil {
		return nil, err
	}
	asPublic := local.PublicKey().Bytes()
	prkKey, err := hkdf.Extract(sha256.New, shared, authSecret)
	if err != nil {
		return nil, err
	}
	ikm, err := hkdf.Expand(sha256.New, prkKey, "WebPush: info\x00"+string(uaPublic)+string(asPublic), 32)
	if err != nil {
		return nil, err
	}
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		return nil, err
	}
	cek, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	record := make([]byte, 0, len(data)+1+pad)
	record = append(record, data...)
	record = append(record, 2) // last-record delimiter, then zero padding
	record = append(record, make([]byte, pad)...)
	header := make([]byte, 0, 16+4+1+len(asPublic))
	header = append(header, salt...)
	header = binary.BigEndian.AppendUint32(header, webRecordSize)
	header = append(header, 65) // idlen: uncompressed P-256 point
	header = append(header, asPublic...)
	return gcm.Seal(header, nonce, record, nil), nil
}

// Package twofactor holds the primitives of two-factor authentication (ADR-0178): TOTP
// (RFC 6238 over HOTP, RFC 4226: SHA-1, 6 digits, 30 s steps, ±1 step), recovery codes (80 bits,
// Crockford base32, stored as an HMAC under a server key) and the sealing of the TOTP secret at
// rest (the identity keyring when configured, else the server sealbox; the first byte of the
// envelope says which). It never logs and never returns a secret or a code in an error.
package twofactor

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // RFC 6238 TOTP as authenticator apps implement it: HMAC-SHA-1
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/binary"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/identitycrypto"
	"github.com/calaba/calaba/server/internal/sealbox"
)

// Fixed TOTP parameters (Google Authenticator, Yandex Key, 1Password).
const (
	Digits     = 6
	Period     = 30 * time.Second
	Window     = 1  // steps accepted on each side of the current one
	SecretSize = 20 // 160 bits
	// RecoveryCodes is how many recovery codes one generation has.
	RecoveryCodes = 10
	recoveryBytes = 10 // 80 bits = 16 Crockford base32 characters
	// Issuer is the otpauth issuer and label prefix.
	Issuer = "Calab"
)

// ErrSealed hides every failure of opening a sealed secret.
var ErrSealed = errors.New("two-factor secret cannot be opened")

var b32 = base32.StdEncoding.WithPadding(base32.NoPadding)

// NewSecret returns a random 160-bit secret.
func NewSecret() ([]byte, error) {
	s := make([]byte, SecretSize)
	if _, err := rand.Read(s); err != nil {
		return nil, err
	}
	return s, nil
}

// EncodeSecret is the base32 form an authenticator app accepts for manual entry.
func EncodeSecret(secret []byte) string { return b32.EncodeToString(secret) }

// OTPAuthURI is the key URI of the QR code (Google Authenticator key URI format).
func OTPAuthURI(secret []byte, account string) string {
	label := url.PathEscape(Issuer + ":" + account)
	q := url.Values{}
	q.Set("secret", EncodeSecret(secret))
	q.Set("issuer", Issuer)
	q.Set("algorithm", "SHA1")
	q.Set("digits", "6")
	q.Set("period", "30")
	return "otpauth://totp/" + label + "?" + q.Encode()
}

// HOTP is RFC 4226 with 6 digits.
func HOTP(secret []byte, counter uint64) string { return hotp(secret, counter, Digits) }

// hotp is RFC 4226 HMAC-SHA-1 truncation to digits (the RFC 6238 test vectors use 8).
func hotp(secret []byte, counter uint64, digits int) string {
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], counter)
	mac := hmac.New(sha1.New, secret)
	mac.Write(msg[:])
	sum := mac.Sum(nil)
	off := sum[len(sum)-1] & 0x0f
	bin := binary.BigEndian.Uint32(sum[off:off+4]) & 0x7fffffff
	mod := uint32(1)
	for range digits {
		mod *= 10
	}
	return pad(bin%mod, digits)
}

func pad(v uint32, digits int) string {
	out := make([]byte, digits)
	for i := digits - 1; i >= 0; i-- {
		out[i] = byte('0' + v%10)
		v /= 10
	}
	return string(out)
}

// Step is the TOTP time step of t.
func Step(t time.Time) int64 { return t.Unix() / int64(Period/time.Second) }

// IsTOTPCode reports whether code has the shape of a TOTP code (6 digits, spaces ignored).
func IsTOTPCode(code string) bool {
	c := strings.ReplaceAll(strings.TrimSpace(code), " ", "")
	if len(c) != Digits {
		return false
	}
	for i := 0; i < len(c); i++ {
		if c[i] < '0' || c[i] > '9' {
			return false
		}
	}
	return true
}

// VerifyTOTP checks code against the steps around now (±Window) in constant time per step and
// returns the matched step; ok=false for a wrong or malformed code. The caller records the step
// atomically (only a step above the last accepted one counts) so a code is accepted once.
func VerifyTOTP(secret []byte, code string, now time.Time) (step int64, ok bool) {
	c := strings.ReplaceAll(strings.TrimSpace(code), " ", "")
	if !IsTOTPCode(c) || len(secret) == 0 {
		return 0, false
	}
	cur := Step(now)
	found := int64(0)
	match := 0
	for d := int64(-Window); d <= Window; d++ {
		s := cur + d
		if s < 0 {
			continue
		}
		eq := subtle.ConstantTimeCompare([]byte(HOTP(secret, uint64(s))), []byte(c)) //nolint:gosec // s >= 0
		// Keep the latest matching step without branching on the comparison.
		found = int64(subtle.ConstantTimeSelect(eq, int(s), int(found)))
		match |= eq
	}
	return found, match == 1
}

// crockford is Crockford's base32 alphabet (no I, L, O, U).
const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

var crockfordEnc = base32.NewEncoding(crockford).WithPadding(base32.NoPadding)

// NewRecoveryCodes returns RecoveryCodes fresh codes in their display form XXXX-XXXX-XXXX-XXXX.
func NewRecoveryCodes() ([]string, error) {
	out := make([]string, 0, RecoveryCodes)
	seen := map[string]bool{}
	for len(out) < RecoveryCodes {
		b := make([]byte, recoveryBytes)
		if _, err := rand.Read(b); err != nil {
			return nil, err
		}
		raw := crockfordEnc.EncodeToString(b) // 16 characters
		if seen[raw] {
			continue
		}
		seen[raw] = true
		out = append(out, raw[0:4]+"-"+raw[4:8]+"-"+raw[8:12]+"-"+raw[12:16])
	}
	return out, nil
}

// NormalizeRecoveryCode returns the 16-character canonical form of a recovery code as typed
// (case, dashes and spaces ignored; Crockford's I/L read as 1 and O as 0), ok=false when it
// cannot be one.
func NormalizeRecoveryCode(code string) (string, bool) {
	var b strings.Builder
	for _, r := range strings.ToUpper(code) {
		switch r {
		case '-', ' ':
			continue
		case 'I', 'L':
			r = '1'
		case 'O':
			r = '0'
		}
		if !strings.ContainsRune(crockford, r) {
			return "", false
		}
		b.WriteRune(r)
		if b.Len() > 16 {
			return "", false
		}
	}
	if b.Len() != 16 {
		return "", false
	}
	return b.String(), true
}

// Crypto seals secrets and hashes recovery codes with server keys.
type Crypto struct {
	ring     *identitycrypto.Keyring // optional
	box      *sealbox.Box
	recovery []byte
}

// Envelope prefixes of a sealed secret: the identity keyring (AAD two_factor ‖ user id) or the
// sealbox of the server secret. A deployment that adds or rotates the keyring keeps opening older
// envelopes; one that removes the keyring cannot open 'K' envelopes (recovery codes still work).
const (
	prefixKeyring = 'K'
	prefixSealbox = 'S'
	purpose       = "two_factor"
)

// NewCrypto derives the sealbox and recovery keys from the server secret (JWT_SECRET); ring is
// the identity keyring (IDENTITY_ENCRYPTION_KEYS) or nil.
func NewCrypto(serverSecret []byte, ring *identitycrypto.Keyring) *Crypto {
	h := sha256.New()
	h.Write([]byte("calaba/two-factor-recovery/v1"))
	h.Write([]byte{0})
	h.Write(serverSecret)
	return &Crypto{ring: ring, box: sealbox.New("calaba/two_factor/v1", serverSecret), recovery: h.Sum(nil)}
}

func binding(user uuid.UUID) identitycrypto.Binding {
	// identitycrypto binds a tenant and a record; an account's secret has no workspace, so both
	// are the user id: the AAD is two_factor ‖ user id.
	return identitycrypto.Binding{Purpose: purpose, WorkspaceID: user, RecordID: user, Version: 1}
}

// Seal encrypts secret for user.
func (c *Crypto) Seal(user uuid.UUID, secret []byte) ([]byte, error) {
	if user == uuid.Nil {
		return nil, ErrSealed
	}
	if c.ring != nil {
		env, err := c.ring.Seal(binding(user), secret)
		if err != nil {
			return nil, ErrSealed
		}
		return append([]byte{prefixKeyring}, env...), nil
	}
	env, err := c.box.Seal(append(user[:], secret...))
	if err != nil {
		return nil, ErrSealed
	}
	return append([]byte{prefixSealbox}, env...), nil
}

// Open decrypts a sealed secret of user.
func (c *Crypto) Open(user uuid.UUID, sealed []byte) ([]byte, error) {
	if len(sealed) < 2 || user == uuid.Nil {
		return nil, ErrSealed
	}
	switch sealed[0] {
	case prefixKeyring:
		if c.ring == nil {
			return nil, ErrSealed
		}
		out, err := c.ring.Open(binding(user), sealed[1:])
		if err != nil {
			return nil, ErrSealed
		}
		return out, nil
	case prefixSealbox:
		out, err := c.box.Open(sealed[1:])
		// The sealbox has no AAD: the user id is sealed with the secret and checked here.
		if err != nil || len(out) != 16+SecretSize || subtle.ConstantTimeCompare(out[:16], user[:]) != 1 {
			return nil, ErrSealed
		}
		return out[16:], nil
	default:
		return nil, ErrSealed
	}
}

// RecoveryHash is the stored form of a normalized recovery code of user.
func (c *Crypto) RecoveryHash(user uuid.UUID, normalized string) []byte {
	mac := hmac.New(sha256.New, c.recovery)
	mac.Write(user[:])
	mac.Write([]byte(normalized))
	return mac.Sum(nil)
}

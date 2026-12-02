package twofactor

import (
	"bytes"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/identitycrypto"
)

// RFC 6238 appendix B, SHA-1 rows: seed "12345678901234567890", 8 digits.
func TestTOTPRFC6238Vectors(t *testing.T) {
	seed := []byte("12345678901234567890")
	for _, v := range []struct {
		unix int64
		want string
	}{
		{59, "94287082"},
		{1111111109, "07081804"},
		{1111111111, "14050471"},
		{1234567890, "89005924"},
		{2000000000, "69279037"},
		{20000000000, "65353130"},
	} {
		step := Step(time.Unix(v.unix, 0))
		if got := hotp(seed, uint64(step), 8); got != v.want { //nolint:gosec // positive
			t.Errorf("T=%d: %s, want %s", v.unix, got, v.want)
		}
		// The 6-digit code is the low 6 digits of the same truncation.
		if got := HOTP(seed, uint64(step)); got != v.want[2:] { //nolint:gosec // positive
			t.Errorf("T=%d 6 digits: %s, want %s", v.unix, got, v.want[2:])
		}
	}
}

// RFC 4226 appendix D.
func TestHOTPRFC4226Vectors(t *testing.T) {
	seed := []byte("12345678901234567890")
	want := []string{"755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"}
	for i, w := range want {
		if got := HOTP(seed, uint64(i)); got != w { //nolint:gosec // small
			t.Errorf("counter %d: %s, want %s", i, got, w)
		}
	}
}

func TestVerifyTOTPWindow(t *testing.T) {
	secret, err := NewSecret()
	if err != nil || len(secret) != SecretSize {
		t.Fatal(err)
	}
	now := time.Unix(1_800_000_015, 0)
	cur := Step(now)
	for d := int64(-3); d <= 3; d++ {
		code := HOTP(secret, uint64(cur+d)) //nolint:gosec // positive
		step, ok := VerifyTOTP(secret, code, now)
		inWindow := d >= -1 && d <= 1
		if ok != inWindow {
			// A code of another step may collide with an in-window one (1e-6): only fail on a miss.
			if inWindow || HOTP(secret, uint64(cur-1)) != code && HOTP(secret, uint64(cur)) != code && HOTP(secret, uint64(cur+1)) != code { //nolint:gosec // positive
				t.Fatalf("offset %d: ok=%v", d, ok)
			}
		}
		if ok && inWindow && step != cur+d && HOTP(secret, uint64(step)) != code { //nolint:gosec // positive
			t.Fatalf("offset %d: step %d, want %d", d, step, cur+d)
		}
	}
	if _, ok := VerifyTOTP(secret, "12345", now); ok {
		t.Fatal("5 digits accepted")
	}
	if _, ok := VerifyTOTP(secret, "abcdef", now); ok {
		t.Fatal("letters accepted")
	}
	code := HOTP(secret, uint64(cur)) //nolint:gosec // positive
	if _, ok := VerifyTOTP(secret, code[:3]+" "+code[3:], now); !ok {
		t.Fatal("a space inside the code is ignored")
	}
}

func TestOTPAuthURI(t *testing.T) {
	secret := []byte("12345678901234567890")
	u := OTPAuthURI(secret, "ann@example.com")
	if !strings.HasPrefix(u, "otpauth://totp/Calab:ann@example.com?") || !strings.Contains(u, "secret="+EncodeSecret(secret)) ||
		!strings.Contains(u, "issuer=Calab") || !strings.Contains(u, "digits=6") || !strings.Contains(u, "period=30") {
		t.Fatal(u)
	}
	if EncodeSecret(secret) != "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" {
		t.Fatal(EncodeSecret(secret))
	}
}

func TestRecoveryCodes(t *testing.T) {
	codes, err := NewRecoveryCodes()
	if err != nil || len(codes) != RecoveryCodes {
		t.Fatal(codes, err)
	}
	shape := regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$`)
	seen := map[string]bool{}
	for _, c := range codes {
		if !shape.MatchString(c) || seen[c] {
			t.Fatalf("code %q", c)
		}
		seen[c] = true
		n, ok := NormalizeRecoveryCode(strings.ToLower(c))
		if !ok || n != strings.ReplaceAll(c, "-", "") {
			t.Fatalf("normalize %q: %q %v", c, n, ok)
		}
	}
	if n, ok := NormalizeRecoveryCode("abcd efgh-ijkl-mnoo"); !ok || n != "ABCDEFGH1JK1MN00" {
		t.Fatalf("crockford aliases: %q %v", n, ok)
	}
	for _, bad := range []string{"", "ABCD-EFGH-JKMN-PQR", "ABCD-EFGH-JKMN-PQRST", "ABCD-EFGH-JKMN-PQRU", "123456"} {
		if _, ok := NormalizeRecoveryCode(bad); ok {
			t.Fatalf("%q accepted", bad)
		}
	}
}

func TestSealOpen(t *testing.T) {
	user, other := uuid.New(), uuid.New()
	secret := []byte("12345678901234567890")
	ring, err := identitycrypto.New("k1", map[string][]byte{"k1": bytes.Repeat([]byte{7}, 32)})
	if err != nil {
		t.Fatal(err)
	}
	box := NewCrypto([]byte("server-secret"), nil)
	keyring := NewCrypto([]byte("server-secret"), ring)
	for name, c := range map[string]*Crypto{"sealbox": box, "keyring": keyring} {
		sealed, err := c.Seal(user, secret)
		if err != nil {
			t.Fatal(name, err)
		}
		if bytes.Contains(sealed, secret) {
			t.Fatal(name, "plaintext in envelope")
		}
		got, err := c.Open(user, sealed)
		if err != nil || !bytes.Equal(got, secret) {
			t.Fatal(name, got, err)
		}
		if _, err := c.Open(other, sealed); err == nil {
			t.Fatal(name, "opened for another user")
		}
	}
	// A deployment that configures the keyring later keeps opening sealbox envelopes.
	old, _ := box.Seal(user, secret)
	if got, err := keyring.Open(user, old); err != nil || !bytes.Equal(got, secret) {
		t.Fatal("sealbox envelope under a keyring deployment", err)
	}
	// Removing the keyring fails closed for its envelopes.
	k, _ := keyring.Seal(user, secret)
	if _, err := box.Open(user, k); err == nil {
		t.Fatal("keyring envelope opened without the keyring")
	}
	if bytes.Equal(box.RecoveryHash(user, "ABCD"), box.RecoveryHash(other, "ABCD")) || !bytes.Equal(box.RecoveryHash(user, "ABCD"), keyring.RecoveryHash(user, "ABCD")) {
		t.Fatal("recovery hash binding")
	}
	if bytes.Equal(box.RecoveryHash(user, "ABCD"), NewCrypto([]byte("other"), nil).RecoveryHash(user, "ABCD")) {
		t.Fatal("recovery hash ignores the server key")
	}
}

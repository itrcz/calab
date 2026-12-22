package disk

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"time"

	"github.com/redis/rueidis"

	"github.com/calaba/calaba/server/internal/redisx"
)

// ValkeyTickets keeps archive tickets (CBF-343) in Valkey under an unguessable 128-bit ticket;
// redemption deletes the key (GETDEL), so a ticket serves one download — as the one-time
// mailbox reset links (ADR-0101).
type ValkeyTickets struct {
	C rueidis.Client
}

func ticketKey(tok string) string { return redisx.Key("disk:zip:" + tok) }

// Issue stores val under a fresh ticket (SET NX: a collision with a live one is retried).
func (v ValkeyTickets) Issue(ctx context.Context, val []byte, ttl time.Duration) (string, error) {
	for range 3 {
		b := make([]byte, 16)
		if _, err := rand.Read(b); err != nil {
			return "", err
		}
		tok := base64.RawURLEncoding.EncodeToString(b)
		ok, err := v.C.Do(ctx, v.C.B().Set().Key(ticketKey(tok)).Value(rueidis.BinaryString(val)).Nx().Ex(ttl).Build()).AsBool()
		if err != nil {
			return "", err
		}
		if ok {
			return tok, nil
		}
	}
	return "", errors.New("disk: archive ticket collision")
}

// Redeem returns the value and deletes the key; nil, nil = unknown, expired or used.
func (v ValkeyTickets) Redeem(ctx context.Context, tok string) ([]byte, error) {
	raw, err := v.C.Do(ctx, v.C.B().Getdel().Key(ticketKey(tok)).Build()).AsBytes()
	if err != nil {
		if rueidis.IsRedisNil(err) {
			return nil, nil
		}
		return nil, err
	}
	return raw, nil
}

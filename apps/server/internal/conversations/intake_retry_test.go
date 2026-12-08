package conversations

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestRetryTx(t *testing.T) {
	deadlock := fmt.Errorf("tx: %w", &pgconn.PgError{Code: "40P01"})
	calls := 0
	err := retryTx(context.Background(), func() error {
		if calls++; calls < 3 {
			return deadlock
		}
		return nil
	})
	if err != nil || calls != 3 {
		t.Fatalf("a deadlock twice, then success: %v after %d calls", err, calls)
	}
	calls = 0
	if err := retryTx(context.Background(), func() error { calls++; return deadlock }); err == nil || calls != intakeAttempts {
		t.Fatalf("a persistent deadlock: %v after %d calls", err, calls)
	}
	plain := errors.New("boom")
	calls = 0
	if err := retryTx(context.Background(), func() error { calls++; return plain }); !errors.Is(err, plain) || calls != 1 {
		t.Fatalf("another error is not retried: %v after %d calls", err, calls)
	}
}

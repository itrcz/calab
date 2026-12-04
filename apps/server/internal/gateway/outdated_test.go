package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// ADR-0184: IDENTIFY of a desktop app below MIN_DESKTOP_VERSION closes with 4012 before any
// token or database work (the Hub here has neither: reaching them would panic).
func TestIdentifyOutdatedDesktopCloses4012(t *testing.T) {
	h := &Hub{cfg: Config{MinDesktopVersion: "4.30.0"}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		c := newConn(ws, codec{})
		go c.writeLoop()
		if s := h.identify(c, &v1.Identify{Token: "x", Device: &v1.DeviceInfo{Platform: "win32", AppVersion: "4.18.0"}}); s != nil {
			t.Error("outdated desktop got a session")
		}
		<-c.ctx.Done()
	}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, resp, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ws.CloseNow() }()
	_, _, err = ws.Read(ctx)
	var ce websocket.CloseError
	if !errors.As(err, &ce) || ce.Code != 4012 {
		t.Fatalf("want close 4012, got %v", err)
	}
}

package auth

import (
	"net/http"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/identitypolicy"
)

// TwoFactorRoutes registers the two-factor routes (ADR-0178): the second sign-in step (public),
// the account's /api/me/two-factor routes and the operator reset (wrap must apply Require).
func (h *Handlers) TwoFactorRoutes(mux httpx.Router, wrap func(http.Handler) http.Handler) {
	mux.Handle("POST /api/auth/login/two-factor", httpx.HandlerFunc(h.loginTwoFactor))
	mux.Handle("GET /api/me/two-factor", wrap(httpx.HandlerFunc(h.twoFactorStatus)))
	mux.Handle("POST /api/me/two-factor/setup", wrap(httpx.HandlerFunc(h.twoFactorSetup)))
	mux.Handle("POST /api/me/two-factor/confirm", wrap(httpx.HandlerFunc(h.twoFactorConfirm)))
	mux.Handle("POST /api/me/two-factor/recovery-codes", wrap(httpx.HandlerFunc(h.twoFactorRecoveryCodes)))
	mux.Handle("POST /api/me/two-factor/disable", wrap(httpx.HandlerFunc(h.twoFactorDisable)))
	mux.Handle("DELETE /api/admin/users/{id}/two-factor", wrap(httpx.HandlerFunc(h.twoFactorOperatorReset)))
}

func (h *Handlers) loginTwoFactor(w http.ResponseWriter, r *http.Request) error {
	if isWeb(r) {
		if err := h.csrf(r); err != nil { // login CSRF: never set a session cookie cross-site
			return err
		}
	}
	if err := h.rateLimit(r, "login2fa"); err != nil {
		return err
	}
	var req v1.LoginTwoFactorRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	resp, err := h.svc.LoginTwoFactor(r.Context(), &req, client(r, req.GetDeviceName()))
	if err != nil {
		return err
	}
	if isWeb(r) {
		h.browserRefreshCookie(w, resp.GetTokens()) // the session exists only now (ADR-0015)
	}
	httpx.Write(w, http.StatusOK, resp)
	return nil
}

func (h *Handlers) twoFactorStatus(w http.ResponseWriter, r *http.Request) error {
	id := MustFromContext(r.Context())
	if err := h.svc.CheckGlobal(r.Context(), id, identitypolicy.GlobalRead); err != nil {
		return err
	}
	out, err := h.svc.TwoFactorStatus(r.Context(), id.UserID)
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

func (h *Handlers) twoFactorSetup(w http.ResponseWriter, r *http.Request) error {
	if err := h.rateLimit(r, "2fa"); err != nil {
		return err
	}
	out, err := h.svc.SetupTwoFactor(r.Context(), MustFromContext(r.Context()))
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

func (h *Handlers) twoFactorConfirm(w http.ResponseWriter, r *http.Request) error {
	if err := h.rateLimit(r, "2fa"); err != nil {
		return err
	}
	var req v1.TwoFactorCodeRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	out, err := h.svc.ConfirmTwoFactor(r.Context(), MustFromContext(r.Context()), req.GetCode(), client(r, ""))
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

func (h *Handlers) twoFactorRecoveryCodes(w http.ResponseWriter, r *http.Request) error {
	if err := h.rateLimit(r, "2fa"); err != nil {
		return err
	}
	var req v1.TwoFactorCodeRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	out, err := h.svc.RegenerateRecoveryCodes(r.Context(), MustFromContext(r.Context()), req.GetCode(), client(r, ""))
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

func (h *Handlers) twoFactorDisable(w http.ResponseWriter, r *http.Request) error {
	if err := h.rateLimit(r, "2fa"); err != nil {
		return err
	}
	var req v1.DisableTwoFactorRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	id := MustFromContext(r.Context())
	if err := h.credentialLimit(r, id.UserID); err != nil { // a password check, like a password change
		return err
	}
	out, err := h.svc.DisableTwoFactor(r.Context(), id, req.GetPassword(), req.GetCode(), client(r, ""))
	if err != nil {
		return err
	}
	httpx.Write(w, http.StatusOK, out)
	return nil
}

// twoFactorOperatorReset: DELETE /api/admin/users/{id}/two-factor → 204 (ADR-0178 §11). The
// identity gate checked ProductAdmin with a fresh local sign-in (scopeAdmin); anyone else gets
// 404 there.
func (h *Handlers) twoFactorOperatorReset(w http.ResponseWriter, r *http.Request) error {
	id := MustFromContext(r.Context())
	if id.Machine() || id.Principal.Authority != identitypolicy.LocalAccount {
		return httpx.NotFound("route")
	}
	if err := h.svc.CheckGlobal(r.Context(), id, identitypolicy.ProductAdmin); err != nil {
		return err
	}
	target, err := httpx.PathUUID(r, "id", "user")
	if err != nil {
		return err
	}
	if err := h.svc.ResetTwoFactor(r.Context(), id, target, client(r, "")); err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}

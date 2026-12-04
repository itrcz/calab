// Package buildinfo carries the build stamp and license information (GET /api/version).
package buildinfo

import (
	"net/http"
	"runtime/debug"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/httpx"
)

// Set at link time by the Dockerfile:
//
//	-ldflags "-X github.com/calaba/calaba/server/internal/buildinfo.Version=… -X …Commit=…"
var (
	Version = "dev"
	Commit  = ""
)

// License terms of this software (LICENSE, NOTICE, COMMERCIAL-LICENSE.md at the repo root).
const (
	License           = "BUSL-1.1"
	CommercialLicense = "https://gptunnel.ai"
	Attribution       = "Powered by GPTunneL"
	AttributionURL    = "https://gptunnel.ai"
	// Product is the user-facing name (docs/10-branding.md); "calaba" stays in identifiers.
	Product = "Calab"
)

// commit returns the stamped commit, else the VCS revision Go embedded (local builds from
// a git checkout), else "unknown".
func commit() string {
	if Commit != "" {
		return Commit
	}
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, s := range bi.Settings {
			if s.Key == "vcs.revision" && len(s.Value) >= 7 {
				return s.Value[:7]
			}
		}
	}
	return "unknown"
}

// Info returns the build and license information.
func Info() *v1.GetVersionResponse {
	return &v1.GetVersionResponse{
		Version: Version, Commit: commit(), License: License,
		CommercialLicense: CommercialLicense, Attribution: Attribution, Url: AttributionURL, Product: Product,
	}
}

// Routes registers the public GET /api/version; planContact is where users ask for a paid
// plan (ADR-0024, config PlanContact), minDesktop the oldest desktop app version served
// (ADR-0184, MIN_DESKTOP_VERSION; "" = none).
func Routes(mux httpx.Router, planContact, minDesktop string) {
	minDesktop = NormalizeVersion(minDesktop)
	mux.Handle("GET /api/version", httpx.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) error {
		info := Info()
		info.PlanContact = planContact
		info.MinDesktopVersion = minDesktop
		httpx.Write(w, http.StatusOK, info)
		return nil
	}))
}

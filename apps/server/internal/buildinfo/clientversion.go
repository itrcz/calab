package buildinfo

import (
	"strconv"
	"strings"
)

// Minimum desktop client version (ADR-0184): MIN_DESKTOP_VERSION, empty = off.

// desktopPlatforms are the DeviceInfo.platform values of the Electron desktop app. The web
// client and the mobile shell (a WebView of the web client) say "web"; bots say nothing.
var desktopPlatforms = map[string]bool{"darwin": true, "win32": true, "linux": true}

// ParseVersion reads "X.Y.Z" (an optional leading "v"; a "-pre" / "+build" suffix is
// ignored, so 4.25.0-rc.1 counts as 4.25.0). ok is false for anything else.
func ParseVersion(s string) (v [3]int, ok bool) {
	s = strings.TrimPrefix(strings.TrimSpace(s), "v")
	if i := strings.IndexAny(s, "-+"); i >= 0 {
		s = s[:i]
	}
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return v, false
	}
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 || n > 1_000_000 || p == "" || (len(p) > 1 && p[0] == '0') {
			return v, false
		}
		v[i] = n
	}
	return v, true
}

// NormalizeVersion is the canonical "X.Y.Z" of s, or "" when s is empty or not a version.
func NormalizeVersion(s string) string {
	v, ok := ParseVersion(s)
	if !ok {
		return ""
	}
	return strconv.Itoa(v[0]) + "." + strconv.Itoa(v[1]) + "." + strconv.Itoa(v[2])
}

func less(a, b [3]int) bool {
	for i := range a {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}

// DesktopOutdated tells whether a client is the desktop app older than minimum. An empty or
// unparsable minimum, a non-desktop platform and an unparsable client version are never
// outdated: the lever must not lock out what it cannot judge.
func DesktopOutdated(platform, version, minimum string) bool {
	if !desktopPlatforms[platform] {
		return false
	}
	m, ok := ParseVersion(minimum)
	if !ok {
		return false
	}
	v, ok := ParseVersion(version)
	return ok && less(v, m)
}

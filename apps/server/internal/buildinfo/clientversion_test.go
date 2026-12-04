package buildinfo

import "testing"

func TestParseVersion(t *testing.T) {
	for in, want := range map[string]string{
		"4.33.0": "4.33.0", "v4.33.0": "4.33.0", " 4.25.0-rc.1 ": "4.25.0", "1.2.3+abc": "1.2.3",
		"": "", "4.33": "", "4.33.0.1": "", "a.b.c": "", "4.-1.0": "", "4.033.0": "", "dev": "",
	} {
		if got := NormalizeVersion(in); got != want {
			t.Errorf("NormalizeVersion(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestDesktopOutdated(t *testing.T) {
	cases := []struct {
		platform, version, min string
		want                   bool
	}{
		{"win32", "4.18.0", "4.30.0", true},
		{"darwin", "4.24.0", "4.30.0", true},
		{"linux", "4.29.9", "4.30.0", true},
		{"darwin", "4.30.0", "4.30.0", false},
		{"darwin", "4.33.1", "4.30.0", false},
		{"darwin", "5.0.0", "4.30.0", false},
		{"win32", "4.30.0-rc.1", "4.30.0", false}, // a prerelease of the minimum counts as it
		{"web", "1.0.0", "4.30.0", false},         // web / mobile shell: never
		{"", "1.0.0", "4.30.0", false},            // bots: no device
		{"win32", "", "4.30.0", false},            // unknown version: not judged
		{"win32", "garbage", "4.30.0", false},
		{"win32", "4.18.0", "", false}, // off
		{"win32", "4.18.0", "bad", false},
	}
	for _, c := range cases {
		if got := DesktopOutdated(c.platform, c.version, c.min); got != c.want {
			t.Errorf("DesktopOutdated(%q, %q, %q) = %v, want %v", c.platform, c.version, c.min, got, c.want)
		}
	}
}

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4/pkg/media/oggreader"
)

func silence(n int) [][]byte {
	out := make([][]byte, n)
	for i := range out {
		out[i] = silenceFrame(false)
	}
	return out
}

// TestOggOpusParses: the pages pass a strict reader (checksums on), the head and the last
// granule are right, and the packets come back in order.
func TestOggOpusParses(t *testing.T) {
	frames := silence(300)                                               // 6 s: several audio pages
	frames[7] = append([]byte{0x78}, bytes.Repeat([]byte{0xAA}, 300)...) // a packet > 255 bytes (two lacing values)
	var buf bytes.Buffer
	n, err := writeOggOpus(&buf, 42, 1, frames)
	if err != nil || n != int64(buf.Len()) {
		t.Fatalf("write: n=%d len=%d err=%v", n, buf.Len(), err)
	}
	r, head, err := oggreader.NewWith(bytes.NewReader(buf.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	if head.Channels != 1 || head.PreSkip != oggPreSkip || head.SampleRate != opusRate || head.Version != 1 {
		t.Fatalf("head %+v", head)
	}
	var packets, granule uint64
	pages := 0
	for {
		payload, ph, err := r.ParseNextPage()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		pages++
		if pages == 1 { // OpusTags
			if !strings.HasPrefix(string(payload), "OpusTags") {
				t.Fatalf("second page is not OpusTags: %q", payload[:8])
			}
			continue
		}
		granule = ph.GranulePosition
		packets += uint64(len(payload)) // payload is the concatenation; count by size below
	}
	if want := uint64(300 * frameSamples); granule != want {
		t.Errorf("last granule %d, want %d", granule, want)
	}
	if want := uint64(299*3 + 301); packets != want {
		t.Errorf("audio payload %d bytes, want %d", packets, want)
	}
	if pages < 7 {
		t.Errorf("%d pages, want ≥ 7 (head, tags, ~1 s audio pages)", pages)
	}
}

func TestOggOpusRejectsEmpty(t *testing.T) {
	if _, err := writeOggOpus(io.Discard, 1, 1, nil); err == nil {
		t.Fatal("an empty phrase must not make a file")
	}
}

// TestSpoolWritesPhraseAndMeta: the .ogg is a valid Ogg/Opus stream for ffprobe/ffmpeg (if
// installed) and the .json carries the metadata.
func TestSpoolWritesPhraseAndMeta(t *testing.T) {
	dir := t.TempDir()
	sp, err := newSpool(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, 12, 4, 10, 15, 30, 123e6, time.UTC)
	p := &phrase{StartedAt: start, Frames: silence(100), Samples: 100 * frameSamples, SpeechSamples: 80 * frameSamples,
		ASSamples: 40 * frameSamples, Packets: 95, Reason: closeGap}
	path, n, err := sp.write(p, phraseMeta{Room: "ws_a_room_b", Identity: "u:s", Name: "Анна", Kind: "user", TrackSID: "TR_1", Gate: "size"})
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(dir, "ws_a_room_b", "u_s", "20261204T101530.123Z.ogg"); path != want {
		t.Fatalf("path %s, want %s", path, want)
	}
	if st, err := os.Stat(path); err != nil || st.Size() != n {
		t.Fatalf("ogg size %v, want %d (%v)", st, n, err)
	}
	b, err := os.ReadFile(strings.TrimSuffix(path, ".ogg") + ".json")
	if err != nil {
		t.Fatal(err)
	}
	var m phraseMeta
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	if m.DurationMS != 2000 || m.SpeechMS != 1600 || m.ActiveSpeakerMS != 800 || m.Bytes != n || m.Packets != 95 ||
		m.Frames != 100 || m.StartedAt != "2026-12-04T10:15:30.123Z" || m.Name != "Анна" || m.Channels != 1 {
		t.Errorf("meta %+v", m)
	}
	if sp.Size() <= n {
		t.Errorf("spool size %d must count both files", sp.Size())
	}
	if ffprobe, err := exec.LookPath("ffprobe"); err == nil {
		out, err := exec.CommandContext(t.Context(), ffprobe, "-v", "error", "-show_entries", "stream=codec_name,channels:format=duration", //nolint:gosec // test tool from PATH
			"-of", "default=nw=1", path).CombinedOutput()
		if err != nil {
			t.Fatalf("ffprobe: %v\n%s", err, out)
		}
		s := string(out)
		if !strings.Contains(s, "codec_name=opus") || !strings.Contains(s, "channels=1") {
			t.Errorf("ffprobe: %s", s)
		}
		for _, l := range strings.Split(s, "\n") {
			if v, ok := strings.CutPrefix(l, "duration="); ok {
				if d, _ := strconv.ParseFloat(v, 64); d < 1.99 || d > 2.01 { // the granule span
					t.Errorf("ffprobe duration %s, want 2.0", v)
				}
			}
		}
	} else {
		t.Log("ffprobe not installed: container check skipped")
	}
	if ffmpeg, err := exec.LookPath("ffmpeg"); err == nil {
		// decodes cleanly to the phrase minus the 80 ms pre-skip
		cmd := exec.CommandContext(t.Context(), ffmpeg, "-v", "error", "-i", path, "-f", "s16le", "-ac", "1", "-ar", "48000", "-") //nolint:gosec // test tool from PATH
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		pcm, err := cmd.Output()
		if err != nil || stderr.Len() > 0 {
			t.Errorf("ffmpeg decode: %v %s", err, stderr.String())
		}
		if got, want := len(pcm)/2, 100*frameSamples-oggPreSkip; got != want {
			t.Errorf("decoded %d samples, want %d", got, want)
		}
	}
	// over the limit: dropped, nothing written
	small, _ := newSpool(t.TempDir(), 100)
	if _, _, err := small.write(p, phraseMeta{Room: "r", Identity: "i"}); !errors.Is(err, errSpoolFull) {
		t.Errorf("err = %v, want spool full", err)
	}
}

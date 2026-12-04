package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"hash/crc32"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// The prototype's output (ADR-0181 §10 stage 1): every phrase is an Ogg/Opus file with its
// metadata next to it, RECORDER_SPOOL_DIR/<room>/<identity>/<ts>.ogg + <ts>.json. Stage 3
// sends phrases to the API and keeps only the failed ones here.

// phraseMeta is the JSON written next to a phrase.
type phraseMeta struct {
	Room       string `json:"room"`
	Workspace  string `json:"workspace_id,omitempty"`
	RoomID     string `json:"room_id,omitempty"`
	Identity   string `json:"identity"`
	UserID     string `json:"user_id,omitempty"`
	Name       string `json:"name,omitempty"`
	Kind       string `json:"kind"` // user | sip
	TrackSID   string `json:"track_sid"`
	StartedAt  string `json:"started_at"`
	DurationMS int64  `json:"duration_ms"`
	SpeechMS   int64  `json:"speech_ms"`
	// ActiveSpeakerMS: speech while LiveKit's ActiveSpeakers had the author — a low share on
	// a size-gated phrase is a candidate false trigger of the gate.
	ActiveSpeakerMS int64  `json:"active_speaker_ms"`
	Gate            string `json:"gate"` // size | size+active_speaker
	Reason          string `json:"reason"`
	Bytes           int64  `json:"bytes"`
	Packets         int    `json:"packets"`
	Frames          int    `json:"frames"` // packets + silence frames filling gaps
	Channels        int    `json:"channels"`
}

type spool struct {
	dir string
	max int64

	mu   sync.Mutex
	size int64
}

var errSpoolFull = errors.New("spool full")

func newSpool(dir string, maxBytes int64) (*spool, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	s := &spool{dir: dir, max: maxBytes}
	err := filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		if info, err := d.Info(); err == nil {
			s.size += info.Size()
		}
		return nil
	})
	return s, err
}

func (s *spool) Size() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.size
}

// safeName keeps a path segment portable: identities carry ':'.
func safeName(v string) string {
	if strings.Trim(v, ".") == "" { // "", ".", "..": never a directory of its own
		return "_"
	}
	return strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_', r == '.':
			return r
		}
		return '_'
	}, v)
}

// write stores a phrase and returns its path and Ogg size; the .ogg lands before its .json, both through a rename, so a reader
// that sees the .json sees a complete file.
func (s *spool) write(p *phrase, m phraseMeta) (string, int64, error) {
	channels := 1
	if p.Stereo {
		channels = 2
	}
	var buf bytes.Buffer
	ts := p.StartedAt.UTC().Format("20060102T150405.000Z")
	serial := crc32.ChecksumIEEE([]byte(m.Identity + ts))
	n, err := writeOggOpus(&buf, serial, channels, p.Frames)
	if err != nil {
		return "", 0, err
	}
	m.StartedAt = p.StartedAt.UTC().Format(time.RFC3339Nano)
	m.DurationMS, m.SpeechMS, m.ActiveSpeakerMS = p.Duration().Milliseconds(), durationOf(p.SpeechSamples).Milliseconds(),
		durationOf(p.ASSamples).Milliseconds()
	m.Reason, m.Bytes, m.Packets, m.Frames, m.Channels = p.Reason, n, p.Packets, len(p.Frames), channels
	meta, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return "", 0, err
	}
	s.mu.Lock()
	if s.max > 0 && s.size+n+int64(len(meta)) > s.max {
		s.mu.Unlock()
		return "", 0, errSpoolFull
	}
	s.size += n + int64(len(meta))
	s.mu.Unlock()
	dir := filepath.Join(s.dir, safeName(m.Room), safeName(m.Identity))
	base := filepath.Join(dir, ts)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", 0, err
	}
	if err := writeAtomic(base+".ogg", buf.Bytes()); err != nil {
		return "", 0, err
	}
	if err := writeAtomic(base+".json", append(meta, '\n')); err != nil {
		return "", 0, err
	}
	return base + ".ogg", n, nil
}

func writeAtomic(path string, b []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

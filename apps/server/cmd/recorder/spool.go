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

	"github.com/google/uuid"
)

// The API mode keeps here, as <id>.ogg + <id>.json, the phrases the API could not take yet
// (api.go sends them again). The prototype's output (ADR-0181 §10 stage 1): every phrase is an Ogg/Opus file with its
// metadata next to it, RECORDER_SPOOL_DIR/<room>/<identity>/<ts>.ogg + <ts>.json. Stage 3
// sends phrases to the API and keeps only the failed ones here.

// phraseMeta is the JSON written next to a phrase.
type phraseMeta struct {
	ID         string `json:"id,omitempty"`         // the API mode: the phrase's uuidv7
	Generation int64  `json:"generation,omitempty"` // the API mode: the lease it was recorded under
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

// encode builds a phrase's Ogg/Opus file and completes its metadata.
func encode(p *phrase, m phraseMeta) ([]byte, phraseMeta, error) {
	channels := 1
	if p.Stereo {
		channels = 2
	}
	var buf bytes.Buffer
	ts := p.StartedAt.UTC().Format("20060102T150405.000Z")
	serial := crc32.ChecksumIEEE([]byte(m.Identity + ts))
	n, err := writeOggOpus(&buf, serial, channels, p.Frames)
	if err != nil {
		return nil, m, err
	}
	m.StartedAt = p.StartedAt.UTC().Format(time.RFC3339Nano)
	m.DurationMS, m.SpeechMS, m.ActiveSpeakerMS = p.Duration().Milliseconds(), durationOf(p.SpeechSamples).Milliseconds(),
		durationOf(p.ASSamples).Milliseconds()
	m.Reason, m.Bytes, m.Packets, m.Frames, m.Channels = p.Reason, n, p.Packets, len(p.Frames), channels
	return buf.Bytes(), m, nil
}

// write stores a phrase and returns its path and Ogg size.
func (s *spool) write(p *phrase, m phraseMeta) (string, int64, error) {
	ogg, m, err := encode(p, m)
	if err != nil {
		return "", 0, err
	}
	path, err := s.store(ogg, m)
	return path, int64(len(ogg)), err
}

// store writes an encoded phrase; the .ogg lands before its .json, both through a rename, so a
// reader that sees the .json sees a complete file. An API phrase is named by its id (unique, so
// two phrases of one millisecond never collide), a prototype one by its start.
func (s *spool) store(ogg []byte, m phraseMeta) (string, error) {
	meta, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return "", err
	}
	n := int64(len(ogg))
	s.mu.Lock()
	if s.max > 0 && s.size+n+int64(len(meta)) > s.max {
		s.mu.Unlock()
		return "", errSpoolFull
	}
	s.size += n + int64(len(meta)) + 1
	s.mu.Unlock()
	dir := filepath.Join(s.dir, safeName(m.Room), safeName(m.Identity))
	name := m.ID
	if name == "" {
		start, _ := time.Parse(time.RFC3339Nano, m.StartedAt)
		name = start.UTC().Format("20060102T150405.000Z")
	}
	base := filepath.Join(dir, safeName(name))
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", err
	}
	if err := writeAtomic(base+".ogg", ogg); err != nil {
		return "", err
	}
	if err := writeAtomic(base+".json", append(meta, '\n')); err != nil {
		return "", err
	}
	return base + ".ogg", nil
}

// waiting lists the spooled phrases of the API mode (with an id), oldest first by name (uuidv7
// ids sort by time); a prototype phrase is never sent.
func (s *spool) waiting(limit int) []string {
	var out []string
	_ = filepath.WalkDir(s.dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".json") || len(out) >= limit {
			return nil
		}
		base := strings.TrimSuffix(path, ".json")
		if _, err := uuid.Parse(filepath.Base(base)); err == nil {
			out = append(out, base)
		}
		return nil
	})
	return out
}

// load reads a spooled phrase (base: the path without the extension).
func (s *spool) load(base string) ([]byte, phraseMeta, error) {
	var m phraseMeta
	b, err := os.ReadFile(base + ".json") //nolint:gosec // our own spool
	if err != nil {
		return nil, m, err
	}
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, m, err
	}
	ogg, err := os.ReadFile(base + ".ogg") //nolint:gosec // our own spool
	return ogg, m, err
}

// remove deletes a spooled phrase and gives its bytes back.
func (s *spool) remove(base string) {
	var freed int64
	for _, ext := range []string{".json", ".ogg"} {
		if st, err := os.Stat(base + ext); err == nil {
			freed += st.Size()
		}
		_ = os.Remove(base + ext)
	}
	s.mu.Lock()
	s.size = max(0, s.size-freed)
	s.mu.Unlock()
}

// speechDir holds the speech batches waiting for the API, <id>.speech (JSON of speechBatch); the
// phrases' walk (waiting) takes only <uuid>.json, never these.
const speechDir = "_speech"

// storeSpeech writes a speech batch waiting for the API.
func (s *spool) storeSpeech(id string, body []byte) error {
	n := int64(len(body))
	s.mu.Lock()
	if s.max > 0 && s.size+n > s.max {
		s.mu.Unlock()
		return errSpoolFull
	}
	s.size += n
	s.mu.Unlock()
	dir := filepath.Join(s.dir, speechDir)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	return writeAtomic(filepath.Join(dir, safeName(id)+".speech"), body)
}

// waitingSpeech lists the spooled speech batches, oldest first (uuidv7 names sort by time).
func (s *spool) waitingSpeech(limit int) []string {
	entries, err := os.ReadDir(filepath.Join(s.dir, speechDir))
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries { // ReadDir sorts by name
		if len(out) >= limit {
			break
		}
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".speech") {
			out = append(out, filepath.Join(s.dir, speechDir, e.Name()))
		}
	}
	return out
}

func (s *spool) loadSpeech(path string) ([]byte, error) {
	return os.ReadFile(path) //nolint:gosec // our own spool
}

// removeFile deletes one spooled file and gives its bytes back.
func (s *spool) removeFile(path string) {
	var freed int64
	if st, err := os.Stat(path); err == nil {
		freed = st.Size()
	}
	_ = os.Remove(path)
	s.mu.Lock()
	s.size = max(0, s.size-freed)
	s.mu.Unlock()
}

func writeAtomic(path string, b []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

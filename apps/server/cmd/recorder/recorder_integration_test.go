//go:build integration

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/livekit/protocol/auth"
	"github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/livekit/server-sdk-go/v2/pkg/oggreader"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// TestRecorderLive runs the recorder against the dev LiveKit (pnpm infra:dev; TEST_LIVEKIT_URL,
// devkey/secret): two people publish speech with pauses (Opus DTX in between) and the spool
// gets each author's phrases with the right lengths.
func TestRecorderLive(t *testing.T) {
	url := os.Getenv("TEST_LIVEKIT_URL")
	if url == "" {
		url = "ws://localhost:7880"
	}
	ws, rid := uuid.NewString(), uuid.NewString()
	name := "ws_" + ws + "_room_" + rid
	rs := lksdk.NewRoomServiceClient(url, "devkey", "secret")
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	if _, err := rs.CreateRoom(ctx, &livekit.CreateRoomRequest{Name: name, EmptyTimeout: 30}); err != nil {
		t.Skipf("no LiveKit at %s: %v", url, err)
	}
	defer func() { _, _ = rs.DeleteRoom(context.Background(), &livekit.DeleteRoomRequest{Room: name}) }()

	speech := speechPackets(t)
	alice, bob := newPublisher(t, url, name), newPublisher(t, url, name)
	defer alice.room.Disconnect()
	defer bob.room.Disconnect()

	dir := t.TempDir()
	cfg, err := loadConfig(envOf(map[string]string{"LIVEKIT_URL": url, "LIVEKIT_API_KEY": "devkey",
		"LIVEKIT_API_SECRET": "secret", "CRR_WORKSPACES": ws, "CRR_ROOMS": rid, "RECORDER_SPOOL_DIR": dir, "RECORDER_POLL_SEC": "1",
		"RECORDER_METRICS_ADDR": "", "RECORDER_AGENT_ID": "itest"}))
	if err != nil {
		t.Fatal(err)
	}
	sp, err := newSpool(dir, 64<<20)
	if err != nil {
		t.Fatal(err)
	}
	m := newManager(cfg, sp, newMetrics())
	written := make(chan struct{})
	go m.writer(written)
	rctx, stop := context.WithCancel(ctx)
	ran := make(chan struct{})
	go func() { m.run(rctx); close(ran) }()

	// The recorder joins (a person is in the room) and subscribes to both microphones; the
	// publishers send DTX meanwhile, as a client with a closed gate does.
	var silent sync.WaitGroup
	quiet, hush := context.WithCancel(ctx)
	for _, p := range []*publisher{alice, bob} {
		silent.Add(1)
		go func() { defer silent.Done(); p.dtxUntil(quiet) }()
	}
	deadline := time.Now().Add(20 * time.Second)
	for m.tracks.Load() < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("the recorder reads %d tracks, want 2", m.tracks.Load())
		}
		time.Sleep(100 * time.Millisecond)
	}
	hush()
	silent.Wait()

	// alice: 1.5 s speech, 2 s pause, 2 s speech; bob meanwhile: 1 s pause, 3 s speech;
	// both: a 0.2 s cough later (dropped as short).
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		alice.speak(speech, 1500*time.Millisecond)
		alice.dtx(2 * time.Second)
		alice.speak(speech, 2*time.Second)
		alice.dtx(2 * time.Second)
		alice.speak(speech, 200*time.Millisecond)
		alice.dtx(2 * time.Second)
	}()
	go func() {
		defer wg.Done()
		bob.dtx(time.Second)
		bob.speak(speech, 3*time.Second)
		bob.dtx(2 * time.Second)
		bob.speak(speech, 200*time.Millisecond)
		bob.dtx(3 * time.Second)
	}()
	wg.Wait()
	time.Sleep(1500 * time.Millisecond) // the last phrases close by the wall clock
	stop()
	<-ran
	m.shutdown(written)

	got := map[string][]phraseMeta{}
	var files []string
	_ = filepath.WalkDir(dir, func(path string, _ os.DirEntry, err error) error {
		if err == nil && strings.HasSuffix(path, ".json") {
			b, _ := os.ReadFile(path) //nolint:gosec // the test's own temp dir
			var pm phraseMeta
			if json.Unmarshal(b, &pm) == nil {
				got[pm.Identity] = append(got[pm.Identity], pm)
				files = append(files, strings.TrimSuffix(path, ".json")+".ogg")
			}
		}
		return nil
	})
	check := func(who string, p *publisher, speechMS ...int64) {
		ps := got[p.identity]
		sort.Slice(ps, func(i, j int) bool { return ps[i].StartedAt < ps[j].StartedAt })
		if len(ps) != len(speechMS) {
			t.Fatalf("%s: %d phrases %+v, want %d", who, len(ps), ps, len(speechMS))
		}
		for i, want := range speechMS {
			pm := ps[i]
			// network jitter and the 20 ms packet grid: ± 100 ms of speech
			if pm.SpeechMS < want-100 || pm.SpeechMS > want+100 {
				t.Errorf("%s phrase %d: speech %d ms, want ≈ %d", who, i, pm.SpeechMS, want)
			}
			if pm.DurationMS < pm.SpeechMS || pm.DurationMS > pm.SpeechMS+800 { // + preroll ≤ 400 + tail 300
				t.Errorf("%s phrase %d: duration %d ms for %d ms of speech", who, i, pm.DurationMS, pm.SpeechMS)
			}
			if pm.Room != name || pm.RoomID != rid || pm.Workspace != ws || pm.Gate != "size" || pm.Bytes == 0 ||
				pm.Packets == 0 || pm.Name != p.name || pm.Kind != "user" {
				t.Errorf("%s phrase %d meta %+v", who, i, pm)
			}
		}
	}
	for id, ps := range got {
		for _, pm := range ps {
			t.Logf("%s: %s %d ms (speech %d, as %d) %d B %d pkts %s", id[:8], pm.StartedAt, pm.DurationMS, pm.SpeechMS,
				pm.ActiveSpeakerMS, pm.Bytes, pm.Packets, pm.Reason)
		}
	}
	t.Logf("real opus: %v", speech.real)
	check("alice", alice, 1500, 2000)
	check("bob", bob, 3000)
	if ffmpeg, err := exec.LookPath("ffmpeg"); err == nil && speech.real {
		for _, f := range files {
			if out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-i", f, "-f", "null", "-").CombinedOutput(); err != nil || len(out) > 0 { //nolint:gosec // test tool from PATH
				t.Errorf("ffmpeg %s: %v %s", f, err, out)
			}
		}
	}
}

type publisher struct {
	t        *testing.T
	room     *lksdk.Room
	track    *lksdk.LocalTrack
	identity string
	name     string
	next     time.Time
}

func newPublisher(t *testing.T, url, room string) *publisher {
	p := &publisher{t: t, identity: uuid.NewString() + ":" + uuid.NewString(), name: "Person " + uuid.NewString()[:4]}
	at := auth.NewAccessToken("devkey", "secret").SetIdentity(p.identity).SetName(p.name).SetValidFor(time.Hour).
		SetVideoGrant(&auth.VideoGrant{RoomJoin: true, Room: room})
	tok, err := at.ToJWT()
	if err != nil {
		t.Fatal(err)
	}
	r, err := lksdk.ConnectToRoomWithToken(url, tok, lksdk.NewRoomCallback(), lksdk.WithAutoSubscribe(false))
	if err != nil {
		t.Fatal(err)
	}
	tr, err := lksdk.NewLocalSampleTrack(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2,
		SDPFmtpLine: "minptime=10;useinbandfec=1;usedtx=1"})
	if err != nil {
		t.Fatal(err)
	}
	bound := make(chan struct{})
	tr.OnBind(func() { close(bound) })
	if _, err := r.LocalParticipant.PublishTrack(tr, &lksdk.TrackPublicationOptions{Name: "mic", Source: livekit.TrackSource_MICROPHONE}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-bound:
	case <-time.After(10 * time.Second):
		t.Fatal("publisher track not bound")
	}
	p.room, p.track, p.next = r, tr, time.Now()
	return p
}

// write sends one packet covering d and waits until its time (real-time pacing).
func (p *publisher) write(data []byte, d time.Duration) {
	if err := p.track.WriteSample(media.Sample{Data: data, Duration: d}, nil); err != nil {
		p.t.Errorf("write: %v", err)
	}
	p.next = p.next.Add(d)
	time.Sleep(time.Until(p.next))
}

func (p *publisher) speak(s *speechSource, d time.Duration) {
	for i := range int(d / (20 * time.Millisecond)) {
		p.write(s.packets[i%len(s.packets)], 20*time.Millisecond)
	}
}

// dtx sends what libwebrtc sends in DTX: one tiny frame per 400 ms.
func (p *publisher) dtx(d time.Duration) {
	for range int(d / (400 * time.Millisecond)) {
		p.write([]byte{0xF8}, 400*time.Millisecond)
	}
}

func (p *publisher) dtxUntil(ctx context.Context) {
	p.next = time.Now()
	for ctx.Err() == nil {
		p.dtx(400 * time.Millisecond)
	}
	p.next = time.Now()
}

type speechSource struct {
	packets [][]byte
	real    bool // encoded by ffmpeg: the phrases must decode
}

// speechPackets are real Opus 20 ms packets of a tone when ffmpeg is installed (one packet per
// Ogg page), otherwise 80-byte stand-ins (TOC hybrid fullband 20 ms) — enough for the gate.
func speechPackets(t *testing.T) *speechSource {
	if ffmpeg, err := exec.LookPath("ffmpeg"); err == nil {
		out := filepath.Join(t.TempDir(), "tone.ogg")
		cmd := exec.CommandContext(t.Context(), ffmpeg, "-nostdin", //nolint:gosec // test tool from PATH
			"-v", "error", "-f", "lavfi", "-i", "sine=frequency=220:duration=3:sample_rate=48000",
			"-ac", "1", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", "-frame_duration", "20", "-page_duration", "20000", out)
		if b, err := cmd.CombinedOutput(); err == nil {
			data, _ := os.ReadFile(out) //nolint:gosec // the test's own temp dir
			r, _, err := oggreader.NewOggReader(bytes.NewReader(data))
			if err == nil {
				s := &speechSource{real: true}
				for {
					pkt, err := r.ReadPacket()
					if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
						break
					}
					if err != nil {
						t.Fatal(err)
					}
					if len(pkt) > 12 && !bytes.HasPrefix(pkt, []byte("Opus")) {
						s.packets = append(s.packets, pkt)
					}
				}
				if len(s.packets) > 50 {
					return s
				}
			}
		} else {
			t.Logf("ffmpeg: %v %s", err, b)
		}
	}
	p := make([]byte, 80)
	p[0] = 0x78
	return &speechSource{packets: [][]byte{p}}
}

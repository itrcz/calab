package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/livekit/protocol/auth"
	"github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/calaba/calaba/server/internal/recorderwire"
)

// activeSpeakerWindow: a packet counts as «LiveKit saw the author speak» within this distance
// of an ActiveSpeakers update that had the author (ADR-0181 §3.4, ±300 ms; the preroll covers
// the side before the first update).
const activeSpeakerWindow = 300 * time.Millisecond

// tickEvery drives the wall-clock phrase close and the room-hours counter.
const tickEvery = 200 * time.Millisecond

// leaveGrace: the recorder leaves a room this long after its last person, so LiveKit can
// close it (empty_timeout) — the recorder never holds a room open by itself.
const leaveGrace = 5 * time.Second

// room is the recorder in one LiveKit room.
type room struct {
	name string
	ws   string // workspace and room ids parsed from the name
	rid  string
	m    *manager
	// The API mode: the lease's generation, the API's token and who is recorded (allow nil: the
	// prototype's rule, config.person).
	gen   atomic.Int64
	token string

	mu    sync.Mutex
	allow map[string]bool
	sip   bool
	// speech: report the speech times (a recording is in progress); noAudio: no phrases (not
	// mode A). recorderwire.Command, ADR-0181 addendum 2026-12-08.
	speech, noAudio bool
	// audioFrom: when a no_audio room began giving phrases (an assign that changed its mode
	// while the recorder was in it); phrases that started earlier are never sent.
	audioFrom time.Time
	// bare mirrors noAudio for the packet path (read without mu): the segmenters keep no Opus data.
	bare     atomic.Bool
	lk       *lksdk.Room
	tracks   map[string]*trackRec // by track sid
	speakers map[string]speaker   // by identity
	lastSeen time.Time            // a person was in the room
	closed   bool
}

type speaker struct {
	active bool
	last   time.Time // the last update that had the author active, or that ended it
}

// trackRec is one microphone track. Its packet path (push, tick, flush; under mu): the
// reorder buffer puts the packets in sequence order, the speech gate classifies them and the
// segmenter cuts phrases.
type trackRec struct {
	sid      string
	identity string
	meta     phraseMeta
	mu       sync.Mutex
	rb       reorder
	seg      *segmenter
	gate     int                  // RECORDER_SIZE_GATE_BYTES
	needAS   bool                 // the gate also needs LiveKit's ActiveSpeakers
	near     func(time.Time) bool // the author was an active speaker around then (nil: never)
	muted    func() bool          // the publication is muted now (nil: never)
	bare     *atomic.Bool         // the room sends no audio: the segmenter keeps only times (nil: never)
}

// pathCounts are a track's packet counts since the caller last read them (metrics).
type pathCounts struct {
	speech, silence, late, malformed int
	reordered, lost, resyncs         int
	gateSamples                      int
}

func (tr *trackRec) push(p rtpIn, c *pathCounts) []phrase {
	late, reordered, lost, resyncs := tr.rb.Late, tr.rb.Reordered, tr.rb.Lost, tr.rb.Resyncs
	out := tr.feed(tr.rb.Push(p), c)
	c.late += tr.rb.Late - late
	c.reordered += tr.rb.Reordered - reordered
	c.lost += tr.rb.Lost - lost
	c.resyncs += tr.rb.Resyncs - resyncs
	return out
}

// tick releases what the reorder buffer held too long and closes a phrase silent by the wall clock.
func (tr *trackRec) tick(now time.Time, c *pathCounts) []phrase {
	lost := tr.rb.Lost
	out := tr.feed(tr.rb.Tick(now), c)
	c.lost += tr.rb.Lost - lost
	return append(out, tr.seg.Tick(now)...)
}

// flush ends the track: the held packets, then the open phrase.
func (tr *trackRec) flush(c *pathCounts) []phrase {
	lost := tr.rb.Lost
	out := tr.feed(tr.rb.Flush(), c)
	c.lost += tr.rb.Lost - lost
	return append(out, tr.seg.Flush()...)
}

// feed passes packets in order through the speech gate to the segmenter.
func (tr *trackRec) feed(rs []released, c *pathCounts) []phrase {
	tr.seg.SetTimesOnly(tr.bare != nil && tr.bare.Load())
	var out []phrase
	// A muted publication still sends: the client disables the track and Opus DTX keeps
	// refreshing the comfort noise with a frame above the gate every ~400 ms.
	muted := tr.muted != nil && tr.muted()
	for i := range rs {
		x := &rs[i]
		as := tr.near != nil && tr.near(x.At)
		speech := gateSpeech(len(x.Data), tr.gate, tr.needAS, as, muted)
		late, bad, resyncs := tr.seg.Late, tr.seg.Malformed, tr.seg.Resyncs
		out = append(out, tr.seg.Push(packet{TS: x.TS, At: x.At, Data: x.Data, Speech: speech, ActiveSpeaker: as,
			Resync: x.Resync})...)
		if !x.Resync { // a marked restart is already counted by the reorder buffer
			c.resyncs += tr.seg.Resyncs - resyncs
		}
		switch {
		case tr.seg.Late > late:
			c.late++
		case tr.seg.Malformed > bad:
			c.malformed++
		case speech:
			c.speech++
			c.gateSamples += opusSamples(x.Data)
		default:
			c.silence++
		}
	}
	return out
}

func (r *room) join() error {
	cb := lksdk.NewRoomCallback()
	cb.OnTrackPublished = func(pub *lksdk.RemoteTrackPublication, rp *lksdk.RemoteParticipant) { r.maybeSubscribe(pub, rp) }
	cb.OnParticipantConnected = func(rp *lksdk.RemoteParticipant) {
		for _, p := range rp.TrackPublications() {
			if pub, ok := p.(*lksdk.RemoteTrackPublication); ok {
				r.maybeSubscribe(pub, rp)
			}
		}
	}
	cb.OnTrackSubscribed = func(t *webrtc.TrackRemote, pub *lksdk.RemoteTrackPublication, rp *lksdk.RemoteParticipant) {
		r.m.readers.Add(1) // here, not in the goroutine: shutdown waits for the readers
		go r.read(t, pub, rp)
	}
	// A full reconnect is a new session on the SFU and the subscriptions (auto-subscribe is
	// off) are gone with the old one, while the SDK announces no participant or track again.
	cb.OnReconnected = func() {
		r.mu.Lock()
		lk := r.lk
		r.mu.Unlock()
		if lk != nil {
			slog.Info("recorder: reconnected, subscribing again", "room", r.name)
			r.subscribeAll(lk)
		}
	}
	cb.OnActiveSpeakersChanged = r.onSpeakers
	cb.OnParticipantDisconnected = func(rp *lksdk.RemoteParticipant) { r.forgetSpeaker(rp.Identity()) }
	cb.OnDisconnected = func() { r.m.forget(r, "disconnected") }

	jwt := r.token // the API's (hidden, subscribe only, rec:<agent>)
	if jwt == "" {
		tok := auth.NewAccessToken(r.m.cfg.lkKey, r.m.cfg.lkSecret).SetIdentity(r.m.identity).SetName("Recorder").
			SetValidFor(6 * time.Hour).SetVideoGrant(&auth.VideoGrant{RoomJoin: true, Room: r.name, Hidden: true})
		grant := tok.GetGrants().Video
		grant.SetCanSubscribe(true)
		grant.SetCanPublish(false)
		grant.SetCanPublishData(false)
		var err error
		if jwt, err = tok.ToJWT(); err != nil {
			return err
		}
	}
	// Opus only: the recorder never takes RED (it would break the size gate and the Ogg
	// pages); the SFU sends the primary encoding to a subscriber without RED.
	lk, err := lksdk.ConnectToRoomWithToken(r.m.cfg.livekitURL, jwt, cb, lksdk.WithAutoSubscribe(false),
		lksdk.WithCodecs([]livekit.Codec{{Mime: webrtc.MimeTypeOpus}}))
	if err != nil {
		return err
	}
	r.mu.Lock()
	if r.closed { // left (shutdown, a disconnect) while connecting: nobody else would close lk
		r.mu.Unlock()
		lk.Disconnect()
		return errors.New("left while joining")
	}
	r.lk, r.lastSeen = lk, time.Now()
	if r.speech {
		r.m.speech.open(speechKey{rid: r.rid, gen: r.gen.Load()}, r.name, r.lastSeen)
	}
	r.mu.Unlock()
	r.subscribeAll(lk)
	go r.loop()
	return nil
}

func (r *room) subscribeAll(lk *lksdk.Room) {
	for _, rp := range lk.GetRemoteParticipants() {
		for _, p := range rp.TrackPublications() {
			if pub, ok := p.(*lksdk.RemoteTrackPublication); ok {
				r.maybeSubscribe(pub, rp)
			}
		}
	}
}

// maybeSubscribe takes the microphone of a person (ADR-0181 §3.2: no screen audio, no
// cameras, no bots; phone lines only with RECORDER_RECORD_SIP).
func (r *room) maybeSubscribe(pub *lksdk.RemoteTrackPublication, rp *lksdk.RemoteParticipant) {
	if pub.Kind() != lksdk.TrackKindAudio || pub.Source() != livekit.TrackSource_MICROPHONE {
		return
	}
	if _, ok := r.person(rp.Identity(), kindOf(rp), rp.Attributes()); !ok {
		return
	}
	if err := pub.SetSubscribed(true); err != nil {
		slog.Warn("recorder: subscribe", "room", r.name, "identity", rp.Identity(), "err", err)
	}
}

// person tells a recorded author: in the API mode a listed identity, or a phone line where the
// workspace records calls; in the prototype config.person.
func (r *room) person(identity string, kind livekit.ParticipantInfo_Kind, attrs map[string]string) (string, bool) {
	r.mu.Lock()
	allow, sip := r.allow, r.sip
	r.mu.Unlock()
	if allow == nil {
		return r.m.cfg.person(identity, kind, attrs)
	}
	if isBot(attrs) { // the API never lists a bot; a stale list must not let one in either
		return "", false
	}
	switch kind {
	case livekit.ParticipantInfo_SIP:
		return "sip", sip
	case livekit.ParticipantInfo_STANDARD:
		return "user", allow[identity]
	}
	return "", false
}

// setPeople replaces who is recorded (the API's identities) and what is sent of them, and
// subscribes to the newcomers.
func (r *room) setPeople(identities []string, sip, speech, noAudio bool) {
	r.update(0, identities, sip, speech, noAudio)
}

// update is setPeople under a newer generation too (gen > the room's: an assign while already in
// the room). The generation and the mode change in one step: a phrase closing meanwhile is sent
// either as the old generation in its mode or as the new one in its own, never mixed (a phrase
// under a generation without audio would make the API take the room away). The speech window of
// the old generation ends, the new one's starts.
func (r *room) update(gen int64, identities []string, sip, speech, noAudio bool) {
	allow := make(map[string]bool, len(identities))
	for _, id := range identities {
		allow[id] = true
	}
	now := time.Now()
	r.mu.Lock()
	old := r.gen.Load()
	if gen > old {
		r.gen.Store(gen)
	} else {
		gen = old
	}
	if r.noAudio && !noAudio {
		// The room starts giving phrases: what was said before this moment was said in a room
		// that sent no audio (a meeting) and stays unsent — the open phrases too.
		r.audioFrom = now
	}
	dropSIP := r.sip && !sip
	r.allow, r.sip, r.noAudio = allow, sip, noAudio
	r.bare.Store(noAudio)
	lk := r.lk
	was := r.speech
	r.speech = speech
	if lk != nil && !r.closed {
		if was && (!speech || gen != old) {
			r.m.speech.close(speechKey{rid: r.rid, gen: old}, now)
		}
		if speech && (!was || gen != old) {
			r.m.speech.open(speechKey{rid: r.rid, gen: gen}, r.name, now)
		}
	}
	r.mu.Unlock()
	if lk != nil {
		if dropSIP {
			r.unsubscribeSIP(lk)
		}
		r.subscribeAll(lk)
	}
}

// unsubscribeSIP stops listening to the phone lines (the workspace stopped recording calls,
// ADR-0181 §3.2): their readers end and flush the open phrase, said while it still recorded.
func (r *room) unsubscribeSIP(lk *lksdk.Room) {
	for _, rp := range lk.GetRemoteParticipants() {
		if kindOf(rp) != livekit.ParticipantInfo_SIP {
			continue
		}
		for _, p := range rp.TrackPublications() {
			if pub, ok := p.(*lksdk.RemoteTrackPublication); ok && pub.IsSubscribed() {
				if err := pub.SetSubscribed(false); err != nil {
					slog.Warn("recorder: unsubscribe a phone line", "room", r.name, "identity", rp.Identity(), "err", err)
				}
			}
		}
	}
}

// emit hands closed phrases to the writer under the room's current generation — as speech
// spans too where the room reports speech, and only as spans where it takes no audio.
func (r *room) emit(out []phrase, meta phraseMeta) {
	if len(out) == 0 {
		return
	}
	r.mu.Lock()
	meta.Generation = r.gen.Load()
	speech, noAudio, audioFrom := r.speech, r.noAudio, r.audioFrom
	r.mu.Unlock()
	if speech {
		r.spans(out, meta)
	}
	if noAudio {
		return
	}
	if !audioFrom.IsZero() || slices.ContainsFunc(out, func(p phrase) bool { return p.Bare }) {
		// Was a no_audio room: only what started after it began giving audio, and with its audio.
		kept := out[:0:0]
		for i := range out {
			if !out[i].Bare && !out[i].StartedAt.Before(audioFrom) {
				kept = append(kept, out[i])
			}
		}
		if out = kept; len(out) == 0 {
			return
		}
	}
	r.m.emit(out, meta)
}

func (r *room) onSpeakers(ps []lksdk.Participant) {
	r.m.met.speakerUpdates.Inc()
	ids := make([]string, len(ps))
	for i, p := range ps {
		ids[i] = p.Identity()
	}
	r.setSpeakers(ids, time.Now())
}

// speakerKeep: an inactive author's entry is dropped this long after it ended — then it no
// longer counts for activeNear (the window, plus the reorder buffer's hold of older packets).
const speakerKeep = 2 * activeSpeakerWindow

// setSpeakers applies an ActiveSpeakers update: the listed authors are active, the others
// stop; an entry that no longer counts is dropped, so the map holds only recent speakers.
func (r *room) setSpeakers(ids []string, now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for id, s := range r.speakers {
		switch {
		case slices.Contains(ids, id):
		case s.active:
			r.speakers[id] = speaker{active: false, last: now}
		case now.Sub(s.last) > speakerKeep:
			delete(r.speakers, id)
		}
	}
	for _, id := range ids {
		r.speakers[id] = speaker{active: true, last: now}
	}
}

// forgetSpeaker drops a participant that left the room.
func (r *room) forgetSpeaker(identity string) {
	r.mu.Lock()
	delete(r.speakers, identity)
	r.mu.Unlock()
}

func (r *room) activeNear(identity string, at time.Time) bool {
	r.mu.Lock()
	s := r.speakers[identity]
	r.mu.Unlock()
	return s.active || (!s.last.IsZero() && at.Sub(s.last) <= activeSpeakerWindow)
}

func (r *room) read(t *webrtc.TrackRemote, pub *lksdk.RemoteTrackPublication, rp *lksdk.RemoteParticipant) {
	defer r.m.readers.Done() // Add is in OnTrackSubscribed
	identity := rp.Identity()
	kind, _ := r.person(identity, kindOf(rp), rp.Attributes())
	if !strings.EqualFold(t.Codec().MimeType, webrtc.MimeTypeOpus) {
		slog.Warn("recorder: not Opus, skipped", "room", r.name, "identity", identity, "mime", t.Codec().MimeType)
		r.m.met.packets.WithLabelValues("non_opus").Inc()
		_ = pub.SetSubscribed(false)
		return
	}
	// Tracks without the client's gate (a phone line, a publisher without DTX) also need
	// LiveKit's ActiveSpeakers; RECORDER_ACTIVE_SPEAKER_GATE=always|off overrides.
	needAS := r.m.cfg.asGate == "always" || (r.m.cfg.asGate == "auto" && (kind == "sip" || noClientGate(pub.TrackInfo())))
	gate := "size"
	if needAS {
		gate = "size+active_speaker"
	}
	meta := phraseMeta{Room: r.name, Workspace: r.ws, RoomID: r.rid, Identity: identity, Name: rp.Name(), Kind: kind,
		TrackSID: pub.SID(), Gate: gate}
	if u, _, ok := strings.Cut(identity, ":"); ok && kind == "user" {
		meta.UserID = u
	}
	tr := &trackRec{sid: pub.SID(), identity: identity, meta: meta, seg: newSegmenter(r.m.cfg.seg),
		gate: r.m.cfg.sizeGate, needAS: needAS, near: func(at time.Time) bool { return r.activeNear(identity, at) },
		muted: pub.IsMuted, bare: &r.bare}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.tracks[tr.sid] = tr
	r.mu.Unlock()
	r.m.met.tracksSubscribed.Inc()
	r.m.tracks.Add(1)
	slog.Info("recorder: track", "room", r.name, "identity", identity, "track", tr.sid, "gate", gate,
		"fmtp", t.Codec().SDPFmtpLine)
	defer func() {
		r.mu.Lock()
		if r.tracks[tr.sid] == tr { // a resubscription's reader may already hold the sid
			delete(r.tracks, tr.sid)
		}
		r.mu.Unlock()
		r.m.met.tracksSubscribed.Dec()
		r.m.tracks.Add(-1)
		var c pathCounts
		tr.mu.Lock()
		out := tr.flush(&c)
		tr.mu.Unlock()
		r.m.met.path(&c)
		r.emit(out, meta)
	}()
	// One buffer and packet for the track's life (ReadRTP allocates both per packet): the
	// reorder buffer copies what it keeps. ≥ pion's receive MTU (1460).
	buf := make([]byte, 1500)
	var pkt rtp.Packet
	var c pathCounts
	for {
		n, _, err := t.Read(buf)
		if errors.Is(err, io.ErrShortBuffer) {
			r.m.met.path(&pathCounts{malformed: 1})
			continue
		}
		if err != nil {
			return
		}
		if pkt.Unmarshal(buf[:n]) != nil {
			r.m.met.path(&pathCounts{malformed: 1})
			continue
		}
		if len(pkt.Payload) == 0 { // padding
			continue
		}
		tr.mu.Lock()
		out := tr.push(rtpIn{Seq: pkt.SequenceNumber, TS: pkt.Timestamp, SSRC: pkt.SSRC, At: time.Now(), Payload: pkt.Payload}, &c)
		tr.mu.Unlock()
		r.m.met.path(&c)
		r.emit(out, meta)
	}
}

// loop ticks the tracks' wall-clock gap and counts the room's hours until it is left.
func (r *room) loop() {
	t := time.NewTicker(tickEvery)
	defer t.Stop()
	last := time.Now()
	for now := range t.C {
		r.mu.Lock()
		if r.closed {
			r.mu.Unlock()
			return
		}
		lk := r.lk
		tracks := make([]*trackRec, 0, len(r.tracks))
		for _, tr := range r.tracks {
			tracks = append(tracks, tr)
		}
		r.mu.Unlock()
		people := 0
		api := r.m.api != nil
		for _, rp := range lk.GetRemoteParticipants() {
			attrs := rp.Attributes()
			if _, ok := r.m.cfg.person(rp.Identity(), kindOf(rp), attrs); ok || (api && anyone(rp.Identity(), kindOf(rp), attrs)) {
				people++
			}
		}
		if people > 0 {
			r.m.met.roomTime(now.Sub(last))
			r.mu.Lock()
			r.lastSeen = now
			r.mu.Unlock()
		} else if now.Sub(r.seen()) >= leaveGrace {
			r.leave("empty")
			return
		}
		last = now
		var c pathCounts
		for _, tr := range tracks {
			tr.mu.Lock()
			out := tr.tick(now, &c)
			tr.mu.Unlock()
			r.emit(out, tr.meta)
		}
		r.m.met.path(&c)
	}
}

func (r *room) seen() time.Time {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.lastSeen
}

// leave disconnects; the tracks' readers end and flush their open phrases.
func (r *room) leave(why string) {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	lk := r.lk
	clear(r.speakers)
	r.mu.Unlock()
	r.m.forget(r, why)
	if lk != nil {
		lk.Disconnect()
	}
}

// manager finds the rooms to record and holds the recorder's rooms.
type manager struct {
	cfg      config
	identity string
	rs       *lksdk.RoomServiceClient
	spool    *spool
	met      *metrics
	tracks   atomic.Int64
	readers  sync.WaitGroup // track readers: they flush their open phrase on the way out

	mu    sync.Mutex
	rooms map[string]*room

	phrases chan job
	sendMu  sync.RWMutex // guards phrases against a send after shutdown closed it
	stopped bool

	// The API mode (api.go): nil in the prototype.
	api      *apiClient
	draining atomic.Bool // shutting down: phrases go to the spool, not the API
	speech   *speechBuf  // speech times of recorded meetings waiting for their batch (speech.go)
}

type job struct {
	p    phrase
	meta phraseMeta
}

func newManager(cfg config, sp *spool, met *metrics) *manager {
	m := &manager{cfg: cfg, identity: "rec:" + cfg.agentID, spool: sp, met: met, rooms: map[string]*room{},
		phrases: make(chan job, 1024), speech: newSpeechBuf()}
	if cfg.apiURL != "" {
		m.api = newAPIClient(cfg.apiURL, cfg.agentToken)
	} else {
		m.rs = lksdk.NewRoomServiceClient(cfg.livekitURL, cfg.lkKey, cfg.lkSecret)
	}
	return m
}

func (m *manager) emit(out []phrase, meta phraseMeta) {
	if len(out) == 0 {
		return
	}
	m.sendMu.RLock()
	defer m.sendMu.RUnlock()
	for _, p := range out {
		if p.Short {
			m.met.phrases.WithLabelValues("short").Inc()
			m.met.nShort.Add(1)
			continue
		}
		if m.stopped {
			m.met.phrases.WithLabelValues("error").Inc()
			continue
		}
		select {
		case m.phrases <- job{p, meta}:
		default:
			m.met.phrases.WithLabelValues("error").Inc()
			slog.Warn("recorder: writer queue full, phrase dropped", "room", meta.Room, "identity", meta.Identity)
		}
	}
}

// writer stores phrases off the RTP readers' goroutines.
func (m *manager) writer(done chan<- struct{}) {
	defer close(done)
	for j := range m.phrases {
		if m.api != nil {
			m.deliver(j)
			continue
		}
		path, n, err := m.spool.write(&j.p, j.meta)
		switch {
		case errors.Is(err, errSpoolFull):
			m.met.phrases.WithLabelValues("spool_full").Inc()
			slog.Warn("recorder: spool full, phrase dropped", "room", j.meta.Room, "max_mb", m.cfg.spoolMaxMB)
		case err != nil:
			m.met.phrases.WithLabelValues("error").Inc()
			slog.Error("recorder: write phrase", "room", j.meta.Room, "err", err)
		default:
			m.met.stored(j.p.Duration(), n)
			m.met.spoolBytes.Set(float64(m.spool.Size()))
			slog.Debug("recorder: phrase", "path", path, "ms", j.p.Duration().Milliseconds())
		}
	}
}

func (m *manager) forget(r *room, why string) {
	m.mu.Lock()
	left := m.rooms[r.name] == r
	if left {
		delete(m.rooms, r.name)
		m.met.roomsRecording.Set(float64(len(m.rooms)))
		slog.Info("recorder: left", "room", r.name, "why", why)
	}
	m.mu.Unlock()
	r.mu.Lock()
	r.closed = true
	if r.speech {
		m.speech.close(speechKey{rid: r.rid, gen: r.gen.Load()}, time.Now())
	}
	r.mu.Unlock()
	if left && m.api != nil {
		m.api.event(recorderwire.Event{Op: recorderwire.OpLeft, Room: r.rid, Generation: r.gen.Load(), Why: why})
	}
}

func (m *manager) roomCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.rooms)
}

// run polls LiveKit for the configured rooms with people in them until ctx ends.
func (m *manager) run(ctx context.Context) {
	t := time.NewTicker(m.cfg.poll)
	defer t.Stop()
	for {
		m.poll(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (m *manager) poll(ctx context.Context) {
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	res, err := m.rs.ListRooms(cctx, &livekit.ListRoomsRequest{})
	if err != nil {
		slog.Warn("recorder: list rooms", "err", err)
		return
	}
	for _, lr := range res.GetRooms() {
		ws, rid, ok := m.cfg.match(lr.GetName())
		if !ok || lr.GetNumParticipants() == 0 {
			continue
		}
		m.mu.Lock()
		_, in := m.rooms[lr.GetName()]
		full := len(m.rooms) >= m.cfg.maxRooms
		m.mu.Unlock()
		if in {
			continue
		}
		ps, err := m.rs.ListParticipants(cctx, &livekit.ListParticipantsRequest{Room: lr.GetName()})
		if err != nil {
			slog.Warn("recorder: list participants", "room", lr.GetName(), "err", err)
			continue
		}
		people := 0
		for _, p := range ps.GetParticipants() {
			if _, ok := m.cfg.person(p.GetIdentity(), p.GetKind(), p.GetAttributes()); ok {
				people++
			}
		}
		if people == 0 {
			continue
		}
		if full {
			m.met.joins.WithLabelValues("full").Inc()
			slog.Warn("recorder: RECORDER_MAX_ROOMS reached", "room", lr.GetName(), "max", m.cfg.maxRooms)
			continue
		}
		r := &room{name: lr.GetName(), ws: ws, rid: rid, m: m, tracks: map[string]*trackRec{}, speakers: map[string]speaker{}}
		m.mu.Lock()
		m.rooms[r.name] = r
		m.met.roomsRecording.Set(float64(len(m.rooms)))
		m.mu.Unlock()
		go func() {
			if err := r.join(); err != nil {
				m.met.joins.WithLabelValues("error").Inc()
				slog.Warn("recorder: join", "room", r.name, "err", err)
				m.forget(r, "join failed")
				return
			}
			m.met.joins.WithLabelValues("ok").Inc()
			slog.Info("recorder: joined", "room", r.name, "people", people)
		}()
	}
}

// closeAll leaves every room (process exit = leave all rooms, ADR-0181 §10).
func (m *manager) closeAll() {
	m.mu.Lock()
	all := make([]*room, 0, len(m.rooms))
	for _, r := range m.rooms {
		all = append(all, r)
	}
	m.mu.Unlock()
	for _, r := range all {
		r.leave("shutdown")
	}
}

// noClientGate: the publisher sends without DTX (the musician mode ADR-0052, a bot, a foreign
// client), so a quiet room still comes in full frames and only ActiveSpeakers tells speech.
func noClientGate(ti *livekit.TrackInfo) bool {
	if ti.GetDisableDtx() { //nolint:staticcheck // older clients set only this
		return true
	}
	for _, f := range ti.GetAudioFeatures() {
		if f == livekit.AudioTrackFeature_TF_NO_DTX || f == livekit.AudioTrackFeature_TF_STEREO {
			return true
		}
	}
	return false
}

// kindOf is the participant's kind in the protocol's type (the SDK widens it to int).
func kindOf(rp *lksdk.RemoteParticipant) livekit.ParticipantInfo_Kind {
	return livekit.ParticipantInfo_Kind(rp.Kind()) //nolint:gosec // a protocol enum value
}

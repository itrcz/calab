package main

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/livekit/protocol/auth"
	"github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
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

	mu       sync.Mutex
	allow    map[string]bool
	sip      bool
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

type trackRec struct {
	sid      string
	identity string
	meta     phraseMeta
	mu       sync.Mutex
	seg      *segmenter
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
	if _, ok := r.person(rp.Identity(), kindOf(rp)); !ok {
		return
	}
	if err := pub.SetSubscribed(true); err != nil {
		slog.Warn("recorder: subscribe", "room", r.name, "identity", rp.Identity(), "err", err)
	}
}

// person tells a recorded author: in the API mode a listed identity, or a phone line where the
// workspace records calls; in the prototype config.person.
func (r *room) person(identity string, kind livekit.ParticipantInfo_Kind) (string, bool) {
	r.mu.Lock()
	allow, sip := r.allow, r.sip
	r.mu.Unlock()
	if allow == nil {
		return r.m.cfg.person(identity, kind)
	}
	switch kind {
	case livekit.ParticipantInfo_SIP:
		return "sip", sip
	case livekit.ParticipantInfo_STANDARD:
		return "user", allow[identity]
	}
	return "", false
}

// setPeople replaces who is recorded (the API's identities) and subscribes to the newcomers.
func (r *room) setPeople(identities []string, sip bool) {
	allow := make(map[string]bool, len(identities))
	for _, id := range identities {
		allow[id] = true
	}
	r.mu.Lock()
	r.allow, r.sip = allow, sip
	lk := r.lk
	r.mu.Unlock()
	if lk != nil {
		r.subscribeAll(lk)
	}
}

// emit hands closed phrases to the writer under the room's current generation.
func (r *room) emit(out []phrase, meta phraseMeta) {
	meta.Generation = r.gen.Load()
	r.m.emit(out, meta)
}

func (r *room) onSpeakers(ps []lksdk.Participant) {
	r.m.met.speakerUpdates.Inc()
	now := time.Now()
	in := make(map[string]bool, len(ps))
	for _, p := range ps {
		in[p.Identity()] = true
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for id, s := range r.speakers {
		if s.active && !in[id] {
			r.speakers[id] = speaker{active: false, last: now}
		}
	}
	for id := range in {
		r.speakers[id] = speaker{active: true, last: now}
	}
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
	kind, _ := r.person(identity, kindOf(rp))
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
	tr := &trackRec{sid: pub.SID(), identity: identity, meta: meta, seg: newSegmenter(r.m.cfg.seg)}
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
		tr.mu.Lock()
		out := tr.seg.Flush()
		tr.mu.Unlock()
		r.emit(out, meta)
	}()
	for {
		pkt, _, err := t.ReadRTP()
		if err != nil {
			return
		}
		if len(pkt.Payload) == 0 { // padding
			continue
		}
		at := time.Now()
		as := r.activeNear(identity, at)
		speech := gateSpeech(len(pkt.Payload), r.m.cfg.sizeGate, needAS, as)
		tr.mu.Lock()
		late, bad := tr.seg.Late, tr.seg.Malformed
		out := tr.seg.Push(packet{TS: pkt.Timestamp, At: at, Data: pkt.Payload, Speech: speech, ActiveSpeaker: as})
		switch {
		case tr.seg.Late > late:
			r.m.met.packet("late")
		case tr.seg.Malformed > bad:
			r.m.met.packet("malformed")
		case speech:
			r.m.met.packet("speech")
			r.m.met.gateSeconds.Add(durationOf(opusSamples(pkt.Payload)).Seconds())
		default:
			r.m.met.packet("silence")
		}
		tr.mu.Unlock()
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
			if _, ok := r.m.cfg.person(rp.Identity(), kindOf(rp)); ok || (api && anyone(rp.Identity(), kindOf(rp))) {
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
		for _, tr := range tracks {
			tr.mu.Lock()
			out := tr.seg.Tick(now)
			tr.mu.Unlock()
			r.emit(out, tr.meta)
		}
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
}

type job struct {
	p    phrase
	meta phraseMeta
}

func newManager(cfg config, sp *spool, met *metrics) *manager {
	m := &manager{cfg: cfg, identity: "rec:" + cfg.agentID, spool: sp, met: met, rooms: map[string]*room{},
		phrases: make(chan job, 1024)}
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
			if _, ok := m.cfg.person(p.GetIdentity(), p.GetKind()); ok {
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

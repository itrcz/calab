package conversations

import (
	"context"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/recorderwire"
	"github.com/calaba/calaba/server/internal/voice"
)

// unownedAlert: a room that should be recorded and has had no recorder this long counts in
// calaba_crr_unowned_rooms (ADR-0181 §4).
const unownedAlert = time.Minute

// RecorderTokenTTL bounds the recorder's LiveKit token: it only connects with it (LiveKit
// refreshes the session's token itself); a new join comes with a new assign.
const RecorderTokenTTL = 6 * time.Hour

// person is someone in the voice of a room (their connected devices).
type person struct {
	joined     time.Time
	identities []string
}

// sweep is one pass of the sweeper, under the advisory lock of its transaction.
type sweep struct {
	s    *Service
	ctx  context.Context
	q    *sqlc.Queries
	now  time.Time
	cmds []recorderwire.Command
	// closed: the conversations this pass closed (ROOM_CONVERSATION after the commit).
	closed []uuid.UUID

	voices map[uuid.UUID]map[uuid.UUID]map[uuid.UUID]*person // workspace → room → user → person
	envs   map[uuid.UUID]*crr.Env                            // nil entry: not a workspace
	people map[uuid.UUID]map[uuid.UUID]sqlc.CrrPeopleRow     // workspace → user → bot / guest
	calls  map[uuid.UUID]bool
}

type wanted struct {
	ws     uuid.UUID
	humans map[uuid.UUID]*person
	// audio: mode A — the recorder sends phrases. speech: a recording of ADR-0025 is in progress
	// and CRR_MEETING_SPEECH is on — the recorder sends speech times (ADR-0181 addendum
	// 2026-12-08). At least one of them.
	audio, speech bool
}

// Sweep is one pass of the sweeper (ADR-0181 §4, §5.4, §6.4, §10): housekeeping of the queue
// and conversations, then the leases — the rooms to record get a recorder, the rooms whose
// recording went off (or all of them with CRR_ENABLED=off) are taken back — and presence. One
// replica at a time; the others skip the pass.
func (s *Service) Sweep(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	sw := &sweep{s: s, ctx: ctx, now: time.Now(), voices: map[uuid.UUID]map[uuid.UUID]map[uuid.UUID]*person{},
		envs: map[uuid.UUID]*crr.Env{}, people: map[uuid.UUID]map[uuid.UUID]sqlc.CrrPeopleRow{}, calls: map[uuid.UUID]bool{}}
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		ok, err := q.CrrTryLockNamed(ctx, "crr_sweep")
		if err != nil || !ok {
			return err
		}
		sw.q = q
		return sw.run()
	})
	if err != nil {
		if ctx.Err() == nil {
			slog.WarnContext(ctx, "crr: sweep", "err", err)
		}
		return
	}
	for _, c := range sw.cmds {
		s.send(ctx, c)
	}
	s.Notify(ctx, sw.closed...)
}

func (sw *sweep) run() error {
	s, q, ctx := sw.s, sw.q, sw.ctx
	if err := q.CrrExpireASRLeases(ctx); err != nil {
		return err
	}
	if err := q.CrrDeleteStaleAgents(ctx); err != nil {
		return err
	}
	closed, err := q.CrrCloseIdleConversations(ctx, s.cfg.Gap.Seconds())
	if err != nil {
		return err
	}
	metricConversations.WithLabelValues("closed").Add(float64(len(closed)))
	sw.closed = closed
	if err := q.CrrClosePresenceOfClosed(ctx); err != nil {
		return err
	}
	if err := q.CrrStartTranscribing(ctx); err != nil {
		return err
	}
	gate := s.policy.Gate()
	if !gate.Enabled { // the kill switch: every room back (ADR-0181 §10)
		held, err := q.CrrHeldLeases(ctx)
		if err != nil {
			return err
		}
		for _, room := range held {
			if err := sw.revoke(room); err != nil {
				return err
			}
		}
		metricLeased.Set(0)
		s.trackUnowned(nil)
		return sw.presence()
	}
	want, err := sw.wanted(gate)
	if err != nil {
		return err
	}
	live, err := q.CrrLiveLeases(ctx)
	if err != nil {
		return err
	}
	leases := make(map[uuid.UUID]sqlc.CrrLiveLeasesRow, len(live))
	for _, l := range live {
		audio, speech := false, false
		if w, ok := want[l.RoomID]; ok {
			audio, speech = w.audio, w.speech
		} else if audio, speech, err = sw.recordable(l.RoomID); err != nil {
			return err
		}
		// Off, or between phrases and speech times only: a new generation (the tails of the
		// old one are judged by its audio); the room is assigned again at the next pass, so
		// the tails arrive while the lease still tells what the old generation was.
		if (!audio && !speech) || audio != l.Audio {
			if err := sw.revoke(l.RoomID); err != nil {
				return err
			}
			delete(want, l.RoomID)
			continue
		}
		// Recorded, nobody in the voice: the recorder leaves by itself after its last person.
		leases[l.RoomID] = l
	}
	agents, err := q.CrrLiveAgents(ctx, agentAlive.Seconds())
	if err != nil {
		return err
	}
	var unowned, incapable []uuid.UUID
	rooms := make([]uuid.UUID, 0, len(want))
	for id := range want {
		rooms = append(rooms, id)
	}
	slices.SortFunc(rooms, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	for _, rid := range rooms {
		w := want[rid]
		ids, err := sw.identities(w)
		if err != nil {
			return err
		}
		if l, ok := leases[rid]; ok {
			if s.markSent(rid, ids.key()) {
				sw.cmds = append(sw.cmds, recorderwire.Command{Op: recorderwire.OpIdentities, Agent: l.AgentID, Room: rid.String(),
					Generation: l.Generation, Identities: ids.list, SIP: ids.sip, Speech: ids.speech, NoAudio: ids.noAudio})
			}
			continue
		}
		agent := pickAgent(agents, w)
		if agent < 0 || s.Token == nil {
			unowned = append(unowned, rid)
			if !w.audio && s.Token != nil && pickAgent(agents, wanted{audio: true}) >= 0 {
				incapable = append(incapable, rid) // only recorders without no_audio are live
			}
			continue
		}
		gen, err := q.CrrAssignLease(ctx, sqlc.CrrAssignLeaseParams{RoomID: rid, AgentID: agents[agent].AgentID, TtlSeconds: recorderwire.LeaseTTL,
			Audio: w.audio})
		if db.IsNotFound(err) { // taken meanwhile
			continue
		}
		if err != nil {
			return err
		}
		lkRoom := voice.RoomName(w.ws, rid)
		tok, err := s.Token(lkRoom, agents[agent].AgentID)
		if err != nil {
			return err
		}
		agents[agent].Leased++
		leases[rid] = sqlc.CrrLiveLeasesRow{RoomID: rid, AgentID: agents[agent].AgentID, Generation: gen, Audio: w.audio}
		s.markSent(rid, ids.key())
		sw.cmds = append(sw.cmds, recorderwire.Command{Op: recorderwire.OpAssign, Agent: agents[agent].AgentID, Room: rid.String(),
			Generation: gen, LiveKitRoom: lkRoom, Token: tok, Identities: ids.list, SIP: ids.sip, Speech: ids.speech, NoAudio: ids.noAudio})
		slog.InfoContext(ctx, "crr: room assigned", "room", rid, "agent", agents[agent].AgentID, "generation", gen,
			"audio", w.audio, "speech", w.speech)
	}
	metricLeased.Set(float64(len(leases)))
	s.trackUnowned(unowned)
	s.trackIncapable(incapable)
	return sw.presence()
}

// pickAgent is the least loaded live agent with room to spare (capacity 0 = unbounded) that can
// record w; -1 none. A meeting room (no audio) needs an agent with recorderwire.CapNoAudio — an
// older one would send its phrases; a mode A room with a recording in progress prefers one (an
// older one records it as mode A without the speech times).
func pickAgent(agents []sqlc.CrrLiveAgentsRow, w wanted) int {
	best, load, able := -1, int32(0), false
	for i, a := range agents {
		if a.Capacity > 0 && a.Leased >= a.Capacity {
			continue
		}
		if !w.audio && !a.NoAudio {
			continue
		}
		better := best < 0 || a.Leased < load
		if w.speech && best >= 0 && able != a.NoAudio {
			better = a.NoAudio
		}
		if better {
			best, load, able = i, a.Leased, a.NoAudio
		}
	}
	return best
}

// trackIncapable counts the meeting rooms left without a recorder because no live one understands
// no_audio (a rollout with older recorders: their names stay on the clients' timeline) and logs a
// room once when it starts waiting.
func (s *Service) trackIncapable(rooms []uuid.UUID) {
	s.mu.Lock()
	defer s.mu.Unlock()
	seen := make(map[uuid.UUID]bool, len(rooms))
	for _, r := range rooms {
		seen[r] = true
		if !s.incapable[r] {
			s.incapable[r] = true
			slog.Warn("crr: a recorded meeting has no recorder with no_audio, left on the clients' timeline", "room", r)
		}
	}
	for r := range s.incapable {
		if !seen[r] {
			delete(s.incapable, r)
		}
	}
	metricIncapable.Set(float64(len(rooms)))
}

func (s *Service) incapableRooms() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.incapable)
}

func (s *Service) trackUnowned(rooms []uuid.UUID) {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	seen := make(map[uuid.UUID]bool, len(rooms))
	n := 0
	for _, r := range rooms {
		seen[r] = true
		since, ok := s.unowned[r]
		if !ok {
			since = now
			s.unowned[r] = now
		}
		if now.Sub(since) >= unownedAlert {
			n++
		}
	}
	for r := range s.unowned {
		if !seen[r] {
			delete(s.unowned, r)
		}
	}
	metricUnowned.Set(float64(n))
}

// resendIdentities: the identities of a recorded room are sent again this long after the last
// time even when they did not change — commands travel by pub/sub and may be lost, and the
// recorder must not keep a stale list of who is recorded.
const resendIdentities = 30 * time.Second

// sentIDs is what a room's agent was last told about who is recorded, and when.
type sentIDs struct {
	key string
	at  time.Time
}

// markSent remembers the identities sent for a room; false when they are what was sent last
// (by any replica, see noteCommand) and not long ago.
func (s *Service) markSent(room uuid.UUID, key string) bool {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if last, ok := s.sent[room]; ok && last.key == key && now.Sub(last.at) < resendIdentities {
		return false
	}
	s.sent[room] = sentIDs{key: key, at: now}
	return true
}

// noteCommand keeps the replica's memory of what the agents were told equal to what any replica
// sent: the sweeper's lock moves between replicas, and a replica comparing with its own older
// send would skip a change back to it (a person who left and came back would not be recorded).
// Every replica hears every command on the channel.
func (s *Service) noteCommand(cmd recorderwire.Command) {
	room, err := uuid.Parse(cmd.Room)
	if err != nil {
		return
	}
	switch cmd.Op {
	case recorderwire.OpAssign, recorderwire.OpIdentities:
		key := identitySet{list: cmd.Identities, sip: cmd.SIP, speech: cmd.Speech, noAudio: cmd.NoAudio}.key()
		s.mu.Lock()
		s.sent[room] = sentIDs{key: key, at: time.Now()}
		s.mu.Unlock()
	case recorderwire.OpRevoke:
		s.forgetSent(room)
	}
}

func (s *Service) forgetSent(room uuid.UUID) {
	s.mu.Lock()
	delete(s.sent, room)
	s.mu.Unlock()
}

func (sw *sweep) revoke(room uuid.UUID) error {
	old, err := sw.q.CrrRevokeLease(sw.ctx, room)
	if db.IsNotFound(err) {
		return nil
	}
	if err != nil {
		return err
	}
	sw.s.forgetSent(room)
	sw.cmds = append(sw.cmds, recorderwire.Command{Op: recorderwire.OpRevoke, Agent: old.AgentID, Room: room.String(), Generation: old.Generation})
	slog.InfoContext(sw.ctx, "crr: room revoked", "room", room, "agent", old.AgentID, "generation", old.Generation)
	return nil
}

// wanted are the rooms to record now, with at least one person (not a bot) connected to the
// voice: mode A on (crr.Mode) — phrases; a recording of ADR-0025 in progress with
// CRR_MEETING_SPEECH on — speech times (ADR-0181 addendum 2026-12-08: like mode B, it needs
// neither the workspace key nor the plan).
func (sw *sweep) wanted(gate crr.Gate) (map[uuid.UUID]wanted, error) {
	out := map[uuid.UUID]wanted{}
	wss, err := sw.s.voice.Workspaces(sw.ctx)
	if err != nil {
		return nil, err
	}
	allowed := wss[:0]
	for _, ws := range wss {
		if gate.Allows(ws) {
			allowed = append(allowed, ws)
		}
	}
	if len(allowed) == 0 {
		return out, nil
	}
	// One query tells the workspaces whose key is on, one the rooms being recorded; the others
	// (most of those with a call) cost nothing more.
	keyedList, err := sw.q.CrrKeyedWorkspaces(sw.ctx, allowed)
	if err != nil {
		return nil, err
	}
	keyed := make(map[uuid.UUID]bool, len(keyedList))
	for _, ws := range keyedList {
		keyed[ws] = true
	}
	recording, recordingWS := map[uuid.UUID]bool{}, map[uuid.UUID]bool{}
	if sw.s.cfg.MeetingSpeech {
		rows, err := sw.q.CrrRecordingRooms(sw.ctx, allowed)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			recording[r.RoomID], recordingWS[r.WorkspaceID] = true, true
		}
	}
	for _, ws := range allowed {
		if !keyed[ws] && !recordingWS[ws] {
			continue
		}
		rooms, err := sw.voiceRooms(ws)
		if err != nil {
			return nil, err
		}
		modeA := false
		if keyed[ws] && len(rooms) > 0 {
			env, err := sw.env(ws)
			if err != nil {
				return nil, err
			}
			modeA = env != nil && env.Workspace.Enabled && env.PlanAllows
		}
		for rid, in := range rooms {
			w := wanted{ws: ws, speech: recording[rid]}
			if modeA {
				if w.audio, err = sw.continuous(rid); err != nil {
					return nil, err
				}
			}
			if !w.audio && !w.speech {
				continue
			}
			if w.humans, err = sw.humans(ws, in); err != nil {
				return nil, err
			}
			if len(w.humans) > 0 {
				out[rid] = w
			}
		}
	}
	return out, nil
}

// continuous reports whether a room is in mode A now.
func (sw *sweep) continuous(rid uuid.UUID) (bool, error) {
	room, err := sw.q.GetRoom(sw.ctx, rid)
	if db.IsNotFound(err) || (err == nil && room.WorkspaceID == nil) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	env, err := sw.env(*room.WorkspaceID)
	if err != nil || env == nil {
		return false, err
	}
	return crr.RoomMode(room, *env) == v1.RecordingMode_RECORDING_MODE_CONTINUOUS, nil
}

// recordable reports what the recorder does in a room now, whoever is in it: phrases (mode A),
// speech times (a recording in progress, CRR_MEETING_SPEECH on).
func (sw *sweep) recordable(rid uuid.UUID) (audio, speech bool, err error) {
	room, err := sw.q.GetRoom(sw.ctx, rid)
	if db.IsNotFound(err) || (err == nil && room.WorkspaceID == nil) {
		return false, false, nil
	}
	if err != nil {
		return false, false, err
	}
	env, err := sw.env(*room.WorkspaceID)
	if err != nil || env == nil {
		return false, false, err
	}
	audio = crr.RoomMode(room, *env) == v1.RecordingMode_RECORDING_MODE_CONTINUOUS
	if sw.s.cfg.MeetingSpeech && env.Gate.Allows(*room.WorkspaceID) {
		if speech, err = sw.q.CrrRoomRecording(sw.ctx, rid); err != nil {
			return false, false, err
		}
	}
	return audio, speech, nil
}

func (sw *sweep) env(ws uuid.UUID) (*crr.Env, error) {
	if e, ok := sw.envs[ws]; ok {
		return e, nil
	}
	w, err := sw.q.GetWorkspace(sw.ctx, ws)
	if db.IsNotFound(err) { // a DM call's voice scope, a deleted workspace
		sw.envs[ws] = nil
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	e := sw.s.policy.EnvOf(sw.ctx, w)
	sw.envs[ws] = &e
	return &e, nil
}

// voiceRooms are the connected people of a workspace's voice rooms (pending devices are not in
// the room yet).
func (sw *sweep) voiceRooms(ws uuid.UUID) (map[uuid.UUID]map[uuid.UUID]*person, error) {
	if v, ok := sw.voices[ws]; ok {
		return v, nil
	}
	sessions, err := sw.s.voice.List(sw.ctx, ws)
	if err != nil {
		return nil, err
	}
	out := map[uuid.UUID]map[uuid.UUID]*person{}
	for _, st := range sessions {
		if st.Pending || voice.IsDM(ws, st.RoomID) {
			continue
		}
		room := out[st.RoomID]
		if room == nil {
			room = map[uuid.UUID]*person{}
			out[st.RoomID] = room
		}
		joined := time.UnixMilli(st.JoinedAt)
		p := room[st.UserID]
		if p == nil {
			p = &person{joined: joined}
			room[st.UserID] = p
		}
		if joined.Before(p.joined) {
			p.joined = joined
		}
		p.identities = append(p.identities, voice.Identity(st.UserID, st.SessionID))
	}
	sw.voices[ws] = out
	return out, nil
}

// peopleOf returns who of users are bots and guests in the workspace.
func (sw *sweep) peopleOf(ws uuid.UUID, users []uuid.UUID) (map[uuid.UUID]sqlc.CrrPeopleRow, error) {
	known := sw.people[ws]
	if known == nil {
		known = map[uuid.UUID]sqlc.CrrPeopleRow{}
		sw.people[ws] = known
	}
	var miss []uuid.UUID
	for _, u := range users {
		if _, ok := known[u]; !ok {
			miss = append(miss, u)
		}
	}
	if len(miss) > 0 {
		rows, err := sw.q.CrrPeople(sw.ctx, sqlc.CrrPeopleParams{WorkspaceID: ws, Ids: miss})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			known[r.ID] = r
		}
	}
	return known, nil
}

// humans drops the bots (and unknown accounts) of a room's people (ADR-0181 §3.2, §8).
func (sw *sweep) humans(ws uuid.UUID, in map[uuid.UUID]*person) (map[uuid.UUID]*person, error) {
	users := make([]uuid.UUID, 0, len(in))
	for u := range in {
		users = append(users, u)
	}
	known, err := sw.peopleOf(ws, users)
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID]*person, len(in))
	for u, p := range in {
		if r, ok := known[u]; ok && !r.IsBot {
			out[u] = p
		}
	}
	return out, nil
}

type identitySet struct {
	list            []string
	sip             bool
	speech, noAudio bool // the command's mode (recorderwire.Command)
}

func (i identitySet) key() string {
	k := strings.Join(i.list, ",")
	if i.sip {
		k += ";sip"
	}
	if i.speech {
		k += ";speech"
	}
	if i.noAudio {
		k += ";no_audio"
	}
	return k
}

func (sw *sweep) identities(w wanted) (identitySet, error) {
	var out identitySet
	for _, p := range w.humans {
		out.list = append(out.list, p.identities...)
	}
	slices.Sort(out.list)
	calls, ok := sw.calls[w.ws]
	if !ok {
		var err error
		if calls, err = sw.q.CrrRecordsCalls(sw.ctx, w.ws); err != nil {
			return out, err
		}
		sw.calls[w.ws] = calls
	}
	out.sip = calls
	out.speech, out.noAudio = w.speech, !w.audio
	return out, nil
}

// presence keeps crr_presence of the open conversations equal to who is in their rooms' voice
// (the voice hook does it at once; this pass repairs what a lost event or another path missed).
func (sw *sweep) presence() error {
	open, err := sw.q.CrrOpenConversations(sw.ctx)
	if err != nil || len(open) == 0 {
		return err
	}
	rooms := make([]uuid.UUID, len(open))
	for i, c := range open {
		rooms[i] = c.RoomID
	}
	rows, err := sw.q.CrrOpenPresenceOfRoom(sw.ctx, rooms)
	if err != nil {
		return err
	}
	present := map[uuid.UUID]map[uuid.UUID]bool{}
	for _, r := range rows {
		if present[r.ConversationID] == nil {
			present[r.ConversationID] = map[uuid.UUID]bool{}
		}
		if r.UserID != nil {
			present[r.ConversationID][*r.UserID] = true
		}
	}
	for _, c := range open {
		vr, err := sw.voiceRooms(c.WorkspaceID)
		if err != nil {
			return err
		}
		humans, err := sw.humans(c.WorkspaceID, vr[c.RoomID])
		if err != nil {
			return err
		}
		known := sw.people[c.WorkspaceID]
		for u, p := range humans {
			if present[c.ID][u] {
				continue
			}
			if err := sw.q.CrrOpenPresence(sw.ctx, sqlc.CrrOpenPresenceParams{ConversationID: c.ID, UserID: u,
				JoinedAt: p.joined, External: known[u].Guest}); err != nil {
				return err
			}
		}
		for u := range present[c.ID] {
			if _, ok := humans[u]; ok {
				continue
			}
			if err := sw.q.CrrClosePresence(sw.ctx, sqlc.CrrClosePresenceParams{LeftAt: sw.now, ConversationID: c.ID, UserID: u}); err != nil {
				return err
			}
		}
	}
	return nil
}

// VoiceChanged is the voice hook (rtc.Service.OnVoiceChange): a person who leaves or enters a
// room with an open conversation closes or opens their presence at once (ADR-0181 §6.4: who
// heard what), and the sweeper runs now so the recorder learns who is in the room.
func (s *Service) VoiceChanged(ctx context.Context, ws uuid.UUID, c voice.Change) {
	if !s.policy.Gate().Allows(ws) {
		return
	}
	from, to := voiceRoom(c.Before), voiceRoom(c.After)
	if from == to {
		return
	}
	uid, err := uuid.Parse(c.After.GetUserId())
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	now := time.Now()
	if from != uuid.Nil {
		if conv, err := s.db.Q.CrrOpenConversationOf(ctx, from); err == nil {
			// Closing narrows who heard what: never held back by the request's write boundary.
			if err := s.write(db.WithoutAdmission(ctx), func(q *sqlc.Queries) error {
				return q.CrrClosePresence(ctx, sqlc.CrrClosePresenceParams{LeftAt: now, ConversationID: conv.ID, UserID: uid})
			}); err != nil {
				slog.WarnContext(ctx, "crr: close presence", "conversation", conv.ID, "err", err)
			}
		}
	}
	if to != uuid.Nil {
		if conv, err := s.db.Q.CrrOpenConversationOf(ctx, to); err == nil {
			rows, err := s.db.Q.CrrPeople(ctx, sqlc.CrrPeopleParams{WorkspaceID: ws, Ids: []uuid.UUID{uid}})
			if err == nil && len(rows) == 1 && !rows[0].IsBot {
				if err := s.write(ctx, func(q *sqlc.Queries) error {
					return q.CrrOpenPresence(ctx, sqlc.CrrOpenPresenceParams{ConversationID: conv.ID, UserID: uid,
						JoinedAt: now, External: rows[0].Guest})
				}); err != nil {
					slog.WarnContext(ctx, "crr: open presence", "conversation", conv.ID, "err", err)
				}
			}
		}
	}
	s.Kick()
}

// voiceRoom is the room a voice state is connected to (uuid.Nil: none, or still connecting).
func voiceRoom(st *v1.VoiceState) uuid.UUID {
	if st == nil || st.GetRoomId() == "" || st.GetPending() {
		return uuid.Nil
	}
	id, err := uuid.Parse(st.GetRoomId())
	if err != nil {
		return uuid.Nil
	}
	return id
}

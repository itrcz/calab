// Package recorderwire is the internal contract between the API and the room recorder
// (cmd/recorder, ADR-0181 §3–§4): JSON frames on the recorder's outgoing WebSocket
// GET /api/internal/recorder-agent (one frame per text message), the phrase upload
// PUT /api/internal/recorder/phrases/{id} and the speech times of recorded meetings
// POST /api/internal/recorder/speech/{batch} (ADR-0181 addendum 2026-12-08). Both sides are Go in this module, so the frames are
// plain structs (no proto contract for clients); the package has no dependencies, so the
// recorder does not link the API's packages.
package recorderwire

// Paths on the API, authenticated with "Authorization: Bearer <RECORDER_AGENT_TOKEN>".
const (
	AgentPath = "/api/internal/recorder-agent"
	// PhrasesPath + "<phrase id>": PUT one phrase (Ogg/Opus body, the headers below); the id is
	// the recorder's uuidv7, the upload is idempotent by it.
	PhrasesPath = "/api/internal/recorder/phrases/"
	// SpeechPath + "<batch id>": POST one SpeechBatch (JSON); the id is the recorder's uuidv7, the
	// upload is idempotent by it. Answers as a phrase's (below).
	SpeechPath = "/api/internal/recorder/speech/"
)

// Headers of a phrase upload.
const (
	HeaderGeneration = "X-Recorder-Generation" // the lease generation the phrase was recorded under
	HeaderRoom       = "X-Recorder-Room"       // the Calaba room id
	HeaderIdentity   = "X-Recorder-Identity"   // the author's LiveKit identity
	HeaderKind       = "X-Recorder-Kind"       // user | sip
	HeaderTrack      = "X-Recorder-Track"      // the track sid
	HeaderStartedAt  = "X-Recorder-Started-At" // RFC 3339 with nanoseconds, the recorder's clock
	HeaderDuration   = "X-Recorder-Duration-Ms"
)

// Answers of a phrase upload besides 2xx (stored, or already stored): 409 = stale (the generation
// lost the room: the recorder leaves it and drops the phrase), 400/413/422 = a phrase the API will
// never take (dropped), 503 = recording is off or the API cannot store now (spool and retry).

// Commands of the API.
const (
	// OpAssign: record Room (LiveKitRoom, joining with Token at the recorder's LIVEKIT_URL) under
	// Generation; only the microphones of Identities.
	OpAssign = "assign"
	// OpRevoke: stop recording Room (its Generation lost it); open phrases are cut now and sent.
	OpRevoke = "revoke"
	// OpIdentities: the people of a recorded Room changed.
	OpIdentities = "identities"
)

// Events of the recorder.
const (
	// OpHello: after connecting — Agent, Capacity, Capabilities and the Rooms it is still in.
	OpHello = "hello"
	// OpRenew: every RenewEvery — the Rooms it records; the API renews their leases.
	OpRenew = "renew"
	// OpLeft: out of Room (its last person left, the room closed, a join failed).
	OpLeft = "left"
)

// Lease is a room the recorder holds and the generation it holds it under.
type Lease struct {
	Room       string `json:"room"`
	Generation int64  `json:"generation"`
}

// Command is a frame API → recorder. Agent addresses it (the API delivers commands through a
// channel shared by its replicas).
type Command struct {
	Op          string   `json:"op"`
	Agent       string   `json:"agent"`
	Room        string   `json:"room"`
	Generation  int64    `json:"generation"`
	LiveKitRoom string   `json:"livekit_room,omitempty"`
	Token       string   `json:"token,omitempty"`
	Identities  []string `json:"identities,omitempty"`
	// SIP: phone lines of the room are recorded too (ADR-0181 §3.2: the workspace records calls).
	SIP bool `json:"sip,omitempty"`
	// Speech: report the speech times of the recorded identities (SpeechPath) — a recording of
	// ADR-0025 is in progress in the room (ADR-0181 addendum 2026-12-08).
	Speech bool `json:"speech,omitempty"`
	// NoAudio: collect and send no phrases — the room is not in mode A (a meeting); with Speech
	// only the times leave the recorder. Mode A is both false.
	NoAudio bool `json:"no_audio,omitempty"`
}

// Event is a frame recorder → API.
type Event struct {
	Op         string  `json:"op"`
	Agent      string  `json:"agent,omitempty"`
	Capacity   int     `json:"capacity,omitempty"`
	Rooms      []Lease `json:"rooms,omitempty"`
	Room       string  `json:"room,omitempty"`
	Generation int64   `json:"generation,omitempty"`
	Why        string  `json:"why,omitempty"`
	// Capabilities (hello, renew): what this recorder understands beyond mode A. A recorder
	// without them (older than the addendum 2026-12-08) ignores Command.Speech and NoAudio — it
	// would send phrases from a meeting room, so the API never gives it one.
	Capabilities []string `json:"capabilities,omitempty"`
}

// Capabilities of a recorder.
const (
	// CapNoAudio: the recorder honours Command.Speech and Command.NoAudio (speech times of recorded
	// meetings, no phrases outside mode A).
	CapNoAudio = "no_audio"
)

// Has reports whether an event lists a capability.
func (e Event) Has(c string) bool {
	for _, x := range e.Capabilities {
		if x == c {
			return true
		}
	}
	return false
}

// RenewEvery is how often the recorder renews its leases; LeaseTTL is how long a lease lives
// without a renewal (ADR-0181 §4: 10 s and 30 s).
const (
	RenewEvery = 10
	LeaseTTL   = 30
)

// MaxFrame bounds one frame on either side (commands carry a LiveKit token and identities).
const MaxFrame = 64 << 10

// MaxPhraseBytes bounds one phrase upload (25 s of Opus is ≈ 100 KB at 32 kbit/s, ≈ 1.6 MB at the
// musician's 510 kbit/s).
const MaxPhraseBytes = 4 << 20

// Kinds of an author.
const (
	KindUser = "user"
	KindSIP  = "sip"
)

// SpeechBatch is one upload of speech times (ADR-0181 addendum 2026-12-08): the spans the
// recorder cut in Room under Generation since its previous batch, and Window — the stretch it was
// subscribed to the room's microphones for (sent even without spans: it tells the API which part
// of a recording the recorder heard). A span is a phrase's bounds (preroll and tail included).
type SpeechBatch struct {
	Room       string `json:"room"`
	Generation int64  `json:"generation"`
	Window     Window `json:"window"`
	Spans      []Span `json:"spans"`
}

// Window is [From, To) on the recorder's clock (RFC 3339).
type Window struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// Span is one stretch of an author's speech.
type Span struct {
	Identity   string `json:"identity"`
	Kind       string `json:"kind"` // KindUser | KindSIP
	Track      string `json:"track"`
	StartedAt  string `json:"started_at"` // RFC 3339 with nanoseconds, the recorder's clock
	DurationMs int64  `json:"duration_ms"`
}

// SpeechEvery is how often the recorder sends a room's speech batch, in seconds.
const SpeechEvery = 5

// MaxSpeechSpans bounds one batch's spans (the API refuses more); MaxSpeechBytes its body.
const (
	MaxSpeechSpans = 1000
	MaxSpeechBytes = 512 << 10
)

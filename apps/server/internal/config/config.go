// Package config loads server configuration from environment variables only.
package config

import (
	"errors"
	"fmt"
	"net"
	"net/mail"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // TASKS_DUE_TZ is validated here; the distroless image has no zoneinfo

	"github.com/caarlos0/env/v11"
)

// RegistrationMode controls who may create an account.
type RegistrationMode string

// Registration modes (REGISTRATION_MODE).
const (
	RegistrationOpen   RegistrationMode = "open"
	RegistrationInvite RegistrationMode = "invite"
)

// EmailVerificationMode controls whether an unconfirmed email address blocks actions
// (ADR-0065).
type EmailVerificationMode string

// Email verification modes (EMAIL_VERIFICATION).
const (
	// EmailVerificationRequired: creating workspaces, invitations, new DMs etc. need a
	// confirmed address (403 EMAIL_NOT_VERIFIED, ADR-0023).
	EmailVerificationRequired EmailVerificationMode = "required"
	// EmailVerificationOptional: nothing is gated by the confirmation; the address stays
	// unconfirmed and is still never trusted (email invitations, OAuth claims, superadmin).
	EmailVerificationOptional EmailVerificationMode = "optional"
)

// MaxFileSizeCapMB is the hard cap of one file (ADR-0155): MAX_FILE_SIZE_MB and a superadmin's
// per-workspace override cannot exceed it. An upload is one streamed request without resume —
// a 4 GiB file already holds a connection for ~35 min at 2 MB/s and starts over from zero after
// a drop; larger files need resumable uploads first.
const MaxFileSizeCapMB = 4096

// Config is the full server configuration. See apps/server/README.md for the list.
type Config struct {
	IdentityPublicOrigin           string   `env:"IDENTITY_PUBLIC_ORIGIN"`
	IdentityEncryptionKeys         string   `env:"IDENTITY_ENCRYPTION_KEYS"`
	IdentityEncryptionActiveKID    string   `env:"IDENTITY_ENCRYPTION_ACTIVE_KID"`
	OAuthSigningKeys               string   `env:"OAUTH_SIGNING_KEYS"`
	OAuthSigningActiveKID          string   `env:"OAUTH_SIGNING_ACTIVE_KID"`
	IdentityEndpoints              string   `env:"IDENTITY_ENDPOINTS"`
	IdentityDirectoryHosts         string   `env:"IDENTITY_DIRECTORY_HOSTS"`
	IdentityEdition                string   `env:"IDENTITY_EDITION" envDefault:"cloud"`
	IdentityEnterpriseWorkspaceIDs []string `env:"IDENTITY_ENTERPRISE_WORKSPACE_IDS" envSeparator:","`
	HTTPAddr                       string   `env:"HTTP_ADDR" envDefault:"127.0.0.1:3000"`
	PublicAppURL                   string   `env:"PUBLIC_APP_URL" envDefault:"http://localhost:3000"`
	PublicAppURLAlt                string   `env:"PUBLIC_APP_URL_ALT"` // optional second domain of the web client (compatibility)
	// All origins the web client is served from, comma-separated (app host, aliases). The
	// CSRF / gateway Origin checks accept these plus PUBLIC_APP_URL and PUBLIC_APP_URL_ALT;
	// PUBLIC_APP_URL stays the primary one (links).
	PublicAppURLs []string `env:"PUBLIC_APP_URLS" envSeparator:","`
	// Origins of the marketing landing (comma-separated): only GET /api/billing/public/offers
	// answers them with CORS (ADR-0083). Empty: same-origin only.
	PublicLandingURLs []string `env:"PUBLIC_LANDING_URLS" envSeparator:","`
	LogLevel          string   `env:"LOG_LEVEL" envDefault:"info"`
	// Server-side Yandex Metrika conversions for Yandex Direct (ADR-0135): YM_MP_TOKEN is the
	// counter's Measurement Protocol token (secret; empty = no conversions are recorded or
	// sent), YM_COUNTER_ID the counter, YM_MP_URL the collector.
	MetrikaMPToken   string `env:"YM_MP_TOKEN"`
	MetrikaCounterID int64  `env:"YM_COUNTER_ID" envDefault:"113761661"`
	MetrikaMPURL     string `env:"YM_MP_URL" envDefault:"https://mc.yandex.ru/collect"`

	DatabaseURL string `env:"DATABASE_URL,required"`
	RedisURL    string `env:"REDIS_URL,required"`
	// Namespace of every Valkey key and pub/sub channel of the API, e.g. "calab:" — for a Valkey
	// shared with other applications under an ACL user limited to ~<prefix>* &<prefix>*
	// (docs/06 «Общий Valkey»). Empty = none: the historical names.
	RedisKeyPrefix string `env:"REDIS_KEY_PREFIX"`

	JWTSecret string `env:"JWT_SECRET,required"`
	// Token lifetimes (owner, 2026-09-29: lenient — sign in once a year). Revocation does not
	// wait for expiry: a revoked session's access tokens die at once (Valkey marker + DB
	// recheck, auth/sessioncheck.go). Self-hosted installs may tighten both.
	AccessTokenTTL  time.Duration `env:"ACCESS_TOKEN_TTL" envDefault:"24h"`
	RefreshTokenTTL time.Duration `env:"REFRESH_TOKEN_TTL" envDefault:"8760h"`
	// GuestInactivity: guests (guest accounts and registered users' guest memberships) are
	// removed after this long without activity (ADR-0098). 0 in a Config built in code = 48h.
	GuestInactivity time.Duration `env:"GUEST_INACTIVITY" envDefault:"48h"`

	RegistrationMode RegistrationMode `env:"REGISTRATION_MODE" envDefault:"invite"`
	// Whether an unconfirmed address blocks actions (ADR-0065). Without SMTP addresses count
	// as confirmed in either mode.
	EmailVerification EmailVerificationMode `env:"EMAIL_VERIFICATION" envDefault:"required"`

	// Login/register rate limit per client IP (token bucket in Redis).
	AuthRateBurst     int     `env:"AUTH_RATE_BURST" envDefault:"10"`
	AuthRatePerMinute float64 `env:"AUTH_RATE_PER_MINUTE" envDefault:"10"`

	// Login attempts per account (email) per 15 minutes, from any IP.
	LoginAccountBurst int `env:"LOGIN_ACCOUNT_ATTEMPTS" envDefault:"10"`

	// Abuse limits (disk is shared with other tenants of the host).
	MaxWorkspacesPerUser    int `env:"MAX_WORKSPACES_PER_USER" envDefault:"5"`
	WorkspaceCreatesPerHour int `env:"WORKSPACE_CREATES_PER_HOUR" envDefault:"3"`
	// Temporary rooms (CBF-38): the longest lifetime in days, live rooms per workspace and per creator.
	TempRoomMaxTTLDays         int   `env:"TEMP_ROOM_MAX_TTL_DAYS" envDefault:"30"`
	TempRoomsPerWorkspace      int   `env:"TEMP_ROOMS_PER_WORKSPACE" envDefault:"50"`
	StorageMaxTotalBytes       int64 `env:"STORAGE_MAX_TOTAL_BYTES" envDefault:"53687091200"`       // 50 GiB, all files
	DefaultWorkspaceQuotaBytes int64 `env:"DEFAULT_WORKSPACE_QUOTA_BYTES" envDefault:"10737418240"` // 10 GiB per new workspace
	// Personal file quota of notes shelves (ADR-0039) for users without their own.
	DefaultPersonalQuotaBytes int64 `env:"DEFAULT_PERSONAL_QUOTA_BYTES" envDefault:"1073741824"` // 1 GiB

	// Peers allowed to set X-Forwarded-For (Caddy on loopback in prod).
	TrustedProxies []netip.Prefix `env:"TRUSTED_PROXIES" envDefault:"127.0.0.1/32,::1/128"`

	// LiveKit (rtc). All four empty = voice disabled (rtc endpoints answer 503).
	LiveKitURL             string `env:"LIVEKIT_URL"`          // for clients, e.g. wss://rtc.<domain>
	LiveKitInternalURL     string `env:"LIVEKIT_INTERNAL_URL"` // for the API, e.g. http://127.0.0.1:7880
	LiveKitAPIKey          string `env:"LIVEKIT_API_KEY"`
	LiveKitAPISecret       string `env:"LIVEKIT_API_SECRET"`
	LiveKitMaxParticipants uint32 `env:"LIVEKIT_MAX_PARTICIPANTS" envDefault:"50"`
	// How long a device's voice seat outlives an involuntary LiveKit drop (ADR-0150): others see
	// it as «no connection» and a /join of the device within this time takes it back without a
	// leave/join. 0 = off (the seat goes with the drop). At most 10m.
	VoiceLostGrace time.Duration `env:"VOICE_LOST_GRACE" envDefault:"60s"`
	// How long a participant stays in a call, and a gateway session keeps the workspaces it had,
	// while the server cannot check their access (database timeout, 5xx) before failing closed
	// anyway (ADR-0166). A denial acts at once regardless. Between 30s and 1h; 0 = the default.
	IdentityTransientGrace time.Duration `env:"RTC_IDENTITY_TRANSIENT_GRACE" envDefault:"10m"`
	// IVR worker (cmd/ivr, ADR-0117 §2): the shared token of its WebSocket to the API (both sides'
	// env). Empty = no worker: inbound calls cannot be switched on. With it, inbound calls work in
	// the workspaces whose admin switched them on (no server switch, ADR-0121).
	IVRAgentToken string `env:"IVR_AGENT_TOKEN"`
	// SIP registration agent (cmd/sipreg, ADR-0121): its own token (it gets the providers'
	// passwords). Empty = no agent: the REGISTER mode of inbound calls cannot be chosen.
	SIPRegAgentToken string `env:"SIPREG_AGENT_TOKEN"`
	// Provider addresses (IPs / CIDRs) every inbound trunk accepts besides the resolved provider
	// host and the workspace's own list, e.g. the provider's signalling pool.
	SIPInboundAllowedAddresses []string `env:"SIP_INBOUND_ALLOWED_ADDRESSES" envSeparator:","`

	// Native push is inert unless a complete transport is explicitly configured.
	PushVoIPEnabled           bool   `env:"PUSH_VOIP_ENABLED"`
	PushAPNSKeyFile           string `env:"PUSH_APNS_KEY_FILE"`
	PushAPNSKeyID             string `env:"PUSH_APNS_KEY_ID"`
	PushAPNSTeamID            string `env:"PUSH_APNS_TEAM_ID"`
	PushAPNSAppID             string `env:"PUSH_APNS_APP_ID"`
	PushAPNSEnvironment       string `env:"PUSH_APNS_ENVIRONMENT" envDefault:"production"`
	PushFCMServiceAccountFile string `env:"PUSH_FCM_SERVICE_ACCOUNT_FILE"`
	PushFCMProjectID          string `env:"PUSH_FCM_PROJECT_ID"`
	PushFCMAppID              string `env:"PUSH_FCM_APP_ID"`
	// Web Push (ADR-0173): VAPID key pair (base64url: 65-byte public point, 32-byte private
	// scalar) and contact subject (mailto: or https:). All three or none; none = no web push.
	VAPIDPublicKey  string `env:"VAPID_PUBLIC_KEY"`
	VAPIDPrivateKey string `env:"VAPID_PRIVATE_KEY"`
	VAPIDSubject    string `env:"VAPID_SUBJECT"`

	// Link previews: extra address ranges the unfurler may fetch from although they are not
	// public. Only for dev machines whose VPN resolves names into a fake-IP range
	// (e.g. 198.18.0.0/15). Loopback and link-local stay blocked regardless. Never set in prod.
	UnfurlAllowCIDRs []netip.Prefix `env:"UNFURL_ALLOW_CIDRS"`

	// CalDAV (ADR-0041 §4): how often the busy time of a user's connected calendar is imported.
	CalDAVSyncInterval time.Duration `env:"CALDAV_SYNC_INTERVAL" envDefault:"15m"`

	// Gateway.
	HeartbeatInterval time.Duration `env:"GATEWAY_HEARTBEAT_INTERVAL" envDefault:"41s"`
	MaxDevicesPerUser int           `env:"GATEWAY_MAX_SESSIONS_PER_USER" envDefault:"5"`

	// File bytes (ADR-0011): fs = local directory; s3 = S3-compatible bucket (below).
	StorageDriver string `env:"STORAGE_DRIVER" envDefault:"fs"`
	StoragePath   string `env:"STORAGE_PATH" envDefault:"./data/files"`
	// One file's size and the uploads per user (ADR-0155): the defaults, a superadmin overrides
	// them per workspace (max file size up to files.MaxFileSizeCapMB).
	MaxFileSizeMB     int64 `env:"MAX_FILE_SIZE_MB" envDefault:"1024"`
	UploadRateBurst   int   `env:"UPLOAD_RATE_BURST" envDefault:"50"`
	UploadRatePerHour int   `env:"UPLOAD_RATE_PER_HOUR" envDefault:"500"`
	// HEIC → JPEG for clients without a HEIF decoder (POST /api/files/convert); ffmpeg ≥ 7.1.
	// Not found → the endpoint answers 501 and the client says HEIC is not supported.
	FFmpegPath     string `env:"FFMPEG_PATH" envDefault:"ffmpeg"`
	FFprobePath    string `env:"FFPROBE_PATH" envDefault:"ffprobe"`
	MigrateOnStart bool   `env:"MIGRATE_ON_START" envDefault:"true"`

	// STORAGE_DRIVER=s3 (several API replicas): the files bucket in Yandex Object Storage,
	// Garage, Ceph RGW or another S3-compatible store. Not the S3_* of the release bucket.
	StorageS3Endpoint        string `env:"STORAGE_S3_ENDPOINT"` // https://storage.yandexcloud.net
	StorageS3Region          string `env:"STORAGE_S3_REGION" envDefault:"us-east-1"`
	StorageS3Bucket          string `env:"STORAGE_S3_BUCKET"`
	StorageS3AccessKeyID     string `env:"STORAGE_S3_ACCESS_KEY_ID"`
	StorageS3SecretAccessKey string `env:"STORAGE_S3_SECRET_ACCESS_KEY"`
	StorageS3KeyPrefix       string `env:"STORAGE_S3_KEY_PREFIX"` // optional: objects under "<prefix>/"
	StorageS3ForcePathStyle  bool   `env:"STORAGE_S3_FORCE_PATH_STYLE" envDefault:"true"`

	// Plans (ADR-0024). JSON limits over the built-in defaults, e.g.
	// {"room_members":5,"stream_max_preset":"h720","stream_max_fps":15,"storage_mb":1024}; 0 = no limit.
	PlanFreeLimits string `env:"PLAN_FREE_LIMITS"`
	PlanTeamLimits string `env:"PLAN_TEAM_LIMITS"`
	// Cloud «Business» tier (stored as PLAN_ENTERPRISE).
	PlanBusinessLimits string `env:"PLAN_BUSINESS_LIMITS"`
	// Where to ask for a paid plan: PLAN_CONTACT_URL wins, else mailto:PLAN_CONTACT_EMAIL.
	PlanContactURL   string `env:"PLAN_CONTACT_URL"`
	PlanContactEmail string `env:"PLAN_CONTACT_EMAIL" envDefault:"support@calab.io"`
	// Product superadmins (comma-separated emails): /api/admin/*, Me.is_superadmin.
	SuperadminEmails []string `env:"SUPERADMIN_EMAILS" envSeparator:","`

	// Mail (ADR-0023). SMTP_HOST empty = no mail: registration marks addresses verified and
	// the mail endpoints answer 503. SMTP_HOST may carry the port ("localhost:1025").
	SMTPHost     string `env:"SMTP_HOST"`
	SMTPPort     int    `env:"SMTP_PORT"`                      // 0 = 587 starttls / 465 tls / 25 none
	SMTPTLS      string `env:"SMTP_TLS" envDefault:"starttls"` // starttls | tls | none
	SMTPUser     string `env:"SMTP_USER"`                      // empty = no AUTH
	SMTPPassword string `env:"SMTP_PASSWORD"`                  //
	SMTPFrom     string `env:"SMTP_FROM"`                      // "Calab <noreply@calab.io>"
	// Mail hosting (ADR-0101): bot-driven password recovery for mailboxes on our hosting.
	// MAILHOST_ADMIN_URL empty = the feature is off (the /api/mailbox/* routes answer 404).
	// The admin token and the hosted domain list are required together with the URL.
	// MAILHOST_RESET_BOTS: the only bot usernames allowed to reset (empty = nobody).
	MailHostAdminURL   string   `env:"MAILHOST_ADMIN_URL"`
	MailHostAdminToken string   `env:"MAILHOST_ADMIN_TOKEN"`
	MailHostDomains    []string `env:"MAILHOST_DOMAINS" envSeparator:","`
	MailHostResetBots  []string `env:"MAILHOST_RESET_BOTS" envSeparator:","`
	// Meeting recording (ADR-0025). Needs LiveKit and the egress service; the recordings
	// volume is RECORDINGS_PATH here and RECORDING_EGRESS_DIR in the egress container. With
	// STORAGE_DRIVER=s3 there is no such volume: the egress uploads into the files bucket.
	// GPTUNNEL_WEB_URL replaces the host app.gptunnel.ai in links GPTunneL gives (docs/17 §4);
	// RECORDING_KEEP_DAYS: a done recording's audio stays attached to its chat card this long.
	GPTunnelAPIURL string `env:"GPTUNNEL_API_URL" envDefault:"https://gptunnel.ru"`
	GPTunnelWebURL string `env:"GPTUNNEL_WEB_URL" envDefault:"https://gptunnel.ru"`
	// GPTUNNEL_AI_URL: the OpenAI-compatible API root of GPTunneL for the AI integration (CBF-60,
	// ai.proto): the check and AI features call {GPTUNNEL_AI_URL}/chat/completions.
	GPTunnelAIURL     string `env:"GPTUNNEL_AI_URL" envDefault:"https://gptunnel.ru/v1"`
	RecordingKeepDays int    `env:"RECORDING_KEEP_DAYS" envDefault:"30"`
	// RECORDING_SPEAKER_NAMES: on (default) | off — the kill switch of speaker names in
	// transcripts (ADR-0169). Off: HELLO does not advertise RECORDING_SPEECH (clients stop
	// sending it), such frames are ignored, transcripts keep speaker numbers.
	RecordingSpeakerNames string `env:"RECORDING_SPEAKER_NAMES" envDefault:"on"`
	// THREADS_ENABLED: message threads (ADR-0192), on by default (owner decision 14.12.2026);
	// THREADS_ENABLED=false turns them off. Off: a reply (thread_root_id) is 422 THREADS_DISABLED,
	// the thread routes are 404, Ready.threads_enabled is false. The schema is there either way.
	ThreadsEnabled bool `env:"THREADS_ENABLED" envDefault:"true"`
	// Continuous room recording (ADR-0181 §10). CRR_ENABLED: on | off (default) — the kill switch
	// of automatic recording, both modes: while off every Room.recording_mode is NONE and the
	// workspace key cannot be switched on. CRR_WORKSPACES: the workspace ids allowed during the
	// rollout, comma-separated; empty = every workspace.
	CRREnabled    string   `env:"CRR_ENABLED" envDefault:"off"`
	CRRWorkspaces []string `env:"CRR_WORKSPACES" envSeparator:","`
	// The pipeline of continuous recording (ADR-0181 §11, config/crr.go): RECORDER_AGENT_TOKEN
	// opens the recorder's socket and phrase upload (empty = no recorder); CRR_ASR on (default)
	// | off — off keeps phrases unrecognized; CRR_ASR_URL / _MODEL / _API_KEY: the
	// OpenAI-compatible transcription API (Grom Voice; no URL = no recognition);
	// CRR_ASR_CONCURRENCY requests at once per replica; CRR_ASR_MAX_LAG: an older waiting phrase
	// raises calaba_crr_asr_lagging; CRR_CONVERSATION_GAP: the pause that ends a conversation;
	// CRR_SUMMARY_MODEL: the summary model when the workspace's AI is GPTunneL (empty = the
	// workspace's model).
	RecorderAgentToken string        `env:"RECORDER_AGENT_TOKEN"`
	CRRASR             string        `env:"CRR_ASR" envDefault:"on"`
	CRRASRURL          string        `env:"CRR_ASR_URL"`
	CRRASRModel        string        `env:"CRR_ASR_MODEL" envDefault:"parakeet-tdt-0.6b-v3"`
	CRRASRAPIKey       string        `env:"CRR_ASR_API_KEY"`
	CRRASRConcurrency  int           `env:"CRR_ASR_CONCURRENCY" envDefault:"4"`
	CRRASRMaxLag       time.Duration `env:"CRR_ASR_MAX_LAG" envDefault:"6h"`
	CRRConversationGap time.Duration `env:"CRR_CONVERSATION_GAP" envDefault:"10m"`
	CRRSummaryModel    string        `env:"CRR_SUMMARY_MODEL"`
	// CRR_MEETING_SPEECH: off (default) | shadow | on — the recorder for recordings of ADR-0025
	// (ADR-0181 addendum 2026-12-08): while a room is recorded the recorder is in it and reports
	// only who spoke when (no audio outside mode A). shadow: the times are kept, the speakers are
	// still named by the clients' reports (both matches are logged and counted); on: by the
	// recorder's times when they cover the recording. Needs CRR_ENABLED (and CRR_WORKSPACES).
	CRRMeetingSpeech string `env:"CRR_MEETING_SPEECH" envDefault:"off"`
	// CRR_RAG: off (default) | on — RAG over the archive (ADR-0186 §8): chunks of conversations,
	// their full-text index and POST /api/conversations/search; only in the workspaces of
	// CRR_WORKSPACES (an empty list = nowhere, unlike recording itself).
	CRRRAG string `env:"CRR_RAG" envDefault:"off"`
	// Search by meaning over the archive (ADR-0186 step 3, config/crr.go): CRR_EMBED_URL — an
	// OpenAI-compatible embeddings API (POST {url}/v1/embeddings; our own model or a provider is
	// configuration), CRR_EMBED_MODEL (required with the URL), CRR_EMBED_API_KEY,
	// CRR_EMBED_CONCURRENCY requests at once per replica; CRR_QDRANT_URL / _API_KEY — the
	// instance of the vectors (api-key header), CRR_QDRANT_COLLECTION — the alias, collections are
	// <alias>_<model>. Without CRR_QDRANT_URL or CRR_EMBED_URL search is by words only; with
	// CRR_QDRANT_URL alone points of deleted chunks are still deleted.
	CRREmbedURL         string `env:"CRR_EMBED_URL"`
	CRREmbedModel       string `env:"CRR_EMBED_MODEL"`
	CRREmbedAPIKey      string `env:"CRR_EMBED_API_KEY"`
	CRREmbedConcurrency int    `env:"CRR_EMBED_CONCURRENCY" envDefault:"2"`
	CRRQdrantURL        string `env:"CRR_QDRANT_URL"`
	CRRQdrantAPIKey     string `env:"CRR_QDRANT_API_KEY"`
	CRRQdrantCollection string `env:"CRR_QDRANT_COLLECTION" envDefault:"calab_crr_chunks"`
	// Answers over the archive, POST /api/conversations/ask (ADR-0186 §5): CRR_ASK_MODEL — the
	// model on GPTunneL (empty = CRR_SUMMARY_MODEL, then the workspace's model);
	// CRR_ASK_PER_MINUTE — questions per person a minute (as many at once); CRR_ASK_DAILY —
	// questions a day per workspace (a bucket refilled over the day).
	CRRAskModel     string `env:"CRR_ASK_MODEL"`
	CRRAskPerMinute int    `env:"CRR_ASK_PER_MINUTE" envDefault:"5"`
	CRRAskDaily     int    `env:"CRR_ASK_DAILY" envDefault:"300"`
	// TasksDueTZ: the IANA zone whose 09:00 the due notices of tasks go out at (ADR-0089).
	TasksDueTZ             string `env:"TASKS_DUE_TZ" envDefault:"Europe/Moscow"`
	RecordingMaxConcurrent int    `env:"RECORDING_MAX_CONCURRENT" envDefault:"3"`
	RecordingsPath         string `env:"RECORDINGS_PATH" envDefault:"./data/recordings"`
	RecordingEgressDir     string `env:"RECORDING_EGRESS_DIR" envDefault:"/out"`
	// Phone call recording to the Disk (ADR-0131): the IANA zone of the day folders and file
	// names (workspaces have no zone of their own), and how many calls record at once on this
	// server (the egress is shared with meeting recordings).
	SIPRecordingTZ            string `env:"SIP_RECORDING_TZ" envDefault:"UTC"`
	SIPRecordingMaxConcurrent int    `env:"SIP_RECORDING_MAX_CONCURRENT" envDefault:"10"`

	// Mail limits: per recipient address and for the whole server, per hour.
	MailPerAddressPerHour int `env:"MAIL_PER_ADDRESS_PER_HOUR" envDefault:"3"`
	MailPerHour           int `env:"MAIL_PER_HOUR" envDefault:"200"`
	// Meeting mail (invitations, changes, cancellations) per address: a bucket of its own.
	MailEventsPerAddressPerHour int `env:"MAIL_EVENTS_PER_ADDRESS_PER_HOUR" envDefault:"10"`

	// Bot API limits per bot (ADR-0031): requests per second (burst = one second's worth) and
	// messages per minute. 0 = the default.
	// MCP_OAUTH_REDIRECT_URIS: the exact https redirect URIs an MCP client may register besides
	// loopback (ADR-0158): the callbacks of the claude.ai / claude.com web connectors and ChatGPT's stable
	// connector callback (used with servers that send RFC 9207 iss) by default.
	MCPOAuthRedirectURIs []string `env:"MCP_OAUTH_REDIRECT_URIS" envSeparator:"," envDefault:"https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback,https://chatgpt.com/connector_platform_oauth_redirect"`
	BotRatePerSec        int      `env:"BOT_RATE_PER_SEC" envDefault:"30"`
	BotMessagesPerMin    int      `env:"BOT_MESSAGES_PER_MIN" envDefault:"20"`

	// Balance billing (ADR-0080 v5): BILLING_* and STRIPE_* (config/billing.go).
	Billing Billing

	// Office editing in ONLYOFFICE Docs (ADR-0143, spike): OFFICE_* (config/office.go).
	Office Office
}

// BotLimits returns the effective bot limits (defaults for 0).
func (c *Config) BotLimits() (perSec, msgsPerMin int) {
	perSec, msgsPerMin = c.BotRatePerSec, c.BotMessagesPerMin
	if perSec <= 0 {
		perSec = 30
	}
	if msgsPerMin <= 0 {
		msgsPerMin = 20
	}
	return perSec, msgsPerMin
}

// SpeakerNames reports whether speaker names in transcripts are on (RECORDING_SPEAKER_NAMES,
// ADR-0169); unset = on.
func (c *Config) SpeakerNames() bool {
	on, _ := parseSpeakerNames(c.RecordingSpeakerNames)
	return on
}

// parseSpeakerNames reads the RECORDING_SPEAKER_NAMES switch: on/off/true/false/1/0,
// case- and space-insensitive; empty = on. ok is false for anything else.
func parseSpeakerNames(v string) (on, ok bool) {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "", "on", "true", "1":
		return true, true
	case "off", "false", "0":
		return false, true
	}
	return true, false
}

// PlanContact is the "contact us to buy" link shown to users (ADR-0024).
func (c *Config) PlanContact() string {
	if u := strings.TrimSpace(c.PlanContactURL); u != "" {
		return u
	}
	if e := strings.TrimSpace(c.PlanContactEmail); e != "" {
		return "mailto:" + e
	}
	return ""
}

// Load parses the environment and validates the result.
func Load() (*Config, error) {
	var c Config
	if err := env.Parse(&c); err != nil {
		return nil, fmt.Errorf("config: %w", err)
	}
	return &c, c.Validate()
}

// Validate checks invariants that env tags cannot express.
func (c *Config) Validate() error {
	if err := c.validateIdentity(); err != nil {
		return err
	}
	var errs []error
	if len(c.JWTSecret) < 32 {
		errs = append(errs, errors.New("JWT_SECRET must be at least 32 bytes"))
	}
	if !validKeyPrefix(c.RedisKeyPrefix) {
		errs = append(errs, fmt.Errorf("REDIS_KEY_PREFIX must be empty or end with ':' and hold only letters, digits, '.', '_', '-' and ':' (at most 64 bytes), got %q", c.RedisKeyPrefix))
	}
	switch c.RegistrationMode {
	case RegistrationOpen, RegistrationInvite:
	default:
		errs = append(errs, fmt.Errorf("REGISTRATION_MODE must be open or invite, got %q", c.RegistrationMode))
	}
	switch c.EmailVerification {
	case "": // a Config built in code: the default, required
		c.EmailVerification = EmailVerificationRequired
	case EmailVerificationRequired, EmailVerificationOptional:
	default:
		errs = append(errs, fmt.Errorf("EMAIL_VERIFICATION must be required or optional, got %q", c.EmailVerification))
	}
	if c.AccessTokenTTL < time.Minute || c.RefreshTokenTTL < c.AccessTokenTTL {
		errs = append(errs, errors.New("ACCESS_TOKEN_TTL must be >= 1m and REFRESH_TOKEN_TTL >= ACCESS_TOKEN_TTL"))
	}
	if c.GuestInactivity < 0 || (c.GuestInactivity > 0 && c.GuestInactivity < time.Hour) {
		errs = append(errs, errors.New("GUEST_INACTIVITY must be >= 1h"))
	}
	if c.AuthRateBurst < 1 || c.AuthRatePerMinute <= 0 {
		errs = append(errs, errors.New("AUTH_RATE_BURST must be >= 1 and AUTH_RATE_PER_MINUTE > 0"))
	}
	// The registration agent gets the providers' passwords: the IVR worker's token must not open
	// its socket (ADR-0121 §4).
	if c.SIPRegAgentToken != "" && c.SIPRegAgentToken == c.IVRAgentToken {
		errs = append(errs, errors.New("SIPREG_AGENT_TOKEN must differ from IVR_AGENT_TOKEN"))
	}
	if c.VoiceLostGrace < 0 || c.VoiceLostGrace > 10*time.Minute {
		errs = append(errs, errors.New("VOICE_LOST_GRACE must be between 0 (off) and 10m"))
	}
	if g := c.IdentityTransientGrace; g != 0 && (g < 30*time.Second || g > time.Hour) {
		errs = append(errs, errors.New("RTC_IDENTITY_TRANSIENT_GRACE must be between 30s and 1h"))
	}
	lk := []string{c.LiveKitURL, c.LiveKitInternalURL, c.LiveKitAPIKey, c.LiveKitAPISecret}
	if n := countSet(lk); n != 0 && n != len(lk) {
		errs = append(errs, errors.New("LIVEKIT_URL, LIVEKIT_INTERNAL_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET must be set together"))
	}
	apns := []string{c.PushAPNSKeyFile, c.PushAPNSKeyID, c.PushAPNSTeamID, c.PushAPNSAppID}
	if n := countSet(apns); n != 0 && n != len(apns) {
		errs = append(errs, errors.New("PUSH_APNS_KEY_FILE, PUSH_APNS_KEY_ID, PUSH_APNS_TEAM_ID and PUSH_APNS_APP_ID must be set together"))
	}
	if countSet(apns) > 0 && c.PushAPNSEnvironment != "production" && c.PushAPNSEnvironment != "development" {
		errs = append(errs, errors.New("PUSH_APNS_ENVIRONMENT must be production or development"))
	}
	fcm := []string{c.PushFCMServiceAccountFile, c.PushFCMProjectID, c.PushFCMAppID}
	if n := countSet(fcm); n != 0 && n != len(fcm) {
		errs = append(errs, errors.New("PUSH_FCM_SERVICE_ACCOUNT_FILE, PUSH_FCM_PROJECT_ID and PUSH_FCM_APP_ID must be set together"))
	}
	if n := countSet([]string{c.VAPIDPublicKey, c.VAPIDPrivateKey, c.VAPIDSubject}); n != 0 && n != 3 {
		errs = append(errs, errors.New("VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT must be set together"))
	}
	if c.HeartbeatInterval < 5*time.Second || c.MaxDevicesPerUser < 1 {
		errs = append(errs, errors.New("GATEWAY_HEARTBEAT_INTERVAL must be >= 5s and GATEWAY_MAX_SESSIONS_PER_USER >= 1"))
	}
	for name, u := range map[string]string{"PUBLIC_APP_URL": c.PublicAppURL, "PUBLIC_APP_URL_ALT": c.PublicAppURLAlt} {
		if u != "" && Origin(u) == "" {
			errs = append(errs, fmt.Errorf("%s must be an absolute http(s) URL, got %q", name, u))
		}
	}
	for _, u := range c.PublicAppURLs {
		if strings.TrimSpace(u) != "" && Origin(u) == "" {
			errs = append(errs, fmt.Errorf("PUBLIC_APP_URLS: %q is not an absolute http(s) URL", u))
		}
	}
	for _, u := range c.PublicLandingURLs {
		if strings.TrimSpace(u) != "" && Origin(u) == "" {
			errs = append(errs, fmt.Errorf("PUBLIC_LANDING_URLS: %q is not an absolute http(s) URL", u))
		}
	}
	switch c.StorageDriver {
	case "fs":
		if c.StoragePath == "" {
			errs = append(errs, errors.New("STORAGE_PATH is required for STORAGE_DRIVER=fs"))
		}
	case "s3":
		for _, v := range [][2]string{
			{"STORAGE_S3_ENDPOINT", c.StorageS3Endpoint}, {"STORAGE_S3_REGION", c.StorageS3Region},
			{"STORAGE_S3_BUCKET", c.StorageS3Bucket}, {"STORAGE_S3_ACCESS_KEY_ID", c.StorageS3AccessKeyID},
			{"STORAGE_S3_SECRET_ACCESS_KEY", c.StorageS3SecretAccessKey},
		} {
			if strings.TrimSpace(v[1]) == "" {
				errs = append(errs, fmt.Errorf("%s is required for STORAGE_DRIVER=s3", v[0]))
			}
		}
		if c.StorageS3Endpoint != "" && Origin(c.StorageS3Endpoint) == "" {
			errs = append(errs, errors.New("STORAGE_S3_ENDPOINT must be an absolute http(s) URL"))
		}
	default:
		errs = append(errs, fmt.Errorf("STORAGE_DRIVER must be fs or s3, got %q", c.StorageDriver))
	}
	if c.LoginAccountBurst < 1 || c.MaxWorkspacesPerUser < 1 || c.WorkspaceCreatesPerHour < 1 ||
		c.StorageMaxTotalBytes < 1 || c.DefaultWorkspaceQuotaBytes < 0 || c.DefaultPersonalQuotaBytes < 0 {
		errs = append(errs, errors.New("LOGIN_ACCOUNT_ATTEMPTS, MAX_WORKSPACES_PER_USER, WORKSPACE_CREATES_PER_HOUR, STORAGE_MAX_TOTAL_BYTES must be >= 1 and DEFAULT_WORKSPACE_QUOTA_BYTES, DEFAULT_PERSONAL_QUOTA_BYTES >= 0"))
	}
	if c.TempRoomMaxTTLDays < 1 || c.TempRoomsPerWorkspace < 1 {
		errs = append(errs, errors.New("TEMP_ROOM_MAX_TTL_DAYS, TEMP_ROOMS_PER_WORKSPACE must be >= 1"))
	}
	if c.MaxFileSizeMB < 1 || c.MaxFileSizeMB > MaxFileSizeCapMB {
		errs = append(errs, fmt.Errorf("MAX_FILE_SIZE_MB must be 1..%d", MaxFileSizeCapMB))
	}
	if c.UploadRateBurst < 1 || c.UploadRateBurst > 10000 || c.UploadRatePerHour < 1 || c.UploadRatePerHour > 100000 {
		errs = append(errs, errors.New("UPLOAD_RATE_BURST must be 1..10000 and UPLOAD_RATE_PER_HOUR 1..100000"))
	}
	if c.SMTPHost != "" {
		switch c.SMTPTLS {
		case "starttls", "tls", "none":
		default:
			errs = append(errs, fmt.Errorf("SMTP_TLS must be starttls, tls or none, got %q", c.SMTPTLS))
		}
		if a, err := mail.ParseAddress(c.SMTPFrom); err != nil || a.Address == "" {
			errs = append(errs, fmt.Errorf("SMTP_FROM must be an email address (\"Calab <noreply@example.com>\") when SMTP_HOST is set, got %q", c.SMTPFrom))
		}
		if c.SMTPPort < 0 || c.SMTPPort > 65535 {
			errs = append(errs, errors.New("SMTP_PORT must be 0..65535"))
		}
		if _, p, err := net.SplitHostPort(c.SMTPHost); err == nil {
			if n, err := strconv.Atoi(p); err != nil || n < 1 || n > 65535 {
				errs = append(errs, fmt.Errorf("SMTP_HOST: bad port %q", p))
			}
		}
		if c.MailPerAddressPerHour < 1 || c.MailPerHour < 1 || c.MailEventsPerAddressPerHour < 1 {
			errs = append(errs, errors.New("MAIL_PER_ADDRESS_PER_HOUR, MAIL_EVENTS_PER_ADDRESS_PER_HOUR and MAIL_PER_HOUR must be >= 1"))
		}
	}
	// Mail hosting (ADR-0101): all-or-nothing, domains lowercased and checked here once.
	if c.MailHostAdminURL != "" {
		if Origin(c.MailHostAdminURL) == "" {
			errs = append(errs, fmt.Errorf("MAILHOST_ADMIN_URL must be an absolute http(s) URL, got %q", c.MailHostAdminURL))
		}
		if strings.TrimSpace(c.MailHostAdminToken) == "" || len(c.MailHostDomains) == 0 {
			errs = append(errs, errors.New("MAILHOST_ADMIN_TOKEN and MAILHOST_DOMAINS are required when MAILHOST_ADMIN_URL is set"))
		}
	}
	c.MailHostDomains = normalizeDomains(c.MailHostDomains)
	for _, d := range c.MailHostDomains {
		if !validMailHostDomain(d) {
			errs = append(errs, fmt.Errorf("MAILHOST_DOMAINS: %q is not a domain name", d))
		}
	}
	c.MailHostResetBots = normalizeDomains(c.MailHostResetBots)
	for _, b := range c.MailHostResetBots {
		if !usernameRe.MatchString(b) {
			errs = append(errs, fmt.Errorf("MAILHOST_RESET_BOTS: %q is not a bot username (3..32 of a-z, 0-9, _, starting with a letter)", b))
		}
	}
	if Origin(c.GPTunnelAPIURL) == "" {
		errs = append(errs, fmt.Errorf("GPTUNNEL_API_URL must be an absolute http(s) URL, got %q", c.GPTunnelAPIURL))
	}
	if Origin(c.GPTunnelAIURL) == "" {
		errs = append(errs, fmt.Errorf("GPTUNNEL_AI_URL must be an absolute http(s) URL, got %q", c.GPTunnelAIURL))
	}
	if Origin(c.GPTunnelWebURL) == "" {
		errs = append(errs, fmt.Errorf("GPTUNNEL_WEB_URL must be an absolute http(s) URL, got %q", c.GPTunnelWebURL))
	}
	if c.MetrikaMPToken != "" && (c.MetrikaCounterID <= 0 || Origin(c.MetrikaMPURL) == "") {
		errs = append(errs, errors.New("YM_MP_TOKEN needs a positive YM_COUNTER_ID and an absolute http(s) YM_MP_URL"))
	}
	if c.CalDAVSyncInterval != 0 && (c.CalDAVSyncInterval < time.Minute || c.CalDAVSyncInterval > 24*time.Hour) {
		errs = append(errs, fmt.Errorf("CALDAV_SYNC_INTERVAL must be between 1m and 24h, got %s", c.CalDAVSyncInterval))
	}
	if c.RecordingKeepDays < 1 || c.RecordingKeepDays > 3650 {
		errs = append(errs, errors.New("RECORDING_KEEP_DAYS must be 1..3650"))
	}
	if err := c.validateCRR(); err != nil {
		errs = append(errs, err)
	}
	if _, ok := parseSpeakerNames(c.RecordingSpeakerNames); !ok {
		errs = append(errs, fmt.Errorf("RECORDING_SPEAKER_NAMES must be on/off (or true/false/1/0), got %q", c.RecordingSpeakerNames))
	}
	if c.SIPRecordingTZ != "" { // "" = UTC
		if _, err := time.LoadLocation(c.SIPRecordingTZ); err != nil || c.SIPRecordingTZ == "Local" {
			errs = append(errs, fmt.Errorf("SIP_RECORDING_TZ must be an IANA zone name, got %q", c.SIPRecordingTZ))
		}
	}
	if c.SIPRecordingMaxConcurrent < 0 {
		errs = append(errs, errors.New("SIP_RECORDING_MAX_CONCURRENT must not be negative (0 = 10)"))
	}
	if c.TasksDueTZ != "" {
		if _, err := time.LoadLocation(c.TasksDueTZ); err != nil || c.TasksDueTZ == "Local" {
			errs = append(errs, fmt.Errorf("TASKS_DUE_TZ must be an IANA zone name, got %q", c.TasksDueTZ))
		}
	}
	if c.RecordingMaxConcurrent < 1 {
		errs = append(errs, errors.New("RECORDING_MAX_CONCURRENT must be >= 1"))
	}
	// The recordings volume shared with the egress; with s3 recordings go to the files bucket.
	if c.StorageDriver != "s3" && (c.RecordingsPath == "" || !strings.HasPrefix(c.RecordingEgressDir, "/")) {
		errs = append(errs, errors.New("RECORDINGS_PATH must be set and RECORDING_EGRESS_DIR an absolute path (STORAGE_DRIVER=fs)"))
	}
	if err := c.Billing.validate(); err != nil {
		errs = append(errs, err)
	}
	if err := c.Office.validate(c.JWTSecret); err != nil {
		errs = append(errs, err)
	}
	if c.BotRatePerSec < 0 || c.BotRatePerSec > 10000 || c.BotMessagesPerMin < 0 || c.BotMessagesPerMin > 100000 {
		errs = append(errs, errors.New("BOT_RATE_PER_SEC must be 0..10000 and BOT_MESSAGES_PER_MIN 0..100000 (0 = default)"))
	}
	if err := errors.Join(errs...); err != nil {
		return fmt.Errorf("config: %w", err)
	}
	return nil
}

// usernameRe: a Calab username (users/contacts.go validates user input with the same shape;
// here it only checks the MAILHOST_RESET_BOTS allowlist).
var usernameRe = regexp.MustCompile(`^[a-z][a-z0-9_]{2,31}$`)

// normalizeDomains trims, drops empties and lowercases a comma-separated env list.
func normalizeDomains(in []string) []string {
	out := make([]string, 0, len(in))
	for _, d := range in {
		if d = strings.ToLower(strings.TrimSpace(d)); d != "" {
			out = append(out, d)
		}
	}
	return out
}

var mailHostDomainRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$`)

func validMailHostDomain(d string) bool { return len(d) <= 253 && mailHostDomainRe.MatchString(d) }

// validKeyPrefix: REDIS_KEY_PREFIX is empty or a plain name ending with ':'. No glob characters
// (the gateway PSUBSCRIBEs to "<prefix>*", the ACL user gets ~<prefix>*), and the final ':'
// keeps "calab:*" from also matching the keys of another application named "calabash".
func validKeyPrefix(p string) bool {
	if p == "" {
		return true
	}
	if len(p) > 64 || !strings.HasSuffix(p, ":") {
		return false
	}
	for _, r := range p {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', strings.ContainsRune("._-:", r):
		default:
			return false
		}
	}
	return true
}

// AllowedOrigins returns the browser origins of the web client (scheme://host[:port]),
// used for CSRF checks on cookie-authenticated requests and for gateway upgrades.
// Sources: PUBLIC_APP_URL, PUBLIC_APP_URL_ALT and PUBLIC_APP_URLS, deduplicated in order.
func (c *Config) AllowedOrigins() []string {
	var out []string
	seen := map[string]bool{}
	for _, u := range append([]string{c.PublicAppURL, c.PublicAppURLAlt}, c.PublicAppURLs...) {
		if o := Origin(u); o != "" && !seen[o] {
			seen[o] = true
			out = append(out, o)
		}
	}
	return out
}

// LandingOrigins returns the normalized origins of PUBLIC_LANDING_URLS.
func (c *Config) LandingOrigins() []string {
	var out []string
	for _, u := range c.PublicLandingURLs {
		if o := Origin(u); o != "" && !slices.Contains(out, o) {
			out = append(out, o)
		}
	}
	return out
}

// Origin normalizes a URL to its origin; "" if it is not an absolute http(s) URL.
func Origin(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	return strings.ToLower(u.Scheme + "://" + u.Host)
}

// MailEnabled reports whether SMTP is configured.
func (c *Config) MailEnabled() bool { return c.SMTPHost != "" }

// MailHostEnabled reports whether the mail-hosting password recovery is configured (ADR-0101).
func (c *Config) MailHostEnabled() bool { return c.MailHostAdminURL != "" }

// LiveKitEnabled reports whether voice is configured.
func (c *Config) LiveKitEnabled() bool { return c.LiveKitAPIKey != "" }

func countSet(ss []string) int {
	n := 0
	for _, s := range ss {
		if s != "" {
			n++
		}
	}
	return n
}

// Package app wires dependencies and routes into one http.Handler. Used by cmd/server
// and by integration tests.
package app

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"github.com/redis/rueidis"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/account"
	"github.com/calaba/calaba/server/internal/achievements"
	"github.com/calaba/calaba/server/internal/ai"
	"github.com/calaba/calaba/server/internal/aifiles"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/billing"
	"github.com/calaba/calaba/server/internal/birthdays"
	"github.com/calaba/calaba/server/internal/blob"
	"github.com/calaba/calaba/server/internal/boards"
	"github.com/calaba/calaba/server/internal/bots"
	"github.com/calaba/calaba/server/internal/buildinfo"
	"github.com/calaba/calaba/server/internal/caldav"
	"github.com/calaba/calaba/server/internal/calendar"
	"github.com/calaba/calaba/server/internal/calls"
	"github.com/calaba/calaba/server/internal/canvas"
	"github.com/calaba/calaba/server/internal/config"
	"github.com/calaba/calaba/server/internal/conversations"
	"github.com/calaba/calaba/server/internal/crr"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/directory"
	"github.com/calaba/calaba/server/internal/disk"
	"github.com/calaba/calaba/server/internal/dms"
	"github.com/calaba/calaba/server/internal/embed"
	"github.com/calaba/calaba/server/internal/events"
	"github.com/calaba/calaba/server/internal/files"
	"github.com/calaba/calaba/server/internal/gateway"
	"github.com/calaba/calaba/server/internal/gptunnel"
	"github.com/calaba/calaba/server/internal/guests"
	"github.com/calaba/calaba/server/internal/health"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/identitypolicy"
	"github.com/calaba/calaba/server/internal/ivr"
	"github.com/calaba/calaba/server/internal/mail"
	"github.com/calaba/calaba/server/internal/mailbox"
	"github.com/calaba/calaba/server/internal/mcp"
	"github.com/calaba/calaba/server/internal/mcpauth"
	"github.com/calaba/calaba/server/internal/messages"
	"github.com/calaba/calaba/server/internal/metrika"
	"github.com/calaba/calaba/server/internal/moderation"
	"github.com/calaba/calaba/server/internal/notes"
	"github.com/calaba/calaba/server/internal/oauthprovider"
	"github.com/calaba/calaba/server/internal/office"
	"github.com/calaba/calaba/server/internal/perm"
	"github.com/calaba/calaba/server/internal/plans"
	"github.com/calaba/calaba/server/internal/push"
	"github.com/calaba/calaba/server/internal/qdrant"
	"github.com/calaba/calaba/server/internal/recording"
	"github.com/calaba/calaba/server/internal/redisx"
	"github.com/calaba/calaba/server/internal/reports"
	"github.com/calaba/calaba/server/internal/rooms"
	"github.com/calaba/calaba/server/internal/rtc"
	"github.com/calaba/calaba/server/internal/search"
	"github.com/calaba/calaba/server/internal/sip"
	"github.com/calaba/calaba/server/internal/sipreg"
	"github.com/calaba/calaba/server/internal/sounds"
	"github.com/calaba/calaba/server/internal/sso"
	"github.com/calaba/calaba/server/internal/stickers"
	"github.com/calaba/calaba/server/internal/superadmin"
	"github.com/calaba/calaba/server/internal/unfurl"
	"github.com/calaba/calaba/server/internal/users"
	"github.com/calaba/calaba/server/internal/voice"
	"github.com/calaba/calaba/server/internal/wiki"
	"github.com/calaba/calaba/server/internal/workspaces"
	"github.com/calaba/calaba/server/internal/ysync"
)

// Deps are the long-lived dependencies of the server.
type Deps struct {
	IdentityEndpointPolicy   sso.EndpointPolicy
	IdentityDirectoryScanner directory.Scanner
	Config                   *config.Config
	DB                       *db.DB
	Redis                    rueidis.Client
	Events                   events.Publisher
	Blob                     blob.Store
	// LiveKit overrides the LiveKit client (tests); nil = real client from config.
	LiveKit rtc.LiveKit
	// UnfurlAllowAddr overrides the link-preview address policy (tests only, to reach a
	// loopback test server); nil = public addresses only. Deliberately not an env var.
	UnfurlAllowAddr func(netip.Addr) bool
	// Mail overrides the mail transport (tests: mail.Fake); nil = SMTP from config, or no
	// mail when SMTP_HOST is empty.
	Mail mail.Sender
	// Egress overrides the LiveKit Egress client (tests); nil = real client from config.
	Egress rtc.Egress
	// BotWebhooks tunes bot webhook delivery (tests: TLS roots of a test server, short
	// backoff); the zero value is production. The address policy is UnfurlAllowAddr's.
	BotWebhooks bots.WebhookOptions
	// CalDAV tunes the CalDAV client and workers (tests: TLS roots, short polls); the zero
	// value is production. The address policy is UnfurlAllowAddr's.
	CalDAV caldav.Options
	// SIP overrides the LiveKit SIP API client (tests); nil = real client from config.
	SIP rtc.SIP
	// SIPOptions tune telephony (tests: address policy, DNS, short timings); the zero value is
	// production with the address policy of UnfurlAllowAddr.
	SIPOptions sip.Options
	// IVRAgent overrides the IVR worker hub (tests); nil = the WebSocket hub (IVR_AGENT_TOKEN).
	IVRAgent rtc.IVRAgent
	// SIPRegistrar overrides the registration agent hub (tests); nil = the WebSocket hub
	// (SIPREG_AGENT_TOKEN).
	SIPRegistrar sip.Registrar
	// Push transports override provider clients in local deterministic tests.
	Push map[v1.PushProvider]push.Provider
	// Seats is the paid-seat hook of admission (ADR-0080, billing.Seats). nil = billing.NoSeats;
	// it is used only with BILLING_ENABLED.
	Seats billing.Seats
}

// BlobConfig is the file store of the configuration (STORAGE_*, ADR-0011).
func BlobConfig(c *config.Config) blob.Config {
	return blob.Config{Driver: c.StorageDriver, Path: c.StoragePath, S3: blob.S3Config{
		Endpoint: c.StorageS3Endpoint, Region: c.StorageS3Region, Bucket: c.StorageS3Bucket,
		AccessKeyID: c.StorageS3AccessKeyID, SecretAccessKey: c.StorageS3SecretAccessKey,
		KeyPrefix: c.StorageS3KeyPrefix, ForcePathStyle: c.StorageS3ForcePathStyle,
	}}
}

// App is the assembled server.
type App struct {
	SSO       *sso.Service
	Directory *directory.Service
	OAuth     *oauthprovider.Service
	Handler   http.Handler
	Auth      *auth.Service
	Gateway   *gateway.Hub
	Files     *files.Service
	Guests    *guests.Service
	RTC       *rtc.Service // nil when LiveKit is not configured
	Plans     *plans.Service
	Mail      *mail.Service
	// Recording: meeting recording and GPTunneL (ADR-0025).
	Recording *recording.Service
	// CRR: the policy of automatic recording (ADR-0181); Conversations: mode A's pipeline.
	CRR           *crr.Policy
	Conversations *conversations.Service
	// Threads: THREADS_ENABLED (ADR-0192) at run time; tests switch it.
	Threads *messages.Flag
	// Search: unified search (ADR-0062).
	Search *search.Service
	// Bots: bots and the Bot API (ADR-0031), with the webhook worker.
	Bots *bots.Service
	// BoardWebhooks: the board webhook worker (ADR-0058 §4).
	BoardWebhooks *boards.Webhooks
	// Birthdays: the hourly birthday-card worker (docs/09 #76).
	Birthdays *birthdays.Service
	// Achievements: catalogs and grants (ADR-0061); its startup task finishes migration 00063.
	Achievements *achievements.Service
	// Calls: one-to-one calls (ADR-0034) with their ring / lost timers.
	Calls *calls.Service
	Push  *push.Service
	// Calendar: meetings (ADR-0038) with the reminder / room badge sweeper.
	Calendar *calendar.Service
	// CalDAV: the users' CalDAV calendars (ADR-0041) with the import sweeper and push worker.
	CalDAV *caldav.Service
	// Boards: task boards (ADR-0042) with the auto-archive sweeper.
	Boards *boards.Service
	// Rooms: room handlers with the temporary rooms sweeper (ADR-0044).
	Rooms *rooms.Handlers
	// Disk: the workspace Disk (ADR-0094) with the hourly trash sweeper.
	Disk *disk.Service
	// Office: editing in ONLYOFFICE Docs (ADR-0143) with the access sweep of open sessions.
	Office *office.Service
	// Wiki: the workspace Wiki (ADR-0096) with its sync socket and the hourly trash sweeper.
	Wiki *wiki.Service
	// Canvas: the workspace Canvas (ADR-0126) with its sync socket and the hourly trash sweeper.
	Canvas *canvas.Service
	// SIP: telephony (ADR-0046) with the lost-call sweeper and the inbound tick (ADR-0117).
	SIP *sip.Service
	// IVR: the IVR worker's endpoint (ADR-0117 §2).
	IVR *ivr.Hub
	// SIPReg: the SIP registration agent's endpoint (ADR-0121).
	SIPReg *sipreg.Hub
	// Mailbox: the bot-driven mailbox password recovery (ADR-0101).
	Mailbox    *mailbox.Service
	billing    *billingRuntime
	metrika    *metrika.Service
	redis      rueidis.Client
	identityDB *db.DB
	// dueTZ: TASKS_DUE_TZ, the zone of the due notices of tasks (ADR-0089).
	dueTZ *time.Location
	// Routes: every registered route pattern (the bot route table test).
	Routes []string
}

// Run starts background work (gateway fan-out, presence sweeper, orphan file cleanup,
// voice reconcile) until ctx is done.
func (a *App) Run(ctx context.Context) {
	go a.Gateway.Run(ctx)
	go a.runIdentityInvalidations(ctx)
	if a.Directory != nil {
		go a.runIdentityDirectory(ctx)
	}
	go a.Files.RunCleanup(ctx, time.Hour)
	go a.Files.RunStagedCleanup(ctx, 10*time.Minute) // board form uploads never submitted (ADR-0064 v2)
	go a.Disk.RunTrashSweep(ctx, disk.SweepInterval)
	go a.Office.RunSweep(ctx, office.SweepInterval)
	go a.Wiki.RunTrashSweep(ctx, wiki.SweepInterval)
	go a.Wiki.RunNotifySweep(ctx, wiki.NotifySweepInterval) // CBF-303: the wiki change-notice window
	go a.Canvas.RunTrashSweep(ctx, canvas.SweepInterval)
	go a.Files.RunStorageMetrics(ctx, time.Minute)
	go a.Guests.RunCleanup(ctx, time.Hour)
	go a.Guests.RunAdmissions(ctx, guests.AdmissionSweep)
	go a.Plans.Run(ctx)
	if a.RTC != nil {
		go a.RTC.RunReconcile(ctx, 30*time.Second)
		go a.RTC.RunIdentityEnforcement(ctx)
		go a.RTC.RunMuteChecks(ctx)
	}
	go a.Mail.Run(ctx) // returns at once without mail
	go a.Recording.Run(ctx)
	go a.Conversations.Run(ctx)             // continuous recording (ADR-0181): leases, recognition, summaries, retention
	go a.Recording.BackfillTranscripts(ctx) // one-shot: transcript_text of results stored before 00064
	go a.Bots.Run(ctx)                      // bot webhook deliveries
	go a.BoardWebhooks.Run(ctx)
	go a.Birthdays.Run(ctx, time.Hour)
	go a.Achievements.RunLegacyMigration(ctx) // one-shot: pictures of migration 00063
	go a.Calls.Run(ctx)
	go a.Push.Run(ctx)
	go a.Calendar.Run(ctx, calendar.Tick)
	go a.CalDAV.Run(ctx)
	go a.Boards.Run(ctx, a.redis, boards.SweepInterval)
	go a.Boards.RunRules(ctx, a.redis)                                 // scheduled automation rules (ADR-0060)
	go a.Boards.RunApprovalNotices(ctx, boards.ApprovalNoticeInterval) // delayed approval notices (ADR-0082)
	go a.Boards.RunDueNotices(ctx, boards.DueNoticeInterval, a.dueTZ)  // due soon / overdue (ADR-0089)
	go a.Rooms.RunTempRooms(ctx, a.redis)
	go a.SIP.Run(ctx)
	go a.SIP.RunInbound(ctx)   // returns at once without LiveKit / IVR_AGENT_TOKEN
	go a.SIP.RunRetention(ctx) // ADR-0137: the call journal's retention, hourly
	go a.IVR.Run(ctx)          // returns at once without IVR_AGENT_TOKEN
	go a.SIPReg.Run(ctx)       // returns at once without SIPREG_AGENT_TOKEN
	go a.billing.Run(ctx)      // returns at once while BILLING_ENABLED=false
	go a.metrika.Run(ctx)      // returns at once without YM_MP_TOKEN
	if a.OAuth != nil {
		go a.OAuth.Run(ctx, a.redis, oauthprovider.SweepInterval) // provider retention
	}
}

// RunAfterListen starts the background work that needs the HTTP listener already serving
// (Tochka webhook registration: the bank sends a test webhook to our URL).
func (a *App) RunAfterListen(ctx context.Context) {
	a.billing.RunAfterListen(ctx)
}

// mailSender: the test override, else SMTP from config, else nil (mail disabled).
func mailSender(d Deps) (mail.Sender, error) {
	if d.Mail != nil {
		return d.Mail, nil
	}
	c := d.Config
	if !c.MailEnabled() {
		return nil, nil
	}
	return mail.NewSMTP(c.SMTPHost, c.SMTPPort, c.SMTPUser, c.SMTPPassword, c.SMTPTLS, c.SMTPFrom)
}

func unfurlPolicy(d Deps) func(netip.Addr) bool {
	if d.UnfurlAllowAddr != nil {
		return d.UnfurlAllowAddr
	}
	if len(d.Config.UnfurlAllowCIDRs) > 0 {
		return unfurl.PublicOrAllowed(d.Config.UnfurlAllowCIDRs)
	}
	return nil // unfurl.PublicAddr
}

// New builds the router. Next stages (gateway, messages, files, rtc) register their
// routes here the same way. The config must be valid (config.Load / Validate): invalid
// PLAN_*_LIMITS panic here.
func New(d Deps) *App {
	superadmin.Configure(d.Config.SuperadminEmails)
	redisx.SetKeyPrefix(d.Config.RedisKeyPrefix) // before any key or channel name is built
	free, team, biz, err := plans.Defaults(d.Config.PlanFreeLimits, d.Config.PlanTeamLimits, d.Config.PlanBusinessLimits)
	if err != nil {
		panic(err) // validated by config.Validate
	}
	planSvc := plans.New(d.DB, d.Redis, free, team, biz)
	planSvc.SetBilling(plans.Billing{Seats: d.Seats, Enabled: d.Config.Billing.Enabled,
		Enforced: d.Config.Billing.Enabled && d.Config.Billing.EnforcementEnabled})
	// Continuous room recording (ADR-0181): the deployment switches and the Business plan gate
	// behind Room.recording_mode and the workspace key.
	crrOn, crrWorkspaces := d.Config.CRR()
	crrPolicy := crr.NewPolicy(crr.NewGate(crrOn, crrWorkspaces), planSvc)
	meetingSpeech, _ := d.Config.CRRMeetingSpeechMode() // validated by config.Validate
	// Mode A's pipeline (ADR-0181 stage 3b): recorder agents and leases, phrase intake,
	// recognition, conversations, summaries, retention.
	convSvc := conversations.New(conversations.Config{
		AgentToken: d.Config.RecorderAgentToken, Gap: d.Config.CRRConversationGap,
		ASR: d.Config.CRRASROn(), ASRURL: d.Config.CRRASRURL, ASRModel: d.Config.CRRASRModel, ASRKey: d.Config.CRRASRAPIKey,
		ASRConcurrency: d.Config.CRRASRConcurrency, ASRMaxLag: d.Config.CRRASRMaxLag,
		SummaryModel: d.Config.CRRSummaryModel, Zone: boards.DueZone(d.Config.TasksDueTZ),
		MeetingSpeech:    meetingSpeech != config.MeetingSpeechOff,
		EmbedConcurrency: d.Config.CRREmbedConcurrency,
		RAGWorkspaces:    d.Config.CRRRAGWorkspaces(),
	}, d.DB, d.Redis, d.Blob, crrPolicy, voice.Store{C: d.Redis})
	// The vector index of the archive (ADR-0186 step 3): Qdrant (deletions go on with it alone)
	// and the embeddings API (search by meaning needs both).
	var vecIndex *conversations.Index
	if d.Config.CRRQdrantURL != "" {
		var e *embed.Client
		if d.Config.CRREmbedURL != "" {
			e = embed.New(d.Config.CRREmbedURL, d.Config.CRREmbedModel, d.Config.CRREmbedAPIKey, time.Minute)
		}
		vecIndex = conversations.NewIndex(e, qdrant.New(d.Config.CRRQdrantURL, d.Config.CRRQdrantAPIKey, 30*time.Second), d.Config.CRRQdrantCollection)
		convSvc.SetVectors(vecIndex)
	}
	base := d.Events
	if base == nil {
		base = events.Redis{C: d.Redis}
	}
	// Voice: the rtc service reacts to permission/membership/session events it publishes
	// through SyncPublisher; everything else publishes through the same decorated publisher.
	var rtcSvc *rtc.Service
	pushSvc := push.New(d.DB, d.Redis, d.Push)
	pushSvc.Avatars = push.NewAvatars(d.Blob)
	base = push.Publisher{Publisher: base, S: pushSvc}
	pub := base
	if d.Config.LiveKitEnabled() {
		lk := d.LiveKit
		if lk == nil {
			lk = rtc.NewLiveKit(d.Config.LiveKitInternalURL, d.Config.LiveKitAPIKey, d.Config.LiveKitAPISecret)
		}
		rtcSvc = rtc.NewService(rtc.Config{
			PublicURL: d.Config.LiveKitURL, APIKey: d.Config.LiveKitAPIKey, Secret: d.Config.LiveKitAPISecret,
			MaxParticipants: d.Config.LiveKitMaxParticipants, LostGrace: d.Config.VoiceLostGrace,
			IdentityTransientGrace: d.Config.IdentityTransientGrace,
			MuteCheckDelay:         d.Config.VoiceMuteCheckDelay,
		}, d.DB, d.Redis, lk, base)
		rtcSvc.Plans = planSvc
		rtcSvc.CRR = crrPolicy
		rtcSvc.OnVoiceChange = convSvc.VoiceChanged // who heard what (ADR-0181 §6.4)
		key, secret := d.Config.LiveKitAPIKey, d.Config.LiveKitAPISecret
		convSvc.Token = func(room, agent string) (string, error) {
			return rtc.RecorderToken(key, secret, room, agent, conversations.RecorderTokenTTL)
		}
		pub = rtc.SyncPublisher{Publisher: base, S: rtcSvc}
	}

	// Bot webhooks (ADR-0031): events bots would get from the gateway are also queued for
	// bots with a webhook. The service gets its own publisher once it is decorated.
	whOpts := d.BotWebhooks
	if whOpts.AllowAddr == nil {
		whOpts.AllowAddr = unfurlPolicy(d)
	}
	botSvc := bots.New(d.DB, d.Redis, nil, planSvc, []byte(d.Config.JWTSecret), whOpts)
	botSvc.PublicURL = d.Config.PublicAppURL
	botSvc.CRR = crrPolicy
	pub = bots.Publisher{Publisher: pub, S: botSvc}
	pub = conversations.Publisher{Publisher: pub, S: convSvc} // a recording setting changed: lease now
	convSvc.Events = pub                                      // ROOM_CONVERSATION (ADR-0181 §11)
	botSvc.SetEvents(pub)

	sender, err := mailSender(d)
	if err != nil {
		panic(err) // config.Validate checks the SMTP settings first
	}
	mailSvc := mail.New(mail.Config{
		PerAddressPerHour: d.Config.MailPerAddressPerHour, EventsPerAddressPerHour: d.Config.MailEventsPerAddressPerHour,
		PerHour: d.Config.MailPerHour, Secret: []byte(d.Config.JWTSecret),
	}, d.DB, d.Redis, sender)

	// Server-side Metrika conversions (ADR-0135): disabled without YM_MP_TOKEN.
	metrikaSvc := metrika.New(d.DB, metrika.Config{
		Token: d.Config.MetrikaMPToken, CounterID: d.Config.MetrikaCounterID, Endpoint: d.Config.MetrikaMPURL, PageURL: d.Config.PublicAppURL,
	})
	billingRT := newBilling(d, planSvc, pub, mailSvc, metrikaSvc) // ADR-0080 v5: billingwiring.go
	authSvc := auth.NewService(d.Config, d.DB, d.Redis, pub)
	pushSvc.Auth = authSvc
	pushSvc.DeviceLimit = redisx.NewRateLimiter(d.Redis, "rl:push-device:", 20, 20)   // 20 at once, 20 per minute
	pushSvc.ResolveLimit = redisx.NewRateLimiter(d.Redis, "rl:push-resolve:", 60, 60) // notification taps: one per second
	authSvc.OnSessionsRevoked = pushSvc.CleanupSessions
	authSvc.CheckSeat = func(ctx context.Context, q *sqlc.Queries, wsID uuid.UUID) error {
		return planSvc.Check(ctx, q, wsID, plans.KindMembers, true)
	}
	authSvc.AdmitSeat = func(ctx context.Context, q *sqlc.Queries, wsID, userID uuid.UUID, role string) error {
		return planSvc.AdmitSeat(ctx, q, wsID, userID, userID, role)
	}
	authSvc.InviteRoles = workspaces.GiveInviteRoles
	authSvc.Mail = mailSvc
	authSvc.Conversions = metrikaSvc
	botSvc.SetAuth(authSvc)
	botPerSec, botMsgsPerMin := d.Config.BotLimits()
	authSvc.BotLimiter = redisx.NewRateLimiter(d.Redis, "rl:bot:req:", botPerSec, float64(botPerSec*60))
	authSvc.OnEmailVerified = func(ctx context.Context, u sqlc.User) []uuid.UUID {
		return workspaces.AcceptEmailInvites(ctx, d.DB, planSvc, crrPolicy, pub, u)
	}
	if rtcSvc != nil {
		rtcSvc.Revoked = authSvc.IsRevoked
		gate := rtcIdentityGate{db: d.DB, auth: authSvc}
		rtcSvc.IdentityAccess = func(ctx context.Context, ws, room, user, session uuid.UUID) error {
			return gate.check(ctx, ws, room, []rtc.IdentityKey{{User: user, Session: session}})[0]
		}
		rtcSvc.IdentityAccessRoom = gate.check
	}
	var egress rtc.Egress
	if rtcSvc != nil {
		if egress = d.Egress; egress == nil {
			egress = rtc.NewEgress(d.Config.LiveKitInternalURL, d.Config.LiveKitAPIKey, d.Config.LiveKitAPISecret)
		}
	}
	recCfg := recording.Config{
		Dir: d.Config.RecordingsPath, EgressDir: d.Config.RecordingEgressDir,
		MaxConcurrent: d.Config.RecordingMaxConcurrent, Secret: []byte(d.Config.JWTSecret), WebURL: d.Config.GPTunnelWebURL,
	}
	if bc := BlobConfig(d.Config); bc.Driver == blob.DriverS3 {
		// The API and the egress may share no disk: the egress uploads into the files bucket.
		recCfg.Bucket = &recording.Bucket{Store: d.Blob, S3: bc.S3}
	}
	recSvc := recording.New(recCfg, d.DB, d.Redis, egress, gptunnel.New(d.Config.GPTunnelAPIURL), pub)
	recSvc.KeepAudio = time.Duration(d.Config.RecordingKeepDays) * 24 * time.Hour
	recSvc.SetSpeakerNames(d.Config.SpeakerNames())
	recSvc.SetMeetingSpeech(meetingSpeech) // the recorder's speech times (ADR-0181 addendum 2026-12-08)
	recSvc.CRR = crrPolicy
	recSvc.PlanInactive = func(ctx context.Context, ws uuid.UUID) bool {
		l, err := planSvc.Lapsed(ctx, ws)
		return err == nil && l
	}
	billingRT.onLapsed = recSvc.StopPlanInactive // the restricted mode ends a running meeting recording
	if rtcSvc != nil {
		rtcSvc.OnEgress = recSvc.HandleEgress
		rtcSvc.OnPersonJoined = recSvc.PersonJoined // meeting autorecord (ADR-0181 §2)
	}
	authLimiter := redisx.NewRateLimiter(d.Redis, "rl:auth:", d.Config.AuthRateBurst, d.Config.AuthRatePerMinute)
	accountLimiter := redisx.NewRateLimiter(d.Redis, "rl:login-acct:", d.Config.LoginAccountBurst, float64(d.Config.LoginAccountBurst)/15) // N per 15 min
	msgLimiter := redisx.NewRateLimiter(d.Redis, "rl:msg:", 5, 60)                                                                         // 5 per 5 s per room and user
	filesSvc := files.NewService(d.DB, d.Blob, pub, d.Config.MaxFileSizeMB<<20, d.Config.StorageMaxTotalBytes)
	// UPLOAD_RATE_BURST at once, refilled at UPLOAD_RATE_PER_HOUR; a superadmin overrides both
	// per workspace (ADR-0155).
	filesSvc.SetLimiter(redisx.NewRateLimiter(d.Redis, "rl:upload:", d.Config.UploadRateBurst, float64(d.Config.UploadRatePerHour)/60),
		d.Config.UploadRateBurst, d.Config.UploadRatePerHour)
	filesSvc.SetPlans(planSvc)
	filesSvc.SetPersonalQuota(d.Config.DefaultPersonalQuotaBytes)
	filesSvc.SetConverter(files.NewConverter(context.Background(), d.Config.FFmpegPath, d.Config.FFprobePath))
	botSvc.SetAvatars(filesSvc)
	recSvc.SetFiles(filesSvc)
	threads := new(messages.Flag) // THREADS_ENABLED (ADR-0192), shared by the messages and the gateway
	threads.Store(d.Config.ThreadsEnabled)
	pushSvc.Threads = threads // addressed pushes of replies, the badge's unread threads (ADR-0192 §5)
	hub := gateway.New(gateway.Config{
		HeartbeatInterval:  d.Config.HeartbeatInterval,
		MaxSessionsPerUser: d.Config.MaxDevicesPerUser,
		ShutdownSpread:     5 * time.Second,
		AllowedOrigins:     d.Config.AllowedOrigins(),
		Plans:              planSvc,
		CRR:                crrPolicy,
		PlanContact:        d.Config.PlanContact(),
		BillingSelfServe:   d.Config.Billing.Enabled && d.Config.Billing.SelfServe,
		Threads:            threads,
		MaxFileMB:          uint32(d.Config.MaxFileSizeMB), //nolint:gosec // config validates 1..MaxFileSizeCapMB
		// One grace for every undecided identity check: calls (rtc) and gateway leases (ADR-0166).
		IdentityTransientGrace: d.Config.IdentityTransientGrace,
	}, d.DB, d.Redis, authSvc, pub)

	authSvc.OnBotRequest = hub.TouchBot
	if d.Config.SpeakerNames() { // RECORDING_SPEAKER_NAMES=off: not advertised in HELLO, frames ignored
		hub.RecordingSpeech = recSvc.ReportSpeech // on-air reports for speaker names (ADR-0169)
	}

	// One-to-one calls (ADR-0034): signalling here, media through rtc (DM voice sessions).
	callSvc := calls.New(d.DB, d.Redis, pub,
		redisx.NewRateLimiter(d.Redis, "rl:call:", 10, 10),  // 10 at once, 10 per minute
		redisx.NewRateLimiter(d.Redis, "rl:call:dm:", 3, 2)) // per DM: 3 at once, then one per 30 s
	callSvc.Presence = hub.PresenceChanged
	pushSvc.Calls = callSvc.Store()
	if rtcSvc != nil {
		rtcSvc.Calls = callSvc
		callSvc.Media = rtcSvc
	}

	// Authenticated API routes: identity + the bot route table (ADR-0031) + fresh per-request
	// permission resolver + the suspension guard (write routes of suspended workspaces,
	// item 32).
	guard := moderation.Guard(d.DB.Q, func(ctx context.Context) uuid.UUID { return auth.MustFromContext(ctx).UserID })
	if rtcSvc != nil {
		hub.IdentityInvalidated = rtcSvc.IdentityChanged
	}
	private := func(h http.Handler) http.Handler {
		g := identityGate(d.DB.Q, authSvc, planSvc.CheckActive, guard(h))
		return authSvc.Require(botGate(d.DB.Q, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			g.ServeHTTP(w, r.WithContext(perm.WithResolver(r.Context(), d.DB.Q)))
		})))
	}

	previews := redisx.NewRateLimiter(d.Redis, "rl:invite-preview:", 30, 30) // 30 per minute per IP, before policy/unknown-code rejection
	mux := &routeRecorder{ServeMux: http.NewServeMux(), capability: publicIdentityGate(d.DB.Q, previews)}
	health.Routes(mux, d.DB.Pool, d.Redis)
	buildinfo.Routes(mux, d.Config.PlanContact())
	mux.Handle("GET /metrics", promhttp.Handler())
	mux.Handle("GET /gateway", hub)

	ah := auth.NewHandlers(authSvc, authLimiter, accountLimiter, d.Config.AllowedOrigins())
	ah.IdentityOrigin = d.Config.IdentityPublicOrigin
	rp, ds, op := wireIdentity(d, mux, authSvc, planSvc.CheckActive)
	ah.Public(mux)
	ah.Private(mux, private)
	ah.TwoFactorRoutes(mux, private) // ADR-0178
	pushSvc.Routes(mux, private)
	account.New(d.DB, authSvc, ah, pub, planSvc).Routes(mux, private) // ADR-0153
	userHandlers := users.NewHandlers(d.DB, pub, hub)
	// ADR-0090: the bots' cache of users with a task notice relay reloads on PATCH /api/me.
	userHandlers.TaskRelaysChanged = botSvc.InvalidateTaskRelays
	userHandlers.UsernameLimit = redisx.NewRateLimiter(d.Redis, "rl:username-check:", 30, 30) // ADR-0077: 30 at once, then one per 2 s
	userHandlers.Routes(mux, private)
	workspaces.NewHandlers(d.DB, pub, d.Blob, workspaces.Limits{
		MaxOwned:      d.Config.MaxWorkspacesPerUser,
		Quota:         d.Config.DefaultWorkspaceQuotaBytes,
		CreateLimiter: redisx.NewRateLimiter(d.Redis, "rl:ws-create:", d.Config.WorkspaceCreatesPerHour, float64(d.Config.WorkspaceCreatesPerHour)/60),
		Plans:         planSvc,
		// Public identity wrapper charges preview requests exactly once.
	}).WithEmailInvites(workspaces.EmailInvites{
		Mail: mailSvc, PublicURL: d.Config.PublicAppURL,
		Lookup: redisx.NewRateLimiter(d.Redis, "rl:invite-lookup:", 20, 20), // 20 per minute
		Send:   redisx.NewRateLimiter(d.Redis, "rl:invite-send:", 20, 0.5),  // 20 at once, 30 per hour
	}).WithFiles(filesSvc).WithVoice(voice.Store{C: d.Redis}.Rooms).WithEmailGate(authSvc.EmailGate()).WithAuth(authSvc).WithCRR(crrPolicy).WithOwnedBots(botSvc).Routes(mux, private)
	roomHandlers := rooms.NewHandlers(d.DB, pub).WithPlans(planSvc).WithCRR(crrPolicy)
	roomHandlers.PublicURL = d.Config.PublicAppURL
	roomHandlers.Temp = rooms.TempLimits{
		MaxTTL:       time.Duration(d.Config.TempRoomMaxTTLDays) * 24 * time.Hour,
		PerWorkspace: d.Config.TempRoomsPerWorkspace,
	}
	roomHandlers.EmailGate = authSvc.EmailGate()
	roomHandlers.System = messages.NewSystem(d.DB, pub) // the room picture's system message (ADR-0092)
	roomHandlers.Conversations = convSvc                // a deleted room's recorded conversations (ADR-0181 §12.1)
	roomHandlers.Routes(mux, private)
	roomHandlers.CategoryRoutes(mux, private)
	msgHandlers := messages.NewHandlers(d.DB, pub, msgLimiter)
	msgHandlers.BotLimiter = redisx.NewRateLimiter(d.Redis, "rl:bot:msg:", botMsgsPerMin, float64(botMsgsPerMin))
	msgHandlers.Receipts = messages.NewReceipts(d.DB, pub, d.Redis)
	msgHandlers.Threads = threads
	boardSvc := boards.New(d.DB, pub, planSvc, filesSvc)
	boardSvc.PublicURL = d.Config.PublicAppURL
	boardSvc.LinkOrigins = d.Config.AllowedOrigins() // task links in task texts (ADR-0194)
	boardSvc.Relay = botSvc                          // task notices relayed to the bots users chose (ADR-0090)
	boardSvc.FormReadLimit = redisx.NewRateLimiter(d.Redis, "rl:form-read:", 30, 30)
	boardSvc.FormIPLimit = redisx.NewRateLimiter(d.Redis, "rl:form-ip:", 5, 5)
	boardSvc.FormUserLimit = redisx.NewRateLimiter(d.Redis, "rl:form-user:", 10, 10)
	boardSvc.FormSubmitLimit = redisx.NewRateLimiter(d.Redis, "rl:form-submit:", 30, 30)
	boardSvc.FormUploadLimit = redisx.NewRateLimiter(d.Redis, "rl:form-upload:", 20, 20)       // staged files: 20 per minute per IP / user
	boardSvc.FormUploadFormLimit = redisx.NewRateLimiter(d.Redis, "rl:form-upload-f:", 60, 60) // and 60 per minute per form
	boardSvc.CreateLimit = redisx.NewRateLimiter(d.Redis, "rl:task-create:", 60, 60)           // 60 at once, one per second
	boardSvc.SearchLimit = redisx.NewRateLimiter(d.Redis, "rl:task-search:", 30, 60)           // ⌘K: 30 at once, one per second
	boardSvc.ReleaseLimit = redisx.NewRateLimiter(d.Redis, "rl:board-release:", 30, 30)        // CI releases: 30 per minute per board
	msgHandlers.TaskHook = boardSvc.TaskHook
	msgHandlers.TaskCommentHook = boardSvc.TaskCommentHook
	msgHandlers.RecordingCardHook = recSvc.DeleteWithCard                              // the card's message never outlives a live recording (CBF-353)
	boardHooks := boardSvc.EnableWebhooks(d.Redis, []byte(d.Config.JWTSecret), whOpts) // same delivery options as bots
	boardSvc.EnableGit(d.Redis, []byte(d.Config.JWTSecret))                            // repository webhooks of boards (ADR-0060)
	msgHandlers.Routes(mux, private)
	boardSvc.Routes(mux, private)
	searchSvc := search.New(d.DB)
	searchSvc.Threads = threads                                            // threads=1 (ADR-0192 §6)
	searchSvc.Limit = redisx.NewRateLimiter(d.Redis, "rl:search:", 30, 60) // unified search (ADR-0062): 30 at once, one per second
	// POST /api/conversations/search (ADR-0186 step 1): CRR_RAG, CRR_WORKSPACES.
	searchSvc.RAG = convSvc.RAGOn
	searchSvc.SetVectors(vecIndex)  // step 3: by meaning too (CRR_QDRANT_URL and CRR_EMBED_URL)
	crrPolicy.SetRAG(convSvc.RAGOn) // WorkspaceSnapshot.rag_available
	// POST /api/conversations/ask (ADR-0186 step 2): per person CRR_ASK_PER_MINUTE (as many at
	// once), per workspace CRR_ASK_DAILY a day; the model is set with the AI integration below.
	askPerMinute, askDaily := d.Config.CRRAskLimits()
	searchSvc.AskLimit = redisx.NewRateLimiter(d.Redis, "rl:crr-ask:", askPerMinute, float64(askPerMinute))
	searchSvc.AskDaily = redisx.NewRateLimiter(d.Redis, "rl:crr-ask-ws:", askDaily, float64(askDaily)/(24*60))
	searchSvc.Routes(mux, private)
	dmHandlers := dms.NewHandlers(d.DB, pub, redisx.NewRateLimiter(d.Redis, "rl:dm-create:", 10, 0.5)) // 10 at once, 30 per hour
	dmHandlers.EmailGate = authSvc.EmailGate()
	dmHandlers.Routes(mux, private)
	dmHandlers.BlockRoutes(mux, private)                // ADR-0154
	reports.NewHandlers(d.DB, pub).Routes(mux, private) // ADR-0154
	notes.NewHandlers(d.DB, pub, d.Config.DefaultPersonalQuotaBytes).Routes(mux, private)
	filesSvc.Routes(mux, private)
	diskSvc := disk.New(d.DB, pub, filesSvc, planSvc)
	diskSvc.PublicURL = d.Config.PublicAppURL
	diskSvc.LinkReadLimit = redisx.NewRateLimiter(d.Redis, "rl:disk-link:", 60, 60)           // public link page + thumbnail: 60 per minute per IP
	diskSvc.LinkDownloadLimit = redisx.NewRateLimiter(d.Redis, "rl:disk-link-dl:", 30, 30)    // public downloads (each Range request): 30 per minute per IP
	diskSvc.LinkArchiveLimit = redisx.NewRateLimiter(d.Redis, "rl:disk-link-zip:", 3, 0.2)    // «Скачать всё» of a folder link: 3 at once, then one per 5 minutes per IP
	diskSvc.LinkUnlockLimit = redisx.NewRateLimiter(d.Redis, "rl:disk-link-pw:", 5, 5)        // password attempts on a protected link (ADR-0167): 5 at once, 5 per minute per IP
	diskSvc.LinkUnlockLinkLimit = redisx.NewRateLimiter(d.Redis, "rl:disk-link-pwl:", 20, 10) // and 20 at once, 10 per minute per link (whatever the IPs)
	diskSvc.UnlockKey = disk.DeriveUnlockKey([]byte(d.Config.JWTSecret))
	diskSvc.ArchiveLimit = redisx.NewRateLimiter(d.Redis, "rl:disk-zip:", 10, 2) // a member's archives (CBF-343): 10 at once, then 2 per minute per person
	diskSvc.Tickets = disk.ValkeyTickets{C: d.Redis}
	diskSvc.Policy = func(ctx context.Context, id auth.Identity) (context.Context, error) {
		// No bearer comes with a ticket: a bot's token and its delegation are checked again here,
		// a person's session by the policy itself.
		if err := authSvc.CheckMachine(ctx, id); err != nil {
			return nil, err
		}
		return authSvc.WithPolicy(ctx, id, identitypolicy.WorkspaceRead), nil
	}
	diskSvc.Routes(mux, private)
	// Office editing (ADR-0143): the routes are always registered (one route table); off = 404.
	oc := d.Config.Office
	officeSessions := office.ValkeySessions{C: d.Redis, TTL: oc.SessionTTL}
	apiURL := oc.APIURL
	if apiURL == "" {
		apiURL = d.Config.PublicAppURL
	}
	officeSvc := office.New(office.Config{
		Enabled: oc.Enabled, DocsURL: oc.DocsURL, DocsInternalURL: oc.DocsInternalURL, APIURL: apiURL,
		Secret: []byte(oc.JWTSecret), URLKey: office.DeriveURLKey([]byte(d.Config.JWTSecret)),
		ThemeDark: oc.ThemeDark, ThemeLight: oc.ThemeLight, FileURLTTL: oc.FileURLTTL, MaxSize: oc.MaxSizeMB << 20,
		SessionTTL: oc.SessionTTL,
	}, &office.DiskStore{DB: d.DB, Files: filesSvc, Disk: diskSvc, PlanActive: planSvc.CheckActive}, officeSessions)
	officeSvc.Announce = diskSvc
	diskSvc.Office = officeSvc                                                          // the read-only viewer of public links (ADR-0165)
	officeSvc.ConfigLimit = redisx.NewRateLimiter(d.Redis, "rl:office-config:", 30, 30) // opens: 30 at once, 30 per minute per user
	officeSvc.ConvertLimit = redisx.NewRateLimiter(d.Redis, "rl:office-convert:", 5, 5) // «Сохранить как»: 5 per minute per user
	officeSvc.DocsLimit = redisx.NewRateLimiter(d.Redis, "rl:office-ds:", 120, 120)     // Document Server file + callback requests: 120 per minute per item
	if oc.Enabled {
		diskSvc.Editing = officeSessions // «Редактирует Имя», the delete-forever guard
	}
	officeSvc.Routes(mux, private)
	wikiSvc := wiki.New(d.DB, pub, filesSvc, planSvc)
	wikiSvc.PublicURL = d.Config.PublicAppURL
	wikiSvc.LinkReadLimit = redisx.NewRateLimiter(d.Redis, "rl:wiki-link:", 60, 60)     // public page + state: 60 per minute per IP
	wikiSvc.LinkFileLimit = redisx.NewRateLimiter(d.Redis, "rl:wiki-link-f:", 120, 120) // public pictures: 120 per minute per IP
	wikiSvc.CommentLimit = redisx.NewRateLimiter(d.Redis, "rl:wiki-comment:", 20, 20)   // CBF-302: 20 at once, 20 per minute
	allowed := d.Config.AllowedOrigins()
	wikiSvc.EnableSync(d.Redis, authSvc, func(origin string, cookie bool) bool { return gateway.OriginAllowed(origin, cookie, allowed) }, wiki.SyncConfig{})
	wikiSvc.Routes(mux, private)
	canvasSvc := canvas.New(d.DB, pub)
	canvasSvc.CommentLimit = redisx.NewRateLimiter(d.Redis, "rl:canvas-comment:", 20, 20) // ADR-0127 wave 4: 20 at once, 20 per minute
	canvasSvc.PublicURL = d.Config.PublicAppURL
	canvasSvc.LinkReadLimit = redisx.NewRateLimiter(d.Redis, "rl:canvas-link:", 60, 60)    // ADR-0127 wave 5: the public name, 60 per minute per IP
	canvasSvc.LinkSyncLimit = redisx.NewRateLimiter(d.Redis, "rl:canvas-link-ws:", 20, 10) // … the anonymous socket's connects: 20 at once, 10 per minute per IP
	canvasSvc.Billing = planSvc
	canvasSvc.Files = filesSvc
	canvasSvc.Plans = planSvc
	canvasSvc.EnableSync(d.Redis, authSvc, func(origin string, cookie bool) bool { return gateway.OriginAllowed(origin, cookie, allowed) }, ysync.Config{})
	canvasSvc.Routes(mux, private)
	stickers.NewHandlers(d.DB, pub, filesSvc, planSvc,
		redisx.NewRateLimiter(d.Redis, "rl:sticker-upload:", 10, 1)).Routes(mux, private) // 10 batches at once, 60 per hour
	sounds.NewHandlers(d.DB, pub, filesSvc, voice.Store{C: d.Redis}).Routes(mux, private)
	guestSvc := guests.NewService(d.DB, authSvc, pub, d.Blob,
		redisx.NewRateLimiter(d.Redis, "rl:guest:", 5, 5.0/60), d.Config.AllowedOrigins()) // 5 guests/h per IP
	guestSvc.Plans = planSvc
	guestSvc.CRR = crrPolicy
	guestSvc.Present = hub.Present // the guest-membership sweep skips connected users (ADR-0098)
	guestSvc.Routes(mux, private)
	admin := plans.NewAdmin(d.DB, planSvc, pub, redisx.NewRateLimiter(d.Redis, "rl:admin:", 60, 60)) // 60 per minute
	admin.UploadDefaults = plans.UploadDefaults{Burst: d.Config.UploadRateBurst, PerHour: d.Config.UploadRatePerHour, MaxFileMB: int(d.Config.MaxFileSizeMB)}
	admin.StorageQuota = func(ctx context.Context, q *sqlc.Queries, userID uuid.UUID) (*v1.UserStorageQuota, error) {
		qt, err := notes.PersonalQuota(ctx, q, userID, d.Config.DefaultPersonalQuotaBytes)
		return qt.Proto(), err
	}
	admin.Routes(mux, private)
	// Balance billing (ADR-0080 v5): every route registered; 501 while BILLING_ENABLED=false.
	billingRT.Routes(mux, private)
	achSvc := achievements.New(d.DB, d.Blob, filesSvc, pub, voice.Store{C: d.Redis}.Rooms)
	achSvc.Plans = planSvc
	achSvc.Routes(mux, private)
	unfurlSvc := unfurl.NewService(d.Redis, []byte(d.Config.JWTSecret),
		redisx.NewRateLimiter(d.Redis, "rl:unfurl:", 30, 120), unfurl.Options{AllowAddr: unfurlPolicy(d)})
	unfurlSvc.Internal = boardSvc.Unfurl(d.Config.AllowedOrigins()) // own /t/ and /b/ links (ADR-0042)
	unfurlSvc.Routes(mux, private)
	recSvc.Routes(mux, private)
	botSvc.Routes(mux, private)
	// Mailbox password recovery through a bot (ADR-0101): off unless MAILHOST_ADMIN_URL is
	// set (the routes then answer 404). The two Bot API routes go through the private gate;
	// the redemption route is public — the one-time token is the credential.
	mailboxSvc := mailbox.New(d.DB, d.Redis, mailbox.NewHosting(d.Config.MailHostAdminURL, d.Config.MailHostAdminToken), slog.Default())
	mailboxSvc.Enabled = d.Config.MailHostEnabled()
	mailboxSvc.Domains = d.Config.MailHostDomains
	mailboxSvc.ResetBots = d.Config.MailHostResetBots
	mailboxSvc.PublicURL = d.Config.PublicAppURL
	mailboxSvc.Routes(mux, private)
	bdSvc := birthdays.New(d.DB, pub)
	bdSvc.Routes(mux, private)
	callSvc.Routes(mux, private)
	calSvc := calendar.New(calendar.Config{PublicURL: d.Config.PublicAppURL, Secret: []byte(d.Config.JWTSecret), MailFrom: d.Config.SMTPFrom},
		d.DB, pub, mailSvc,
		redisx.NewRateLimiter(d.Redis, "rl:event-write:", 30, 2), // 30 at once, 120 per hour
		redisx.NewRateLimiter(d.Redis, "rl:event-rsvp:", 30, 30)) // signed answer links: 30 per minute per IP
	calSvc.CommentLimit = redisx.NewRateLimiter(d.Redis, "rl:event-comment:", 20, 20) // ADR-0104: 20 at once, 20 per minute
	calSvc.Presence = hub.Statuses
	calSvc.EmailGate = authSvc.EmailGate()
	calSvc.CheckBillingOpen = authSvc.CheckBillingOpen
	calSvc.SubscriptionReads = redisx.NewRateLimiter(d.Redis, "rl:calendar-feed:", 30, 30)
	// CalDAV push and meeting mails leave Calab without a request: the workspace identity
	// policy decides per user (ADR-0054).
	calSvc.Identity = &identitypolicy.Delivery{Loader: identitypolicy.NewSQLLoader(d.DB.Q, d.Config.IdentityEntitlements())}
	recSvc.OnStarted = calSvc.RecordingStarted
	calSvc.FreeBusyLimit = redisx.NewRateLimiter(d.Redis, "rl:freebusy:", 60, 60) // ADR-0041 §5: 60 per minute
	calSvc.SuggestLimit = redisx.NewRateLimiter(d.Redis, "rl:suggest:", 30, 30)   // 30 per minute
	calSvc.Routes(mux, private)
	roomHandlers.Meetings = calSvc  // temporary rooms book and close meetings (ADR-0044)
	calSvc.TempRooms = roomHandlers // meetings get their own temporary rooms (ADR-0112)
	cdOpts := d.CalDAV
	if cdOpts.AllowAddr == nil {
		cdOpts.AllowAddr = unfurlPolicy(d)
	}
	if cdOpts.SyncInterval == 0 {
		cdOpts.SyncInterval = d.Config.CalDAVSyncInterval
	}
	cdSvc := caldav.New(d.DB, d.Redis, calSvc, []byte(d.Config.JWTSecret), cdOpts,
		redisx.NewRateLimiter(d.Redis, "rl:caldav-connect:", 5, 5.0/60), // 5 per hour
		redisx.NewRateLimiter(d.Redis, "rl:caldav-sync:", 1, 1))         // once per minute
	cdSvc.DeleteLimit = redisx.NewRateLimiter(d.Redis, "rl:caldav-delete:", 30, 30) // ADR-0045 amendment 1: 30 per minute
	calSvc.Changed = cdSvc.EventChanged
	calSvc.ExternalReminders = cdSvc.DueReminders                                        // ADR-0045 amendment 3: one sweep, one EVENT_REMINDER
	cdSvc.AllowsCalDAV, calSvc.AllowsCalDAV = planSvc.AllowsCalDAV, planSvc.AllowsCalDAV // Free has no CalDAV (ADR-0024)
	cdSvc.Routes(mux, private)
	calSvc.WidgetRoutes(mux, private, authSvc,
		redisx.NewRateLimiter(d.Redis, "rl:calendar-widget-issue:", 10, 1),
		redisx.NewRateLimiter(d.Redis, "rl:calendar-widget-read:", 12, 2), cdSvc.WidgetEvents)
	// Telephony (ADR-0046): phone lines join rooms through the LiveKit SIP API.
	var lkSIP rtc.SIP
	var lkRooms rtc.LiveKit
	if rtcSvc != nil {
		if lkSIP = d.SIP; lkSIP == nil {
			lkSIP = rtc.NewSIP(d.Config.LiveKitInternalURL, d.Config.LiveKitAPIKey, d.Config.LiveKitAPISecret)
		}
		if lkRooms = d.LiveKit; lkRooms == nil {
			lkRooms = rtc.NewLiveKit(d.Config.LiveKitInternalURL, d.Config.LiveKitAPIKey, d.Config.LiveKitAPISecret)
		}
	}
	sipOpts := d.SIPOptions
	if sipOpts.AllowAddr == nil {
		sipOpts.AllowAddr = unfurlPolicy(d)
	}
	sipSvc := sip.New(d.DB, d.Redis, lkRooms, lkSIP, pub, planSvc, []byte(d.Config.JWTSecret), sipOpts)
	sipSvc.SetFiles(filesSvc)
	sipSvc.Presence = hub.PresenceChanged
	if rtcSvc != nil { // ADR-0137 §3: the personal call's room tokens
		sipSvc.SetMedia(d.Config.LiveKitURL, d.Config.LiveKitAPIKey, d.Config.LiveKitAPISecret)
	}
	// Phone call recording to the Disk (ADR-0131): the meeting recorder's egress and storage.
	recLoc, _ := time.LoadLocation(d.Config.SIPRecordingTZ) // validated by config
	recSvc.SetPhone(recording.PhoneConfig{Location: recLoc, MaxConcurrent: d.Config.SIPRecordingMaxConcurrent, Disk: diskSvc, MaxCall: sip.MaxCallTime})
	sipSvc.SetRecorder(recSvc)
	recSvc.SetJournal(sipSvc) // ADR-0137: the recording's steps in the call journal
	// Inbound calls (ADR-0117 step 2): the IVR worker's endpoint, its prompts and events.
	ivrHub := ivr.New(d.Redis, d.Config.IVRAgentToken)
	ivrHub.Routes(mux)
	ivrHub.OnEvent = sipSvc.AgentEvent
	ivrHub.Prompt = sipSvc.PromptFile
	var agent rtc.IVRAgent = ivrHub
	if d.IVRAgent != nil {
		agent = d.IVRAgent
	}
	if rtcSvc != nil && (ivrHub.Configured() || d.IVRAgent != nil) {
		sipSvc.SetInbound(agent, sip.InboundConfig{PublicURL: d.Config.LiveKitURL, APIKey: d.Config.LiveKitAPIKey,
			Secret: d.Config.LiveKitAPISecret, Allowed: d.Config.SIPInboundAllowedAddresses})
	}
	// Inbound calls over a registration at the provider (ADR-0121): the registration agent.
	sipregHub := sipreg.New(d.Redis, d.Config.SIPRegAgentToken)
	sipregHub.Source = sipSvc
	sipregHub.OnEvent = sipSvc.RegistrarEvent
	sipregHub.Routes(mux)
	var registrar sip.Registrar = sipregHub
	if d.SIPRegistrar != nil {
		registrar = d.SIPRegistrar
	}
	if registrar.Configured() {
		sipSvc.SetRegistrar(registrar)
	}
	sipSvc.Routes(mux, private)
	// AI integration (CBF-60): the workspace's model provider and its check.
	aiSvc := ai.New(d.DB, d.Redis, []byte(d.Config.JWTSecret), d.Config.GPTunnelAIURL, unfurlPolicy(d))
	aiSvc.Plans = planSvc // CBF-69: AI features are Business only
	aiSvc.Routes(mux, private)
	// Conversation summaries (ADR-0181 §5.4) only through GPTunneL (the owner's decision
	// 07.12.2026): a workspace whose AI integration is another provider, not ready, or without
	// AI in the plan keeps the transcript only — a transcript never goes to another provider.
	convSvc.Summarize = func(ctx context.Context, ws uuid.UUID, system, transcript string) (string, string, error) {
		out, model, err := aiSvc.CompleteGPTunnel(ctx, ws, "crr_summary", d.Config.CRRSummaryModel,
			[]ai.Message{{Role: "system", Content: system}, {Role: "user", Content: transcript}})
		if errors.Is(err, ai.ErrNotReady) || errors.Is(err, ai.ErrPlanRequired) || errors.Is(err, ai.ErrNotGPTunnel) {
			return "", "", conversations.ErrNoAI
		}
		return out, model, err
	}
	// Answers over the archive (ADR-0186 §5): the same rule as summaries — GPTunneL only.
	searchSvc.Ask = crrAsker{ai: aiSvc, model: d.Config.CRRAskModelName()}
	convSvc.Reserve, convSvc.NoRoom = filesSvc.ReserveWorkspace, files.IsQuotaError
	convSvc.Routes(mux)
	convSvc.ArchiveRoutes(mux, private) // reading the archive (ADR-0181 stage 3c)
	// Smart tasks (CBF-68): the boards' «Создать умную задачу» calls the workspace's model.
	boardSvc.AI = aiSvc
	boardSvc.SmartUserLimit = redisx.NewRateLimiter(d.Redis, "rl:smart-task:", 10, 5)         // 10 at once, then 5 per minute per person
	boardSvc.SmartWorkspaceLimit = redisx.NewRateLimiter(d.Redis, "rl:smart-task-ws:", 60, 1) // 60 per hour per workspace
	// CBF-75: the files' content for the model (images, a PDF's first and last page, text).
	boardSvc.SmartFiles = &aifiles.Preparer{Limits: aifiles.Default, PDF: &aifiles.PDFium{}}
	boardSvc.Files = blobFiles{d.Blob}
	if rtcSvc != nil {
		rtcSvc.SIP = sipSvc
		rtcSvc.Routes(mux, private)
	} else {
		rtc.DisabledRoutes(mux, private)
	}
	// MCP for bots (CBF-48): its tools call the routes above through the full chain (h) with
	// the bot's own token, so a tool has exactly the bot's rights.
	mcpHandler := mcp.New(buildinfo.Version)
	mcpHandler.Threads = threads // ADR-0192 §7: the tools' thread arguments
	// CBF-185/187: signed download and upload URLs of the tools (ADR-0158 addendum «files»): the
	// token in the path is the credential; the handlers replay the app's REST call as the caller.
	mcpHandler.URLKey, mcpHandler.Redis, mcpHandler.Origins = mcp.DeriveURLKey([]byte(d.Config.JWTSecret)), d.Redis, d.Config.AllowedOrigins()
	mux.Handle(mcp.FileRoute, http.HandlerFunc(mcpHandler.ServeFile))
	mux.Handle(mcp.UploadRoute, http.HandlerFunc(mcpHandler.ServeUpload))
	// ADR-0158: a person connects an MCP client through OAuth; a 401 of the endpoint points the
	// client to the metadata.
	mcpOAuth := mcpauth.New(mcpauth.Config{DB: d.DB, Auth: authSvc, Origins: d.Config.AllowedOrigins(),
		RegisterLimit:  redisx.NewRateLimiter(d.Redis, "rl:mcp-register:", 10, 10.0/60), // 10 at once, then 10 per hour per address
		AuthorizeLimit: redisx.NewRateLimiter(d.Redis, "rl:mcp-authorize:", 30, 30),     // 30 at once, then 30 per minute
		TokenLimit:     redisx.NewRateLimiter(d.Redis, "rl:mcp-token:", 60, 60)})        // token + revoke: 60 per minute
	authSvc.MCPInnerRoutes = mcp.InnerRoutes()
	mcpOAuth.Routes(mux)
	mux.Handle(mcp.Path, mcpOAuth.Challenge(private(mcpHandler)))
	// CBF-183: the short address https://<app>/mcp — the same endpoint, its own OAuth resource.
	mux.Handle(mcp.ShortPath, mcp.Browsers(mcpOAuth.Challenge(private(mcpHandler))))
	mux.Handle("/api/", httpx.HandlerFunc(func(http.ResponseWriter, *http.Request) error {
		return httpx.NotFound("route")
	}))

	h := httpx.Chain(mux.ServeMux,
		httpx.WithRequestID,
		httpx.WithClientIP(d.Config.TrustedProxies),
		httpx.APIHeaders,
		events.Middleware, // one post-commit publish budget per request
		// Observe reads r.Pattern after routing: no middleware below it may copy the request
		// (r.WithContext), or the mux writes the pattern into the copy (CBF-350).
		httpx.Observe,
		httpx.Recover,
	)
	mcpHandler.API = h
	return &App{Threads: threads, SSO: rp, Directory: ds, OAuth: op, Handler: h, Auth: authSvc, Gateway: hub, Files: filesSvc, Guests: guestSvc, RTC: rtcSvc, Plans: planSvc, Mail: mailSvc,
		Recording: recSvc, CRR: crrPolicy, Conversations: convSvc, Search: searchSvc, Bots: botSvc, Birthdays: bdSvc, Achievements: achSvc, Calls: callSvc, Push: pushSvc, Calendar: calSvc, CalDAV: cdSvc, Boards: boardSvc, BoardWebhooks: boardHooks, Disk: diskSvc, Office: officeSvc, Wiki: wikiSvc, Canvas: canvasSvc, Rooms: roomHandlers, SIP: sipSvc, IVR: ivrHub, SIPReg: sipregHub, billing: billingRT, metrika: metrikaSvc, redis: d.Redis, identityDB: d.DB, Routes: mux.patterns,
		dueTZ: boards.DueZone(d.Config.TasksDueTZ), Mailbox: mailboxSvc}
}

// SetBilling switches billing admission and enforcement at run time (tests; the startup values
// come from BILLING_ENABLED / BILLING_ENFORCEMENT_ENABLED and Deps.Seats): the paid-seat hook,
// Workspace.billing and the billing suspension of every identity gate of this instance.
func (a *App) SetBilling(seats billing.Seats, enabled, enforced bool) {
	a.Plans.SetBilling(plans.Billing{Seats: seats, Enabled: enabled, Enforced: enabled && enforced})
	a.Auth.SetBillingEnforcement(enabled && enforced)
}

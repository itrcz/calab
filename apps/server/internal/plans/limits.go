// Package plans resolves the plan and effective limits of a workspace (ADR-0024) and serves
// the superadmin API. Limits are enforced by the callers (rtc: room members, stream / camera
// quality, streams per room, voice tier; files: storage; Check: members, bots, sticker packs)
// for everyone in the workspace, independent of roles.
package plans

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

// Limits are effective workspace limits; 0 / UNSPECIFIED = no limit.
type Limits struct {
	BoardFormsDisabled bool
	BoardFormsPerBoard uint32
	RoomMembers        uint32
	StreamMaxPreset    v1.ScreenSharePreset
	StreamMaxFPS       uint32
	CameraMaxPreset    v1.ScreenSharePreset
	CameraMaxFPS       uint32
	StreamsPerRoom     uint32
	CamerasPerRoom     uint32 // webcams at once in one voice room; caps the room / workspace camera_limit
	StorageMB          uint64
	Members            uint32 // members without guests; bots count (they take a seat)
	StickerPacks       uint32 // live sticker packs of the workspace (ADR-0030)
	Stickers           uint32 // live stickers over all its packs
	Bots               uint32 // bots that are members of the workspace (ADR-0031)
	AudioMaxKbps       uint32 // highest voice tier, kbps (docs/02 «Битрейт»)
	TempRooms          uint32 // live temporary rooms per creator in the workspace (ADR-0044, CBF-38)
	Boards             uint32 // task boards of the workspace, live and archived (ADR-0042)
	WikiPages          uint32 // live (not trashed) Wiki pages of the workspace (ADR-0096; owner: Free 10, Team 50, Business 500)
	Canvases           uint32 // live (not trashed) canvases of the workspace, folders not counted (ADR-0126; owner: Free 3, Team 30, Business 100)
	// BoardTasks: live (not archived) tasks per board (ADR-0042 §6, CBF-270); DefaultBoardTasks on
	// every built-in plan. 0 = no plan limit, MaxBoardTasks always (BoardTaskCap).
	BoardTasks uint32
	// CalDAVDisabled: CalDAV sync is not part of the plan (Free). A flag, not a count: zero =
	// allowed, like "0 = no limit" elsewhere. CalDAV is per user, so it works if any of the
	// user's workspaces allows it (Service.AllowsCalDAV).
	CalDAVDisabled bool
	// MusicianDisabled: musician mode (ADR-0052) is not part of the plan (Free); the same kind of
	// flag. Decided by the plan of the voice room's workspace (Service.AllowsMusician).
	MusicianDisabled bool
	// ChecklistsDisabled: task checklists (ADR-0058 §5) are Team and above; without them existing
	// checklists are read-only. BoardWebhooksDisabled: board webhooks are Business only; without
	// them a configured webhook stays but delivery pauses. The same kind of flag.
	ChecklistsDisabled    bool
	BoardWebhooksDisabled bool
	// TelephonyDisabled: telephony SIP (ADR-0046) is Business only (owner, 02.10); without it a
	// saved trunk stays readable but cannot be enabled, tested or called through.
	TelephonyDisabled bool
	// AutomationsDisabled: board automations (ADR-0060) are Team and above; without them new rules
	// are refused, existing rules and Git events do not run (the setup stays).
	AutomationsDisabled bool
	// CorporateIdentity: the cloud corporate identity features — SSO, directory sync and the OAuth
	// provider (ADR-0054 §5, ADR-0113) — are part of the plan. A positive flag, unlike the others:
	// ADR-0054 wants no entitlement from a permissive zero, so Limits{} and a key a client did not
	// send mean «no». Business has them; a custom plan or a superadmin override of Team / Business
	// turns them on or off per workspace. The built-in value of a plan kind is fixed (PLAN_*_LIMITS
	// cannot change it): the identity gate reads it from workspace_plans in SQL
	// (identitypolicy.PlanGrantsIdentity).
	CorporateIdentity bool
	// AI: the AI features — the workspace's AI integration, smart tasks and the boards' AI
	// instruction run by the model (CBF-69) — are part of the plan (owner, 22.10: Business only).
	// A positive flag like CorporateIdentity: Limits{}, a key a client did not send and an older
	// custom row mean «no». It follows the plan kind (PLAN_*_LIMITS may set it: the operator's own
	// tariffs) or a custom plan; a superadmin override of Team / Business cannot change it
	// (validatePlan refuses, overriddenLocked ignores a stored key).
	AI bool
	// ContinuousRecording: continuous room recording (ADR-0181 mode A: the workspace key and the
	// recorded rooms) is part of the plan — Business only (owner). A positive flag that follows the
	// plan kind or a custom plan exactly like AI (a superadmin override of Team / Business cannot
	// change it).
	ContinuousRecording bool
}

// Built-in defaults; PLAN_FREE_LIMITS / PLAN_TEAM_LIMITS / PLAN_BUSINESS_LIMITS override them key by key.
var (
	// DefaultFree (owner, 28.09): 5 in a room, 50 members, voice up to «Нормальное» (16 kbps),
	// video up to 720p / 15 fps, one stream per room, 5 GiB of files, one sticker pack with 200
	// stickers, one bot, no CalDAV (owner, 30.09), no musician mode (owner, 01.10, ADR-0052), no
	// checklists and no board webhooks (owner, 02.10, ADR-0058 §5), no telephony (owner, 02.10, ADR-0046),
	// no board automations (owner, 03.10, ADR-0060).
	DefaultFree = Limits{BoardFormsDisabled: true,
		RoomMembers: 5, Members: 50, AudioMaxKbps: 16,
		StreamMaxPreset: v1.ScreenSharePreset_SCREEN_SHARE_PRESET_H720, StreamMaxFPS: 15,
		CameraMaxPreset: v1.ScreenSharePreset_SCREEN_SHARE_PRESET_H720, CameraMaxFPS: 15,
		StreamsPerRoom: 1, CamerasPerRoom: 3, StorageMB: 5 << 10, StickerPacks: 1, Stickers: 200, Bots: 1, Boards: 3, BoardTasks: DefaultBoardTasks, WikiPages: 10, Canvases: 3, TempRooms: 3, CalDAVDisabled: true,
		MusicianDisabled: true, ChecklistsDisabled: true, BoardWebhooksDisabled: true, TelephonyDisabled: true,
		AutomationsDisabled: true,
	}
	// DefaultTeam (owner, 30.09): 15 in a room, 100 workspace members, 300 GiB of files, 5 bots, 30 boards;
	// voice and video not limited by the plan; no board webhooks (ADR-0058 §5), no telephony (ADR-0046).
	DefaultTeam = Limits{BoardFormsPerBoard: 5, RoomMembers: 15, Members: 100, Bots: 5, Boards: 30, BoardTasks: DefaultBoardTasks, WikiPages: 50, Canvases: 30, TempRooms: 10, StorageMB: 300 << 10, StreamsPerRoom: 2, CamerasPerRoom: 10,
		BoardWebhooksDisabled: true, TelephonyDisabled: true}
	// DefaultBusiness (owner, 30.09) is the cloud tier stored as PLAN_ENTERPRISE: 50 in a room,
	// 500 members, 20 bots, 50 boards (the hard cap), 5 streams and 25 cameras per room, 1 TiB of files; voice and video quality unlimited.
	DefaultBusiness = Limits{BoardFormsPerBoard: 20, RoomMembers: 50, Members: 500, Bots: 20, Boards: 50, BoardTasks: DefaultBoardTasks, WikiPages: 500, Canvases: 100, TempRooms: 50, StorageMB: 1 << 20, StreamsPerRoom: 5, CamerasPerRoom: 25,
		CorporateIdentity: true, AI: true, ContinuousRecording: true}
)

// CustomBase is what a stored PLAN_CUSTOM row means for a key it lacks (rows written before the
// key existed): no limit, except flags that are off unless granted (ADR-0058 §5: board webhooks
// and ADR-0046: telephony are Business only, so an older Custom row does not gain them silently;
// checklists default on; ADR-0113: corporate identity, a positive flag, is off unless granted;
// CBF-69: AI, a positive flag too, is off unless granted). Board tasks are DefaultBoardTasks
// (CBF-270): a row written before the key existed was held at the old fixed cap, so it must not
// read as «no plan limit».
var CustomBase = Limits{BoardWebhooksDisabled: true, TelephonyDisabled: true, BoardTasks: DefaultBoardTasks}

// DefaultBoardTasks is the live-task limit of a board on every built-in plan (CBF-270; before it
// a fixed 5000 of ADR-0042 §6).
const DefaultBoardTasks = 10_000

// MaxBoardTasks is the hard bound of live tasks on one board, whatever the plan says (0 = no plan
// limit means this). The server side would take more: the live count is an index-only count over
// tasks_board_status_idx (partial, archived_at IS NULL) and the list is paged by number (PageSize
// 500). The client is the bound: it keeps every live task of an open board in its store
// (ensureBoardTasks loads them all, sequential pages of 500; kanban columns and the list are
// virtualized, but filters, grouping and sorting are passes over the whole board). A Task message
// costs ~7.5 KB of renderer heap whatever its description (measured 08.12 on @calaba/protocol: 10k
// tasks 77 MB, 50k 385 MB, 100k 769 MB) plus one request per 500. 50 000 (~0.4 GB, 100 pages) is
// the most a weak computer keeps workable (CLAUDE.md: performance first); 100 000 is not. Going
// higher needs a board client that does not hold the whole board.
const MaxBoardTasks = 50_000

// BoardTaskCap is the effective live-task cap of one board: BoardTasks, or MaxBoardTasks when the
// plan sets none (0) or more.
func (l Limits) BoardTaskCap() uint32 {
	if l.BoardTasks == 0 || l.BoardTasks > MaxBoardTasks {
		return MaxBoardTasks
	}
	return l.BoardTasks
}

// Upper bounds of every limit (validation of env and admin input).
const (
	maxRoomMembers    = 1000
	maxFPS            = 120
	maxStreamsPerRoom = 100
	maxCamerasPerRoom = 100
	maxStorageMB      = 100 << 20 // 100 TiB
	maxMembers        = 1_000_000
	maxStickerPacks   = 10_000
	maxStickers       = 1_000_000
	maxBots           = 1000
	maxAudioKbps      = 64
	maxTempRooms      = 1000
	maxBoards         = 50 // the hard cap of ADR-0042 §6
	maxWikiPages      = 1_000_000
	maxCanvases       = 1_000_000
)

// audioTiers are the voice tiers a plan may cap at (docs/02 «Битрейт»); 0 = no cap.
var audioTiers = map[uint32]bool{0: true, 8: true, 16: true, 32: true, 64: true}

var presetNames = map[string]v1.ScreenSharePreset{
	"":         v1.ScreenSharePreset_SCREEN_SHARE_PRESET_UNSPECIFIED,
	"economy":  v1.ScreenSharePreset_SCREEN_SHARE_PRESET_ECONOMY,
	"h720":     v1.ScreenSharePreset_SCREEN_SHARE_PRESET_H720,
	"h1080":    v1.ScreenSharePreset_SCREEN_SHARE_PRESET_H1080,
	"original": v1.ScreenSharePreset_SCREEN_SHARE_PRESET_ORIGINAL,
}

func presetName(p v1.ScreenSharePreset) string {
	for k, v := range presetNames {
		if v == p {
			return k
		}
	}
	return ""
}

// limitsJSON is the JSON form of Limits (env and workspace_plans.limits). Presets are
// "economy" | "h720" | "h1080" | "original" | "" (no limit); numbers 0 = no limit.
type limitsJSON struct {
	BoardFormsDisabled  *bool   `json:"board_forms_disabled,omitempty"`
	BoardFormsPerBoard  *uint32 `json:"board_forms_per_board,omitempty"`
	RoomMembers         *uint32 `json:"room_members,omitempty"`
	StreamMaxPreset     *string `json:"stream_max_preset,omitempty"`
	StreamMaxFPS        *uint32 `json:"stream_max_fps,omitempty"`
	CameraMaxPreset     *string `json:"camera_max_preset,omitempty"`
	CameraMaxFPS        *uint32 `json:"camera_max_fps,omitempty"`
	StreamsPerRoom      *uint32 `json:"streams_per_room,omitempty"`
	CamerasPerRoom      *uint32 `json:"cameras_per_room,omitempty"`
	TempRooms           *uint32 `json:"temp_rooms,omitempty"`
	StorageMB           *uint64 `json:"storage_mb,omitempty"`
	Members             *uint32 `json:"members,omitempty"`
	StickerPacks        *uint32 `json:"sticker_packs,omitempty"`
	Stickers            *uint32 `json:"stickers,omitempty"`
	Bots                *uint32 `json:"bots,omitempty"`
	AudioMaxKbps        *uint32 `json:"audio_tier_max_kbps,omitempty"`
	Boards              *uint32 `json:"boards,omitempty"`
	BoardTasks          *uint32 `json:"board_tasks,omitempty"`
	WikiPages           *uint32 `json:"wiki_pages,omitempty"`
	Canvases            *uint32 `json:"canvases,omitempty"`
	CalDAVDisabled      *bool   `json:"caldav_disabled,omitempty"`
	MusicianDisabled    *bool   `json:"musician_disabled,omitempty"`
	Checklists          *bool   `json:"checklists_disabled,omitempty"`
	BoardWebhooks       *bool   `json:"board_webhooks_disabled,omitempty"`
	Telephony           *bool   `json:"telephony_disabled,omitempty"`
	Automations         *bool   `json:"automations_disabled,omitempty"`
	Identity            *bool   `json:"corporate_identity,omitempty"`
	AI                  *bool   `json:"ai,omitempty"`
	ContinuousRecording *bool   `json:"continuous_recording,omitempty"`
}

// ParseLimits applies a JSON object over base: keys present replace the base value, absent
// keys keep it. Empty input returns base. The result is validated.
func ParseLimits(raw string, base Limits) (Limits, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return base, nil
	}
	var j limitsJSON
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&j); err != nil {
		return Limits{}, fmt.Errorf("plan limits: %w", err)
	}
	if dec.More() {
		return Limits{}, errors.New("plan limits: trailing data after the JSON object")
	}
	l := base
	if j.BoardFormsDisabled != nil {
		l.BoardFormsDisabled = *j.BoardFormsDisabled
	}
	if j.BoardFormsPerBoard != nil {
		l.BoardFormsPerBoard = *j.BoardFormsPerBoard
	}
	setU32 := func(dst *uint32, v *uint32) {
		if v != nil {
			*dst = *v
		}
	}
	setU32(&l.RoomMembers, j.RoomMembers)
	setU32(&l.StreamMaxFPS, j.StreamMaxFPS)
	setU32(&l.CameraMaxFPS, j.CameraMaxFPS)
	setU32(&l.StreamsPerRoom, j.StreamsPerRoom)
	setU32(&l.CamerasPerRoom, j.CamerasPerRoom)
	setU32(&l.TempRooms, j.TempRooms)
	setU32(&l.Members, j.Members)
	setU32(&l.StickerPacks, j.StickerPacks)
	setU32(&l.Stickers, j.Stickers)
	setU32(&l.Bots, j.Bots)
	setU32(&l.AudioMaxKbps, j.AudioMaxKbps)
	setU32(&l.Boards, j.Boards)
	setU32(&l.BoardTasks, j.BoardTasks)
	setU32(&l.WikiPages, j.WikiPages)
	setU32(&l.Canvases, j.Canvases)
	if j.StorageMB != nil {
		l.StorageMB = *j.StorageMB
	}
	if j.CalDAVDisabled != nil {
		l.CalDAVDisabled = *j.CalDAVDisabled
	}
	if j.MusicianDisabled != nil {
		l.MusicianDisabled = *j.MusicianDisabled
	}
	if j.Checklists != nil {
		l.ChecklistsDisabled = *j.Checklists
	}
	if j.BoardWebhooks != nil {
		l.BoardWebhooksDisabled = *j.BoardWebhooks
	}
	if j.Telephony != nil {
		l.TelephonyDisabled = *j.Telephony
	}
	if j.Automations != nil {
		l.AutomationsDisabled = *j.Automations
	}
	if j.Identity != nil {
		l.CorporateIdentity = *j.Identity
	}
	if j.AI != nil {
		l.AI = *j.AI
	}
	if j.ContinuousRecording != nil {
		l.ContinuousRecording = *j.ContinuousRecording
	}
	for _, p := range []struct {
		dst  *v1.ScreenSharePreset
		v    *string
		name string
	}{{&l.StreamMaxPreset, j.StreamMaxPreset, "stream_max_preset"}, {&l.CameraMaxPreset, j.CameraMaxPreset, "camera_max_preset"}} {
		if p.v == nil {
			continue
		}
		v, ok := presetNames[strings.ToLower(strings.TrimSpace(*p.v))]
		if !ok {
			return Limits{}, fmt.Errorf("plan limits: %s must be economy, h720, h1080, original or empty, got %q", p.name, *p.v)
		}
		*p.dst = v
	}
	if err := l.Validate(); err != nil {
		return Limits{}, err
	}
	return l, nil
}

// MarshalJSON returns the full JSON form (every key present), as stored in the database.
func (l Limits) MarshalJSON() ([]byte, error) {
	sp, cp := presetName(l.StreamMaxPreset), presetName(l.CameraMaxPreset)
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	err := enc.Encode(limitsJSON{
		BoardFormsDisabled: &l.BoardFormsDisabled, BoardFormsPerBoard: &l.BoardFormsPerBoard,
		RoomMembers: &l.RoomMembers, StreamMaxPreset: &sp, StreamMaxFPS: &l.StreamMaxFPS,
		CameraMaxPreset: &cp, CameraMaxFPS: &l.CameraMaxFPS, StreamsPerRoom: &l.StreamsPerRoom, CamerasPerRoom: &l.CamerasPerRoom, TempRooms: &l.TempRooms,
		StorageMB: &l.StorageMB, Members: &l.Members, StickerPacks: &l.StickerPacks, Stickers: &l.Stickers, Bots: &l.Bots,
		AudioMaxKbps: &l.AudioMaxKbps, Boards: &l.Boards, BoardTasks: &l.BoardTasks, WikiPages: &l.WikiPages, Canvases: &l.Canvases, CalDAVDisabled: &l.CalDAVDisabled, MusicianDisabled: &l.MusicianDisabled,
		Checklists: &l.ChecklistsDisabled, BoardWebhooks: &l.BoardWebhooksDisabled, Telephony: &l.TelephonyDisabled,
		Automations: &l.AutomationsDisabled, Identity: &l.CorporateIdentity, AI: &l.AI,
		ContinuousRecording: &l.ContinuousRecording,
	})
	return bytes.TrimSpace(buf.Bytes()), err
}

// Overrides returns the JSON object of the keys whose value in l differs from base (ADR-0113:
// what a superadmin changed in a Team / Business plan of one workspace), nil when none differ.
// ParseLimits(Overrides(l, base), base) == l.
func Overrides(l, base Limits) ([]byte, error) {
	keys := func(x Limits) (map[string]json.RawMessage, error) {
		raw, err := x.MarshalJSON()
		if err != nil {
			return nil, err
		}
		var m map[string]json.RawMessage
		return m, json.Unmarshal(raw, &m)
	}
	have, err := keys(l)
	if err != nil {
		return nil, err
	}
	def, err := keys(base)
	if err != nil {
		return nil, err
	}
	for k, v := range have {
		if bytes.Equal(v, def[k]) {
			delete(have, k)
		}
	}
	if len(have) == 0 {
		return nil, nil
	}
	return json.Marshal(have)
}

// Validate checks the bounds of every limit.
func (l Limits) Validate() error {
	var errs []error
	check := func(ok bool, field string, bound uint64) {
		if !ok {
			errs = append(errs, fmt.Errorf("plan limits: %s must be ≤ %d", field, bound))
		}
	}
	check(l.RoomMembers <= maxRoomMembers, "room_members", maxRoomMembers)
	check(l.StreamMaxFPS <= maxFPS, "stream_max_fps", maxFPS)
	check(l.CameraMaxFPS <= maxFPS, "camera_max_fps", maxFPS)
	check(l.StreamsPerRoom <= maxStreamsPerRoom, "streams_per_room", maxStreamsPerRoom)
	check(l.CamerasPerRoom <= maxCamerasPerRoom, "cameras_per_room", maxCamerasPerRoom)
	check(l.TempRooms <= maxTempRooms, "temp_rooms", maxTempRooms)
	check(l.StorageMB <= maxStorageMB, "storage_mb", maxStorageMB)
	check(l.Members <= maxMembers, "members", maxMembers)
	check(l.StickerPacks <= maxStickerPacks, "sticker_packs", maxStickerPacks)
	check(l.Stickers <= maxStickers, "stickers", maxStickers)
	check(l.Bots <= maxBots, "bots", maxBots)
	check(l.Boards <= maxBoards, "boards", maxBoards)
	check(l.BoardTasks <= MaxBoardTasks, "board_tasks", MaxBoardTasks)
	check(l.WikiPages <= maxWikiPages, "wiki_pages", maxWikiPages)
	check(l.Canvases <= maxCanvases, "canvases", maxCanvases)
	if !audioTiers[l.AudioMaxKbps] {
		errs = append(errs, fmt.Errorf("plan limits: audio_tier_max_kbps must be 0, 8, 16, 32 or %d", maxAudioKbps))
	}
	for name, p := range map[string]v1.ScreenSharePreset{"stream_max_preset": l.StreamMaxPreset, "camera_max_preset": l.CameraMaxPreset} {
		if p < v1.ScreenSharePreset_SCREEN_SHARE_PRESET_UNSPECIFIED || p > v1.ScreenSharePreset_SCREEN_SHARE_PRESET_ORIGINAL {
			errs = append(errs, fmt.Errorf("plan limits: invalid %s", name))
		}
	}
	return errors.Join(errs...)
}

// Proto converts the limits to the wire message.
func (l Limits) Proto() *v1.PlanLimits {
	return &v1.PlanLimits{
		BoardFormsDisabled: l.BoardFormsDisabled, BoardFormsPerBoard: l.BoardFormsPerBoard,
		RoomMembers: l.RoomMembers, StreamMaxPreset: l.StreamMaxPreset, StreamMaxFps: l.StreamMaxFPS,
		CameraMaxPreset: l.CameraMaxPreset, CameraMaxFps: l.CameraMaxFPS, StreamsPerRoom: l.StreamsPerRoom, CamerasPerRoom: l.CamerasPerRoom, TempRooms: l.TempRooms,
		StorageMb: l.StorageMB, Members: l.Members, StickerPacks: l.StickerPacks, Stickers: l.Stickers, Bots: l.Bots,
		AudioTierMaxKbps: l.AudioMaxKbps, Boards: l.Boards, BoardTasks: l.BoardTasks, WikiPages: l.WikiPages, Canvases: l.Canvases, CaldavDisabled: l.CalDAVDisabled, MusicianDisabled: l.MusicianDisabled,
		ChecklistsDisabled: l.ChecklistsDisabled, BoardWebhooksDisabled: l.BoardWebhooksDisabled, TelephonyDisabled: l.TelephonyDisabled,
		AutomationsDisabled: l.AutomationsDisabled, CorporateIdentity: l.CorporateIdentity, Ai: l.AI,
		ContinuousRecording: l.ContinuousRecording,
	}
}

// FromProto converts the wire message (nil = no limits).
func FromProto(p *v1.PlanLimits) Limits {
	return Limits{
		RoomMembers: p.GetRoomMembers(), StreamMaxPreset: p.GetStreamMaxPreset(), StreamMaxFPS: p.GetStreamMaxFps(),
		CameraMaxPreset: p.GetCameraMaxPreset(), CameraMaxFPS: p.GetCameraMaxFps(), StreamsPerRoom: p.GetStreamsPerRoom(), CamerasPerRoom: p.GetCamerasPerRoom(), TempRooms: p.GetTempRooms(),
		StorageMB: p.GetStorageMb(), Members: p.GetMembers(), StickerPacks: p.GetStickerPacks(), Stickers: p.GetStickers(), Bots: p.GetBots(),
		AudioMaxKbps: p.GetAudioTierMaxKbps(), Boards: p.GetBoards(), BoardTasks: p.GetBoardTasks(), WikiPages: p.GetWikiPages(), Canvases: p.GetCanvases(), CalDAVDisabled: p.GetCaldavDisabled(), MusicianDisabled: p.GetMusicianDisabled(),
		ChecklistsDisabled: p.GetChecklistsDisabled(), BoardWebhooksDisabled: p.GetBoardWebhooksDisabled(), BoardFormsDisabled: p.GetBoardFormsDisabled(), BoardFormsPerBoard: p.GetBoardFormsPerBoard(), TelephonyDisabled: p.GetTelephonyDisabled(),
		AutomationsDisabled: p.GetAutomationsDisabled(), CorporateIdentity: p.GetCorporateIdentity(), AI: p.GetAi(),
		ContinuousRecording: p.GetContinuousRecording(),
	}
}

// StorageBytes is the plan's storage limit in bytes; ok=false when unlimited.
func (l Limits) StorageBytes() (int64, bool) {
	if l.StorageMB == 0 {
		return 0, false
	}
	return int64(l.StorageMB) << 20, true //nolint:gosec // bounded by maxStorageMB
}

// ---- media caps (used by rtc) ----

// presetFPS is the native frame rate of a screen share preset (docs/02-media.md).
func presetFPS(p v1.ScreenSharePreset) uint32 {
	switch p {
	case v1.ScreenSharePreset_SCREEN_SHARE_PRESET_ECONOMY:
		return 5
	case v1.ScreenSharePreset_SCREEN_SHARE_PRESET_ORIGINAL:
		return 30
	}
	return 15
}

// CapPreset lowers p to limit (UNSPECIFIED limit = none). p must be concrete.
func CapPreset(p, limit v1.ScreenSharePreset) v1.ScreenSharePreset {
	if limit != v1.ScreenSharePreset_SCREEN_SHARE_PRESET_UNSPECIFIED && p > limit {
		return limit
	}
	return p
}

func minNonZero(vals ...uint32) uint32 {
	out := uint32(0)
	for _, v := range vals {
		if v != 0 && (out == 0 || v < out) {
			out = v
		}
	}
	return out
}

// StreamFPS returns the frame rate granted to a screen share of the (already capped) preset:
// min(wanted, the preset's own, the plan cap); wanted 0 = the preset's own.
func (l Limits) StreamFPS(preset v1.ScreenSharePreset, wanted uint32) uint32 {
	return minNonZero(wanted, presetFPS(preset), l.StreamMaxFPS)
}

// Camera returns the webcam quality granted for the wanted one: min(wanted, plan cap), where
// UNSPECIFIED / 0 wanted means "the best allowed" (the plan cap, or none).
func (l Limits) Camera(wanted v1.ScreenSharePreset, wantedFPS uint32) (v1.ScreenSharePreset, uint32) {
	p := wanted
	if p == v1.ScreenSharePreset_SCREEN_SHARE_PRESET_UNSPECIFIED || p > v1.ScreenSharePreset_SCREEN_SHARE_PRESET_ORIGINAL {
		p = l.CameraMaxPreset
	} else {
		p = CapPreset(p, l.CameraMaxPreset)
	}
	return p, minNonZero(wantedFPS, l.CameraMaxFPS)
}

// AudioAllowed reports whether the plan lets a room / workspace be set to kbps.
func (l Limits) AudioAllowed(kbps uint32) bool { return l.AudioMaxKbps == 0 || kbps <= l.AudioMaxKbps }

// CapAudio lowers a voice bitrate to the plan's tier cap (0 kbps stays 0: "not set").
func (l Limits) CapAudio(kbps uint32) uint32 {
	if l.AudioMaxKbps > 0 && kbps > l.AudioMaxKbps {
		return l.AudioMaxKbps
	}
	return kbps
}

// CapMedia returns room media settings with the plan's caps applied (audio_bitrate_kbps,
// max_stream_preset, max_streams). m is not modified.
func (l Limits) CapMedia(m *v1.RoomMediaSettings) *v1.RoomMediaSettings {
	out := &v1.RoomMediaSettings{
		AudioBitrateKbps: l.CapAudio(m.GetAudioBitrateKbps()), MaxStreamPreset: m.GetMaxStreamPreset(),
		MaxStreams: m.GetMaxStreams(), CameraLimit: m.GetCameraLimit(), JoinLeaveSoundMax: m.JoinLeaveSoundMax,
	}
	if out.MaxStreamPreset == v1.ScreenSharePreset_SCREEN_SHARE_PRESET_UNSPECIFIED {
		out.MaxStreamPreset = l.StreamMaxPreset
	} else {
		out.MaxStreamPreset = CapPreset(out.MaxStreamPreset, l.StreamMaxPreset)
	}
	if l.StreamsPerRoom > 0 && out.MaxStreams > l.StreamsPerRoom {
		out.MaxStreams = l.StreamsPerRoom
	}
	if l.CamerasPerRoom > 0 && out.CameraLimit > l.CamerasPerRoom {
		out.CameraLimit = l.CamerasPerRoom
	}
	return out
}

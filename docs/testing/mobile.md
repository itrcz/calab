# Телефон

Что здесь: голос на iPhone после фона IA.1–IA.7, входящие звонки и push, разрешения iOS, бейдж, виджеты календаря; шумоподавление на телефоне NS.1–NS.3 — в [voice.md](voice.md). Правила, обозначения и номера разделов из других файлов — в [указателе](../../TESTING.md).

**Содержание**

- [1.5 iPhone: голос после фона и блокировки IA.1–IA.7](#15-iphone-голос-после-фона-и-блокировки-ia1ia7) — звук и микрофон после блокировки, чужого звука, bfcache, смены сети и наушников; нужно: iPhone + второй участник; ~15 мин
- [Phone host/main integration (R07, PostgreSQL 17)](#phone-hostmain-integration-r07-postgresql-17)
- [R15 iOS system answer / call history notifications](#r15-ios-system-answer--call-history-notifications)
- [Native iPhone calendar widgets (ADR-0152)](#native-iphone-calendar-widgets-adr-0152)
- [iOS app-icon badge (ADR-0072 amendment)](#ios-app-icon-badge-adr-0072-amendment)
- [iOS shared-web incoming calls (ADR-0071)](#ios-shared-web-incoming-calls-adr-0071)
- [Phone notification and answer regressions (ADR-0072)](#phone-notification-and-answer-regressions-adr-0072)
- [iOS shared permission settings (ADR-0081)](#ios-shared-permission-settings-adr-0081)

### 1.5 iPhone: голос после фона и блокировки IA.1–IA.7

iPhone (Safari и приложение) + второй участник на десктопе, оба в одной голосовой комнате; лог — Safari «Разработка» → консоль (`voice:`).

| # | Шаг | Ожидается |
|---|---|---|
| IA.1 | iPhone: заблокировать экран на 10 с, разблокировать | без звуков отключения в кармане; голоса снова слышны, iPhone слышат; в логе `page visible after 10 s hidden` |
| IA.2 | Заблокировать на 1–2 мин, разблокировать | сразу «Переподключение…» и вход без ожидания 5–30 с; без тоста об обрыве (длительность — только в логе `link back after N s`) |
| IA.3 | Во время звонка включить музыку в другом приложении / записать кружок в Telegram, вернуться | в шапке панели «Ждём микрофон» жёлтым вместо «Голос подключён» (на телефоне в плашке голоса «Вас не слышно» жёлтым вместо названия комнаты), а не «Переподключение…», тостов нет; после возврата строка исчезает, вас снова слышно; не помогло за ~2 с — «Вас не слышно» |
| IA.4 | Приложение (shell): во время звонка заблокировать на 1–2 мин, разблокировать, ничего не нажимать | звук не заблокирован — голоса слышны сами; заблокирован (`canPlaybackAudio=false` в логе) — тост «Вы не слышите собеседников» с кнопкой «Включить звук» (один, его не вытесняют другие), после «Включить звук» голоса слышны, тост закрыт |
| IA.5 | Safari: уйти со страницы по ссылке и вернуться «Назад» в течение 2 мин | снова в той же комнате (`page restored from the back/forward cache`), микрофон как был |
| IA.6 | Переключить Wi‑Fi ↔ LTE, не выходя из звонка | gateway не переподключается заново при живом сокете (`wake`), голос держится или возвращается сам |
| IA.7 | В комнате с двумя-тремя людьми подключить и отключить наушники (AirPods / проводные), на телефоне и на компьютере | слышны все, а не только вошедшие после переключения; в логе `output devices changed, N remote audio element(s) re-bound` |

### Phone host/main integration (R07, PostgreSQL 17)

- Pinned main: `969bd18fb873218e53518b09c6059c1e6c1c4630`; push migration `00068`, phone ADR `0067`–`0071`.
- `TestPushIdentityExactSessionAndRevocation` checks exact-session assurance isolation,
  scoped/recovery route rejection, revoked proof at dispatch/tap and disabled managed directory.
  `TestIdentityMutationQueryAndPoolInventory` covers guarded push mutations/locking queries.
- Shared web SSO test rejects phone external navigation before flow creation; web/desktop
  adapters keep their own generated SSO path. Phone external SSO/step-up parity remains open.
- Workspace typecheck/tests and web bundle check pass: desktop 2529, mobile 109,
  protocol 439, bot SDK 30 tests; two mobile native-project plugin tests. No Electron in web bundle.
- Device APNs/PushKit, cold locked answer, CallKit audio activation and bidirectional audio
  are **UNVERIFIED**; source tests do not prove them. R01–R06 device/build notes remain historical.
- R07 physical-iOS arm64 Release compiled/signed locally with zero native input drift;
  development APS/WidgetKit/UIScene/audio+voip verified. No installation or runtime proof.
- Go unit `-race` passes. PG17 integration coverage completed after a sequential
  `internal/app` default 10-minute timeout: 241 tests returned without assertion failures;
  `TestUserNotes` had just started (0s). Same `go -list` order, no shuffle/parallel tests:
  only the remaining 109 names ran once with an 8-minute bound, PASS in 238.359s.
  All other server packages pass. Original full command remains exit 1 (timeout);
  this recovery does not claim an uninterrupted green run. GitHub CI uses app shards.
- Two independent security/protocol reviews found no blocker/major.

### R15 iOS system answer / call history notifications

1. Mobile `src/callWire.test.ts`: compile the production Swift clock and pass serialized actions through the real strict TS parser (requires Swift; otherwise explicitly skipped).
2. Desktop `hostIncomingCalls`, `platform/hostActivity`, `lib/gateway/client`: web/system answer race, late ring resolve, old host, local ownership, revocation, hidden parking.
3. Go `internal/push` race tests plus PG17 `TestPushCallHistory*` and all existing `TestPush*`: only MISSED alerts, persisted outcome recheck, private history resolve, cold avatars and APNs bounds.
4. iOS Release compile: both app and notification extension; preserve app Communication Notifications grant and ordinary extension profile.
5. After matching web/API + host rollout: one system answer while foreground, locked/warm and cold; >60s two-way audio, mute, hangup, computer logged in/in voice.
6. Check message avatar/Face ID preview; real missed call has caller and proper label, decline/cancel/end do not create generic New message. Tap opens the existing DM history.
7. Inspect only lifecycle logs if a step fails; no tokens, names, text or full push payloads. Passing source checks is not device acceptance.

### Native iPhone calendar widgets (ADR-0152)

- The four native system surfaces consume the separate ADR-0145 read-only feed; app screens/editing stay in the shared web client (ADR-0067).
- `pnpm -F @calaba/mobile test` and `typecheck`; focused desktop bridge/deep-link/sync tests and typecheck.
- Prior isolated physical-device evidence and remaining production/device gates: `docs/mobile/calendar-widgets-acceptance.md`.
- Deploy the DATE migration and feed first, then shared web and a newly signed binary; no autonomous merge or release.

### iOS app-icon badge (ADR-0072 amendment)

1. `hostBadge.test.ts`, `services/badge.test.ts`: bounded count, document handshake, old hosts, READY, foreground and logout.
2. Mobile suite includes the actual Swift serial writer; zero clears after an in-flight write.
3. PG17 `TestPushBadge*`: DM + visible mentions, private room exclusion, cross-device reads/zero, endpoint revocation and exact-session policy; burst coalescing, at most four active workers and a 750 ms endpoint budget. `TestPushBadgeAcrossReplicas` covers A:3 → B:4 → A:3, rejected/timed-out APNs, cache write/invalidation failures and shared deduplication using real PG17/Redis. `TestAPNSAbsoluteBadgeAndSilentClear`: real JSON/headers, no VoIP badge.
4. iOS Release archive and exported IPA: production APNs, matching version in app/extensions, existing widget/app groups retained.
5. Device acceptance: allow badges; background app receives two DMs and one mention → 3; read one on desktop → 2, read all → no badge; logout → no badge. Repeat with app killed and with badge permission disabled.
6. Simulator push only verifies OS payload behavior; APNs acceptance, Focus and locked-device delivery require a physical device. Both native binary and shared web/API rollout are required.

## iOS shared-web incoming calls (ADR-0071)

1. Сценарий реального устройства: [incoming-calls-testing](../mobile/incoming-calls-testing.md); APNs/cold locked answer пока не проверены.
2. Source gates: mobile protocol/queue/expiry; web READY/revocation/late accept/receipt retry; Go push/config и incoming integration с race.
3. Native R06 build/установка и deployment разрешаются отдельно; [push overlay](../mobile/push-deployment.md) сам ничего не запускает.

## Phone notification and answer regressions (ADR-0072)

- `go test ./internal/push` in `apps/server`: bounded APNs sender/content/caller payloads and attachment labels.
- PG17: `go test -tags integration ./internal/app -run '^(TestPush|TestCallFullCycle|TestPhoneCallAnswerTakesOverDesktopRoom|TestCallOtherDeviceKeepsCall|TestVoiceOtherDeviceTakesOver)'`.
- `corepack pnpm -F @calaba/desktop exec vitest run src/renderer/services/hostIncomingCalls.test.ts src/renderer/services/call.test.ts src/renderer/lib/callModel.test.ts`.
- macOS: `swiftc apps/mobile/modules/calab-session-activity/ios/CalabCallReadiness.swift apps/mobile/tests/CallReadinessTests.swift -o /tmp/calab-call-readiness-tests && /tmp/calab-call-readiness-tests`.
- Baseline repairs: include `voice.test.ts`, `platform/hostActivity.test.ts` and mobile bridge tests; verify idempotent mute, immediate capture gate, ownership/moderator limits, optional mute-capability negotiation and no native-action echo.
- `go test -race -p 1 -tags integration ./internal/app -run '^TestPush'`: retained late taps, deleted/revoked/expired references, bounded receipt admission and expired pending jobs. Provider units keep APNs/FCM transport deadlines short.
- macOS: compile/run `CalabPushRetry.swift` with `apps/mobile/tests/PushRetryTests.swift`; verify cooldown and lifecycle-triggered recovery. Device logout vs reload notification cleanup and system microphone/audio are separate manual gates.
- Device after web/API + host update: sender/text after Face ID; caller name; one system answer;
  desktop in workspace room yields; bidirectional audio stays alive >30 s with phone locked.
- Repeat warm/background and terminated launches separately; no generic claim of cold-call success.


R11 communication presentation: `go test -race ./internal/push` covers bounded avatars,
cache/fallback and APNs payload limits; `TestPushMessageFreshPermissionsPreviewAndDedupe`
adds an uploaded private avatar to authorized delivery. Mobile plugin tests validate the
new notification extension across prebuild/CocoaPods serialization. Compile/run
`CalabCommunicationPayload.swift` with `tests/CommunicationPayloadTests.swift` for malformed,
oversized and old payloads; compile the extension against the iOS SDK. Actual system avatar
rendering, grouping and lock-screen preview policy require the device checklists.

Message preview: `TestPushPreviewPrivacySettingsAndLegacyClients`,
`TestPushPreviewPrivacyAtDispatchAndRetry`, `TestPushHiddenAttachmentCaptionAndFilename`,
`TestPushDMPreviewIsPersonal` cover optional false, old clients, recipient isolation,
dispatch/retry freshness and hidden caption/file names while retaining room/group identity.
`TestAPNSHiddenMessageBodyRetainsSenderAndAvatar` inspects actual APNs HTTP JSON.
`TestPushMutedDeliveredMessageStillResolves` separates delivery preferences from tap access.
`TestPushIncomingVoIPCurrentRingSessionAndExpiry` retains caller name/avatar with message
previews disabled. `TestAvatarWarmCacheSurvivesConcurrentColdLoad` exercises cache contention.
Historical R12 layout captures in `docs/mobile/qa/` predate the personal-only setting; they
are not current phone evidence. Visual suites remain disabled.

## iOS shared permission settings (ADR-0081)

1. Run desktop `hostMediaPermissions`, `hostActivity`, `web` and mobile `mediaPermissionsProtocol` tests: old host, strict operations, document revocation, timeout and notification-state isolation.
2. Compile iOS Release with the patched WebView; verify the patch and frozen lockfile.
3. Fresh permission state: request microphone/camera separately from shared settings; expect the corresponding iOS alert, no recording/camera capture and no extra WebKit prompt after grant.
4. Deny, use Open system settings, grant there and return: shared settings refresh without a reload. Repeat for denied notifications.
5. During a call, visiting permission settings must not interrupt two-way audio; a status check must not activate capture.
6. Cross-origin pages/iframes cannot request native authorization or reuse Calab's WebKit grant. Browser/old-host behavior is unchanged.
7. Source/mock/unsigned-build results do not replace these real-device gates; visual regression suites remain disabled.

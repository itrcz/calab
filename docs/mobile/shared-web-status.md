# Телефон: общий веб в оболочке — статус

Как собрать и выпустить `apps/mobile` в TestFlight/Play — [release.md](release.md).

## 2026-11-01: Android microphone foreground service and manifest trim (board #141)

In the background Android may take the microphone from an app without a foreground service, so
voice rooms and calls went silent. Now, while the shared web client is in a voice room or a call:

- **Web** (`services/hostMediaSession.ts`): only when the host offers `mediaSessionVersion: 1`
  (the Android host with the module; iOS and browsers install nothing) it sends
  `{type:'media', session:'room'|'call'|'none', language}` on change only — no timers; a call is
  the active one-to-one call's DM room or a phone (SIP) room. Strict parser in
  `shared/hostActivity.ts` (unknown fields rejected), current document and sequence only
  (`ActivityProtocol`), ack `mediaSession: 1`.
- **Host** (`src/mediaSession.ts`, Kotlin `CalabMediaSession.kt`): `CalabMediaSessionService`,
  `foregroundServiceType="microphone"` (`FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MICROPHONE`;
  no `phoneCall` — there is no Telecom/ConnectionService). Started only while the app is in the
  foreground and `RECORD_AUDIO` is granted, i.e. on joining; never restarted from the background
  (`START_NOT_STICKY`). Ongoing low-importance notification «Calab — вы в голосовой комнате» /
  «Идёт звонок» (web language), tap opens the app, «Выйти» / «Завершить» stops the service and
  sends `calab-host-media {action:'leave'}` to the page, which calls `voice.leave()` (leaving a
  call's session hangs it up). Stops on `none`, page navigation/reload/crash/remount, revoke and
  logout, JS teardown, and when the app is swiped away. Capture and playback stay in the WebView
  (docs/02 echo rules untouched).
- **Manifest**: `android.blockedPermissions` removes `READ_EXTERNAL_STORAGE` and
  `SYSTEM_ALERT_WINDOW` (`tools:node="remove"`); kept `VIBRATE` (`navigator.vibrate`, haptics) and
  `WRITE_EXTERNAL_STORAGE` ≤ API 32 (react-native-webview downloads on Android ≤ 9).

Checked: unit tests (parser, protocol, bridge capability, web service, manifest declarations),
`expo prebuild --platform android` app manifest. **Not compiled** (no JDK/Android SDK on this
machine): run `assembleDebug` and check the merged manifest (`aapt2 dump permissions`) before the
next Android build. Needs a new Android build.

### Device checklist (Android phone, release build, FCM configured)

1. Push, app swiped away: a message, a @mention and an incoming call each arrive; tap opens the
   right chat; «Ответить»/«Отклонить» on the call work; a call cancelled by the caller disappears.
2. Join a voice room, lock the phone / switch apps for 3+ min: others still hear you, you hear them;
   the notification «Calab — вы в голосовой комнате» is shown.
3. Same for a one-to-one call: the notification says «Идёт звонок» / «Завершить».
4. «Выйти» / «Завершить» from the notification: you leave the room / the call ends for the peer;
   the notification disappears. Tap on the notification opens the app in the room.
5. Leave from the app, sign out, pull-to-reload / kill the WebView: the notification disappears.
6. Android 14+: deny the microphone, join (listen only): no crash, no notification.
7. Android 13+: with notifications denied, step 2 still keeps the microphone.
8. Settings → Apps → Calab → Permissions: no storage or «display over other apps».

## 2026-10-30: Android host channel and FCM push (DEV-5031, DEV-5033)

The host channel is on for Android too (`hostChannelEnabled`). Its boundary is native, as on
iOS: the react-native-webview patch passes a WebMessageListener message to RN only from the main
frame of exactly the app origin (`CalabOriginGuard`, DEV-5032) and the frame-less
JavascriptInterface fallback delivers nothing; `activityProtocol.ts` has no Android-specific
challenge any more. Android announces notifications and links only (no media permissions/calls),
so `calab-host-link` opens a link in place on Android as well. Kotlin module
(`modules/calab-session-activity/android`, `io.calab.host`): the iOS `CalabMessageNotifications`
contract over plain Firebase Messaging, data-only pushes rendered natively (message channel; call
channel with ringtone and Answer/Decline; a server `call-cancel` stops a ring that ended early),
a tap trampoline, and `POST_NOTIFICATIONS`. Server: FCM endpoints may carry calls; FCM data
carries the message title/subtitle/body (ADR-0072 privacy applies). Web: registers FCM for
`provider: 'fcm'` and passes call taps to the call service. Config:
`CALAB_ANDROID_GOOGLE_SERVICES_FILE` (optional). Checked: unit/integration tests, `expo prebuild`
+ `assembleDebug`. **Not verified on a device**; needs the Firebase project, `PUSH_FCM_*` on the
server and a new Android build. ADR-0070/0071 «Android», push-deployment «FCM».

## 2026-10-29: links confirmed on devices — iOS 1.0.0 (22), Android 1.0.0 (3)

Store builds of the shell with app links (ADR-0142) are in both internal
tracks, verified on real devices:

- **iOS 1.0.0 (22)** uploaded to App Store Connect on 2026-10-28 13:50 UTC
  (Apple Distribution, `aps-environment: production`, associated domains
  app.calab.io / app.calab.ru, schemes `calab`/`calaba`). The operator added
  `/.well-known/apple-app-site-association` to the cluster web Caddy the same
  day: both app hosts answer `application/json`, and the Apple CDN serves the
  same body (docs/06, «Universal links / App Links»). Verified on an iPhone
  (TestFlight 1.0.0 (22), internal group): a `https://app.calab.io/t/<KEY>`
  link from Telegram opens the app. iOS part done.
- **Android 1.0.0 (1)** (AAB) published to Play internal testing, signed by
  Google Play App Signing; the cluster web Caddy serves `assetlinks.json` with
  the Play app-signing SHA-256 (docs/06). Build (2) exposed the entry-link
  regression from #263 (route dropped right after load, entry below); the fix
  from #270 (`entryLoaded`) ships in **1.0.0 (3)**: on a phone, task and room
  links from Telegram open the right screen. Build 22 predates #263 and is
  unaffected. Android links work for the internal track.

Still for a public release (owner): App Review and the Play public listing.
The ops-console redirect for bot links stays until everyone runs
1.0.0 (22)+ / 1.0.0 (3)+.

## 2026-10-29: Android native origin guard and launch-intent reset (DEV-5032, ADR-0067)

The patched react-native-webview now decides main-frame navigations natively: only the exact
origin from the manifest meta-data `dev.calab.mobile.WEB_ORIGIN` (written by
`plugins/withAndroidWebOrigin.js` from `EXPO_PUBLIC_CALAB_URL`) loads; everything else is cancelled
without waiting for JS, and JS is notified fire-and-forget to open the link in the OS or show the
error, as before. `shouldInterceptRequest` answers main-frame requests outside the origin (POST
included) with an empty 403. `plugins/withAndroidIntentReset.js` stops `getInitialURL()` replaying
the launch link after process death / Recents.
Checked: JVM test of the origin check, plugin tests, `expo prebuild` + `assembleDebug`; Pixel_9
emulator — without the reset the link replayed after kill+Recents, force-stop+Recents and
kill+launcher, with it none did. **Not device-verified**: the guard in a live WebView (no network
in the sandbox), POST, a third-party iframe app, Play internal track. Needs a new Android build.

## 2026-10-29: Android entry link dropped right after loading (regression from #263, DEV-4947)

Found on a real Android phone (Play internal testing build 1.0.0 (2)): a task/room link opened
the app, briefly loaded the linked route, then fell back to the home screen. Cause: PR #263 made
the `loaded` event clear `entry` in `apps/mobile/src/hostState.ts` so a later `retry` would go
back to the origin — but `entry` is also what the mounted WebView renders as
`source={{ uri: state.entry ?? origin }}` in `App.tsx` (same `key={state.generation}`), and
react-native-webview reloads whenever `source.uri` changes. Clearing `entry` on `loaded` made the
WebView navigate away from the link right after it finished loading. Android hits this on every
link (no host channel); iOS only on a cold start or a fallback case, and build 22 predates #263.
Fix: `entry` now never changes while its generation stays mounted; a new `entryLoaded` flag
(reset by `open`/`retry`/`processGone`) tracks whether it loaded, and `retry` drops `entry` only
when `entryLoaded` is true. Needs a new Android build (1.0.0 (3)) to pick up the fix.

## 2026-10-29: Android shell recognized by a UA marker (DEV-4947)

The web client's `nativeShell()` previously relied only on the host bridge
`window.CalabHostActivity`, which the shell injects only on iOS
(`hostChannelEnabled`, apps/mobile/src/notifications.ts). On Android there was
no bridge and no other signal, so the web treated an Android shell like an
ordinary browser: a task/invite/room link showed the "open in the app" card,
and its `calab://` was then blocked by the shell's own navigation policy.
Fix: the WebView now sets `applicationNameForUserAgent` to a shared marker
(`apps/desktop/src/shared/nativeShell.ts`, `SHELL_UA_MARKER`), and
`detectNativeShell` recognizes it when no bridge is present (Android UA →
`'android'`, else `'ios'`); a bridge, where present, still decides (fail
closed on iOS). **Needs a new Android build** to carry the marker; the
existing iOS build 22 is unaffected and keeps working through the bridge.

## 2026-10-28: room audio plays without a gesture (#255)

`mediaPlaybackRequiresUserAction` is now `false` for every build, not only with
native call audio. A room rejoin after the app was in the background creates new
remote `<audio>` elements with no web gesture; with the old default `play()`
rejected with `NotAllowedError` (the same failure proven for calls on 2026-10-08)
and the user saw others speaking without hearing them. Only the Calab origin loads
in the WebView; local video previews stay muted. Needs a new native build.

## 2026-10-28: links open the app (DEV-4947, ADR-0142)

https `/t/<KEY>`, `/join/<code>`, `/r/<code>` (CBF-215 added `/b/`, `/m/`, `/wiki/`, `/canvas/`, `/e/<uuid>` but not `/e/<id>/rsvp`, `/disk/`; unrouted links that still reach the app load in the WebView or the browser, see the ADR-0142 addendum) of the hosts in `EXPO_PUBLIC_CALAB_LINK_HOSTS`
(default: the host of `EXPO_PUBLIC_CALAB_URL`) and `calab://` / `calaba://` open the app: iOS
associated domains, Android `autoVerify` app links, `scheme` for both. `src/links.ts` maps the
incoming URL to the app's own origin; a cold start loads that route directly, a running iOS page
with a completed handshake gets `calab-host-link` and opens it in place (the ack now carries
`links: 1`), everything else (Android, loading, error screen) remounts the WebView on the route.
Checked: unit tests, `config:check`, `expo prebuild` (entitlements, `CFBundleURLTypes`,
AndroidManifest filters). Not checked on a device; needs the `/.well-known` files from the Caddy
branch and a signing profile with Associated Domains.

## 2026-10-26: desktop catch-up (local, not published)

The shared web host remains the supported mobile architecture; Mail is excluded
by the owner for a separate mobile connection. See
[iOS catch-up audit and plan](../archive/mobile/ios-catchup-2026-10-26.md) and its
[Opus 5.5 plan review](../archive/mobile/ios-catchup-plan-review-2026-10-26.md).

Local changes align Expo 57.0.31 with RN 0.86.3 / mobile React 19.2.3; CI checks SDK
compatibility and an iOS bundle. Known in-app rich-editor and Disk routes stay inside
the client with synchronous dispatch; chat external links retain their user gesture. Disk
storage prices/CTA follow the existing iOS billing suppression. App version/build
are validated env inputs; extension bundle IDs and versions update on repeated
prebuild. Existing generated native projects need `pod install` after dependency
changes; if CocoaPods reports a changed local podspec, update the named Expo pods.

Both unsigned arm64 Release targets (iOS and Simulator) compiled locally with
APS=development, incomingCalls=1, nativeCallAudio=1 and an explicit local HTTPS
origin, `EXPO_NO_DOTENV=1`. App, WidgetKit and NSE agree on version/build and bundle
prefix. These are test binaries, not distribution builds. Interactive WKWebView
acceptance is not yet proven: the installed local runtime only supports iPhone
Duo, its captured displays were blank/system UI and the computer-use connector
cannot select Simulator. Do not infer device or locked-audio readiness from a
successful compiler or running process.

Outstanding parity: SIP ringing has no APNs path; task, canvas-comment,
calendar and guest events have no background phone push; room microphone resume
after a SIP call can wait for foreground WebKit capture. SSO-enforced workspaces,
iOS screen broadcast/system-audio capture and native PiP remain unsupported.
These require separate implementation/acceptance, not a claim of full OS parity.
Historical device reports and TestFlight state below were not revalidated.


## Native microphone/camera permissions (2026-10-09)

- **Implemented locally:** shared settings and microphone onboarding use iOS
  authorization; denied microphone, camera and notifications link to Calab's
  system settings. Foreground return refreshes media states. Requests do not
  start capture or reconfigure the audio session. Only the proven Calab main
  frame can reuse an existing OS grant without an extra WebKit site prompt.
- **Verified locally:** latest main integrated without conflicts; 2759 desktop
  unit tests, 122 mobile tests, 6 plugin tests, all desktop/mobile typechecks,
  changed-file lint, web build and unsigned iOS Release compilation. Final
  adapter/localization delta passed 46 focused tests. Patch application and
  frozen lockfile verified. Manual 390 px shared-settings QA used simulated
  native states; this is not evidence of an iPhone OS permission prompt.
- **Remaining:** first-time prompts, denial -> Settings -> return, duplicate
  site-prompt suppression and active-call preservation on a real iPhone;
  independent security/protocol review and full CI gates (local golangci-lint
  is unavailable), then web deployment and a new native build. No API change.
  Existing TestFlight build 20 is unchanged; this is not READY_TO_SHIP.

## Native notification permission and local test (2026-10-09)

- **Implemented locally:** contextual native permission after login for returning
  users, respecting onboarding Later, denial, background and active calls. Native
  settings read native permission. The test button uses a local iOS notification;
  older binaries show an update hint. The shared web interface is preserved.
- **Verified locally:** 95 focused renderer tests, 119 mobile tests, 6 plugin tests;
  renderer/mobile TypeScript and changed renderer/mobile ESLint; web production
  build and unsigned iOS Release compilation. Manual 390 px UI check used the
  local mock API and a denied native-capability fixture; no visual suite was run.
  `make lint` completed both Go vet passes but could not run `golangci-lint`
  because it is not installed on this machine. The full lint gate remains open.
- **Not device-verified:** the new OS permission prompt and foreground local
  banner. Existing installed/TestFlight binaries do not contain this correction.
- **Remaining:** independent review, full CI lint, web deployment and a new native
  build, then an iPhone prompt/test check. No API/server changes or migration.
  TestFlight build 20 already submitted for review is unchanged by this work.

## TestFlight app icon (2026-10-08)

The mobile host uses the existing Calab mark at 1024 × 1024, with an opaque
full-bleed background and no pre-rounded corners. It is derived from the shared
`apps/desktop/build/icons/src/icon_other.svg`; the glyph is unchanged; the gradient is blue (#3660FC → #404498) since 2026-10-13.
The icon is packaged into a new iOS build and reaches TestFlight through that build.

## Native mobile commercial UI (2026-10-08; iOS-only since 2026-10-10, every native shell since 2026-10-30, ADR-0087 §10, ADR-0148)

**Current rule (2026-10-30, ADR-0148):** payment UI is hidden in **every native shell**, iOS and
Android alike; every browser (Safari on an iPhone too), the PWA and the desktop keep it. Before
2026-10-30 the rule (App Store until IAP) hid it only in the iOS shell; the Android shell behaved
like a browser. Detection — `apps/desktop/src/renderer/platform/nativeShell.ts`: the host bridge
`window.CalabHostActivity` plus its `platform` field (`activityBootstrap(…, { platform: Platform.OS })`,
additive), or the UA marker `SHELL_UA_MARKER`. Fail closed on iOS: no field, an iPad desktop UA, or
a contradiction → iOS; Android is recognized by its user agent, so neither platform needs a new
binary. Hidden in a native shell: top-up, «Оплатить», plan purchase / change / «Сменить тариф»,
prices and CTAs, auto-topup and saved cards, the payer form, the plan step after creating a
workspace, sales contacts / pricing links. Shown: plan name and status (outline badge), limits,
balance and history read-only for `BILLING_VIEW`, and a neutral «Управление оплатой доступно в
веб-версии и на компьютере» — no link, no button. Server unchanged. Tests:
`platform/nativeShell.test.ts` (matrix: iOS old/new handshake, Android old/new, iPhone Safari,
desktop), `services/plan.test.ts` (iOS shell, Android shell, plain Android browser), visual
`billing-cabinet-ios` and `billing-cabinet-android` (390).

Earlier (2026-10-08) text, superseded for Android:

The shared web client suppresses sales contact actions and the purchase/pricing card
when the existing native `sessionActivity` host capability is present. Ordinary web
and desktop clients retain their purchase links. Plan status, usage, feature locks
and server entitlement enforcement are unchanged. Passive limit hints do not repeat
a contact-sales instruction. This is a web-client change and needs web deployment;
it does not require a new iPhone binary.


## Checkout and SBP (2026-10-10, ADR-0084)

iOS and the Android shell keep purchases hidden (above, ADR-0148). Outside the shell, on
Android the hosted checkout opens in the system browser; Tochka's page offers the bank
chooser and `qr.nspk.ru` / `bankNNN://` links open the bank app. The host now hands
`bankNNN://` links to the OS instead of blocking them. Back in Calab, the dialog polls on
`visibilitychange`. Custom Tabs / SFSafariViewController (`expo-web-browser`) is a follow-up:
it needs a new native dependency and binary, and a return to the app from an https URL needs
App Links.

## R19 final polish: bounded connecting cue

- **Implemented locally:** quiet native connecting pulse after CallKit activation
  and native transport selection. It stops on remote audio, deafen, end/failure,
  before microphone capture, or after 10 seconds. It cannot reactivate from late
  controls; cue failure never fails the call. No UI clone, new API or media join
  before answer.
- **Checked:** 118 mobile tests plus 6 plugin tests, typecheck, lint, signed iPhone
  Release and strict code signing. Independent review found no blocker/major.
  Fresh main remains the branch base; no conflicts at this checkpoint.
- **Latest device result:** on the clean signed Release, the owner confirmed
  audible sound and manual hangup. The caller sent its synthetic tone throughout;
  received microphone packets and audio energy stopped increasing during the
  mute window, then resumed with nonzero input after unmute. The peer closed on
  owner hangup. This verifies the bounded mute/unmute/end scenario, not speech
  quality or the earliest pre-publication mute. The owner ended this call before
  60 seconds of audio; earlier sustained-call evidence remains separate.
- **Pending on device:** distinguish the new short connecting cue from the remote
  steady tone. Earlier locked warm/cold, repeated incoming and early-end results
  remain evidence for unchanged paths; they do not verify the new cue.
- **Latency decision:** 5.680/7.427/8.052 s are isolated answer-to-subscription
  samples, including startup of both endpoints, not a proven iPhone-only defect.
  In the last cold test, the caller itself began producing tone roughly 6.3 s
  after answer (cross-device UTC alignment, not calibrated acoustic timing).
  No speedup claimed. RTC URL arrives only with the authorized join; early
  prewarming/persisted endpoint discovery and pre-answer RTC remain deferred.
  Reliability and understandable waiting take priority over a call-protocol rewrite.
- **Release boundary:** local only; no server change or publication. Opt-in scope
  and the remaining device gates below still apply; not READY_TO_SHIP.

## R19: system controls and measured startup, 2026-10-08

- **Implemented locally:** native system mute stops capture immediately and latches
  across stale web controls; matching acknowledgement restores shared control.
  Early mute waits for native ownership; unmute retains shared permission checks.
  Expired mute reconciliation retries on later document activity. End revokes
  media authorization and frees the incoming slot immediately, preserving bounded
  shared REST cleanup. Legacy web end retains its acknowledgement. In-app answer
  preparation recognizes the pending CallKit transaction; capture still requires
  acceptance and activation.
- **Startup:** remote-audio subscription now runs alongside microphone publication.
  UI, REST, API, cookie ownership and server schema are unchanged.
- **Device verified before the subscription change:** locked warm and cold calls;
  native mute gate applied in 13 ms with remote received audio energy flat while
  muted; system unmute acknowledged; owner hangup stopped media in 3 ms and ended
  the caller session. The owner ended too soon after unmute for the 3-second
  observer to independently sample resumed microphone RTP.
- **Final-delta device pair:** process absence was verified before the first locked
  incoming. It established native audio; a second incoming reached the same phone
  after hangup. On the second call, the owner ended 1.816 s after answer, before
  audio activation; the later activation did not start native media or restore
  the call, and the caller session closed.
- **Measured, still open:** warm answer-to-remote-subscription 5.680 s; cold samples
  7.427 s before and 8.052 s after parallel subscription. The latter subscribed
  before microphone publication completed (8.141 s), so the serialization was
  removed, but end-to-end improvement is not demonstrated. Latest cold stages:
  document granted 1.452 s, REST accepted 3.350 s, audioConnect received 4.149 s,
  RTC connect 4.173–7.038 s. These are individual samples, not a distribution.
- **Verification:** 118 mobile tests, 6 plugin tests, mobile typecheck/lint, signed
  iPhone Release; focused Swift/wire delta checks after review corrections.
  Read-only Opus 5.5 consultation/review informed the mute/end race fixes. This
  revision remains local. Timing probes are excluded from publishable source.
- **Remaining device gates:** earliest pre-publication mute,
  in-app answer, desktop takeover, reconnect,
  speakerphone/AEC, Bluetooth and permission denial. The historical pre-answer
  flash remains unconfirmed. Not READY_TO_SHIP.

## R18: локальный нативный аудиодрайвер, 2026-10-08

- **Реализовано:** опциональный LiveKit Swift под существующим общим
  входящим звонком. UI, REST accept/join, авторизация и права остаются в вебе.
  Захват и воспроизведение входящего CallKit-звонка выполняет нативный SDK;
  второй WebKit RTC/mic не создаётся. [Контракт ADR-0079](../adr/0079-phone-call-audio-driver.md).
- **Защищённые переходы:** mute до публикации микрофона, deafen, прекращение
  захвата при end/logout/reload, ожидание завершения старого SDK перед новым
  звонком, отсечение поздних callbacks. Сохраняются общие правила desktop
  takeover и reconnect; повторный join не оставляет незавершённое состояние.
- **Проверено локально:** полный desktop unit checkpoint 2731 passed, после
  последней дельты 166 целевых call/voice/bridge tests; mobile 117, plugin 6;
  mobile/desktop web typecheck, root `make lint`, Swift readiness и web bundle
  без Electron. Сохранена подписанная iOS arm64 Release: strict/deep codesign,
  development APS, профиль целевого iPhone, три native license файла в bundle;
  во время финальной сборки входные файлы не изменялись.
- **Review и web:** PR #131 прошёл review и вошёл в 3.0.1; наличие адаптера
  проверено в развёрнутом web. API, миграции и новые ключи для R18 не нужны.
- **На устройстве:** совпадающая с 3.0.1 сборка установлена. Locked answer
  обрывался до микрофона: native guard отклонял числовой bitrate из Expo JSI
  (`Double` вместо ожидаемого `Int`). Точный integer conversion исправлен локально;
  реальный Swift regression воспроизводит отказ до правки и проходит после неё.
  Семь целевых wire tests, mobile typecheck, lint изменённого теста и подписанная
  iOS Release прошли. Временные diagnostics удалены из публикуемых исходников.
- **Промежуточный повтор:** входящий мелькнул и завершился до ответа владельца;
  caller наблюдал около 45 с ожидания, медиа не запускалось. Регистрация устройства
  актуальна. Причина единичного завершения до ответа не подтверждена.
- **Warm locked после numeric fix:** системный ответ подключился; владелец слышал
  тестовый тон, Calab не открывал, запроса разрешения микрофона не было. Тестовый
  клиент получил 76.92 с входящего аудио с ненулевой энергией. Соединение удержалось
  до 90-секундного автоокончания теста; самопроизвольного сброса не было.
  Это подтверждает транспорт и слышимость тона, но не все сценарии и качество речи/AEC.
- **Cold locked:** процесс приложения остановлен и его отсутствие проверено до вызова.
  Push запустил новый процесс; владелец ответил системно и слышал тон без открытия Calab.
  Тестовый клиент получил 70.86 с аудио; вызов удержался до автоокончания теста.
  По наблюдению владельца, звук появился примерно через 8 с после ответа:
  задержка начала аудио остаётся открытой, точная стадия не установлена.
- **Осталось:** задержка первого звука, повторяемость доставки без мгновенного закрытия,
  microphone permission, speaker/AEC,
  Bluetooth, mute/end, повторный звонок и desktop takeover. API, миграции и новые
  provider keys для R18 не требуются.
- **Ограничение:** opt-in `CALAB_IOS_NATIVE_CALL_AUDIO=1` выключен по умолчанию.
  Это аудиопроверка входящего звонка: native video/screen/musician parity ещё нет.
  Обычные комнаты, web/desktop и исходящие phone calls сохраняют прежний engine.
  R18 опубликована через PR #131; последующая numeric-правка остаётся локальной.
  Device gates не пройдены, не READY_TO_SHIP.

## R17: регистрация аудиосессии CallKit, 2026-10-08

- **На устройстве до правки:** владелец подтвердил аватары. Повтор locked answer
  дошёл до общего accept, затем завершился по 15-секундному native deadline.
  В тот же момент iOS зарегистрировала `session lookup failure for SessionID 0x0`;
  событие CallKit audio activation отсутствовало. Foreground answer без слышимого
  звука также сообщён владельцем, его причина отдельно не подтверждена.
- **Реализовано локально:** перед каждым incoming report нативный host создаёт
  shared audio session и обновляет прежнюю конфигурацию того же CXProvider по
  рекомендации Apple. Принудительной активации, увеличения таймеров, нового RTC,
  изменений общего UI/web/API нет. Timeout logs различают accept/media/audio.
- **Проверено локально:** 111 mobile tests, 5 plugin tests, typecheck, mobile lint,
  Swift readiness во всех шести порядках событий, подписанная iPhone Release.
- **Повтор на устройстве:** R17 установлена поверх прежней сборки. Контролируемый
  входящий на заблокированном iPhone дошёл до `accepted=true, audioActive=true`,
  но `connected=false`; нативный deadline завершил его через 15 с. Владелец оставался
  на системном экране звонка. Регистрация аудиосессии улучшилась, звонки не исправлены.
- **Foreground:** вызов продержался до автоматического завершения тестовым клиентом
  через 90 с, однако владелец не слышал звук и тестовый клиент не получил входящий
  audio RTP. Это не успешная проверка разговора. Другой locked-повтор не дошёл до
  серверного accept; точная причина пока не установлена.
- **Причина тишины найдена:** на iPhone после успешного REST/RTC подключения
  `HTMLMediaElement.play()` отклонялся с `NotAllowedError`. В оболочке оставался
  `mediaPlaybackRequiresUserAction=true` по умолчанию. После явного `false`
  владелец слышит тестовый тон; тестовый клиент получил около 80 с аудио RTP с
  телефона. Качество речи/эхоподавления этим не доказано. 111 mobile tests,
  5 plugin tests, типы, lint и подписанная сборка прошли.
- **Сейчас:** на телефоне локальная диагностическая версия с исправлением;
  ограниченные коды этапов без содержимого или записи звука. Временная диагностика
  удалена из публикуемого кода. Общий UI/web/API не менялись, публикации не было.
  Публикуемый diff оболочки содержит только настройку воспроизведения.
- **Warm locked на той же сборке:** CallKit активировал аудиосессию, REST accept/join
  и RTC прошли; `play()` разрешился, но тон не был слышен. `getUserMedia` оставался
  pending весь вызов. Тестовый клиент завершил вызов через 90 с; это не native timeout.
  После открытия Calab запрос микрофона завершился без нового permission prompt,
  уже после звонка. Захват, начатый из скрытого WebView, нельзя считать рабочим.
  Это согласуется с visibility gate в WebKit; [разбор и следующий шаг](locked-audio-findings.md).
- **Осталось:** нативный аудиодрайвер под существующим общим UI и [проверки на устройстве](incoming-calls-testing.md#audio-session-registration-regression-r17):
  foreground/locked/cold answer, двусторонний звук ≥60 с, mute/end и desktop voice.
  Готовность к выпуску не подтверждена.

## R15: системный ответ и уведомления, 2026-10-07

- **Реализовано:** целые миллисекунды во всех native call actions; совместимый optional
  web-answer sync через CallKit; восстановление уже принятого звонка при позднем ring resolve;
  пробуждение parked gateway по новому входящему без обхода auth/READY.
- **Реализовано:** generic push для непропущенных исходов исключён на enqueue и dispatch;
  MISSED получает подпись пропущенного и communication call intent с прежним tap в историю.
  Avatar cold budget 500 мс, sender image и независимое от donation обновление notification.
- **Проверено локально:** Swift JSON → реальный TS parser, scoped answer/gateway regressions,
  push race units и PG17 push/call/device-takeover integration; типы mobile/desktop,
  обязательный `make lint`, 2652 desktop + 111 mobile тестов и 5 plugin tests; web bundle;
  iPhone arm64 Release с нулевым изменением входных файлов во время сборки.
  Независимые protocol/security review не оставили blocker/major.
- **На устройстве:** исходная доставка sender/body/caller name подтверждена владельцем до R15.
  Эта версия пока не установлена; реальные avatars и foreground/locked/cold answer с минутой
  двустороннего звука, mute и компьютер в комнате остаются непроверенными.
- **Следующий шаг:** согласованное обновление web/API и native build; схема и provider config
  прежние. Изменения пока локальные. Cold PushKit может не поднять Expo scene/WebKit;
  безопасные lifecycle logs помогают проверить эту отдельную границу, но не доказывают её.


## R14: обновление установлено на iPhone (2026-10-06)

- Общий web/API 2.4.3 с PR123 проверен на обоих production origins. Native Release
  собрана от того же тега с исправлением подписи NSE: Communication Notifications
  остаётся у приложения, расширение использует обычный профиль (ADR-0072).
- Проверено: 110 mobile unit и 5 plugin tests, mobile typecheck, root `make lint`,
  два независимых review без blocker/major, signed Release без drift исходников.
  Подпись и профили приложения и обоих расширений действительны для устройства.
- На устройстве: обновление установлено поверх прежнего приложения без удаления;
  запуск подтверждён, процесс Calab остаётся активным после запуска.
- Осталось проверить на устройстве: отправитель/текст/аватар и группировка push,
  личный предпросмотр и настройки iOS, системный ответ/mute, locked/cold audio,
  входящий звонок при активном голосовом подключении на компьютере. Установка
  не является подтверждением этих сценариев. Новые серверные настройки не нужны.

## R13: один личный предпросмотр (2026-10-06)

- Последнее решение: [PR123](https://github.com/itrcz/calab/pull/123#issuecomment-6018296941).
  Один общий переключатель «Предпросмотр сообщений», включён по умолчанию. Выключение
  скрывает только текст; имя, аватар и название комнаты остаются. Звонки сохраняют
  имя и аватар звонящего. Видимость на экране блокировки регулирует iOS.
- Убраны принудительная настройка пространства, её API/UI, столбец из ещё не выпущенной
  миграции 00070 и запрос общего пространства. Сохранены серверное применение личного
  выбора на каждой отправке/повторе и совместимость со старыми настройками звука.
- Проверено локально: root make lint (Go vet/integration vet, golangci, workspace ESLint),
  make gen без drift, desktop typecheck, 40 locale/search tests, push unit/race
  и все PG17 TestPush* integration/race (24.897 с). Два независимых security/protocol
  review без blocker/major. Полный серверный набор выполняет CI на обновлённом PR.
- На устройстве: не проверено. Остаются подписанная сборка с Communication Notifications,
  avatars/grouping, iOS When Unlocked/Never, системный ответ/mute и locked/cold audio.
  Эта правка не означает готовность к merge или новый deploy/install.

## R12: замечания к PR (2026-10-06, политика заменена R13)

- Реализовано: общий переключатель скрытия текста push и принудительное правило
  пространства. Сервер проверяет настройки перед каждой отправкой/повтором; имена и
  аватары остаются. Старые клиенты не сбрасывают выбор при замене настроек звука.
  Для личных сообщений действует самое строгое правило общего пространства.
- Исправлено: переход из доставленного сообщения после включения DND/отключения
  уведомлений комнаты. Текущие права, сессия, удаление и срок остаются обязательными.
- Проверено локально: PG17 push integration с race, повтор privacy-кейсов после
  исправления тестового маршрута, push unit/race, desktop typecheck и locale/search
  unit, root make lint. Два независимых security/protocol review без blocker/major.
  Ручной QA общего интерфейса на 390/960 px: docs/mobile/qa (mock data, не устройство).
  Требуется миграция 00070 и общий web/API release; итоговый PR CI отдельный gate.
- На устройстве: новая версия пока не проверена. Требуются web/API release,
  новые native signing profiles и контролируемая установка для проверки звонков/аватарок.

## R11: аватарки и соседние сценарии уведомлений (2026-10-06)

- Реализовано: avatar JPEG только текущего отправителя после проверки доступа; ограничение
  размера и fallback на текст. Communication Notifications extension без сети/credentials;
  группировка сообщений по чату, account-scoped person IDs. CallKit получает непустой handle
  и incoming intent с картинкой, без ожидания загрузки или изменения звонка. Logout удаляет
  donated interactions этого приложения.
- Локально проверено: push unit/race и PG17 push integration, mobile unit/plugin tests,
  typecheck, Swift payload tests. iOS Release собрана; NSE executable, entry point и
  intent activity types присутствуют, native inputs без drift. Два независимых ревью
  без blocker/major. Эта сборка ещё не подписана новым профилем и не установлена.
- Проверка на телефоне: пока не выполнена. CallKit не предоставляет поле аватарки звонящего;
  передача INPerson image не гарантирует фото на каждом системном экране iOS.
- Осталось перед установкой: новая native сборка с Communication Notifications и отдельным
  extension/profile, затем реальные previews/grouping, звонок и locked/cold audio.
- Ограниченная ревизия: routing/expiry, отключённые уведомления/Focus, foreground без второго
  звука, logout, accept/end/mute и старые payloads покрыты существующими и целевыми checks.
  На момент R11 badge unread counter, быстрый ответ из push и callback из системной истории ещё не реализованы;
  отдельный API/состояние не добавлялись ради видимости готовности. Native Android incoming/push
  и SSO остаются прежними отдельными gates полного продукта.

## R10: стандартные сценарии после ревизии (2026-10-06)

- **Реализовано:** системный mute/unmute через общий voice service и обратная синхронизация
  с CallKit; действия ограничены текущим принятым звонком, сессией и document. Moderator mute
  сохраняется, timeout одной команды не завершает разговор. Capability добавлена к bridge v1:
  прежние host/web сохраняют answer/end, старый web не получает неизвестных mute actions.
- **Реализовано:** новые message tap routes живут до семи дней после пяти минут dispatch,
  только после подтверждения приёма provider; transport deadline не продлён. Retention
  ограничен 2048 обычными receipts, старейшие завершённые сообщения уступают место новым.
  Logout очищает доставленные уведомления приложения; reload не очищает. APNs registration
  retry после ошибки разрешён на foreground/user trigger с cooldown 15 с, без polling.
- **Проверено локально:** workspace tests (desktop 2610, mobile 110, protocol 439, bot 30,
  два plugin tests), отдельные тесты совместимости; push unit/integration с race;
  Swift retry policy, typecheck, web build без Electron, generation без drift.
  Physical-iOS Release скомпилирована без ошибок и изменения native inputs.
  Два независимых review приняли исправленную дельту без blocker/major.
- **Осталось:** PR CI и согласованный web/API release, затем новая установка и одна device
  проверка сценариев из `incoming-calls-testing.md` / `message-notifications-testing.md`.
  Cold locked answer, системный mute и двустороннее audio на этой версии ещё не проверены.
  Новых migrations, ключей или provider env для R09/R10 не требуется.

## R09: исправления после первого push-теста (2026-10-06)

- **Проверено владельцем на iPhone:** сообщения push доставляются, системный экран
  входящего звонка появляется. Обнаружены generic text/name, сброс через 10–15 с после
  системного ответа при desktop в комнате, возможный повторный ответ в приложении.
  Это обновляет исторические R05–R07 отметки ниже; успешный locked answer ещё не доказан.
- **Реализовано локально:** имя/текст APNs после текущей проверки доступа, имя CallKit;
  независимые факты web connection / accept / audio activation; настройка voice audio
  session перед CallKit fulfil; request budget начинается при выполнении очередного action; обе кнопки ответа используют
  один общий запрос, ACTIVE требует подтверждённого ответа на accept текущего web document;
  native deadline действует и при начатом из веба запросе.
  Контракт: [ADR-0072](../adr/0072-phone-notification-previews.md). Без нового UI/auth/RTC.
- **Проверено локально:** regression очереди воспроизведена на прежнем коде и проходит
  после исправления; 49 targeted web/call unit; Swift readiness во всех шести порядках;
  push provider units и PG17 push/identity + call integration; отдельный desktop-room →
  phone-call handover, late desktop leave и прежние other-device сценарии проходят.
  Physical-iOS Release собирается с APS development, PushKit и WidgetKit без input drift.
- **Reviews:** два независимых security/protocol review; найденные major исправлены,
  финальная дельта принята без blocker/major. Весь desktop unit: 2591; mobile 109,
  protocol 439, bot SDK 30 и два plugin tests; targeted Go push/identity с race проходят.
  `make lint`, typecheck и web build/bundle check проходят. Native сборка подписана
  и проверена, 63 входных файла совпадают с текущими исходниками; пока не установлена.
- **Осталось:** web/API release и установка новой native сборки; затем превью после
  Face ID, системный answer без второго нажатия,
  desktop-room handover, повторная блокировка и двусторонний звук дольше 30 с.
  Cold terminated/locked web bootstrap остаётся отдельным непроверенным случаем.
  Local build и server tests не заменяют device evidence.


## R07: интеграция с текущим main (2026-10-05)

Ветка включает pinned main `969bd18fb873218e53518b09c6059c1e6c1c4630`.
Общий web остаётся источником UI/auth/RTC; Expo добавляет только OS capabilities.
Unpublished mobile migration перенумерована в `00068_mobile_push.sql`, mobile ADR
в `0067`–`0071`, чтобы сохранить main identity/boards историю `00055`–`00067` и ADR `0054`–`0064`.

Push endpoints классифицированы в новой identity/bot route inventory. Registry
разрешён только local-account сессии. Фоновая доставка и tap проверяют точную
session authority, актуальный workspace SSO assurance и managed directory через
общий identity evaluator под canonical source locks. Proof другой сессии того же
пользователя не разрешает push. Disabled transport остаётся недоступным.

Внешний SSO/login/step-up/link/test в phone host пока возвращает unavailable до
создания flow: строгий origin WebView и Safari не разделяют callback/cookie context,
готового native handoff adapter нет. Это открытый full-parity/release gate для
SSO-enforced пространств; allowlist и iframe/session безопасность не ослаблены.
Обычный password login, web SSO и desktop handoff сохраняют общий код.

Проверки исходников R07: `make gen` без drift, `make lint`, workspace typecheck/tests
прошли. Vitest: desktop 2529, mobile 109, protocol 439, bot SDK 30; два mobile plugin
теста. Targeted push + mutation census `-race` и 27 web bridge/identity тестов прошли.
Web build и проверка отсутствия Electron, bot SDK build и static landing build прошли.
R07 physical-iOS arm64 Release локально скомпилирована и подписана; проверены
signature, APS `development`, WidgetKit, UIScene и background `audio, voip`, без drift
нативных входов. Новая сборка не установлена: телефон остаётся на прежней версии.
Go unit `-race` прошёл. PostgreSQL 17 integration checkpoint завершён с recovery:
последовательный `internal/app` получил default timeout 10 минут после 241 теста,
на начале `TestUserNotes` (0 с), без предшествующих assertion failures. По тому же
`go -list` порядку, без shuffle и `t.Parallel`, выполнены только 109 оставшихся тестов:
PASS за 238.359 с; завершённый prefix не повторялся. Остальные server packages PASS.
Исходная полная команда имеет exit 1 (timeout); это не замаскировано как зелёный
монолитный прогон. Обязательный GitHub CI использует отдельные app shards.
Два независимых security/protocol review не нашли blocker/major.
R01–R06 ниже — исторические результаты своих исходников, не доказательство сборки
после main merge.
Production publish/migration, установка R07, APNs send, locked answer и
двусторонний звук R07 **UNVERIFIED**. Статус: локальный integration checkpoint для
review и согласованных тестов, не release approval. Операторский путь и gates:
[push-deployment.md](push-deployment.md).


Обновлено 2026-10-02 (R04 собрана и установлена; R05/R06: Release скомпилирована и
подписана; установка R06 требует разрешения владельца; реальная доставка и разговор ещё
не проверены). Решения:
[ADR-0067](../adr/0067-phone-shared-web-host.md), [ADR-0068](../adr/0068-phone-file-downloads.md),
[ADR-0070](../adr/0070-phone-message-notifications.md),
[ADR-0071](../adr/0071-phone-incoming-calls.md).

## Контракт общего UI

- Экраны, навигация, переводы и бизнес-правила живут только в `apps/desktop/src/renderer`:
  браузер, Electron и телефон работают на одном коде. На телефоне это тот же MobileShell.
- Обычной фиче не нужны нативный код и пересборка телефона, если возможности оболочки не
  меняются: она появляется после перезагрузки страницы.
- Feature-код не обращается к нативному слою. Общие платформенные операции идут
  через слой `platform`.
- R04 добавляет только опциональный status-only канал для основного документа точного origin
  ([ADR-0069](../adr/0069-phone-session-activity.md)). Сторонние iframe не получают authority;
  Android channel выключен. Передачу файла из `<a download>` своего blob: в лист «Поделиться»
  на iOS по-прежнему решает натив по признакам WebKit (ADR-0068).

## Реализовано (исходники)

| Что | Где |
|---|---|
| Expo 57 / RN 0.86.3 / React 19.2.3 + `react-native-webview` 13.16.1 (с патчем, ниже). Без expo-router, dev-client и LiveKit/WebRTC; один локальный Expo pod для ActivityKit/UserNotifications/PushKit/CallKit | `apps/mobile/package.json` |
| Origin из `EXPO_PUBLIC_CALAB_URL`: только https, без пути и учётных данных. Некорректный роняет `expo config`/prebuild, отсутствующий даёт экран конфигурации в приложении | `src/config.js`, `app.config.ts` |
| Постоянная сессия: не incognito, cookie и хранилище не очищаются. «Повторить» пересоздаёт WebView поверх той же сессии | `src/App.tsx` |
| Экран «Повторить» при ошибке сети, 5xx, уходе с origin и смерти процесса страницы. После загрузки потерю сети обрабатывает сам веб-клиент | `src/hostState.ts` |
| Политика навигации: точный origin; сторонний https только в доказанном iframe приложения (iOS), без идентичности фрейма (Android) — только наружу; внешние ссылки; блокировка схем, включая blob: | `src/navigation.ts` |
| Android «назад» листает историю WebView, без неё срабатывает системное поведение | `src/App.tsx` |
| iOS: usage strings микрофона, камеры и добавления в Фото («Сохранить изображение» в листе). Без них приложение аварийно завершается. Android: `RECORD_AUDIO`, `MODIFY_AUDIO_SETTINGS`, `CAMERA` | `app.config.ts` |
| iOS: жизненный цикл сцен (без него на SDK Xcode 27 приложение падает при запуске на iOS 27). Штатный опт-ин SDK 57: `expo-build-properties` 57.0.22, `ios.enableSceneSupport` | `app.config.ts` |
| iOS: скачивание (ADR-0068). `<a download>` blob: из основного фрейма точного origin превращается в WKDownload: файл пишется потоком в `tmp` приложения, затем открывается лист «Поделиться», после закрытия файл удаляется. iframe, http(s) и прочее идут прежним путём (блок). Веб не менялся: чат (файл, лайтбокс, плеер), CSV досок и расшифровка записи используют тот же путь | `patches/react-native-webview@13.16.1.patch` |
| iOS: `UIBackgroundModes: [audio]` — только объявление. Без него WKWebView глушит микрофон приложения вне переднего плана (WebKit bug 226620). Ранняя активация AVAudioSession, «тихий» звук для удержания и нативное медиа не добавлялись. R06 явно включает PushKit/CallKit и `voip` только в calls-опт-ин | `app.config.ts` |
| Общий веб: движок без `setSinkId` (WebKit без выбора вывода у элемента) — звук идёт на выход, выбранный ОС. Смена устройства и `devicechange` больше не дают отказ промиса, mute/deafen переприменяются. Удалённый звук — по-прежнему `<audio>` | `apps/desktop/src/renderer/lib/media/remoteAudioOut.ts` |
| R05: уведомления о сообщениях через тот же native-проверенный канал, независимо от разрешения Live Activities. APNs token/permission остаются в нативном capability; регистрация и разрешение opaque tap — под существующей web-сессией. Без настройки подписи/provider capability недоступна | `src/notifications.ts`, `CalabMessageNotificationsModule.swift`, `renderer/services/hostNotifications.ts`, `internal/push` |
| Metro привязывает React к 19.2.3 из `apps/mobile` (в корне воркспейса 19.3 для десктопа) | `metro.config.js` |

Проверки исходников (не устройство):

- `vitest`, `tsc`, `eslint` в `apps/mobile`; `expo config`; `expo export` для iOS и Android
  (одна копия React 19.2.3, origin подставлен).
- По исходникам react-native-webview 13.16.1 сверено: `onHttpError` срабатывает только для
  основного фрейма; `originWhitelist` работает только в JS; жест для новых окон проверяет только
  блокировщик движка; WKDownload нет. На Android `DownloadListener` отклоняет blob:.
- По исходникам WebKit: blob-загрузка пишется в файл в сетевом процессе блоками по 512 КБ
  (`NetworkDataTaskBlob`).
- Нативный патч скачивания скомпилирован в локальной Release R03; реальные действия с файлами ещё не наблюдались.
- `RemoteAudioOut`: unit-тесты на элемент без `setSinkId` (`setSink('')` и выбранный id, новый
  элемент, смесь с поддерживающим элементом). На прежнем коде они падают с `TypeError`.
  Поддерживает ли WKWebView iOS 27 `setSinkId`, не проверялось.
- `expo prebuild --no-clean`: в `Info.plist` есть `UIBackgroundModes = [audio]`, манифест сцен с
  `EXExpoAppSceneDelegate` и `NSPhotoLibraryAddUsageDescription`.

## Проверено на устройстве

- iPhone, iOS 27, SDK Xcode 27, Release, локальная подпись:
  - R01 собран, подписан и установлен. Первая сборка падала при запуске до JS: не был принят
    жизненный цикл сцен. Исправлено конфигом.
  - Пересобранная R01 запускается, процесс после старта не падает.
  - Со слов владельца (iPhone, iOS 27.0, исправленная R01): открывается привычный интерфейс
    Calab, вход выполнен, все разделы работают. Это наблюдение владельца, не прогон по сценарию.
  - Со слов владельца: шумоподавление в целом работает. Это наблюдение владельца, не контролируемая акустическая проверка.
  - Уведомления о сообщениях и индикатор комнаты на блокировке ещё не наблюдались: общий веб R04/R05/R06 не опубликован, реальная APNs-доставка ещё не проверена.
- Не проверено: сессия после принудительного завершения; двусторонний звук, громкая связь и
  звук в фоне. Release с R02/R03 собран, подписан, установлен и запущен; процесс после запуска остаётся жив. Реальные скачивания и фоновый разговор ещё не наблюдались.
- Исправление `RemoteAudioOut` есть только в репозитории. Установленная сборка грузит
  развёрнутый сайт: исправление дойдёт до телефона после деплоя веба, без пересборки.
  `UIBackgroundModes = [audio]` уже присутствует в установленной R03; поведение аудио в фоне ещё не наблюдалось.

## Осталось

- **iOS, устройство:**
  - сессия после принудительного завершения процесса;
  - комнаты и ЛС, текст, фото и файл через `<input type=file>`;
  - клавиатура, safe areas;
  - сторонняя ссылка в верхнем фрейме уходит в Safari, iframe стороннего приложения грузится на
    месте.
- **iOS, скачивание (R02):**
  - файл из чата → лист → «Сохранить в Файлы»;
  - картинка из лайтбокса → «Сохранить изображение»;
  - закрытие листа без действия;
  - CSV доски;
  - большой файл (сотни МБ);
  - двойной тап — открывается один лист;
  - `<a download>` из стороннего iframe ничего не открывает.

  Тост веба «скачано» появляется до выбора в листе: так же, как в браузере.
- **Android — ворота открыты, к релизу не готов.**
  - Библиотека не передаёт фрейм и через 250 мс без ответа JS разрешает загрузку.
    POST-переходы не проходят через решение.
  - Нужны нативная проверка origin основного фрейма (fail-closed при тайм-ауте и для POST) и
    проверка на устройстве, в том числе со сторонним приложением пространства в iframe.
  - Скачивание blob: на Android не работает (ADR-0068).
  - Edge-to-edge может не сообщать `env(safe-area-inset-*)`.
  - Объём Android сохраняется.
- **R02 + R03:** реальные действия с файлами и фоновый разговор на устройстве; сборка/установка уже выполнены.
- **Звук на iOS — не доказан.** Объявление фонового аудио — необходимое условие, не
  доказательство. Нужны на двух устройствах: двусторонний разговор, громкая связь и
  эхоподавление, RNNoise, mute/deafen, Bluetooth, звук и микрофон при блокировке и в фоне.
  Затем выбор владельца медиа.
- **Реализовано в исходниках:** CallKit/PushKit R06, Live Activity R04 и сообщения push R05; открытые ворота указаны ниже. Android Telecom не реализован.
- Вложение задачи доски (`/api/files/{id}` в новом окне) не открывается нигде, в том числе в
  браузере: маршрут требует Bearer (docs/09 #161).
- Статус-бар зафиксирован светлым (веб по умолчанию тёмный). Под светлую тему его переключит
  будущий адаптер `setTheme`.
- «Назад» на Android не закрывает шторки веба: веб не пишет history. Нужен адаптер.
- Иконка 1024 px, splash, версия и номер сборки для магазинов.

## R04: нативная сборка установлена, фактическая Live Activity ещё не наблюдалась

- Опциональная `platform.sessionActivity` получает статус из существующих web voice/session stores;
  экранов, auth refresh и медиа-контроллера в host не добавлено. Контракт: [ADR-0069](../adr/0069-phone-session-activity.md).
- iOS native проверяет основной фрейм, точный origin и текущий document ID до RN; версии,
  размеры, sequence и поколения проверяются дополнительно. Logout меняет document ID.
  Android не получает канал. Native consumer игнорирует поздний teardown другого WebView.
- Локальный Expo module и текстовый WidgetKit extension: общий Calab status, mute, ru/en,
  без комнат/участников/кнопок и без App Groups/APNs. В активной сессии heartbeat 30 с;
  staleDate/deadline 90 с, idle таймеров нет. ActivityKit не удерживает аудио.
- Проверки: mobile protocol/lifecycle unit tests, общая projection/fallback unit tests,
  typecheck/lint и prebuild. Extension создан один раз, два Swift source, без entitlements;
  local module обнаружен Expo autolinking. Полная Release R04 скомпилирована без ошибок,
  приложение и встроенный WidgetKit extension подписаны и установлены. После запуска на iPhone
  процессы приложения и extension остаются живы. Это подтверждает запуск, а не видимую Live Activity;
  frame/generation изоляция на реальном WebKit ещё не проверена.
- Нативная R04 установлена; для фактической activity нужен обновлённый общий размещённый веб.
  Сейчас веб R04 не опубликован. [Сценарий устройства](session-activity-testing.md).
- Нормальный locked-screen звонок предполагает поступление snapshots от WKWebView/RN.
  Если ОС приостановит JS, статус станет stale через 90 с; фоновое обновление lease и восстановление
  после возврата требуют наблюдения. Не считать это проверкой background audio или push.

## R05: сообщения push в исходниках

- **Implemented:** переиспользован серверный session-bound registry и ограниченная доставка через
  APNs/FCM. R05 отдельно обслуживает сообщения; R06 добавляет выключенный по умолчанию VOIP опт-ин. На отправке
  заново проверяются сессия, доступ, DND, блокировки, room/workspace mute/levels и существующие
  `notifyMentions`/`notifyAll`. Provider без полного конфига отсутствует.
- **Implemented:** iOS сообщает permission/token через общий R04 channel. Только основной фрейм
  точного origin и текущий document; Android capability выключена. Натив не хранит Calab auth.
  Обычный веб и старый host сохраняют прежнее поведение. Foreground APNs alert подавлен, звук
  остаётся у общего renderer. Tap содержит opaque binding/event/expiry; текущая web-сессия
  разрешает его сервером и открывает существующую комнату. Reload сохраняет pending tap до
  успешного resolve/ack; logout очищает его и серверные endpoints, поздние callbacks отвергаются.
- **Source checks:** focused mobile/web lifecycle и серверные push integration с race, типы,
  обязательный `make lint`, proto/SQL codegen. Реальных provider sends не было.
- **Compiled:** R05 Swift/APNs hooks и WidgetKit скомпилированы в Release без ошибок;
  source hashes не изменились во время сборки. **Device verified:** доставка R05 не проверена;
  прежние наблюдения UI/шумоподавления не являются проверкой push.
- **Todo:** применить R06 WebView patch при будущей сборке, проверить native frame/old-document
  isolation, cold tap, logout/account switch и реальную доставку
  по [сценарию](message-notifications-testing.md). Сборку/подпись/установку ведёт стенд-агент.
- **External:** подтверждены действительный corporate APS development profile и локальная
  Apple Development identity для устройства. Default build без env всё равно unsupported.
  Matching APNs provider key/config, миграция и публикация web/server ещё нужны; ключ другой
  Apple team не подходит. Production authorization отсутствует; реальных provider sends не было.

## R06: Release собрана и подписана, установка ожидает разрешения владельца

- Native receiver стартует через Expo subscriber до React scene; немедленный CallKit report,
  immutable report tickets, bounded ring/action/audio deadlines, duplicate UUID, opaque binding.
  Общий web auth/calls/voice остаётся единственным владельцем бизнес-состояния и RTC.
- VOIP endpoint требует native capability и серверный `PUSH_VOIP_ENABLED`; default/Android
  unavailable. Message preferences независимы, текущие session/access/DND/call state проверяются
  заново. Delivered receipt race повторяется bounded resolve под тем же auth, без ослабления gates.
- Source regressions: native-channel parser/expiry/queue, READY wait, revoked session, late accept,
  account switch, delayed provider receipt, cancellation/answered elsewhere/DND и локальный
  provider opt-in. Проверки R06 и обязательные проверки из корня прошли. Общая web-сборка прошла,
  включая проверку отсутствия Electron в bundle. Независимое security review не нашло blocker/major.
- **Compiled:** native iPhone Release `web-r06-01` завершилась с exit 0, без ошибок;
  хеши исходников не изменились во время сборки. Подтверждена corporate development подпись
  основного приложения и встроенного WidgetKit extension; APS environment приложения `development`.
  В собранном приложении проверены `ExpoUIScene`, `UIBackgroundModes = [audio, voip]`,
  встроенный WidgetKit extension и включённые push development/calls capabilities.
- **Installation:** установка поверх прежнего приложения отклонена из-за различия
  application-identifier prefix прежней personal team и новой corporate подписи. Прежнее
  приложение на iPhone сохранено. Замена или удаление требуют явного разрешения владельца.
- **Device unverified:** реальная APNs-доставка, CallKit ring, answer на заблокированном
  телефоне и двусторонний звук ещё не проверены.
- Cold locked PushKit launch может не создать Expo scene/единственный Host: этого исходники
  не доказывают. Если Host/READY не появятся до deadline, answer завершится неуспешно.
  Второй WebView или native auth/media не добавлены. Нужен точечный device spike и затем
  двусторонний звук/CallKit activation на блокировке, [сценарий](incoming-calls-testing.md).
- Добавлен read-only [push compose overlay](push-deployment.md), обычный deployment выключен.
  Публикация web/server/migration ещё не выполнена и ожидает явного разрешения владельца.

## Внешние зависимости

- Подпись Apple, устройство, `pod install`, сборка и установка — у владельца и стенд-агента,
  локально и вне репозитория.
- Привязка к проекту EAS — через локальный `.env` (`CALAB_EXPO_OWNER`, `CALAB_EAS_PROJECT_ID`).
  Платные облачные сборки не используются.
- `X-Frame-Options`/CSP сайта не мешают: WebView грузит сайт как верхний документ.
- Патч react-native-webview применяет `pnpm install` (`pnpm.patchedDependencies`). При
  обновлении библиотеки его нужно пересмотреть.

## Локальная сборка

```
corepack pnpm install                      # применяет patches/react-native-webview@13.16.1.patch
cd apps/mobile && cp .env.example .env     # заполнить origin и идентификаторы
npx expo prebuild --platform ios --no-clean --no-install   # SDK 57 без --no-clean пересоздаёт ios/
npx expo run:ios --configuration Release --device
```

## iOS icon badge (2026-11-09)

Implemented under the ADR-0072 amendment: native foreground/READY badge bridge,
logout clear, absolute APNs badge and coalesced read-marker updates across devices.
Count semantics match desktop (unread DMs + visible-room mentions). The native
binary and shared web/API changes must both ship. Delivery while locked and
Focus/settings behavior remain physical-device acceptance; synthetic push and
Swift tests are not evidence of real APNs delivery.

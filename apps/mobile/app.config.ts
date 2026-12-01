import type { ExpoConfig } from 'expo/config';
import { parseWebOrigin, parseLinkHosts, parseReleaseIdentity, parseRtcHosts } from './src/config';

/**
 * Phone host (ADR-0067). Hosts, identifiers and the EAS link come from env only — a local,
 * git-ignored `.env` (see .env.example) or the build environment; nothing deployment-specific is
 * committed. A malformed web origin fails here, before any native build starts. A missing one
 * cannot: `expo export` reads this file once before it loads `.env`; the app then shows a
 * configuration error instead of loading anything.
 */
const webOrigin = process.env.EXPO_PUBLIC_CALAB_URL !== undefined ? parseWebOrigin(process.env.EXPO_PUBLIC_CALAB_URL) : null;

/**
 * Links that open the app (ADR-0142): the product scheme (like desktop `PROTOCOLS`, main/deeplink.ts;
 * `calaba` is the alias from before the rename) and https links of the web hosts —
 * `EXPO_PUBLIC_CALAB_LINK_HOSTS`, else the host of the web origin. The hosts serve
 * `/.well-known/apple-app-site-association` and `assetlinks.json` (Caddy, from env); only the
 * routes App.tsx accepts are claimed, everything else on those hosts stays in the browser.
 */
const SCHEME = 'calab';
const LEGACY_SCHEME = 'calaba';
// `/e/<uuid>` only (EVENT_PATTERNS): a bare `/e/` pathPrefix would also capture the public browser
// page `/e/<id>/rsvp`. Android's pathPattern is a weak glob with no negation, but `.` is any single
// char and the pattern must match the WHOLE path, so 36 dots (uuid length) never match
// `/e/<uuid>/rsvp` (longer). The second entry allows a trailing slash.
const EVENT_PATTERNS = [`/e/${'.'.repeat(36)}`, `/e/${'.'.repeat(36)}/`];
const LINK_PATHS =['/t/', '/join/', '/r/', '/b/', '/m/', '/wiki/', '/canvas/', '/disk/'];
const linkHosts = parseLinkHosts(process.env.EXPO_PUBLIC_CALAB_LINK_HOSTS, webOrigin);

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const iosBundleId = env('CALAB_IOS_BUNDLE_ID');
const androidPackage = env('CALAB_ANDROID_APPLICATION_ID');
const pushEnvironment = env('CALAB_IOS_PUSH_ENVIRONMENT');
if (pushEnvironment && !['development', 'production'].includes(pushEnvironment)) throw new Error('CALAB_IOS_PUSH_ENVIRONMENT must be development or production');
const incomingCalls = env('CALAB_IOS_INCOMING_CALLS') === '1';
if (incomingCalls && !pushEnvironment) throw new Error('CALAB_IOS_INCOMING_CALLS requires CALAB_IOS_PUSH_ENVIRONMENT');
const nativeCallAudio = env('CALAB_IOS_NATIVE_CALL_AUDIO') === '1';
if (nativeCallAudio && !incomingCalls) throw new Error('CALAB_IOS_NATIVE_CALL_AUDIO requires incoming calls');
// Native room audio (ADR-0149), independent from incoming calls. plugins/withCallAudio links the SDK and writes
// CalabRoomAudioEnabled with the LiveKit hosts a connect may reach; without hosts rooms would stay on the web path.
const nativeRoomAudio = env('CALAB_IOS_NATIVE_ROOM_AUDIO') === '1';
if (nativeRoomAudio && parseRtcHosts(process.env.CALAB_IOS_RTC_HOSTS).length === 0) throw new Error('CALAB_IOS_NATIVE_ROOM_AUDIO requires CALAB_IOS_RTC_HOSTS');
// The call driver still drives AudioManager.shared itself, outside CalabAudioOwner: one engine, two owners.
// Until the room and call drivers share the owner (ADR-0149 R8), a build carries one of them.
if (nativeRoomAudio && nativeCallAudio) throw new Error('CALAB_IOS_NATIVE_ROOM_AUDIO and CALAB_IOS_NATIVE_CALL_AUDIO cannot be combined yet');
/**
 * Android push (ADR-0070/0071, Android): the Firebase project's google-services.json for this
 * applicationId. Optional — without it the build still succeeds and push reports `unsupported` at
 * runtime (no default FirebaseApp). Expo's built-in `googleServicesFile` copies it and applies the
 * Google Services Gradle plugin; no react-native-firebase.
 */
const googleServicesFile = env('CALAB_ANDROID_GOOGLE_SERVICES_FILE');
const owner = env('CALAB_EXPO_OWNER');
const projectId = env('CALAB_EAS_PROJECT_ID');
const calendarGroup = env('CALAB_IOS_APP_GROUP');
const calendarScheme = env('CALAB_IOS_URL_SCHEME') ?? 'calab';
if (calendarGroup && !env('CALAB_IOS_URL_SCHEME')) throw new Error('Calendar widgets require an explicit CALAB_IOS_URL_SCHEME');
if (calendarGroup && !/^group\.[a-zA-Z0-9.-]+$/.test(calendarGroup)) throw new Error('CALAB_IOS_APP_GROUP must be an App Group identifier');
if (!/^[a-z][a-z0-9-]{2,63}$/.test(calendarScheme)) throw new Error('CALAB_IOS_URL_SCHEME must be a URL scheme');
const calendarOrigin = calendarGroup ? parseWebOrigin(process.env.EXPO_PUBLIC_CALAB_URL) : null;
if (calendarGroup && !calendarOrigin) throw new Error('Calendar widgets require EXPO_PUBLIC_CALAB_URL');

const identity = parseReleaseIdentity(process.env.CALAB_APP_VERSION, process.env.CALAB_IOS_BUILD_NUMBER, process.env.CALAB_ANDROID_VERSION_CODE);

const config: ExpoConfig = {
  name: env('CALAB_APP_NAME') ?? 'Calab',
  slug: 'calab',
  // An isolated widget QA install must not claim the production app's custom schemes.
  scheme: calendarGroup && calendarScheme !== SCHEME ? [calendarScheme] : [SCHEME, LEGACY_SCHEME],
  ...(owner ? { owner } : {}),
  version: identity.version,
  platforms: ['ios', 'android'],
  orientation: 'portrait',
  // Existing Calab mark, full-bleed RGB at store resolution; iOS applies its own corner mask.
  icon: './assets/icon-1024.png',
  backgroundColor: '#1c1c1e',
  userInterfaceStyle: 'automatic',
  ios: {
    buildNumber: identity.buildNumber,
    supportsTablet: false,
    ...(iosBundleId ? { bundleIdentifier: iosBundleId } : {}),
    ...(linkHosts.length ? { associatedDomains: linkHosts.map((host) => `applinks:${host}`) } : {}),
    // Explicit opt-in only; requires a matching APNs-capable profile. Default local builds request no APS grant.
    ...(pushEnvironment ? { entitlements: { 'aps-environment': pushEnvironment } } : {}),
    // Only standard encryption (HTTPS, WebRTC DTLS-SRTP): App Store Connect then stops asking
    // the export-compliance question on every build.
    config: { usesNonExemptEncryption: false },
    infoPlist: {
      ...(pushEnvironment ? { CalabMessagePushEnvironment: pushEnvironment } : {}),
      ...(incomingCalls ? { CalabIncomingCallsEnabled: true } : {}),
      ...(nativeCallAudio ? { CalabCallAudioEnabled: true } : {}),
      // WKWebView terminates the app if the page asks for these without a usage string.
      NSMicrophoneUsageDescription: 'Calab uses the microphone when you join a voice room or a call.',
      NSCameraUsageDescription: 'Calab uses the camera for video in calls and to take photos for messages.',
      // «Save Image» on the share sheet of a downloaded file (ADR-0068) terminates the app without it.
      NSPhotoLibraryAddUsageDescription: 'Calab saves images you download from chats to your photo library.',
      // An ongoing voice room or call keeps playing and capturing when the app leaves the
      // foreground: WKWebView mutes the microphone of an app without `audio` here (WebKit bug
      // 226620). Calls opt-in adds PushKit/CallKit; no early AVAudioSession or keepalive sound.
      UIBackgroundModes: incomingCalls ? ['audio', 'voip'] : ['audio'],
    },
  },
  android: {
    ...(androidPackage ? { package: androidPackage } : {}),
    // Defaults to the iOS build number (CALAB_ANDROID_VERSION_CODE) so one env number drives both
    // stores unless Android needs its own, higher value (Play rejects a re-upload of the same code).
    versionCode: identity.versionCode,
    ...(googleServicesFile ? { googleServicesFile } : {}),
    // The WebView grants getUserMedia only for permissions the app declares. POST_NOTIFICATIONS is
    // the Android 13+ runtime permission for push, asked only through the web client's prompt.
    permissions: ['RECORD_AUDIO', 'MODIFY_AUDIO_SETTINGS', 'CAMERA', 'POST_NOTIFICATIONS'],
    // Expo template permissions the app never uses (board #141), removed from the merged manifest
    // with tools:node="remove": uploads go through the system picker (no storage read), nothing
    // draws over other apps. Kept: VIBRATE (the WebView's navigator.vibrate, lib/haptics.ts) and
    // WRITE_EXTERNAL_STORAGE ≤ API 32 (react-native-webview asks for it to download on Android ≤ 9).
    // The microphone foreground service and its permissions come from the module's manifest.
    blockedPermissions: ['android.permission.READ_EXTERNAL_STORAGE', 'android.permission.SYSTEM_ALERT_WINDOW'],
    intentFilters: [
      ...(linkHosts.length ? [{
        action: 'VIEW',
        // Verified against each host's assetlinks.json at install; unverified, Android shows a chooser.
        autoVerify: true,
        category: ['BROWSABLE', 'DEFAULT'],
        data: linkHosts.flatMap((host) => [
          ...LINK_PATHS.map((pathPrefix) => ({ scheme: 'https', host, pathPrefix })),
          ...EVENT_PATTERNS.map((pathPattern) => ({ scheme: 'https', host, pathPattern })),
        ]),
      }] : []),
      // The plain `calab://` / `calaba://` filter (no verification) comes from `scheme` above.
    ],
  },
  plugins: [
    ['./plugins/withSessionActivity', calendarGroup ? { calendar: { group: calendarGroup, origin: calendarOrigin, scheme: calendarScheme } } : {}],
    './plugins/withCallAudio',
    './plugins/withCommunicationNotifications',
    // iOS 27 SDK apps without the UIKit scene lifecycle trap at launch. Expo's supported SDK 57
    // opt-in: a scene manifest plus ExpoAppSceneDelegate, which owns the window and starts React.
    ['expo-build-properties', { ios: { enableSceneSupport: true } }],
    // Android (DEV-5032): the origin for the native main-frame guard (ADR-0067) and a launch link
    // that is not replayed when the activity is recreated (ADR-0142).
    ['./plugins/withAndroidWebOrigin', { origin: webOrigin }],
    './plugins/withAndroidIntentReset',
  ],
  ...(projectId ? { extra: { eas: { projectId } } } : {}),
};

export default config;

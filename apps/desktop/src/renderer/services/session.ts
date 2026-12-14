import { formPageCode } from './boardForms';
import { installIdentityDenials } from './identity';
import { installServerHealth, resetServerHealth } from './serverHealth';
import { useIdentity } from '../stores/identity';
import { resetIdentityGate } from '../lib/api/identityGate';
import { fromJson, type JsonValue } from '@bufbuild/protobuf';
import { MeSchema, SessionAuthoritySchema } from '@calaba/protocol';
import type { AuthSession, LogoutReason } from '../../shared/ipc';
import { log } from '../lib/log';
import { gatewayOnPower } from '../lib/powerGateway';
import { cuesAsleep, cuesAwake } from '../lib/sounds';
import { useDms } from '../stores/dms';
import { useNotes } from '../stores/notes';
import { useRoomPreviews } from '../stores/roomPreviews';
import { useStickers } from '../stores/stickers';
import { useBots } from '../stores/bots';
import { useBlocks } from '../stores/blocks';
import { useCalendar } from '../stores/calendar';
import { useEventComments } from '../stores/eventComments';
import { useFreeBusy } from '../stores/freebusy';
import { useInbox } from '../stores/inbox';
import { useMessages } from '../stores/messages';
import { useThreads } from '../stores/threads';
import { useTyping } from '../stores/typing';
import { useRooms } from '../stores/rooms';
import { useSession } from '../stores/session';
import { toast } from '../stores/toasts';
import { useUi } from '../stores/ui';
import { useWorkspaces } from '../stores/workspaces';
import { useReadReceipts } from '../stores/readReceipts';
import { useRoomLink } from '../features/people/roomLink';
import { nagOnStart } from '../features/shell/updateBarModel';
import { usePrefs } from '../stores/prefs';
import { queryClient } from '../lib/queryClient';
import { onApiTransportReset } from './apiReset';
import { resetChatCaches } from './chat';
import { closeThread, resetThreadCaches } from './threads';
import { resetDmCaches } from './dms';
import { startMessageRetention } from './retention';
import { startAppBadge } from './badge';
import { startRecordingSync } from './recording';
import { startBoardsAddress } from './boardsAddress';
import { startBoardsTitle } from './boardsTitle';
import { installHistoryBridge, windowBridgeEnv } from './historyBridge';
import { inNativeShell } from '../platform/nativeShell';
import { startSipSync } from './sip';
import { installMenu } from './menu';
import { reconnectGateway, resetGatewaySubscriptions, startGateway, stopGateway, wakeGateway } from './gateway';
import { handleDeepLink, takePendingInvite } from './links';
import { resetBoards } from './boards';
import { contentLink, dismissAppHandoff, landingFor, showAppHandoff, showLinkLanding, skipsLanding, useLinkLanding } from './linkLanding';
import { takeEventPage } from './eventPage';
import { watchSyncedPrefs } from './profile';
import { recheckTimeZone, resetTimeZoneSync } from './timezone';
import { voice } from './voice';
import { platform } from '../platform';
import { t } from '../i18n';
import { clearAllDrafts } from '../features/chat/drafts';
import { logoutToastKey } from './logoutNotice';
import { forgetInternalDiskPage } from './diskPublic';

const OFFLINE_RETRY_MS = 30_000;

/** App bootstrap: restore session, wire main-process events, start the gateway. */
export async function bootstrap(): Promise<void> {
  // Listeners first, before any await: main sends deep links / logout as soon as the page
  // has loaded, and an event fired during the first IPC round-trip would be lost (review L10).
  let booted = false;
  const early: string[] = [];
  platform.app.onDeepLink((url) => {
    if (booted) handleDeepLink(url);
    else early.push(url);
  });
  platform.auth.onLoggedOut((reason) => void endSession(reason));
  platform.app.onPower((ev) => {
    // A key-up lost during sleep / lock must not leave PTT transmitting (review M6).
    voice.resetPtt();
    // Room cues: nothing that happened while asleep is voiced on the wake (CBF-291, lib/sounds CueFloor).
    if (ev === 'suspend') cuesAsleep();
    if (ev === 'resume') cuesAwake();
    if (ev === 'resume' || ev === 'unlock-screen') {
      // After sleep the socket is usually dead but not closed: reconnect right away. A screen
      // lock alone — or the web's `online`, a network switch — keeps the session: reconnect only
      // if the socket turns out dead (lib/powerGateway.ts).
      if (gatewayOnPower(ev, platform.kind === 'web') === 'reconnect') reconnectGateway();
      else wakeGateway();
      if (useSession.getState().status === 'offline') void retryConnect();
      recheckTimeZone(); // a laptop may wake up in another zone (docs/09 #48)
    }
  });
  platform.app.onApiReset(onApiTransportReset);
  window.addEventListener('online', () => {
    // Main has no `online` event: it checks for updates (throttled, desktop only).
    platform.app.networkOnline();
    if (useSession.getState().status === 'offline') void retryConnect();
  });
  watchOffline();
  platform.app.onUpdateStatus((update) => useSession.getState().set({ update }));
  // A reloaded renderer (server switch) must still show a downloaded update.
  void platform.app.updateStatus().then(
    (update) => useSession.getState().set({ update }),
    () => undefined,
  );
  platform.tray.onAction((a) => {
    if (a === 'toggle-mute') voice.toggleMute();
    else if (a === 'toggle-deafen') voice.toggleDeafen();
    else if (a === 'disconnect') void voice.leave();
  });

  const [appInfo, settings] = await Promise.all([platform.app.info(), platform.app.getSettings()]);
  useSession.getState().set({ appInfo, settings, serverUrl: settings.serverUrl });
  // The update bar's «Позже» lasts until the next start at most; an updated app forgets it (docs/09 #125).
  const nag = usePrefs.getState().updateNag;
  const nagNow = nagOnStart(nag, appInfo.version);
  if (nagNow !== nag) usePrefs.getState().setPrefs({ updateNag: nagNow });

  installIdentityDenials();
  installServerHealth();
  voice.init();
  watchSyncedPrefs();
  startMessageRetention();
  startAppBadge();
  startRecordingSync();
  startSipSync();
  if (platform.kind === 'web') {
    startBoardsAddress();
    startBoardsTitle();
  }
  // Back / Forward and the two-finger swipe walk the app's places (ADR-0179); the mobile shell's
  // WebView keeps its own back (ADR-0067 / ADR-0073).
  if (platform.kind === 'web' && !inNativeShell()) installHistoryBridge(windowBridgeEnv());
  installMenu();

  // Web /join/<code>, /r/<code>: the «open in the app / continue in the browser» card (docs/09 #53)
  // is set up before the status leaves 'booting', so the login screen never flashes first.
  // Web /e/<id>?t=… (a meeting link of an invited address, ADR-0038): the public meeting page, not
  // the in-app card — the token says who answers, not the session.
  const eventPage = takeEventPage();
  const webLink = platform.kind === 'web' && !eventPage && !formPageCode() ? await platform.app.takeDeepLink() : null;
  let landed = webLink !== null && showLinkLanding(webLink);

  try {
    const s = await platform.auth.restore();
    if (s) beginSession(s);
    else useSession.getState().set({ status: 'anon' });
    // A content link (/t/, /b/, /m/, /wiki/, /disk/) for someone already signed in on the web: no
    // full-screen card (CBF-40) — the item opens in the web app and the compact «Открыть в Calab»
    // bar offers the desktop app over it (CBF-233).
    const shown = useLinkLanding.getState().link;
    if (landed && shown && skipsLanding(shown, s !== null)) {
      useLinkLanding.setState({ link: null });
      landed = false;
      if (s) showAppHandoff(shown);
    } else if (s && !landed && webLink) {
      // The card was skipped by a remembered «browser» choice (showLinkLanding, DEV-4947): a
      // content link still raises the small fallback pill — the way back to the app stays
      // visible instead of a month of silence (CBF-233).
      const skipped = landingFor(webLink);
      if (skipped && contentLink(skipped)) showAppHandoff(skipped);
    }
  } catch (e) {
    log.warn('session restore failed (offline?)', e);
    useSession.getState().set({ status: 'offline' });
  }
  const link = platform.kind === 'web' ? webLink : await platform.app.takeDeepLink();
  booted = true;
  for (const url of early.splice(0)) if (url !== link) handleDeepLink(url);
  if (link && !landed) handleDeepLink(link);
}

/** The offline screen retries on its own every 30 s (plus on `online` / resume, above). */
function watchOffline(): void {
  let timer: number | null = null;
  useSession.subscribe((s) => {
    if (s.status === 'offline' && timer === null) {
      timer = window.setInterval(() => void retryConnect(), OFFLINE_RETRY_MS);
    } else if (s.status !== 'offline' && timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  });
}

export function beginSession(s: AuthSession): void {
  const me = fromJson(MeSchema, s.me as JsonValue, { ignoreUnknownFields: true });
  useSession.getState().set({
    authority: s.authority ? fromJson(SessionAuthoritySchema, s.authority as JsonValue) : null,
    status: 'authed',
    serverUrl: s.serverUrl,
    sessionId: s.sessionId,
    me,
    emailVerificationOptional: s.emailVerificationOptional === true,
    emailInvitePending: s.emailInvitePending === true,
    ready: false,
    tooManySessions: false,
    loggedOutReason: null,
  });
  if (me.user) useWorkspaces.getState().upsertUser(me.user);
  forgetInternalDiskPage();
  connectGateway();
  const invite = takePendingInvite();
  if (invite) useUi.getState().openDialog({ kind: 'join-workspace', code: invite });
}

function connectGateway(): void {
  startGateway((kind, reason) => {
    if (kind === 'too-many-sessions') useSession.getState().set({ tooManySessions: true });
    else {
      // 'revoked' (4010) with the server's reason: reuse after a connection loss → 'reset',
      // an explicit revocation elsewhere → 'revoked'. An expired session is ended by
      // platform.auth.onLoggedOut, not by the gateway.
      void platform.auth.revoked();
      void endSession(reason ?? 'revoked');
    }
  });
}

let retrying = false;

/** Retry after "too many devices" or an offline start. */
export async function retryConnect(): Promise<void> {
  if (retrying) return;
  if (useSession.getState().status === 'authed') {
    useSession.getState().set({ tooManySessions: false, ready: false });
    connectGateway();
    return;
  }
  retrying = true;
  useSession.getState().set({ status: 'booting' });
  try {
    const s = await platform.auth.restore();
    if (s) beginSession(s);
    else useSession.getState().set({ status: 'anon' });
  } catch {
    useSession.getState().set({ status: 'offline' });
  } finally {
    retrying = false;
  }
}

export async function logout(allSessions = false): Promise<void> {
  voice.leaveParked(); // first: leaving a phone call would resume a parked room (ADR-0133)
  await voice.leave(false);
  await platform.auth.logout(allSessions);
  await endSession('logout');
}

async function endSession(reason: LogoutReason): Promise<void> {
  if (useSession.getState().status === 'anon') return;
  dismissAppHandoff(); // the «Открыть в Calab» bar of a previous link dies with the session (CBF-233)
  clearAllDrafts();
  useIdentity.getState().reset();
  resetIdentityGate();
  stopGateway();
  resetServerHealth();
  resetGatewaySubscriptions();
  voice.leaveParked();
  await voice.leave(false);
  useWorkspaces.getState().reset();
  useRooms.getState().reset();
  useMessages.getState().reset();
  useThreads.getState().reset();
  useTyping.getState().reset();
  useReadReceipts.getState().reset();
  useInbox.getState().reset();
  useDms.getState().reset();
  useNotes.getState().reset();
  useRoomPreviews.getState().reset();
  useStickers.getState().reset();
  useBots.getState().reset();
  useBlocks.getState().reset();
  useCalendar.getState().reset();
  useEventComments.getState().reset();
  useFreeBusy.getState().reset();
  useUi.getState().closeCalendar();
  resetBoards();
  resetChatCaches();
  closeThread();
  resetThreadCaches();
  resetDmCaches();
  resetTimeZoneSync();
  // Nothing of the previous account may show in the next one (review L9).
  queryClient.clear();
  useRoomLink.setState({ code: null, preferLogin: false });
  useUi.getState().openDialog(null);
  useSession
    .getState()
    .set({
      status: 'anon',
      authority: null,
      me: null,
      sessionId: '',
      ready: false,
      gateway: 'idle',
      loggedOutReason: reason,
      emailVerificationOptional: false,
      emailInvitePending: false,
      billingSelfServe: false,
      threadsEnabled: false,
    });
  const notice = logoutToastKey(reason);
  if (notice) toast.info(t(notice));
}

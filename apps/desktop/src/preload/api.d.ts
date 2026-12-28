import type {
  AppInfo,
  AppSettings,
  AuthSession,
  CaptureSelection,
  CaptureSelectResult,
  CaptureSource,
  CheckoutWindowOutcome,
  DownloadArgs,
  LegalTexts,
  DownloadProgress,
  IpcResult,
  LoginArgs,
  LogoutReason,
  MainStrings,
  PowerEvent,
  PermissionStatus,
  PrivacyPane,
  ProcessMetrics,
  ScreenAccess,
  PttBinding,
  PttEvent,
  PttRawKey,
  PttStatus,
  RegisterArgs,
  SoundChordCapture,
  SoundHotkeyEntry,
  SoundHotkeyEvent,
  SoundHotkeyMod,
  TrayAction,
  TrayState,
  UpdateStatus,
  WebAppBounds,
  WebAppNavAction,
  WebAppNavState,
  WebAppSignInAsk,
  WebAppTip,
} from '../shared/ipc';
import type { ThumbRequest } from '../shared/captureThumb';
import type { ResumeVoice, ResumeVoiceSeat } from '../shared/resumeVoice';
import type { FormatMenuKind, FormatMenuRequest, MenuAction, MenuState } from '../shared/menu';
import type { AnnotOverlayEvent, AnnotOverlayTarget } from '../shared/annot';
import type { FrameOverlayStatus, FrameOverlayTarget } from '../shared/screenFrame';
import type { MailCall, MailEvent, MailReply } from '../shared/mail';

type Unsubscribe = () => void;

/** API exposed to the renderer as `window.calaba` (see src/preload/index.ts). */
export interface CalabaApi {
  auth: {
    clearProtectedCache(): Promise<void>;
    recover(workspaceId: string, code: string): Promise<IpcResult<{ expiresAt: number }>>;
    ssoBegin(args: import('../shared/ipc').SsoStart): Promise<IpcResult<{ attemptId: string; expiresAt: number }>>;
    ssoCancel(attemptId: string): Promise<void>;
    onSsoResult(cb: (result: import('../shared/ipc').SsoResult) => void): Unsubscribe;
    /** Restores the stored session (refresh token in OS keychain). Rejects with 'offline' when the server is unreachable. */
    restore(): Promise<AuthSession | null>;
    login(args: LoginArgs): Promise<IpcResult<AuthSession>>;
    /** The second sign-in step after 401 TWO_FACTOR_REQUIRED (ADR-0178 §5). */
    loginTwoFactor(args: import('../shared/ipc').LoginTwoFactorArgs): Promise<IpcResult<AuthSession>>;
    register(args: RegisterArgs): Promise<IpcResult<AuthSession>>;
    /** Guest sign-in by a room link (ADR-0016): creates a guest account, keeps its session like a login. */
    guestJoin(code: string, nickname: string): Promise<IpcResult<{ session: AuthSession; roomId: string; workspaceId: string; admission?: unknown }>>;
    logout(allSessions: boolean): Promise<void>;
    /** Fresh access JWT for the gateway IDENTIFY (null = logged out / offline). */
    accessToken(): Promise<string | null>;
    /** Forces a refresh after gateway close 4004; null = session is gone. */
    forceRefresh(): Promise<string | null>;
    /** Gateway close 4010: drop the local session without calling the server. */
    revoked(): Promise<void>;
    onLoggedOut(cb: (reason: LogoutReason) => void): Unsubscribe;
  };
  app: {
    info(): Promise<AppInfo>;
    getSettings(): Promise<AppSettings>;
    setSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
    takeDeepLink(): Promise<string | null>;
    onDeepLink(cb: (url: string) => void): Unsubscribe;
    onPower(cb: (ev: PowerEvent) => void): Unsubscribe;
    /** Main closed the API connections after a stall / wake (docs/09 #146): retry failed loads. Web: never. */
    onApiReset(cb: () => void): Unsubscribe;
    checkUpdates(): Promise<UpdateStatus>;
    onUpdateStatus(cb: (s: UpdateStatus) => void): Unsubscribe;
    /** Current update status (after a renderer reload). */
    updateStatus(): Promise<UpdateStatus>;
    /**
     * «Перезапустить»: quit and install the downloaded update (main re-checks the feed first) —
     * at once, also during a call (the relaunched app rejoins it). false when none is downloaded.
     */
    installUpdate(): Promise<boolean>;
    /** «Скачать и установить»: download an `installable` available update; false when there is none. */
    downloadUpdate(): Promise<boolean>;
    /** Main is about to restart for an update: answer with setResumeVoice (docs/09 #126). */
    onPrepareRestart(cb: () => void): Unsubscribe;
    /** The answer to onPrepareRestart: the voice seat to take again after the relaunch, or null. */
    setResumeVoice(seat: ResumeVoiceSeat | null): Promise<void>;
    /** The seat left by the restart for an update, once per app run (null otherwise). */
    takeResumeVoice(): Promise<ResumeVoice | null>;
    /** The window's `online` event: main runs a throttled update check (main has no such event). */
    networkOnline(): void;
    log(level: 'info' | 'warn' | 'error', message: string): void;
    openExternal(url: string): Promise<void>;
    /**
     * A provider's hosted checkout (ADR-0084): the in-app checkout window on the desktop (rejects
     * for a URL off the provider allowlist), a new tab on the web (`external`). Resolves when the
     * person is back; the outcome is a hint, the checkout poll is the truth.
     */
    openCheckout(url: string): Promise<CheckoutWindowOutcome>;
    /** LICENSE, NOTICE and THIRD-PARTY-NOTICES.txt texts («О программе»). */
    legal(): Promise<LegalTexts>;
    /** Bounce the dock / flash the taskbar when the window is not focused. */
    attention(): void;
    /**
     * Bring the main window to the front: restore it when minimized, show it when the close button
     * hid it (the app lives in the tray), focus it. A system notification click (ADR-0141).
     */
    showWindow(): void;
    /** The app badge: mentions + unread DM messages (0 clears it). */
    setBadge(n: number): void;
    setTheme(theme: 'dark' | 'light' | 'system'): void;
    /** Translated strings for the tray / notifications / window titles main shows (ADR-0022). */
    setStrings(strings: MainStrings): void;
  };
  tray: {
    setState(s: TrayState): void;
    onAction(cb: (a: TrayAction) => void): Unsubscribe;
  };
  /** macOS application / Dock menu (shared/menu.ts); a no-op elsewhere. */
  menu: {
    setState(s: MenuState): void;
    onAction(cb: (a: MenuAction) => void): Unsubscribe;
    /**
     * A composer field's context menu with «Форматирование» (docs/08 «Форматирование в поле»);
     * resolves with the chosen kind, null when closed. Absent on the web (the browser's own menu).
     */
    formatPopup?: (req: FormatMenuRequest) => Promise<FormatMenuKind | null>;
  };
  files: {
    /** Saves an attachment to ~/Downloads (nothing is opened), resolves with the path. */
    download(args: DownloadArgs): Promise<string>;
    /** Progress of downloads started with `download` (quarantined by Chromium's download manager). */
    onProgress(cb: (p: DownloadProgress) => void): Unsubscribe;
    /**
     * Shows a download finished in this run in Finder / Explorer. Main reveals only the file it
     * saved under that id (never a path from the renderer); false when unknown, moved or deleted.
     */
    reveal(id: string): Promise<boolean>;
    /** Cancels a running download; an unknown id is ignored. */
    cancel(id: string): Promise<void>;
    /**
     * Drag-out of a chat image (main/dragOut.ts): fetches the original (an image attachment) into
     * the app's temp folder under its sanitized name; true once it is there. The web: false.
     */
    prepareDrag(args: DownloadArgs): Promise<boolean>;
    /** Starts the OS drag of a prepared file from this window; false when it is not ready. */
    startDrag(fileId: string): Promise<boolean>;
    /** Absolute path of a dropped/picked File (for display only). */
    pathOf(file: File): string;
    /**
     * A picture Chromium cannot decode (HEIC) as JPEG ≤ `maxSide`, decoded by the OS (macOS
     * always, Windows with the HEIF extension); null when it cannot (Linux, the web).
     */
    decodeImage(bytes: ArrayBuffer, maxSide: number): Promise<Uint8Array | null>;
  };
  capture: {
    /** Thumbnails at `thumbs` (device px per kind, shared/captureThumb); main clamps them. */
    listSources(thumbs?: ThumbRequest): Promise<CaptureSource[]>;
    /**
     * Arms the next getDisplayMedia() call of this window with the chosen source. Portal flow
     * (`AppInfo.captureFlow`, sourceId ''): shows the system dialog first and resolves with its outcome.
     */
    selectSource(sel: CaptureSelection): Promise<CaptureSelectResult>;
  };
  ptt: {
    setBinding(binding: PttBinding | null): Promise<PttStatus>;
    /**
     * Resolves with the next key/mouse button pressed anywhere (global). Rejects on Esc,
     * `cancelCapture(id)`, a newer capture or after ~15 s. `id` identifies the caller (binder).
     */
    captureNext(id: number): Promise<PttBinding>;
    /** Disarms a pending `captureNext` started with the same `id` (the binder UI closed). */
    cancelCapture(id: number): void;
    status(): Promise<PttStatus>;
    onEvent(cb: (ev: PttEvent) => void): Unsubscribe;
    /** While a capture is armed: each raw key event seen by the hook (diagnostics line in the binder). */
    onRawKey(cb: (ev: PttRawKey) => void): Unsubscribe;
  };
  /** The soundboard's hotkeys (CBF-317): watched on the same hook as the PTT key. */
  sounds: {
    /** The sounds' hotkeys (`key` entries; replaces the previous list). */
    setHotkeys(list: SoundHotkeyEntry[]): Promise<void>;
    /** A watched chord was pressed (main → renderer). */
    onHotkey(cb: (ev: SoundHotkeyEvent) => void): Unsubscribe;
    /**
     * Arms the assign UI's chord capture: modifiers accumulate, the next non-modifier key
     * completes the chord. Resolves with it (or `remove` for a bare Backspace/Delete); rejects
     * on Esc, `cancelChordCapture(id)`, a newer capture or after ~15 s.
     */
    captureChord(id: number): Promise<SoundChordCapture>;
    /** Disarms a pending `captureChord` started with the same id (the binder closed). */
    cancelChordCapture(id: number): void;
    /** While a capture is armed: the modifiers held so far ([] when it ends). */
    onChordMods(cb: (mods: SoundHotkeyMod[]) => void): Unsubscribe;
  };
  system: {
    openPrivacySettings(pane: PrivacyPane): Promise<void>;
    metrics(): Promise<ProcessMetrics>;
    /** OS permission statuses (onboarding, Settings → devices). */
    permissions(): Promise<PermissionStatus>;
    /** Ask the OS for microphone access (macOS prompt); resolves with the result. */
    requestMic(): Promise<boolean>;
    /** Screen Recording status and whether capture works in this process (no prompt). */
    screenAccess(): Promise<ScreenAccess>;
    /**
     * macOS: when not granted, makes a capture attempt (adds Calab to the Screen Recording list)
     * and opens that Privacy pane. Resolves with the status after the attempt.
     */
    requestScreenAccess(): Promise<ScreenAccess>;
    /** Quit and start the app again (a new Screen Recording grant needs it). */
    relaunch(): Promise<void>;
    /**
     * Seconds without keyboard/mouse input. Desktop: system-wide (powerMonitor, no permission
     * needed); web: input inside this tab only.
     */
    idleSeconds(): Promise<number>;
  };
  /**
   * Presenter's annotation overlay over the shared screen (ADR-0028). Web: no overlay (open →
   * false, the rest no-ops).
   */
  annotOverlay: {
    /** Opens (or re-targets) the overlay; false when this source / OS gets none. */
    open(target: AnnotOverlayTarget): Promise<boolean>;
    send(ev: AnnotOverlayEvent): void;
    close(): void;
  };
  /**
   * Presenter's frame over the shared screen (CBF-275): a thin always-on-top frame marking what
   * goes on air, out of the capture itself. Web: no overlay (show → false, the rest no-ops).
   */
  frameOverlay: {
    /** Shows (or re-targets) the frame; false when this source / OS gets none. */
    show(target: FrameOverlayTarget): Promise<boolean>;
    hide(): void;
    /** The overlay's state in main (diagnostics, e2e). */
    status(): Promise<FrameOverlayStatus>;
  };
  /** This window (the caller's own BrowserWindow: the main window or a stream pop-out). */
  window: {
    /** Native full screen on / off; off restores the size saved on entry (docs/09 #18). */
    setFullScreen(on: boolean): Promise<boolean>;
    isFullScreen(): Promise<boolean>;
    /** Entered / left full screen, whoever caused it (our button, ⌃⌘F, the green button, Esc). */
    onFullScreenChange(cb: (on: boolean) => void): Unsubscribe;
    /**
     * On screen: shown and not minimized (the close button only hides the window). The page's own
     * visibility can't tell — `backgroundThrottling: false` keeps it «visible» (docs/14-energy.md).
     */
    isShown(): Promise<boolean>;
    onShownChange(cb: (shown: boolean) => void): Unsubscribe;
  };
  /**
   * Workspace web apps (ADR-0050 §4): main shows each site in its own sandboxed view over the
   * content area; the renderer only says which app, where, and ◀ ▶ ⟳. Electron only (the web
   * client embeds an iframe instead).
   */
  webApps?: {
    /** Show the app at `bounds` (CSS px of this window); loads `url` on first open or when it changed. */
    /**
     * workspaceId: the app's workspace, the only one whose «Sign in with Calab» main answers (ADR-0159).
     * refocus: after `cover`, give the keyboard back to the site if it had it.
     */
    open(appId: string, url: string, workspaceId: string, bounds: WebAppBounds, refocus?: boolean): Promise<void>;
    /** An overlay of Calab lies over the shown app: its view steps aside, the page stays as it is (never unloaded meanwhile). */
    cover(): Promise<void>;
    /** Hide the shown app (it stays alive, at most two do). */
    hide(): Promise<void>;
    setBounds(bounds: WebAppBounds): Promise<void>;
    /** `appId`: that app even while it is hidden under a menu (the rail's «Перезагрузить»); else the shown one. */
    navigate(action: WebAppNavAction, appId?: string): Promise<void>;
    /** The shown app's current page in the system browser. */
    openExternal(): Promise<void>;
    /** The app was deleted: its view and this device's site data of it go. */
    forget(appId: string): Promise<void>;
    onState(cb: (s: WebAppNavState) => void): Unsubscribe;
    /** Draw a tooltip that falls on the shown app above it (a native overlay; ADR-0053 «Поправка 1»). */
    tipShow(tip: WebAppTip): Promise<void>;
    tipHide(): Promise<void>;
    /** A still picture of the shown app (JPEG data URL, '' if none), shown in its place under a menu or dialog. */
    snapshot(): Promise<string>;
    /** The pointer is back on Calab from the shown app: main takes the picture ahead. */
    prepareSnapshot(): Promise<void>;
    /** A consent «Sign in with Calab» to ask in a Calab dialog; null: close it (timed out). ADR-0159. */
    onSignInAsk(cb: (ask: WebAppSignInAsk | null) => void): Unsubscribe;
    signInAnswer(id: string, allow: boolean): Promise<void>;
  };
  /**
   * The office editor's frame (ADR-0143), Electron only. `openFrame` makes main ask the server it is
   * logged in to (GET /api/office/capabilities) for the Document Server origin and let exactly that
   * origin's host page through the navigation guards; it resolves with that origin ('' = the editor
   * is off or the server unreachable: nothing is framed). `closeFrame` drops it. `warm` has main
   * download editors' files into the HTTP cache once per Document Server version (main/officeWarm.ts):
   * `disk` with the documentTypes of the open folder's files, `ready` for the editors opened before.
   */
  office?: {
    openFrame(): Promise<string>;
    closeFrame(): Promise<void>;
    warm(reason: 'disk' | 'ready', kinds?: ('word' | 'cell' | 'slide')[]): Promise<void>;
  };
  /**
   * The mail engine bridge (ADR-0088 §7), Electron only. Raw transport: the renderer uses the typed
   * `MailApi` built over it (`platform.mail`, shared/mail.ts `createMailClient`).
   */
  mail?: {
    /** One engine call; resolves with the reply (mail errors are `{ ok: false }`, never a rejection). */
    request(call: MailCall): Promise<MailReply>;
    onEvent(cb: (event: MailEvent) => void): Unsubscribe;
  };
}

declare global {
  interface Window {
    calaba: CalabaApi;
  }
}

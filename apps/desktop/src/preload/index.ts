import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { IPC, type SoundHotkeyMod } from '../shared/ipc';
import type { CalabaApi } from './api';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed per channel by the caller
function on<T>(channel: string, cb: (v: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, v: T): void => cb(v);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

// Narrow, typed bridge. No raw ipcRenderer is exposed to the renderer.
const api: CalabaApi = {
  auth: {
    clearProtectedCache: () => ipcRenderer.invoke(IPC.authIdentityClearCache),
    recover: (workspaceId, code) => ipcRenderer.invoke(IPC.authIdentityRecover, { workspaceId, code }),
    ssoBegin: (args) => ipcRenderer.invoke(IPC.authSsoBegin, args),
    ssoCancel: (id) => ipcRenderer.invoke(IPC.authSsoCancel, id),
    onSsoResult: (cb) => on(IPC.authSsoResult, cb),
    restore: () => ipcRenderer.invoke(IPC.authRestore),
    login: (a) => ipcRenderer.invoke(IPC.authLogin, a),
    loginTwoFactor: (a) => ipcRenderer.invoke(IPC.authLoginTwoFactor, a),
    register: (a) => ipcRenderer.invoke(IPC.authRegister, a),
    guestJoin: (code, nickname) => ipcRenderer.invoke(IPC.authGuestJoin, { code, nickname }),
    logout: (all) => ipcRenderer.invoke(IPC.authLogout, all),
    accessToken: () => ipcRenderer.invoke(IPC.authAccessToken),
    forceRefresh: () => ipcRenderer.invoke(IPC.authForceRefresh),
    revoked: () => ipcRenderer.invoke(IPC.authForceRefresh, 'revoked'),
    onLoggedOut: (cb) => on(IPC.authLoggedOut, cb),
  },
  app: {
    info: () => ipcRenderer.invoke(IPC.appInfo),
    getSettings: () => ipcRenderer.invoke(IPC.appGetSettings),
    setSettings: (p) => ipcRenderer.invoke(IPC.appSetSettings, p),
    takeDeepLink: () => ipcRenderer.invoke(IPC.appTakeDeepLink),
    onDeepLink: (cb) => on(IPC.appDeepLink, cb),
    onPower: (cb) => on(IPC.appPower, cb),
    onApiReset: (cb) => on(IPC.appApiReset, cb),
    checkUpdates: () => ipcRenderer.invoke(IPC.appCheckUpdates),
    onUpdateStatus: (cb) => on(IPC.appUpdateStatus, cb),
    updateStatus: () => ipcRenderer.invoke(IPC.appGetUpdateStatus),
    installUpdate: () => ipcRenderer.invoke(IPC.appInstallUpdate),
    downloadUpdate: () => ipcRenderer.invoke(IPC.appDownloadUpdate),
    onPrepareRestart: (cb) => on(IPC.appPrepareRestart, cb),
    setResumeVoice: (seat) => ipcRenderer.invoke(IPC.appResumeVoice, seat),
    takeResumeVoice: () => ipcRenderer.invoke(IPC.appTakeResumeVoice),
    networkOnline: () => void ipcRenderer.invoke(IPC.appNetworkOnline),
    log: (level, message) => void ipcRenderer.invoke(IPC.appLog, { level, message }),
    openExternal: (url) => ipcRenderer.invoke(IPC.appOpenExternal, url),
    openCheckout: (url) => ipcRenderer.invoke(IPC.appOpenCheckout, url),
    legal: () => ipcRenderer.invoke(IPC.appLegal),
    attention: () => void ipcRenderer.invoke(IPC.appAttention),
    showWindow: () => void ipcRenderer.invoke(IPC.appShowWindow),
    setBadge: (n) => void ipcRenderer.invoke(IPC.appSetBadge, n),
    setTheme: (theme) => void ipcRenderer.invoke(IPC.appSetTheme, theme),
    setStrings: (s) => void ipcRenderer.invoke(IPC.appSetStrings, s),
  },
  tray: {
    setState: (s) => void ipcRenderer.invoke(IPC.trayState, s),
    onAction: (cb) => on(IPC.trayAction, cb),
  },
  menu: {
    setState: (s) => void ipcRenderer.invoke(IPC.menuState, s),
    onAction: (cb) => on(IPC.menuAction, cb),
    formatPopup: (req) => ipcRenderer.invoke(IPC.menuFormatPopup, req),
  },
  files: {
    download: (a) => ipcRenderer.invoke(IPC.filesDownload, a),
    onProgress: (cb) => on(IPC.filesProgress, cb),
    reveal: (id) => ipcRenderer.invoke(IPC.filesReveal, id),
    cancel: (id) => ipcRenderer.invoke(IPC.filesCancel, id),
    prepareDrag: (a) => ipcRenderer.invoke(IPC.filesDragPrepare, a),
    startDrag: (fileId) => ipcRenderer.invoke(IPC.filesDragStart, fileId),
    pathOf: (f) => webUtils.getPathForFile(f),
    decodeImage: (bytes, maxSide) => ipcRenderer.invoke(IPC.filesDecodeImage, { bytes, maxSide }),
  },
  capture: {
    listSources: (thumbs) => ipcRenderer.invoke(IPC.captureListSources, thumbs),
    selectSource: (sel) => ipcRenderer.invoke(IPC.captureSelectSource, sel),
  },
  ptt: {
    setBinding: (b) => ipcRenderer.invoke(IPC.pttSetBinding, b),
    captureNext: (id: number) => ipcRenderer.invoke(IPC.pttCaptureNext, id),
    cancelCapture: (id: number) => void ipcRenderer.invoke(IPC.pttCancelCapture, id),
    status: () => ipcRenderer.invoke(IPC.pttStatus),
    onEvent: (cb) => on(IPC.pttEvent, cb),
    onRawKey: (cb) => on(IPC.pttRawKey, cb),
  },
  sounds: {
    setHotkeys: (list) => ipcRenderer.invoke(IPC.soundHotkeysSet, list),
    onHotkey: (cb) => on(IPC.soundHotkeyEvent, cb),
    captureChord: (id) => ipcRenderer.invoke(IPC.soundHotkeysCapture, id),
    cancelChordCapture: (id) => void ipcRenderer.invoke(IPC.soundHotkeysCancelCapture, id),
    onChordMods: (cb) => on<{ mods: SoundHotkeyMod[] }>(IPC.soundHotkeysMods, (p) => cb(p.mods)),
  },
  system: {
    openPrivacySettings: (pane) => ipcRenderer.invoke(IPC.systemOpenPrivacySettings, pane),
    metrics: () => ipcRenderer.invoke(IPC.systemMetrics),
    permissions: () => ipcRenderer.invoke(IPC.systemPermissions),
    requestMic: () => ipcRenderer.invoke(IPC.systemRequestMic),
    screenAccess: () => ipcRenderer.invoke(IPC.screenAccess),
    requestScreenAccess: () => ipcRenderer.invoke(IPC.screenRequestAccess),
    relaunch: () => ipcRenderer.invoke(IPC.appRelaunch),
    idleSeconds: () => ipcRenderer.invoke(IPC.systemIdleSeconds),
  },
  annotOverlay: {
    open: (target) => ipcRenderer.invoke(IPC.annotOverlayOpen, target),
    send: (ev) => void ipcRenderer.invoke(IPC.annotOverlaySend, ev),
    close: () => void ipcRenderer.invoke(IPC.annotOverlayClose),
  },
  frameOverlay: {
    show: (target) => ipcRenderer.invoke(IPC.frameOverlayShow, target),
    hide: () => void ipcRenderer.invoke(IPC.frameOverlayHide),
    status: () => ipcRenderer.invoke(IPC.frameOverlayStatus),
  },
  window: {
    setFullScreen: (on) => ipcRenderer.invoke(IPC.windowSetFullScreen, on),
    isFullScreen: () => ipcRenderer.invoke(IPC.windowIsFullScreen),
    onFullScreenChange: (cb) => on(IPC.windowFullScreenChanged, cb),
    isShown: () => ipcRenderer.invoke(IPC.windowIsShown),
    onShownChange: (cb) => on(IPC.windowShownChanged, cb),
  },
  webApps: {
    open: (appId, url, workspaceId, bounds, refocus = false) => ipcRenderer.invoke(IPC.webAppOpen, { appId, url, workspaceId, bounds, refocus }),
    cover: () => ipcRenderer.invoke(IPC.webAppCover),
    hide: () => ipcRenderer.invoke(IPC.webAppHide),
    setBounds: (bounds) => ipcRenderer.invoke(IPC.webAppSetBounds, bounds),
    navigate: (action, appId) => ipcRenderer.invoke(IPC.webAppNavigate, appId ? { action, appId } : action),
    openExternal: () => ipcRenderer.invoke(IPC.webAppOpenExternal),
    forget: (appId) => ipcRenderer.invoke(IPC.webAppForget, appId),
    onState: (cb) => on(IPC.webAppState, cb),
    tipShow: (tip) => ipcRenderer.invoke(IPC.webAppTipShow, tip),
    tipHide: () => ipcRenderer.invoke(IPC.webAppTipHide),
    snapshot: () => ipcRenderer.invoke(IPC.webAppSnapshot),
    prepareSnapshot: () => ipcRenderer.invoke(IPC.webAppSnapshotPrepare),
    onSignInAsk: (cb) => on(IPC.webAppSignInAsk, cb),
    signInAnswer: (id, allow) => ipcRenderer.invoke(IPC.webAppSignInAnswer, { id, allow }),
  },
  office: {
    openFrame: () => ipcRenderer.invoke(IPC.officeFrame, true),
    closeFrame: () => ipcRenderer.invoke(IPC.officeFrame, false),
    warm: (reason, kinds = []) => ipcRenderer.invoke(IPC.officeWarm, { reason, kinds }),
  },
  mail: {
    request: (call) => ipcRenderer.invoke(IPC.mailRequest, call),
    onEvent: (cb) => on(IPC.mailEvent, cb),
  },
};

contextBridge.exposeInMainWorld('calaba', api);

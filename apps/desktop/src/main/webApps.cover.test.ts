import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * An overlay of Calab over a web app (ADR-0053 «Поправка 3»): the view steps aside and comes back,
 * the page is never unloaded meanwhile and gets the keyboard back. Electron is a fake; every page
 * measures as busy (50 % of a core), so a view that counts as hidden is unloaded after 15 s.
 */
const state = vi.hoisted(() => ({ shown: true, focused: true }));
const handlers = new Map<string, () => void>();

class FakeWebContents {
  focused = false;
  on = (): this => this;
  loadURL = vi.fn(() => Promise.resolve());
  isDestroyed = (): boolean => false;
  getURL = (): string => 'https://site.example.com/';
  getTitle = (): string => '';
  isLoading = (): boolean => false;
  isFocused = (): boolean => this.focused;
  focus = vi.fn();
  getOSProcessId = (): number => 1;
  close = vi.fn();
  navigationHistory = { canGoBack: () => false, canGoForward: () => false };
}
const pages: FakeWebContents[] = [];
class FakeView {
  webContents = new FakeWebContents();
  constructor() {
    pages.push(this.webContents);
  }
  setBorderRadius(): void {}
  setVisible(): void {}
  setBackgroundColor(): void {}
  setBounds(): void {}
}
const win = {
  isDestroyed: () => false,
  isFocused: () => state.focused,
  on: (name: string, h: () => void) => void handlers.set(name, h),
  contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  webContents: { on: () => undefined, focus: vi.fn(), send: () => undefined },
};
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/calab-webapps-unit', getAppMetrics: () => [{ pid: 1, cpu: { percentCPUUsage: 50 } }], on: () => undefined },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  clipboard: {},
  dialog: {},
  Menu: {},
  shell: {},
  net: {},
  session: {
    fromPartition: () => ({
      getUserAgent: () => 'Chrome',
      setUserAgent: () => undefined,
      setPermissionRequestHandler: () => undefined,
      setPermissionCheckHandler: () => undefined,
      setDisplayMediaRequestHandler: () => undefined,
      setDevicePermissionHandler: () => undefined,
      on: () => undefined,
    }),
  },
  WebContentsView: FakeView,
}));
vi.mock('electron-log/main', () => ({ default: { info: () => undefined, warn: () => undefined } }));
vi.mock('./auth', () => ({ currentServerUrl: () => '', getAccess: () => Promise.resolve(null) }));
vi.mock('./ownLink', () => ({ APP_ORIGINS: [] }));
vi.mock('./windows', () => ({ getMainWindow: () => win, isShown: () => state.shown }));
vi.mock('./appSessions', () => ({ isAppSession: () => false, markAppSession: () => undefined }));
vi.mock('./downloads', () => ({ markFromInternet: () => Promise.resolve() }));
vi.mock('./tipOverlay', () => ({ hideTip: () => undefined }));
vi.mock('./strings', () => ({ mainStrings: () => ({}) }));
vi.mock('./contextMenuModel', () => ({ editMenuItems: () => [] }));
vi.mock('./apiTransport', () => ({ apiSession: () => ({}) }));

const WS = '01a0da5f-326c-7369-a76d-57f9527e8d83';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = { x: 72, y: 40, width: 800, height: 560 };

type Apps = typeof import('./webApps');
let apps: Apps;
const open = (refocus = false): void => apps.openApp(A, 'https://site.example.com/', WS, B, refocus);
const page = (): FakeWebContents => {
  const p = pages[0];
  if (!p) throw new Error('no page');
  return p;
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.clearAllMocks();
  pages.length = 0;
  handlers.clear();
  state.shown = true;
  state.focused = true;
  apps = await import('./webApps');
  open();
});
afterEach(() => vi.useRealTimers());

describe('coverApp', () => {
  it('a covered page is never unloaded and comes back without a load', () => {
    apps.coverApp();
    expect(apps.appViewShown()).toBe(false);
    vi.advanceTimersByTime(60_000);
    open();
    expect(apps.appViewShown()).toBe(true);
    expect(page().close).not.toHaveBeenCalled();
    expect(page().loadURL).toHaveBeenCalledTimes(1);
    expect(pages).toHaveLength(1);
  });

  it('left for good (also from under an overlay): the busy page is unloaded', () => {
    apps.coverApp();
    apps.hideApp();
    vi.advanceTimersByTime(16_000);
    expect(page().close).toHaveBeenCalled();
  });

  it('covered in a hidden window: checked like any hidden page; back in time: kept', () => {
    apps.coverApp();
    state.shown = false;
    handlers.get('hide')?.();
    vi.advanceTimersByTime(10_000);
    state.shown = true;
    handlers.get('show')?.();
    vi.advanceTimersByTime(60_000);
    expect(page().close).not.toHaveBeenCalled();
    state.shown = false;
    handlers.get('hide')?.();
    vi.advanceTimersByTime(16_000);
    expect(page().close).toHaveBeenCalled();
  });

  it('the keyboard goes back to the site only if it was there, was asked for, and the window has it', () => {
    page().focused = true;
    apps.coverApp();
    expect(win.webContents.focus).toHaveBeenCalledTimes(1);
    open(true);
    expect(page().focus).toHaveBeenCalledTimes(1);

    apps.coverApp();
    open(false);
    apps.coverApp();
    state.focused = false;
    open(true);
    state.focused = true;
    page().focused = false;
    apps.coverApp();
    open(true);
    expect(page().focus).toHaveBeenCalledTimes(1);
  });
});

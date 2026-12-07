import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * «Войти через Calab» of a workspace web app (ADR-0159, CBF-209) through main's real view code:
 * the site's view navigates to the provider's authorize endpoint, main answers it with the Calab
 * session (prompt=none, then the Calab dialog) and loads the provider's redirect into the view.
 * Electron is a fake: views are event emitters, net.request / session.fetch are answered by
 * `provider` below as the server answers them (oauthprovider/consent.go; the real server side is
 * TestIdentityWebAppSilentSignInWithBearer).
 */
type Handler = (...args: unknown[]) => void;
class Emitter {
  handlers = new Map<string, Handler[]>();
  on(name: string, h: Handler): this {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), h]);
    return this;
  }
  emit(name: string, ...args: unknown[]): void {
    for (const h of this.handlers.get(name) ?? []) h(...args);
  }
}

const mocks = vi.hoisted(() => ({
  server: 'https://app.calab.io',
  /** The issuer origin the session's server names in its discovery document (null: no document). */
  issuer: 'https://app.calab.io' as string | null,
  /** The session read with the token: the server is read with it (getAccess). */
  access: null as null | (() => Promise<{ token: string; serverUrl: string } | null>),
  discovery: [] as { url: string; credentials: string }[],
  appOrigins: [] as string[],
  refreshRequested: false,
  /** The provider's Location for an authorize request (silent: prompt=none). */
  authorize: (_url: string, _cookies: boolean): string | null => null,
  requests: [] as { url: string; cookies: boolean }[],
  posts: [] as { url: string; origin: string }[],
  sent: [] as { channel: string; payload: unknown }[],
  info: [] as { msg: string; data: Record<string, unknown> }[],
}));

class FakeWebContents extends Emitter {
  url = '';
  loadURL = vi.fn((u: string) => {
    this.url = u;
    return Promise.resolve();
  });
  isDestroyed = (): boolean => false;
  getURL = (): string => this.url;
  getTitle = (): string => '';
  isLoading = (): boolean => false;
  isFocused = (): boolean => false;
  getOSProcessId = (): number => 1;
  close = vi.fn();
  navigationHistory = { canGoBack: () => false, canGoForward: () => false };
}
const views: FakeWebContents[] = [];
class FakeView {
  webContents = new FakeWebContents();
  constructor() {
    views.push(this.webContents);
  }
  setBorderRadius(): void {}
  setVisible(): void {}
  setBackgroundColor(): void {}
  setBounds(): void {}
}
const fakeSession = (): Record<string, unknown> => ({
  getUserAgent: () => 'Chrome',
  setUserAgent: () => undefined,
  setPermissionRequestHandler: () => undefined,
  setPermissionCheckHandler: () => undefined,
  setDisplayMediaRequestHandler: () => undefined,
  setDevicePermissionHandler: () => undefined,
  on: () => undefined,
});
const win = {
  isDestroyed: () => false,
  isVisible: () => true,
  isMinimized: () => false,
  on: () => undefined,
  contentView: { addChildView: () => undefined, removeChildView: () => undefined },
  webContents: {
    on: () => undefined,
    focus: () => undefined,
    send: (channel: string, payload: unknown) => mocks.sent.push({ channel, payload }),
  },
};

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/calab-webapps-unit', getAppMetrics: () => [], on: () => undefined },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  clipboard: {},
  dialog: {},
  Menu: {},
  shell: { openExternal: vi.fn() },
  session: { fromPartition: () => fakeSession() },
  WebContentsView: FakeView,
  net: {
    request: (opts: { url: string; useSessionCookies?: boolean }) => {
      const r = new Emitter();
      return Object.assign(r, {
        setHeader: () => undefined,
        abort: () => undefined,
        end: () => {
          mocks.requests.push({ url: opts.url, cookies: !!opts.useSessionCookies });
          const location = mocks.authorize(opts.url, !!opts.useSessionCookies);
          queueMicrotask(() => (location ? r.emit('redirect', 303, 'GET', location) : r.emit('response', {})));
        },
      });
    },
  },
}));
vi.mock('electron-log/main', () => ({
  default: {
    info: (msg: string, data: Record<string, unknown>) => mocks.info.push({ msg, data }),
    warn: (msg: string, data: Record<string, unknown>) => mocks.info.push({ msg, data }),
  },
}));
vi.mock('./auth', () => ({
  currentServerUrl: () => mocks.server,
  getAccess: () => (mocks.access ? mocks.access() : Promise.resolve({ token: 'calab_at_token', serverUrl: mocks.server })),
}));
vi.mock('./ownLink', () => ({
  get APP_ORIGINS() {
    return mocks.appOrigins;
  },
}));
vi.mock('./windows', () => ({ getMainWindow: () => win, isShown: () => true }));
vi.mock('./appSessions', () => ({ isAppSession: () => false, markAppSession: () => undefined }));
vi.mock('./downloads', () => ({ markFromInternet: () => Promise.resolve() }));
vi.mock('./tipOverlay', () => ({ hideTip: () => undefined }));
vi.mock('./strings', () => ({ mainStrings: () => ({}) }));
vi.mock('./contextMenuModel', () => ({ editMenuItems: () => [] }));
vi.mock('./apiTransport', () => ({
  apiSession: () => ({
    fetch: (url: string, init: { headers?: Record<string, string>; body?: string; credentials?: string }) => {
      const doc = /\/oidc\/workspaces\/([^/]+)\/\.well-known\/openid-configuration$/.exec(url);
      if (doc) {
        mocks.discovery.push({ url, credentials: init.credentials ?? '' });
        if (!mocks.issuer) return Promise.resolve(new Response('{}', { status: 404 }));
        return Promise.resolve(new Response(JSON.stringify({ issuer: `${mocks.issuer}/oidc/workspaces/${doc[1]}` }), { status: 200 }));
      }
      if (!init.headers) throw new Error(`unexpected request ${url}`);
      mocks.posts.push({ url, origin: init.headers['Origin'] ?? '' });
      const body = url.endsWith('/bind')
        ? { csrfToken: 'calab_cs_x', clientName: 'Analytics', workspaceName: 'Team', displayName: 'Ann', scopes: ['openid'], refreshRequested: mocks.refreshRequested }
        : { redirectUrl: `${CALLBACK}?code=calab_oc_consented&state=s` };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    },
  }),
}));

const WS = '01a0da5f-326c-7369-a76d-57f9527e8d83';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SITE_A = 'https://analytics.example.com/';
const SITE_B = 'https://crm.example.com/';
const CALLBACK = 'https://analytics.example.com/oauth2/callback';
const HANDLE = `calab_oh_${'h'.repeat(43)}`;
const BOUNDS = { x: 0, y: 0, width: 800, height: 600 };

/** The site's own «Sign in with Calab» request (an OIDC code flow with PKCE). */
const signInUrl = (origin: string, extra: Record<string, string> = {}): string =>
  `${origin}/oidc/workspaces/${WS}/authorize?${new URLSearchParams({
    client_id: 'calab_client_x',
    redirect_uri: CALLBACK,
    response_type: 'code',
    scope: 'openid profile email',
    state: 's',
    nonce: 'n',
    code_challenge: 'c'.repeat(43),
    code_challenge_method: 'S256',
    ...extra,
  }).toString()}`;

/** The server as consent.go answers: a remembered consent gives a code, otherwise consent_required. */
function provider(consented: boolean): (url: string) => string | null {
  return (url) => {
    const u = new URL(url);
    if (u.searchParams.get('prompt') === 'none')
      return consented ? `${CALLBACK}?code=calab_oc_silent&state=s` : `${CALLBACK}?error=consent_required&state=s`;
    return `${u.origin}/oauth/consent?request=${HANDLE}`;
  };
}

let webApps: typeof import('./webApps');
beforeEach(async () => {
  vi.resetModules();
  views.length = 0;
  mocks.requests.length = 0;
  mocks.posts.length = 0;
  mocks.sent.length = 0;
  mocks.info.length = 0;
  mocks.server = 'https://app.calab.io';
  mocks.issuer = 'https://app.calab.io';
  mocks.access = null;
  mocks.discovery.length = 0;
  mocks.appOrigins = [];
  mocks.refreshRequested = false;
  webApps = await import('./webApps');
});

/** The view's main frame is redirected to `url` (the site's 302 to the provider). */
function redirect(view: FakeWebContents, url: string): { prevented: boolean } {
  const ev = { url, isMainFrame: true, prevented: false, preventDefault(): void {
    ev.prevented = true;
  } };
  view.emit('will-redirect', ev);
  return ev;
}
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const left = (): unknown[] => mocks.info.filter((l) => l.msg.includes('left to the site')).map((l) => l.data['reason']);

describe('«Sign in with Calab» of a web app in the desktop (ADR-0159, CBF-209)', () => {
  it('answers a remembered consent silently: the code goes to the view', async () => {
    mocks.authorize = provider(true);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    expect(redirect(view, signInUrl('https://app.calab.io')).prevented).toBe(true);
    await settled();
    expect(mocks.requests).toEqual([{ url: expect.stringContaining('prompt=none') as string, cookies: false }]);
    expect(view.loadURL).toHaveBeenLastCalledWith(`${CALLBACK}?code=calab_oc_silent&state=s`);
  });

  it('answers a site whose issuer is an alias of the session server (a 1.7 session on app.calab.ru)', async () => {
    mocks.server = 'https://app.calab.ru';
    mocks.appOrigins = ['https://app.calab.io', 'https://app.calab.ru'];
    mocks.authorize = provider(true);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    // Before CBF-209 the request was not ours (origin ≠ the session's server): the view went to
    // the provider's own sign-in form, with nothing in the log.
    expect(redirect(view, signInUrl('https://app.calab.io')).prevented).toBe(true);
    await settled();
    // The provider is asked on its own origin: the issuer of the site.
    expect(mocks.requests[0]?.url.startsWith('https://app.calab.io/oidc/')).toBe(true);
    expect(view.loadURL).toHaveBeenLastCalledWith(`${CALLBACK}?code=calab_oc_silent&state=s`);
  });

  it('the consent dialog: bind and decision go to the provider origin with that Origin', async () => {
    mocks.server = 'https://app.calab.ru';
    mocks.appOrigins = ['https://app.calab.io', 'https://app.calab.ru'];
    mocks.authorize = provider(false);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    redirect(view, signInUrl('https://app.calab.io'));
    await vi.waitFor(() => expect(mocks.sent.some((s) => s.channel === 'webapp:sign-in-ask' && s.payload)).toBe(true));
    const ask = mocks.sent.find((s) => s.channel === 'webapp:sign-in-ask' && s.payload)?.payload as { id: string };
    webApps.answerSignInAsk(ask.id, true);
    await vi.waitFor(() => expect(view.loadURL).toHaveBeenLastCalledWith(`${CALLBACK}?code=calab_oc_consented&state=s`));
    expect(mocks.posts.map((p) => [p.url.replace(/calab_oh_h+/, 'H'), p.origin])).toEqual([
      ['https://app.calab.io/api/oauth/requests/H/bind', 'https://app.calab.io'],
      ['https://app.calab.io/api/oauth/requests/H/decision', 'https://app.calab.io'],
    ]);
  });

  it('a self-hosted server does not answer for the cloud aliases', () => {
    mocks.server = 'https://calab.corp.example';
    mocks.appOrigins = ['https://app.calab.io', 'https://app.calab.ru'];
    mocks.authorize = provider(true);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    expect(redirect(views[0] as FakeWebContents, signInUrl('https://app.calab.io')).prevented).toBe(false);
    expect(mocks.requests).toEqual([]);
    expect(left()).toEqual(['other_server']);
  });

  it.each([
    ['a session on a look-alike of the cloud', 'https://app.calab.io.evil.test', 'https://app.calab.io'],
    ['a session on the alias over http', 'http://app.calab.ru', 'https://app.calab.io'],
    ['a session on the alias on another port', 'https://app.calab.ru:8443', 'https://app.calab.io'],
    ['an issuer that looks like an alias', 'https://app.calab.ru', 'https://app.calab.io.evil.test'],
    ['an issuer on the alias over http', 'https://app.calab.io', 'http://app.calab.ru'],
    ['an issuer on the alias on another port', 'https://app.calab.io', 'https://app.calab.ru:8443'],
    ['an issuer with the alias as userinfo', 'https://app.calab.io', 'https://app.calab.ru@evil.test'],
  ])('%s gets no credentials: nothing is requested', async (_name, server, issuer) => {
    mocks.server = server;
    mocks.appOrigins = ['https://app.calab.io', 'https://app.calab.ru'];
    mocks.authorize = provider(true);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    expect(redirect(views[0] as FakeWebContents, signInUrl(issuer)).prevented).toBe(false);
    await settled();
    expect(mocks.requests).toEqual([]);
    expect(mocks.posts).toEqual([]);
    expect(left()).toEqual(['other_server']);
  });

  it('the log of a refusal has origins only: no query, state or userinfo', () => {
    mocks.authorize = provider(true);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    redirect(views[0] as FakeWebContents, signInUrl('https://user:secret@evil.test', { state: 'state-secret' }));
    const line = JSON.stringify(mocks.info);
    expect(line).toContain('"provider":"https://evil.test"');
    expect(line).not.toMatch(/state-secret|secret@|code_challenge|\?/);
  });

  it('logs why a sign-in was left to the site', async () => {
    mocks.authorize = provider(true);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    expect(redirect(view, signInUrl('https://app.calab.io', { prompt: 'login' })).prevented).toBe(false);
    expect(redirect(view, `https://app.calab.io/oidc/workspaces/${'1'.repeat(8)}-2222-4333-8444-555555555555/authorize?x=1`).prevented).toBe(false);
    // Any other navigation is not a sign-in and is not logged.
    redirect(view, 'https://analytics.example.com/login');
    expect(left()).toEqual(['fresh_auth', 'other_workspace']);
    mocks.authorize = () => `${CALLBACK}?error=login_required&state=s`;
    redirect(view, signInUrl('https://app.calab.io'));
    await vi.waitFor(() => expect(left()).toEqual(['fresh_auth', 'other_workspace', 'provider']));
    expect(mocks.info.find((l) => l.data['reason'] === 'provider')?.data['error']).toBe('login_required');
    // The site's own request then loads: the provider shows its form.
    expect(view.loadURL).toHaveBeenLastCalledWith(signInUrl('https://app.calab.io'));
  });

  it('switching apps in the rail: the consent is asked only for the app on screen', async () => {
    mocks.authorize = provider(false);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    webApps.openApp(B, SITE_B, WS, BOUNDS);
    const [viewA] = views as [FakeWebContents, FakeWebContents];
    // A, in the background, starts its sign-in: no dialog about an app nobody is looking at.
    redirect(viewA, signInUrl('https://app.calab.io'));
    await vi.waitFor(() => expect(left()).toEqual(['not_in_foreground']));
    expect(mocks.sent.some((s) => s.channel === 'webapp:sign-in-ask' && s.payload)).toBe(false);
    // Back to A: its next request gets the dialog and the answer.
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    redirect(viewA, signInUrl('https://app.calab.io'));
    await vi.waitFor(() => expect(mocks.sent.some((s) => s.channel === 'webapp:sign-in-ask' && s.payload)).toBe(true));
    const ask = mocks.sent.find((s) => s.channel === 'webapp:sign-in-ask' && s.payload)?.payload as { id: string };
    webApps.answerSignInAsk(ask.id, true);
    await vi.waitFor(() => expect(viewA.loadURL).toHaveBeenLastCalledWith(`${CALLBACK}?code=calab_oc_consented&state=s`));
  });

  it('an alias the build knows is not a token receiver unless the session server names it the issuer (CBF-209)', async () => {
    // meet.gptunnel.ru is in the deployment's list, but the session's server (app.calab.io) names
    // app.calab.io the issuer: a site sending its view to meet.gptunnel.ru gets no token.
    mocks.appOrigins = ['https://app.calab.io', 'https://app.calab.ru', 'https://meet.gptunnel.ru'];
    mocks.authorize = provider(true);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    redirect(view, signInUrl('https://meet.gptunnel.ru'));
    await vi.waitFor(() => expect(left()).toEqual(['other_server']));
    expect(mocks.requests).toEqual([]);
    expect(mocks.posts).toEqual([]);
    // The document is read from the session's server, without credentials.
    expect(mocks.discovery).toEqual([{ url: `https://app.calab.io/oidc/workspaces/${WS}/.well-known/openid-configuration`, credentials: 'omit' }]);
    expect(mocks.info.find((l) => l.data['reason'] === 'other_server')?.data).toMatchObject({ server: 'https://app.calab.io', provider: 'https://meet.gptunnel.ru', issuer: 'https://app.calab.io' });
    expect(view.loadURL).toHaveBeenLastCalledWith(signInUrl('https://meet.gptunnel.ru'));
  });

  it('no discovery document: only the session server itself receives the token', async () => {
    mocks.server = 'https://app.calab.ru';
    mocks.appOrigins = ['https://app.calab.io', 'https://app.calab.ru'];
    mocks.issuer = null;
    mocks.authorize = provider(true);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    redirect(view, signInUrl('https://app.calab.io'));
    await vi.waitFor(() => expect(left()).toEqual(['other_server']));
    expect(mocks.requests).toEqual([]);
    redirect(view, signInUrl('https://app.calab.ru'));
    await vi.waitFor(() => expect(view.loadURL).toHaveBeenLastCalledWith(`${CALLBACK}?code=calab_oc_silent&state=s`));
    expect(mocks.requests[0]?.url.startsWith('https://app.calab.ru/oidc/')).toBe(true);
  });

  it('an account switch during the token read: the server is the one read with the token (CBF-209)', async () => {
    mocks.appOrigins = ['https://app.calab.io', 'https://app.calab.ru'];
    mocks.authorize = provider(true);
    // The navigation is classified with app.calab.io; while the token is read, the user signs in
    // to a self-hosted server: its token must not go to app.calab.io.
    mocks.access = () => {
      mocks.server = 'https://calab.corp.example';
      mocks.issuer = 'https://calab.corp.example';
      return Promise.resolve({ token: 'calab_at_corp', serverUrl: 'https://calab.corp.example' });
    };
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    expect(redirect(view, signInUrl('https://app.calab.io')).prevented).toBe(true);
    await vi.waitFor(() => expect(left()).toEqual(['other_server']));
    expect(mocks.requests).toEqual([]);
    expect(mocks.discovery[0]?.url.startsWith('https://calab.corp.example/')).toBe(true);
    expect(view.loadURL).toHaveBeenLastCalledWith(signInUrl('https://app.calab.io'));
  });

  it('a site that keeps landing on a refusal is logged once a minute per reason (CBF-209)', () => {
    mocks.server = 'https://calab.corp.example';
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    for (let i = 0; i < 50; i++) redirect(view, signInUrl('https://app.calab.io'));
    mocks.server = 'https://app.calab.io';
    for (let i = 0; i < 50; i++) redirect(view, signInUrl('https://app.calab.io', { prompt: 'login' }));
    expect(left()).toEqual(['other_server', 'fresh_auth']);
  });

  it('a refusal remembered for the view is logged once a minute (denied_earlier)', async () => {
    mocks.authorize = provider(false);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    redirect(view, signInUrl('https://app.calab.io'));
    await vi.waitFor(() => expect(mocks.sent.some((s) => s.channel === 'webapp:sign-in-ask' && s.payload)).toBe(true));
    const ask = mocks.sent.find((s) => s.channel === 'webapp:sign-in-ask' && s.payload)?.payload as { id: string };
    webApps.answerSignInAsk(ask.id, false);
    await vi.waitFor(() => expect(view.loadURL).toHaveBeenCalled());
    for (let i = 0; i < 20; i++) redirect(view, signInUrl('https://app.calab.io'));
    expect(left().filter((r) => r === 'denied_earlier')).toEqual(['denied_earlier']);
  });

  it('an unexpected error is logged by its kind, never its message (CBF-209)', async () => {
    mocks.access = () => Promise.reject(new TypeError(`fetch failed: ${CALLBACK}?code=calab_oc_secret&state=s`));
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    redirect(view, signInUrl('https://app.calab.io'));
    await vi.waitFor(() => expect(left()).toEqual(['error']));
    expect(mocks.info.find((l) => l.data['reason'] === 'error')?.data['error']).toBe('TypeError');
    expect(JSON.stringify(mocks.info)).not.toContain('calab_oc_secret');
  });

  it("the site's own prompt=none: the provider's answer, code or error, goes back to the site (OIDC)", async () => {
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    mocks.authorize = provider(false);
    expect(redirect(view, signInUrl('https://app.calab.io', { prompt: 'none' })).prevented).toBe(true);
    await vi.waitFor(() => expect(view.loadURL).toHaveBeenLastCalledWith(`${CALLBACK}?error=consent_required&state=s`));
    // No dialog, no consent request.
    expect(mocks.sent.some((s) => s.channel === 'webapp:sign-in-ask' && s.payload)).toBe(false);
    expect(mocks.requests.map((r) => r.cookies)).toEqual([false]);
    mocks.authorize = provider(true);
    redirect(view, signInUrl('https://app.calab.io', { prompt: 'none' }));
    await vi.waitFor(() => expect(view.loadURL).toHaveBeenLastCalledWith(`${CALLBACK}?code=calab_oc_silent&state=s`));
  });

  it("the site's max_age stays in the request: the provider decides by the session's time", async () => {
    mocks.authorize = (url) => (new URL(url).searchParams.get('max_age') === '300' ? `${CALLBACK}?error=login_required&state=s` : null);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    expect(redirect(view, signInUrl('https://app.calab.io', { max_age: '300' })).prevented).toBe(true);
    // Too old for the site: its own request loads, the provider's form signs in afresh.
    await vi.waitFor(() => expect(view.loadURL).toHaveBeenLastCalledWith(signInUrl('https://app.calab.io', { max_age: '300' })));
    expect(new URL(mocks.requests[0]?.url ?? '').searchParams.get('prompt')).toBe('none');
  });

  it("the site's prompt=consent asks in the Calab dialog even with a remembered consent", async () => {
    mocks.authorize = provider(true);
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    redirect(view, signInUrl('https://app.calab.io', { prompt: 'consent' }));
    await vi.waitFor(() => expect(mocks.sent.some((s) => s.channel === 'webapp:sign-in-ask' && s.payload)).toBe(true));
    // No silent request: straight to the consent request, with the site's prompt kept.
    expect(mocks.requests).toEqual([{ url: signInUrl('https://app.calab.io', { prompt: 'consent' }), cookies: true }]);
    const ask = mocks.sent.find((s) => s.channel === 'webapp:sign-in-ask' && s.payload)?.payload as { id: string };
    webApps.answerSignInAsk(ask.id, true);
    await vi.waitFor(() => expect(view.loadURL).toHaveBeenLastCalledWith(`${CALLBACK}?code=calab_oc_consented&state=s`));
  });

  it("prompt=consent of a client with refresh goes to the provider's page: no decision without refresh", async () => {
    mocks.authorize = provider(true);
    mocks.refreshRequested = true;
    webApps.openApp(A, SITE_A, WS, BOUNDS);
    const view = views[0] as FakeWebContents;
    const url = signInUrl('https://app.calab.io', { prompt: 'consent' });
    redirect(view, url);
    await vi.waitFor(() => expect(left()).toEqual(['refresh_client']));
    expect(mocks.posts.map((p) => p.url.split('/').pop())).toEqual(['bind']);
    expect(mocks.sent.some((s) => s.channel === 'webapp:sign-in-ask' && s.payload)).toBe(false);
    expect(view.loadURL).toHaveBeenLastCalledWith(url);
  });
});

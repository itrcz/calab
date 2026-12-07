import { describe, expect, it } from 'vitest';
import {
  classifySignIn,
  consentRequest,
  dropLru,
  errorCode,
  LogThrottle,
  mayNavigate,
  mayNavigateFrame,
  originOf,
  parseAppId,
  parseBounds,
  partitionOf,
  permissionCheck,
  permissionDecision,
  providerError,
  resolveWithRemembered,
  sameEndpoint,
  sameSite,
  signInAllowed,
  signInAnswer,
  siteSilentAnswer,
  tokenReceivers,
  siteOf,
  touchLru,
  windowOpenDecision,
  workspaceSignIn,
} from './webAppPolicy';

describe('permissionDecision (ADR-0050 §4 policy table)', () => {
  const table: [string, string[], ReturnType<typeof permissionDecision>][] = [
    ['media', ['audio'], { kind: 'ask', ask: ['microphone'] }],
    ['media', ['video'], { kind: 'ask', ask: ['camera'] }],
    ['media', ['audio', 'video'], { kind: 'ask', ask: ['camera', 'microphone'] }],
    ['media', [], { kind: 'deny' }],
    ['notifications', [], { kind: 'ask', ask: ['notifications'] }],
    ['geolocation', [], { kind: 'ask', ask: ['geolocation'] }],
    ['clipboard-read', [], { kind: 'ask', ask: ['clipboard-read'] }],
    ['clipboard-sanitized-write', [], { kind: 'allow' }],
  ];
  for (const [p, types, want] of table) {
    it(`${p} ${types.join('+')}`, () => expect(permissionDecision(p, types)).toEqual(want));
  }
  for (const p of [
    'hid',
    'serial',
    'usb',
    'midi',
    'midiSysex',
    'pointerLock',
    'keyboardLock',
    'fullscreen',
    'display-capture',
    'openExternal',
    'idle-detection',
    'window-management',
    'storage-access',
    'top-level-storage-access',
    'mediaKeySystem',
    'speaker-selection',
    'unknown',
  ]) {
    it(`${p} is refused`, () => expect(permissionDecision(p)).toEqual({ kind: 'deny' }));
  }
});

describe('permission memory', () => {
  it('check grants only allowed or remembered-granted kinds', () => {
    expect(permissionCheck('clipboard-sanitized-write', undefined, {})).toBe(true);
    expect(permissionCheck('hid', undefined, {})).toBe(false);
    expect(permissionCheck('media', 'audio', {})).toBe(false);
    expect(permissionCheck('media', 'audio', { microphone: true })).toBe(true);
    expect(permissionCheck('media', 'video', { microphone: true })).toBe(false);
    expect(permissionCheck('media', undefined, { microphone: true })).toBe(false);
    expect(permissionCheck('media', undefined, { microphone: true, camera: true })).toBe(true);
    expect(permissionCheck('notifications', undefined, { notifications: false })).toBe(false);
  });
  it('request asks only what is not remembered; one remembered refusal refuses', () => {
    expect(resolveWithRemembered(['camera', 'microphone'], {})).toEqual({ ask: ['camera', 'microphone'] });
    expect(resolveWithRemembered(['camera', 'microphone'], { camera: true })).toEqual({ ask: ['microphone'] });
    expect(resolveWithRemembered(['camera', 'microphone'], { camera: true, microphone: true })).toEqual({ grant: true });
    expect(resolveWithRemembered(['camera', 'microphone'], { camera: false })).toEqual({ grant: false });
  });
});

describe('navigation', () => {
  it('top level: https anywhere, http only to private hosts, no other scheme', () => {
    expect(mayNavigate('https://accounts.example.com/sso?x=1')).toBe(true);
    expect(mayNavigate('http://10.0.0.5/app')).toBe(true);
    expect(mayNavigate('http://example.com/')).toBe(false);
    // SSO redirects: long queries and hosts the saved-address rule would refuse are fine over https.
    expect(mayNavigate(`https://idp.example.com/saml?SAMLRequest=${'a'.repeat(4000)}`)).toBe(true);
    expect(mayNavigate('https://my_host.example.com/')).toBe(true);
    expect(mayNavigate('http://user@10.0.0.5/')).toBe(true);
    expect(mayNavigate('http://10.0.0.5@evil.com/')).toBe(false);
    expect(mayNavigate('https:///x')).toBe(false);
    for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'calab://join/x', 'calaba-api://api/api/me', 'zoommtg://x', 'mailto:a@b.c']) {
      expect(mayNavigate(u), u).toBe(false);
    }
  });
  it('sub-frames: web content only', () => {
    for (const u of ['https://www.youtube.com/embed/x', 'about:blank', 'about:srcdoc', 'blob:https://a.test/1', 'data:image/png;base64,AA==']) {
      expect(mayNavigateFrame(u), u).toBe(true);
    }
    for (const u of ['file:///x', 'javascript:1', 'calab://x', 'about:config']) expect(mayNavigateFrame(u), u).toBe(false);
  });
});

describe('originOf (permission memory key)', () => {
  it('is the scheme and host of an http(s) page', () => {
    expect(originOf('https://Meet.Example.com:8443/room?x=1')).toBe('https://meet.example.com:8443');
    expect(originOf('https://user:pw@a.test/x')).toBe('https://a.test');
    expect(originOf('http://10.0.0.5')).toBe('http://10.0.0.5');
    expect(originOf('https://evil.test/')).not.toBe(originOf('https://meet.example.com/'));
    for (const u of ['', 'about:blank', 'file:///x', 'data:text/html,x']) expect(originOf(u), u).toBe('');
  });
});

describe('windowOpenDecision (ADR-0050 §4)', () => {
  const app = 'https://grafana.example.com/d/1';
  const table: [string, string, string, ReturnType<typeof windowOpenDecision>][] = [
    // OAuth / SSO popups (window.open with features) stay in Calab, with the app's session.
    [app, 'https://accounts.google.com/o/oauth2/auth?x', 'new-window', 'child'],
    [app, 'about:blank', 'new-window', 'child'],
    // The same site in a new tab → a child window; another site → the browser.
    [app, 'https://docs.example.com/page', 'foreground-tab', 'child'],
    [app, 'https://other.test/', 'foreground-tab', 'external'],
    [app, 'https://other.test/', 'background-tab', 'external'],
    // http to a public host: never inside Calab.
    [app, 'http://other.test/', 'new-window', 'external'],
    // Other schemes are refused.
    [app, 'file:///etc/passwd', 'new-window', 'deny'],
    [app, 'javascript:alert(1)', 'foreground-tab', 'deny'],
    [app, 'calab://join/x', 'foreground-tab', 'deny'],
    [app, 'about:blank', 'foreground-tab', 'deny'],
  ];
  for (const [opener, url, disp, want] of table) {
    it(`${url} (${disp}) → ${want}`, () => expect(windowOpenDecision(opener, url, disp)).toBe(want));
  }
});

describe('sites', () => {
  it('registrable domain, approximated', () => {
    expect(siteOf('https://a.b.example.com/x')).toBe('example.com');
    expect(siteOf('https://shop.example.co.uk/')).toBe('example.co.uk');
    expect(siteOf('https://mail.yandex.ru/')).toBe('yandex.ru');
    expect(siteOf('http://10.0.0.5:8080/')).toBe('10.0.0.5');
    expect(siteOf('https://user@Example.COM./')).toBe('example.com');
    expect(siteOf('about:blank')).toBe('');
    expect(sameSite('https://a.example.com', 'https://b.example.com/x')).toBe(true);
    expect(sameSite('https://example.com', 'https://example.org')).toBe(false);
    expect(sameSite('about:blank', 'about:blank')).toBe(false);
  });
});

describe('LRU of live views (ADR-0050 §5: at most 2)', () => {
  it('keeps the two most recent and evicts the rest', () => {
    let s = touchLru([], 'a');
    expect(s).toEqual({ order: ['a'], evicted: [] });
    s = touchLru(s.order, 'b');
    expect(s).toEqual({ order: ['b', 'a'], evicted: [] });
    s = touchLru(s.order, 'a');
    expect(s).toEqual({ order: ['a', 'b'], evicted: [] });
    s = touchLru(s.order, 'c');
    expect(s).toEqual({ order: ['c', 'a'], evicted: ['b'] });
    expect(dropLru(s.order, 'c')).toEqual(['a']);
    expect(touchLru(['x', 'y', 'z'], 'w', 1)).toEqual({ order: ['w'], evicted: ['x', 'y', 'z'] });
  });
});

describe('IPC arguments', () => {
  it('bounds are validated and scaled by the page zoom', () => {
    expect(parseBounds({ x: 72, y: 70.4, width: 800.6, height: 500 })).toEqual({ x: 72, y: 70, width: 801, height: 500 });
    expect(parseBounds({ x: 10, y: 10, width: 100, height: 100 }, 1.25)).toEqual({ x: 13, y: 13, width: 125, height: 125 });
    expect(() => parseBounds({ x: -1, y: 0, width: 1, height: 1 })).toThrow();
    expect(() => parseBounds({ x: 0, y: 0, width: Number.NaN, height: 1 })).toThrow();
    expect(() => parseBounds(null)).toThrow();
  });
  it('app ids are UUIDs (they name the partition)', () => {
    expect(parseAppId('0190A5B4-7C1D-7E2F-8A9B-0C1D2E3F4A5B')).toBe('0190a5b4-7c1d-7e2f-8a9b-0c1d2e3f4a5b');
    expect(partitionOf('x')).toBe('persist:app-x');
    for (const bad of ['', '../x', 'a'.repeat(36), 1, null]) expect(() => parseAppId(bad)).toThrow();
  });
});

describe('workspaceSignIn (ADR-0159)', () => {
  const server = 'https://app.calab.io';
  const ws = '01a0da5f-326c-7369-a76d-57f9527e8d83';
  const other = '11111111-2222-4333-8444-555555555555';
  const home = 'https://support.example.com/';
  const params = (over: Record<string, string | null> = {}): string => {
    const q = new URLSearchParams({
      client_id: 'calab_client_x',
      redirect_uri: 'https://support.example.com/oauth2/callback',
      response_type: 'code',
      scope: 'openid profile email',
      state: 's',
      nonce: 'n',
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
    });
    for (const [k, v] of Object.entries(over)) if (v === null) q.delete(k);
    else q.set(k, v);
    return q.toString();
  };
  const authorize = (over: Record<string, string | null> = {}, wsId = ws, origin = server): string => `${origin}/oidc/workspaces/${wsId}/authorize?${params(over)}`;

  it('answers the app workspace sign-in of our server, silently first', () => {
    const r = workspaceSignIn(authorize(), [server], ws, home);
    if (!r) throw new Error('no sign-in');
    expect(new URL(r.silent).searchParams.get('prompt')).toBe('none');
    expect(new URL(r.interactive).searchParams.has('prompt')).toBe(false);
    expect(r.redirectUri).toBe('https://support.example.com/oauth2/callback');
    expect(r.provider).toBe(server);
  });
  it('answers an issuer on an alias of the session server, on that alias (CBF-209)', () => {
    // A 1.7 session lives on app.calab.ru; the site's issuer is the provider's public origin.
    const r = workspaceSignIn(authorize(), ['https://app.calab.ru', server], ws, home);
    expect(r?.provider).toBe(server);
    expect(r?.silent.startsWith(`${server}/oidc/`)).toBe(true);
    expect(workspaceSignIn(authorize(), ['https://app.calab.ru'], ws, home)).toBeNull();
  });
  it.each([
    ['a host that only starts with ours', 'https://app.calab.io.evil.test'],
    ['a host that only ends with ours', 'https://evilapp.calab.io'],
    ['a subdomain of ours', 'https://x.app.calab.io'],
    ['our host over http', 'http://app.calab.io'],
    ['our alias over http', 'http://app.calab.ru'],
    ['our alias on another port', 'https://app.calab.ru:8443'],
    ['our host on another port', 'https://app.calab.io:444'],
    ['our host as userinfo of another', 'https://app.calab.io@evil.test'],
    ['our host with a trailing dot', 'https://app.calab.io.'],
    ['a homograph of ours (IDN)', 'https://app.c\u0430lab.io'],
  ])('%s is not our server, with the aliases known (CBF-209)', (_name, origin) => {
    const servers = ['https://app.calab.ru', 'https://app.calab.io', 'https://meet.gptunnel.ru'];
    expect(classifySignIn(authorize({}, ws, origin), servers, ws, home)).toEqual({ skip: 'other_server' });
  });
  it('an http or malformed entry of the server list is never ours', () => {
    for (const s of ['http://app.calab.io', 'app.calab.io', 'https://', '', 'https://app.calab.io.evil.test'])
      expect(classifySignIn(authorize(), [s], ws, home)).toEqual({ skip: 'other_server' });
    // The default port and a path in the list are the same origin.
    expect(workspaceSignIn(authorize(), ['https://app.calab.io:443/x'], ws, home)?.provider).toBe(server);
  });
  it.each([
    ['another workspace', authorize({}, other), 'other_workspace'],
    ['another server', authorize({}, ws, 'https://evil.example.com'), 'other_server'],
    ['http server', authorize({}, ws, 'http://app.calab.io'), 'other_server'],
    ['userinfo in the url', `https://u:p@app.calab.io/oidc/workspaces/${ws}/authorize?${params()}`, 'other_server'],
    ['a fragment', `${authorize()}#x`, 'other_server'],
    ['redirect to another site', authorize({ redirect_uri: 'https://evil.example.com/cb' }), 'redirect_elsewhere'],
    ['redirect to a sibling host', authorize({ redirect_uri: 'https://other.example.com/oauth2/callback' }), 'redirect_elsewhere'],
    ['redirect over http', authorize({ redirect_uri: 'http://support.example.com/cb' }), 'redirect_elsewhere'],
    ['redirect with userinfo', authorize({ redirect_uri: 'https://x@support.example.com/cb' }), 'redirect_elsewhere'],
    ['the site asks for a new sign-in', authorize({ prompt: 'login' }), 'fresh_auth'],
    ['a new sign-in and a consent', authorize({ prompt: 'consent login' }), 'fresh_auth'],
    ['max_age=0', authorize({ max_age: '0' }), 'fresh_auth'],
    ['silence with max_age=0', authorize({ prompt: 'none', max_age: '0' }), 'fresh_auth'],
    ['silence with another prompt', authorize({ prompt: 'none consent' }), 'site_options'],
    ['an unknown prompt', authorize({ prompt: 'select_account' }), 'site_options'],
    ['a repeated prompt', authorize({ prompt: 'consent consent' }), 'site_options'],
    ['a malformed max_age', authorize({ max_age: '-1' }), 'site_options'],
    ['a max_age that is not a number', authorize({ max_age: '1e3' }), 'site_options'],
    ['a login hint', authorize({ login_hint: 'a@b.c' }), 'site_options'],
    ['a request object', authorize({ request: 'x' }), 'site_options'],
    ['no PKCE', authorize({ code_challenge: null }), 'not_code_flow'],
    ['plain PKCE', authorize({ code_challenge_method: 'plain' }), 'not_code_flow'],
    ['no nonce', authorize({ nonce: null }), 'not_code_flow'],
    ['implicit flow', authorize({ response_type: 'token' }), 'not_code_flow'],
    ['a duplicated parameter', `${authorize()}&redirect_uri=https%3A%2F%2Fevil.example.com%2Fcb`, 'not_code_flow'],
  ])('leaves %s to the site, saying why', (_name, url, reason) => {
    expect(workspaceSignIn(url, [server], ws, home)).toBeNull();
    expect(classifySignIn(url, [server], ws, home)).toEqual({ skip: reason });
  });
  it.each([
    ['another path', `${server}/oidc/workspaces/${ws}/token?${params()}`],
    ['a path suffix', `${server}/oidc/workspaces/${ws}/authorize/x?${params()}`],
    ['the site itself', 'https://support.example.com/login'],
  ])('does not take %s for a sign-in (nothing to log)', (_name, url) => {
    expect(classifySignIn(url, [server], ws, home)).toBeNull();
  });
  it.each([
    ['no prompt', {}, 'auto'],
    ['an empty prompt', { prompt: '' }, 'auto'],
    ['max_age', { max_age: '3600' }, 'auto'],
    ["the site's own silence", { prompt: 'none' }, 'silent'],
    ['silence with max_age', { prompt: 'none', max_age: '60' }, 'silent'],
    ['a consent asked again', { prompt: 'consent' }, 'consent'],
  ])('answers %s (OIDC prompt / max_age, CBF-209)', (_name, over, mode) => {
    const r = workspaceSignIn(authorize(over), [server], ws, home);
    expect(r?.mode).toBe(mode);
    // The silent request is prompt=none with the rest as the site sent it (max_age included);
    // the interactive one is the site's request as it is.
    const silent = new URL(r?.silent ?? '');
    expect(silent.searchParams.getAll('prompt')).toEqual(['none']);
    expect(silent.searchParams.get('max_age')).toBe(new URL(authorize(over)).searchParams.get('max_age'));
    expect(r?.interactive).toBe(authorize(over));
  });
  it('needs a known workspace and a valid app address', () => {
    expect(workspaceSignIn(authorize(), [server], '', home)).toBeNull();
    expect(workspaceSignIn(authorize(), [server], ws, 'not a url')).toBeNull();
    expect(workspaceSignIn(authorize(), [], ws, home)).toBeNull();
  });
  it('allows a private http app to get its answer over http', () => {
    const r = workspaceSignIn(authorize({ redirect_uri: 'http://intranet.local/cb' }), [server], ws, 'http://intranet.local/');
    expect(r?.redirectUri).toBe('http://intranet.local/cb');
  });
});

describe('signInAnswer / consentRequest / sameEndpoint (ADR-0159)', () => {
  const server = 'https://app.calab.io';
  const cb = 'https://support.example.com/oauth2/callback';
  it('a code for the redirect_uri goes to the view', () => {
    expect(signInAnswer(`${cb}?code=abc&state=s&iss=x`, server, cb)).toEqual({ kind: 'code', url: `${cb}?code=abc&state=s&iss=x` });
  });
  it('consent_required asks once; other errors fall back', () => {
    expect(signInAnswer(`${cb}?error=consent_required&state=s`, server, cb)).toEqual({ kind: 'consent' });
    for (const err of ['login_required', 'interaction_required', 'access_denied', 'invalid_scope'])
      expect(signInAnswer(`${cb}?error=${err}`, server, cb)).toEqual({ kind: 'fallback' });
    expect(signInAnswer(null, server, cb)).toEqual({ kind: 'fallback' });
    expect(signInAnswer(`${cb}?code=a&error=x`, server, cb)).toEqual({ kind: 'fallback' });
  });
  it('providerError: only the error code goes to the log', () => {
    expect(providerError(`${cb}?error=login_required&state=secret`, server)).toBe('login_required');
    expect(providerError(`${cb}?code=calab_oc_x&state=s`, server)).toBe('unexpected');
    expect(providerError(`${cb}?error=${'x'.repeat(80)}`, server)).toBe('unexpected');
    expect(providerError(null, server)).toBe('no_answer');
  });
  it('a code addressed elsewhere is never loaded', () => {
    expect(signInAnswer('https://evil.example.com/oauth2/callback?code=a', server, cb)).toEqual({ kind: 'fallback' });
    expect(signInAnswer('https://support.example.com/other?code=a', server, cb)).toEqual({ kind: 'fallback' });
  });
  it('consent handle only from our server consent page', () => {
    const h = `calab_oh_${'a'.repeat(43)}`;
    expect(consentRequest(`/oauth/consent?request=${h}`, server)).toBe(h);
    expect(consentRequest(`https://evil.example.com/oauth/consent?request=${h}`, server)).toBeNull();
    expect(consentRequest(`/oauth/consent?request=${h}&request=${h}`, server)).toBeNull();
    expect(consentRequest('/oauth/consent?request=short', server)).toBeNull();
    expect(consentRequest(`/sign-in?request=${h}`, server)).toBeNull();
  });
  it('sameEndpoint compares origin and path', () => {
    expect(sameEndpoint(`${cb}?code=1`, cb)).toBe(true);
    expect(sameEndpoint('https://support.example.com:8443/oauth2/callback', cb)).toBe(false);
    expect(sameEndpoint(`${cb}#x`, cb)).toBe(false);
  });
  it("the site's own prompt=none gets the provider's answer at its redirect_uri, code or error", () => {
    expect(siteSilentAnswer(`${cb}?error=consent_required&state=s`, server, cb)).toBe(`${cb}?error=consent_required&state=s`);
    expect(siteSilentAnswer(`${cb}?code=a&state=s`, server, cb)).toBe(`${cb}?code=a&state=s`);
    expect(siteSilentAnswer('https://evil.example.com/oauth2/callback?error=x', server, cb)).toBeNull();
    expect(siteSilentAnswer('/oauth/consent?request=x', server, cb)).toBeNull();
    expect(siteSilentAnswer(null, server, cb)).toBeNull();
  });
  it('limits sign-ins per app per minute', () => {
    const now = 1_000_000;
    expect(signInAllowed([now - 1000, now - 2000], now)).toBe(true);
    expect(signInAllowed([now - 1000, now - 2000, now - 3000], now)).toBe(false);
    expect(signInAllowed([now - 61_000, now - 62_000, now - 63_000], now)).toBe(true);
  });
});

describe('tokenReceivers (CBF-209)', () => {
  const ws = '01a0da5f-326c-7369-a76d-57f9527e8d83';
  const iss = (origin: string, path = `/oidc/workspaces/${ws}`): string => `${origin}${path}`;
  it('the session server and the issuer it names', () => {
    expect(tokenReceivers('https://app.calab.ru', iss('https://app.calab.io'), ws)).toEqual(['https://app.calab.ru', 'https://app.calab.io']);
    expect(tokenReceivers('https://app.calab.io', iss('https://app.calab.io'), ws)).toEqual(['https://app.calab.io']);
  });
  it.each([
    ['no document', null],
    ['not a string', 42],
    ['http', iss('http://app.calab.io')],
    ['userinfo', iss('https://u@app.calab.io')],
    ['another workspace', iss('https://app.calab.io', '/oidc/workspaces/11111111-2222-4333-8444-555555555555')],
    ['another path', iss('https://app.calab.io', '/')],
    ['a query', `${iss('https://app.calab.io')}?x=1`],
    ['a fragment', `${iss('https://app.calab.io')}#x`],
    ['not a URL', 'app.calab.io'],
  ])('an issuer with %s adds nothing', (_name, issuer) => {
    expect(tokenReceivers('https://app.calab.io', issuer, ws)).toEqual(['https://app.calab.io']);
  });
  it('a session server over http or with userinfo is no receiver', () => {
    expect(tokenReceivers('http://app.calab.io', null, ws)).toEqual([]);
    expect(tokenReceivers('https://u:p@app.calab.io', null, ws)).toEqual([]);
    expect(tokenReceivers('', iss('https://app.calab.io'), ws)).toEqual(['https://app.calab.io']);
  });
});

describe('LogThrottle / errorCode (CBF-209)', () => {
  it('one line per key a window, with the count dropped', () => {
    const t = new LogThrottle(60_000);
    expect(t.take('a:other_server', 0)).toEqual({ dropped: 0 });
    expect(t.take('a:other_server', 1_000)).toBeNull();
    expect(t.take('a:other_server', 59_999)).toBeNull();
    expect(t.take('a:denied_earlier', 1_000)).toEqual({ dropped: 0 });
    expect(t.take('a:other_server', 60_000)).toEqual({ dropped: 2 });
    expect(t.take('a:other_server', 60_001)).toBeNull();
  });
  it('stays bounded: the oldest key goes', () => {
    const t = new LogThrottle(60_000, 2);
    t.take('a', 0);
    t.take('b', 0);
    t.take('c', 0);
    expect(t.take('a', 1)).toEqual({ dropped: 0 });
    expect(t.take('c', 1)).toBeNull();
  });
  it('errorCode: the kind, never the message', () => {
    expect(errorCode(new TypeError('https://x/cb?code=secret'))).toBe('TypeError');
    expect(errorCode(Object.assign(new Error('connect ECONNRESET 1.2.3.4'), { code: 'ECONNRESET' }))).toBe('Error:ECONNRESET');
    expect(errorCode(Object.assign(new Error('x'), { code: 'token secret' }))).toBe('Error');
    const odd = new Error('x');
    odd.name = 'Bearer calab_at_secret';
    expect(errorCode(odd)).toBe('Error');
    expect(errorCode('https://x/cb?code=secret')).toBe('string');
    expect(errorCode(undefined)).toBe('undefined');
  });
});

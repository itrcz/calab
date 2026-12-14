import { CallState, PushProvider, PushCapabilitiesResponseSchema, RegisterPushDeviceRequestSchema, RegisterPushDeviceResponseSchema, ResolvePushRequestSchema, ResolvePushResponseSchema, UnregisterPushDeviceRequestSchema, type Call } from '@calaba/protocol';
import { body, call, callEmpty } from '../lib/api/client';
import { platform } from '../platform';
import { useSession } from '../stores/session';
import { usePrefs } from '../stores/prefs';
import { openPushTarget, type PushThread } from '../lib/pushThread';
import { localAuthority } from '../features/identity/model';
import { readNotifyState, requestNotify } from '../lib/notifyPermission';

/**
 * Web Push (ADR-0173): «Уведомления при закрытой вкладке». The browser subscription is a third
 * transport of the shared push registry (POST/DELETE /api/me/push-devices, provider WEB), bound to
 * this session: logout revokes it on the server, and the browser subscription is dropped here.
 * Web only — Electron has its own notifications, the phone shell its APNs/FCM (platform.notifications).
 */

/** The message sw.js posts to a tab when a push notification is clicked (vite.web.config.ts). */
export const WORKER_PUSH_OPEN = 'calab:push-open';
/** The query a new window gets when no tab was open: `/?push=<binding>.<eventId>`. */
const PUSH_PARAM = 'push';
const INSTALLATION_KEY = 'calab-web-push-installation';

export interface WebPushIdentity { session: string; enabled: boolean; mentions: boolean; all: boolean }
export interface WebPushCapability { appId: string; publicKey: string }
export interface WebPushEndpoint { id: string; version: bigint }
export interface WebPushReference { binding: string; eventId: string }
export interface SubscriptionKeys { endpoint: string; p256dh: string; auth: string }

/** Server half (injectable for tests). */
export interface WebPushApi {
  capability: (signal: AbortSignal) => Promise<WebPushCapability | null>;
  register: (keys: SubscriptionKeys, capability: WebPushCapability, identity: WebPushIdentity, installation: string, signal: AbortSignal) => Promise<WebPushEndpoint>;
  unregister: (endpoint: WebPushEndpoint) => Promise<void>;
  resolve: (reference: WebPushReference, signal: AbortSignal) => Promise<{ roomId: string; workspaceId: string; call?: Call; threadRootId?: string; threadMessageId?: string }>;
  /** `thread`: a reply in a thread (push-resolve with `threads`, ADR-0192 §5) — its panel on that reply. */
  open: (roomId: string, workspaceId: string, thread?: PushThread) => void;
  ring: (value: Call) => void;
}

/** Browser half: the PushManager of the active service worker (injectable for tests). */
export interface PushBrowser {
  permission: () => string;
  current: () => Promise<{ keys: SubscriptionKeys | null; serverKey: string | null; unsubscribe: () => Promise<boolean> } | null>;
  subscribe: (publicKey: string) => Promise<SubscriptionKeys | null>;
  installation: () => string;
}

export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const raw = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function bytesToBase64Url(bytes: ArrayBuffer | Uint8Array | null | undefined): string {
  if (!bytes) return '';
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let raw = '';
  for (const b of view) raw += String.fromCharCode(b);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** `/?push=<binding>.<eventId>` → the reference; anything else → null. */
export function parsePushParam(search: string): WebPushReference | null {
  const raw = new URLSearchParams(search).get(PUSH_PARAM);
  const m = raw ? /^([0-9a-f-]{36})\.([0-9a-f-]{36})$/i.exec(raw) : null;
  return m?.[1] && m[2] ? { binding: m[1], eventId: m[2] } : null;
}

/**
 * Keeps the server registration in line with the toggle, permission, session and the
 * «упоминания / все» preferences. Operations are serialized; failures never surface (an old
 * server, no push service, a network error) except through `enable()`.
 */
export class WebPushController {
  private identity: WebPushIdentity | null = null;
  private endpoint: WebPushEndpoint | null = null;
  private fingerprint = '';
  private revision = 0;
  private abort = new AbortController();
  private operation: Promise<unknown> = Promise.resolve();
  private seen = new Set<string>();
  private pending: WebPushReference | null = null;

  constructor(private readonly api: WebPushApi, private readonly browser: PushBrowser) {}

  update(identity: WebPushIdentity | null): Promise<void> {
    if (JSON.stringify(identity) === JSON.stringify(this.identity)) return this.settled();
    const loggedOut = this.identity !== null && this.identity.session !== identity?.session;
    this.revision++;
    if (loggedOut) {
      this.abort.abort();
      this.abort = new AbortController();
      // Logout revokes the session and with it the server endpoint; never delete with another user's auth.
      this.endpoint = null;
      this.fingerprint = '';
      this.seen.clear();
      void this.queue(() => this.dropBrowser());
    }
    this.identity = identity;
    void this.queue(() => this.sync());
    void this.open();
    return this.settled();
  }

  /** The toggle «on»: permission (from the click), subscribe, register. */
  async enable(): Promise<'ok' | 'denied' | 'unavailable' | 'failed'> {
    let permission = this.browser.permission();
    if (permission === 'default') permission = await requestNotify();
    if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'unavailable';
    let result: 'ok' | 'unavailable' | 'failed' = 'failed';
    await this.queue(async () => {
      result = await this.sync(true);
    });
    return result;
  }

  /** A clicked push notification: resolved once signed in (`?push=` or the worker's message). */
  tap(reference: WebPushReference): Promise<void> {
    this.pending = reference;
    return this.open();
  }

  settled(): Promise<void> {
    return this.operation.then(() => undefined, () => undefined);
  }

  dispose(): void {
    this.abort.abort();
    this.revision++;
    this.identity = null;
  }

  private queue(step: () => Promise<unknown>): Promise<void> {
    const next = this.operation.then(step, step);
    this.operation = next.catch(() => undefined);
    return this.settled();
  }

  private async dropBrowser(): Promise<void> {
    const current = await this.browser.current().catch(() => null);
    await current?.unsubscribe().catch(() => false);
  }

  private async sync(explicit = false): Promise<'ok' | 'unavailable' | 'failed'> {
    const revision = this.revision;
    const identity = this.identity;
    const signal = this.abort.signal;
    try {
      if (!identity || !identity.enabled || this.browser.permission() !== 'granted') {
        if (this.endpoint) {
          const old = this.endpoint;
          this.endpoint = null;
          this.fingerprint = '';
          await this.api.unregister(old).catch(() => undefined);
        }
        // Toggle off (or permission revoked): the browser forgets the subscription; the push service
        // then answers 410 and the server drops whatever endpoint is left.
        if (identity && !identity.enabled) await this.dropBrowser();
        return 'unavailable';
      }
      const capability = await this.api.capability(signal);
      if (!capability || revision !== this.revision) return 'unavailable';
      let current = await this.browser.current();
      // A rotated VAPID key: the old subscription cannot be used with the new one.
      if (current && current.serverKey !== capability.publicKey) {
        await current.unsubscribe().catch(() => false);
        current = null;
      }
      const keys = current?.keys ?? (await this.browser.subscribe(capability.publicKey));
      if (!keys || revision !== this.revision) return keys ? 'unavailable' : 'failed';
      const fingerprint = JSON.stringify([keys.endpoint, keys.p256dh, keys.auth, capability.appId, identity.mentions, identity.all]);
      if (!explicit && fingerprint === this.fingerprint) return 'ok';
      const endpoint = await this.api.register(keys, capability, identity, this.browser.installation(), signal);
      if (this.identity?.session !== identity.session) return 'unavailable';
      this.endpoint = endpoint;
      this.fingerprint = fingerprint;
      return 'ok';
    } catch {
      return 'failed';
    }
  }

  private async open(): Promise<void> {
    const reference = this.pending;
    const identity = this.identity;
    if (!reference || !identity || this.seen.has(reference.eventId)) return;
    this.pending = null;
    this.seen.add(reference.eventId);
    const revision = this.revision;
    try {
      const route = await this.api.resolve(reference, this.abort.signal);
      if (revision !== this.revision) return;
      if (route.call) this.api.ring(route.call);
      else if (route.threadRootId) this.api.open(route.roomId, route.workspaceId, { rootId: route.threadRootId, replyId: route.threadMessageId ?? '' });
      else this.api.open(route.roomId, route.workspaceId);
    } catch {
      // Expired, revoked or someone else's notification: nothing to open.
    }
  }
}

const api: WebPushApi = {
  capability: async (signal) => {
    const p = (await call('GET', '/api/me/push-capabilities', PushCapabilitiesResponseSchema, undefined, signal)).providers.find((x) => x.provider === PushProvider.WEB);
    return p && p.publicKey ? { appId: p.appId, publicKey: p.publicKey } : null;
  },
  register: (keys, capability, identity, installation, signal) =>
    call('POST', '/api/me/push-devices', RegisterPushDeviceResponseSchema,
      body(RegisterPushDeviceRequestSchema, { provider: PushProvider.WEB, appId: capability.appId, environment: 'production', installationId: installation,
        token: keys.endpoint, webP256dh: keys.p256dh, webAuth: keys.auth, notificationsEnabled: identity.mentions || identity.all, callsEnabled: true,
        mentionsEnabled: identity.mentions, allEnabled: identity.all }), signal),
  unregister: (endpoint) => callEmpty('DELETE', `/api/me/push-devices/${endpoint.id}`, body(UnregisterPushDeviceRequestSchema, { version: endpoint.version })),
  resolve: (reference, signal) => call('POST', '/api/me/push-resolve', ResolvePushResponseSchema, body(ResolvePushRequestSchema, { ...reference, threads: true }), signal),
  open: (roomId, workspaceId, thread) => openPushTarget(roomId, workspaceId, thread),
  ring: (value) => {
    if (value.state !== CallState.RINGING) return;
    void import('./call').then(({ onCallRing }) => onCallRing(value, undefined)).catch(() => undefined);
  },
};

async function registration(): Promise<ServiceWorkerRegistration | undefined> {
  const sw = navigator.serviceWorker as ServiceWorkerContainer | undefined;
  if (!sw) return undefined;
  const reg = await sw.getRegistration();
  if (reg?.active) return reg;
  return Promise.race([sw.ready, new Promise<undefined>((resolve) => setTimeout(resolve, 3000))]);
}

function keysOf(sub: PushSubscription): SubscriptionKeys | null {
  const p256dh = bytesToBase64Url(sub.getKey('p256dh'));
  const auth = bytesToBase64Url(sub.getKey('auth'));
  return p256dh && auth ? { endpoint: sub.endpoint, p256dh, auth } : null;
}

let fallbackInstallation = '';
const browser: PushBrowser = {
  permission: () => readNotifyState(),
  current: async () => {
    const sub = await (await registration())?.pushManager.getSubscription();
    if (!sub) return null;
    return { keys: keysOf(sub), serverKey: bytesToBase64Url(sub.options.applicationServerKey) || null, unsubscribe: () => sub.unsubscribe() };
  },
  subscribe: async (publicKey) => {
    const reg = await registration();
    if (!reg) return null;
    return keysOf(await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) }));
  },
  installation: () => {
    try {
      let id = localStorage.getItem(INSTALLATION_KEY);
      if (!id) {
        id = crypto.randomUUID();
        localStorage.setItem(INSTALLATION_KEY, id);
      }
      return id;
    } catch {
      return (fallbackInstallation ||= crypto.randomUUID());
    }
  },
};

/** Web Push can work here: the web build (not the phone shell), a secure context, PushManager. */
export function webPushSupported(): boolean {
  return platform.kind === 'web' && !platform.notifications && typeof window !== 'undefined' && 'PushManager' in window &&
    typeof navigator !== 'undefined' && 'serviceWorker' in navigator && import.meta.env.PROD;
}

let controller: WebPushController | null = null;

/** The toggle «on» (from the click handler, so the permission prompt is a user gesture). */
export function enableWebPush(): Promise<'ok' | 'denied' | 'unavailable' | 'failed'> {
  return controller ? controller.enable() : Promise.resolve('unavailable');
}

/** Whether this server announces Web Push (the settings toggle is hidden otherwise). */
export async function webPushAvailable(signal: AbortSignal): Promise<boolean> {
  if (!webPushSupported()) return false;
  return !!(await api.capability(signal).catch(() => null));
}

export function installWebPush(): () => void {
  if (!webPushSupported()) return () => undefined;
  const c = new WebPushController(api, browser);
  controller = c;
  let revokedSession: string | null = null;
  const update = (): void => {
    const s = useSession.getState();
    if (s.status === 'offline') return; // keep the registration during a transient disconnect
    const p = usePrefs.getState();
    const eligible = s.status === 'authed' && !!s.sessionId && s.sessionId !== revokedSession && localAuthority(s.authority) &&
      !!s.me?.user && !s.me.user.isGuest && !s.me.user.isBot;
    void c.update(eligible && s.sessionId ? { session: s.sessionId, enabled: p.webPush, mentions: p.notifyMentions, all: p.notifyAll } : null);
  };
  const fromUrl = parsePushParam(location.search);
  if (fromUrl) {
    const url = new URL(location.href);
    url.searchParams.delete(PUSH_PARAM);
    history.replaceState(history.state, '', url.pathname + url.search + url.hash);
    void c.tap(fromUrl);
  }
  const onMessage = (e: MessageEvent): void => {
    const m = e.data as { type?: unknown; binding?: unknown; eventId?: unknown } | null;
    if (m?.type === WORKER_PUSH_OPEN && typeof m.binding === 'string' && typeof m.eventId === 'string') void c.tap({ binding: m.binding, eventId: m.eventId });
  };
  navigator.serviceWorker.addEventListener('message', onMessage);
  navigator.serviceWorker.startMessages();
  const subscriptions = [useSession.subscribe(update), usePrefs.subscribe(update),
    platform.auth.onLoggedOut(() => {
      revokedSession = useSession.getState().sessionId;
      void c.update(null);
      // Opt-in is per account: the next person signing in on this browser starts with it off.
      usePrefs.getState().setPrefs({ webPush: false });
    })];
  update();
  return () => {
    for (const unsub of subscriptions) unsub();
    navigator.serviceWorker.removeEventListener('message', onMessage);
    c.dispose();
    if (controller === c) controller = null;
  };
}

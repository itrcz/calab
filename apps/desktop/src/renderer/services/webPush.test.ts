import { describe, expect, it, vi } from 'vitest';
import { CallState, type Call } from '@calaba/protocol';
import { WebPushController, base64UrlToBytes, bytesToBase64Url, parsePushParam, type PushBrowser, type SubscriptionKeys, type WebPushApi, type WebPushIdentity } from './webPush';

vi.mock('../platform', () => ({ platform: { kind: 'web', auth: { onLoggedOut: () => () => undefined } } }));

const KEY = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
const SUB: SubscriptionKeys = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: 'p', auth: 'a' };
const ON: WebPushIdentity = { session: 's1', enabled: true, mentions: true, all: false };

function harness(opts: { permission?: string; serverKey?: string | null; existing?: boolean; capability?: boolean } = {}) {
  let subscribed = opts.existing ?? false;
  let serverKey = opts.serverKey ?? KEY;
  const unsubscribe = vi.fn(() => { subscribed = false; return Promise.resolve(true); });
  const browser: PushBrowser = {
    permission: () => opts.permission ?? 'granted',
    current: vi.fn(() => Promise.resolve(subscribed ? { keys: SUB, serverKey, unsubscribe } : null)),
    subscribe: vi.fn((key: string) => { subscribed = true; serverKey = key; return Promise.resolve<SubscriptionKeys | null>(SUB); }),
    installation: () => 'inst',
  };
  const api: WebPushApi = {
    capability: vi.fn(() => Promise.resolve(opts.capability === false ? null : { appId: 'web-0123456789abcdef', publicKey: KEY })),
    register: vi.fn(() => Promise.resolve({ id: 'endpoint', version: 1n })),
    unregister: vi.fn(() => Promise.resolve()),
    resolve: vi.fn(() => Promise.resolve<{ roomId: string; workspaceId: string; call?: Call }>({ roomId: 'room', workspaceId: 'ws' })),
    open: vi.fn(),
    ring: vi.fn(),
  };
  return { controller: new WebPushController(api, browser), api, browser, unsubscribe };
}

describe('web push controller (ADR-0173)', () => {
  it('subscribes with the VAPID key and registers once per fingerprint', async () => {
    const { controller, api, browser } = harness();
    await controller.update(ON);
    expect(browser.subscribe).toHaveBeenCalledWith(KEY);
    expect(api.register).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.register).mock.calls[0]?.slice(0, 4)).toEqual([SUB, { appId: 'web-0123456789abcdef', publicKey: KEY }, ON, 'inst']);
    await controller.update({ ...ON });
    expect(api.register).toHaveBeenCalledTimes(1);
    await controller.update({ ...ON, all: true });
    expect(api.register).toHaveBeenCalledTimes(2);
    expect(browser.subscribe).toHaveBeenCalledTimes(1); // the existing subscription is reused
  });

  it('toggle off unregisters and drops the browser subscription', async () => {
    const { controller, api, unsubscribe } = harness();
    await controller.update(ON);
    await controller.update({ ...ON, enabled: false });
    expect(api.unregister).toHaveBeenCalledWith({ id: 'endpoint', version: 1n });
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('logout drops the browser subscription without deleting with another session', async () => {
    const { controller, api, unsubscribe } = harness();
    await controller.update(ON);
    await controller.update(null);
    expect(unsubscribe).toHaveBeenCalled();
    expect(api.unregister).not.toHaveBeenCalled(); // the revoked session removed it on the server
  });

  it('does nothing without permission, toggle or a server key', async () => {
    for (const h of [harness({ permission: 'denied' }), harness({ capability: false })]) {
      await h.controller.update(ON);
      expect(h.browser.subscribe).not.toHaveBeenCalled();
      expect(h.api.register).not.toHaveBeenCalled();
    }
    const off = harness();
    await off.controller.update({ ...ON, enabled: false });
    expect(off.api.capability).not.toHaveBeenCalled();
  });

  it('a rotated VAPID key resubscribes', async () => {
    const { controller, browser, unsubscribe } = harness({ existing: true, serverKey: 'old-key' });
    await controller.update(ON);
    expect(unsubscribe).toHaveBeenCalled();
    expect(browser.subscribe).toHaveBeenCalledWith(KEY);
  });

  it('enable() reports denied and failures', async () => {
    const denied = harness({ permission: 'denied' });
    await denied.controller.update(ON);
    expect(await denied.controller.enable()).toBe('denied');
    const failing = harness();
    vi.mocked(failing.browser.subscribe).mockRejectedValue(new Error('AbortError'));
    await failing.controller.update(ON);
    expect(await failing.controller.enable()).toBe('failed');
    const ok = harness();
    await ok.controller.update(ON);
    expect(await ok.controller.enable()).toBe('ok');
  });

  it('a tap resolves after sign-in, once, and rings a live call', async () => {
    const { controller, api } = harness();
    const ref = { binding: '00000000-0000-0000-0000-000000000002', eventId: '00000000-0000-0000-0000-000000000003' };
    await controller.tap(ref);
    expect(api.resolve).not.toHaveBeenCalled();
    await controller.update(ON);
    await vi.waitFor(() => expect(api.open).toHaveBeenCalledWith('room', 'ws'));
    await controller.tap(ref);
    expect(api.resolve).toHaveBeenCalledTimes(1);
    const call = { id: 'c', state: CallState.RINGING } as Call;
    vi.mocked(api.resolve).mockResolvedValueOnce({ roomId: 'dm', workspaceId: '', call });
    await controller.tap({ ...ref, eventId: '00000000-0000-0000-0000-000000000004' });
    expect(api.ring).toHaveBeenCalledWith(call);
  });
});

describe('web push helpers', () => {
  it('round-trips base64url keys', () => {
    const bytes = base64UrlToBytes(KEY);
    expect(bytes.length).toBe(65);
    expect(bytesToBase64Url(bytes)).toBe(KEY);
    expect(bytesToBase64Url(null)).toBe('');
  });

  it('parses only well-formed ?push= references', () => {
    expect(parsePushParam('?push=00000000-0000-0000-0000-000000000002.00000000-0000-0000-0000-000000000003')).toEqual({ binding: '00000000-0000-0000-0000-000000000002', eventId: '00000000-0000-0000-0000-000000000003' });
    expect(parsePushParam('?push=javascript:alert(1)')).toBeNull();
    expect(parsePushParam('?other=1')).toBeNull();
  });
});

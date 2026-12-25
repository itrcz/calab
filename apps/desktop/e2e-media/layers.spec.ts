import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, expect, test, type Page } from '@playwright/test';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { bundle } from './bundle';
import type { ShareSample, api } from './layersPage';

/**
 * The layer each viewer of a screen share gets (docs/02 «Эффективность доставки», CBF-339): Anna
 * (AV1) and Boris (H.264) share in 1080p, one viewer opens both side by side while the other keeps
 * Boris as a 160×90 preview; then the viewers swap roles. Prints a table per viewer and share.
 *
 *   pnpm -F @calaba/desktop e2e:media layers     (env as in h264.spec.ts)
 *   LAYERS_BEFORE=1   every share asks for HIGH, as before the fix: numbers only, no checks
 */
const LK_URL = process.env['MOCK_LIVEKIT_URL'] ?? 'ws://127.0.0.1:7880';
const LK_KEY = process.env['MOCK_LIVEKIT_KEY'] ?? 'devkey';
const LK_SECRET = process.env['MOCK_LIVEKIT_SECRET'] ?? 'secret';
const PREFIX = process.env['MOCK_LIVEKIT_ROOM_PREFIX'] ?? 'mock_';
const BEFORE = process.env['LAYERS_BEFORE'] === '1';
const SETTLE_MS = 4000;
const MEASURE_MS = 5000;

type Win = { __layers: typeof api };

let server: Server;
let origin = '';
test.beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>layers</title><body style="margin:0">');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
test.afterAll(async () => {
  await new Promise((r) => server.close(r));
});

test('one viewer opening a pair does not raise the other viewer’s preview', async () => {
  test.setTimeout(180_000);
  const room = `${PREFIX}layers_${Date.now().toString(36)}`;
  const svc = new RoomServiceClient(LK_URL.replace(/^ws/, 'http'), LK_KEY, LK_SECRET);
  await svc.createRoom({ name: room, emptyTimeout: 60 });
  const js = await bundle('./layersPage.ts');
  const browser = await chromium.launch({ args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
  try {
    const open = async (identity: string): Promise<{ page: Page; token: string }> => {
      const at = new AccessToken(LK_KEY, LK_SECRET, { identity, ttl: '10m' });
      at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
      const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
      page.on('pageerror', (e) => console.log(`[${identity}] ${e.message}`));
      await page.goto(origin);
      await page.addScriptTag({ content: js });
      return { page, token: await at.toJwt() };
    };
    for (const [identity, codec] of [['anna', 'av1'], ['boris', 'h264']] as const) {
      const { page, token } = await open(identity);
      await page.evaluate(([u, t, c]) => (window as unknown as Win).__layers.publish(u, t, c), [LK_URL, token, codec] as const);
    }
    const viewers = new Map<string, Page>();
    for (const identity of ['vera', 'denis']) {
      const { page, token } = await open(identity);
      await page.evaluate(([u, t]) => (window as unknown as Win).__layers.view(u, t), [LK_URL, token] as const);
      viewers.set(identity, page);
    }
    const on = (who: string): Page => {
      const page = viewers.get(who);
      if (!page) throw new Error(`no viewer ${who}`);
      return page;
    };
    const layout = (who: string, large: string[], previews: string[]): Promise<void> =>
      on(who).evaluate((l) => (window as unknown as Win).__layers.setLayout(l), { large, previews, fixed: !BEFORE });
    const sample = (who: string): Promise<Record<string, ShareSample>> => on(who).evaluate(() => (window as unknown as Win).__layers.sample());

    const got: Record<string, ShareSample> = {};
    const measure = async (phase: string): Promise<void> => {
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      const a = { vera: await sample('vera'), denis: await sample('denis') };
      await new Promise((r) => setTimeout(r, MEASURE_MS));
      for (const who of ['vera', 'denis'] as const) {
        const z = await sample(who);
        for (const share of ['anna', 'boris']) {
          const from = a[who][share];
          const to = z[share];
          if (!from || !to) continue;
          got[`${phase}/${who}/${share}`] = to;
          const s = (to.at - from.at) / 1000;
          const bytes = to.bytes - from.bytes;
          console.log(
            [phase.padEnd(16), who.padEnd(5), share.padEnd(5), to.codec.padEnd(10), `el ${to.els.join('+') || '-'}`.padEnd(18), `asked ${to.asked}`.padEnd(18), `got ${to.width}x${to.height}`.padEnd(14), `${((to.frames - from.frames) / s).toFixed(1)} fps`.padEnd(9), `${bytes} B in ${s.toFixed(1)} s = ${Math.round((bytes * 8) / s / 1000)} kbit/s`].join(' | '),
          );
        }
      }
    };
    const one = (who: string): Promise<void> => layout(who, ['anna'], ['anna', 'boris']);
    const pair = (who: string): Promise<void> => layout(who, ['anna', 'boris'], ['anna', 'boris']);

    await one('vera');
    await one('denis');
    await measure('1 both on Anna');
    console.log(`layers: Anna ${got['1 both on Anna/vera/anna']?.layers.join(', ')}; Boris ${got['1 both on Anna/vera/boris']?.layers.join(', ')}`);
    await pair('vera');
    await measure('2 Vera pair');
    await layout('vera', ['boris'], ['boris']);
    await measure('3 Vera enlarged');
    await one('vera');
    const left = Date.now();
    let small = false;
    while (!small && Date.now() - left < 3000) small = ((await sample('vera'))['boris']?.height ?? 0) <= 360;
    const backMs = Date.now() - left;
    console.log(small ? `Vera's preview of Boris is back on the small layer in ${backMs} ms` : 'Vera’s preview of Boris is still on the full layer after 3 s');
    await measure('4 Vera left');
    await pair('denis');
    await measure('5 Denis pair');
    await one('denis');
    await measure('6 Denis left');

    if (BEFORE) return;
    expect.soft(small, 'back on the small layer').toBe(true);
    const height = (key: string): number => got[key]?.height ?? 0;
    for (const key of Object.keys(got)) {
      const [phase, who, share] = key.split('/') as [string, string, string];
      const large = share === 'anna' || (who === 'vera' && /^[23]/.test(phase)) || (who === 'denis' && phase.startsWith('5'));
      if (phase.startsWith('3') && who === 'vera' && share === 'anna') continue; // unsubscribed
      if (large) expect.soft(height(key), key).toBeGreaterThan(1000);
      else expect.soft(height(key), key).toBeLessThanOrEqual(360);
    }
  } finally {
    await browser.close();
    await svc.deleteRoom(room).catch(() => undefined);
  }
});

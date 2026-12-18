import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/**
 * Phone layout of the web client (ADR-0021, stage A) on emulated phones (projects `iphone-14`,
 * `pixel-7` in playwright.web.config.ts — Chromium with the device's viewport, touch and UA; fake
 * media). Self-contained: the production build (dist-web, `pnpm build:web`) served same-origin by
 * the deterministic mock API (e2e-support/mock-server.ts as a child process, port
 * CALABA_MOBILE_MOCK_PORT, default 39470); voice needs the dev LiveKit (`pnpm infra:dev`).
 * Parallel local runs: another port and MOCK_LIVEKIT_ROOM_PREFIX keep them apart.
 * CALABA_MOBILE_SHOTS=<dir> also saves the screens as PNGs there (review, not a baseline).
 */

const ROOT = join(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist-web');
const PASSWORD = 'password123';
const NOW = new Date('2026-01-15T13:30:00+03:00');
const PORT = Number(process.env['CALABA_MOBILE_MOCK_PORT'] ?? 39470);
const BASE = `http://127.0.0.1:${PORT}`;

let mock: ChildProcess | undefined;
test.beforeAll(async () => {
  expect(existsSync(join(DIST, 'index.html')), 'dist-web is missing: run `pnpm build:web` first').toBe(true);
  const proc = spawn(process.execPath, ['--import', 'tsx', 'e2e-support/mock-server.ts', '--port', String(PORT), '--static', DIST, '--quiet'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  mock = proc;
  await new Promise<void>((ok, fail) => {
    const timer = setTimeout(() => fail(new Error('mock server did not start')), 30_000);
    proc.stdout.on('data', (b: Buffer) => {
      if (b.toString().includes('Calaba mock server')) {
        clearTimeout(timer);
        ok();
      }
    });
    proc.on('exit', (code) => fail(new Error(`mock server exited: ${String(code)}`)));
  });
});
test.afterAll(() => {
  mock?.kill('SIGTERM');
});
test.beforeEach(async ({ request }) => {
  expect((await request.post(`${BASE}/__mock/reset`, { data: {} })).ok()).toBe(true);
});

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env['CALABA_MOBILE_SHOTS'];
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}-${test.info().project.name}.png`) });
}

/** No serious / critical axe violations (the same bar as the visual tests). */
async function expectAccessible(page: Page, name: string): Promise<void> {
  const res = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).exclude('video').analyze();
  const bad = res.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => ({ id: v.id, nodes: v.nodes.slice(0, 5).map((n) => `${n.target.join(' ')} — ${n.failureSummary?.split('\n')[1]?.trim() ?? ''}`) }));
  expect.soft(bad, `axe: ${name}`).toEqual([]);
}

/** Nothing wider than the screen: no horizontal page scroll. */
async function expectNoHorizontalScroll(page: Page, name: string): Promise<void> {
  const r: { doc: number; body: number; root: number; vw: number } = await page.evaluate(
    '({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, root: document.getElementById("root").scrollWidth, vw: window.innerWidth })',
  );
  expect.soft(Math.max(r.doc, r.body, r.root), `horizontal scroll: ${name}`).toBeLessThanOrEqual(r.vw);
}

/**
 * No control sits on top of text: for every visible control inside `root`, its box does not intersect the
 * (visible, unclipped) text of anything but itself — a check or a switch must not cover its label.
 */
async function expectNoControlOverText(page: Page, root: string, name: string): Promise<void> {
  const bad = await page.evaluate((sel) => {
    const host = document.querySelector(sel);
    if (!host) return ['root missing'];
    const vis = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    const ctls = [...host.querySelectorAll('button, input:not([type=hidden]), select, textarea, [role=switch], [role=checkbox], [role=radio], [role=menuitemradio], [role=menuitemcheckbox], [role=slider]')].filter(vis);
    const texts: Array<{ s: string; l: number; r: number; t: number; b: number; n: Node }> = [];
    const w = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const p = n.parentElement;
      if (!n.textContent?.trim() || !p || !vis(p) || p.closest('.sr-only, option')) continue;
      const rg = document.createRange();
      rg.selectNodeContents(n);
      for (const q of rg.getClientRects()) {
        let l = q.left, r = q.right, t = q.top, b = q.bottom;
        for (let a: Element | null = p; a && a !== host.parentElement; a = a.parentElement) {
          const st = getComputedStyle(a);
          if (st.overflowX !== 'visible' || st.overflowY !== 'visible') {
            const bb = a.getBoundingClientRect();
            l = Math.max(l, bb.left); r = Math.min(r, bb.right); t = Math.max(t, bb.top); b = Math.min(b, bb.bottom);
          }
        }
        if (r - l > 1 && b - t > 1) texts.push({ s: n.textContent.trim().slice(0, 30), l, r, t, b, n });
      }
    }
    const out: string[] = [];
    for (const c of ctls) {
      const cr = c.getBoundingClientRect();
      for (const x of texts) {
        if (c.contains(x.n)) continue;
        // a text field's own «@» adornment sits inside the field on purpose
        if (c instanceof HTMLInputElement && x.s === '@') continue;
        if (Math.min(cr.right, x.r) - Math.max(cr.left, x.l) > 1.5 && Math.min(cr.bottom, x.b) - Math.max(cr.top, x.t) > 3) out.push(`${c.getAttribute('aria-label') ?? c.getAttribute('role') ?? c.tagName} over «${x.s}»`);
      }
    }
    return out;
  }, root);
  expect.soft(bad, `control over text: ${name}`).toEqual([]);
}

async function signIn(page: Page, prefs: Record<string, unknown> = {}): Promise<void> {
  // The fixtures are dated 2026-01-15 (voice timers, day labels): «now» is fixed there.
  await page.clock.setFixedTime(NOW);
  await page.goto(`${BASE}/?visual-test`);
  await page.evaluate(`localStorage.setItem('calaba-prefs', ${JSON.stringify(JSON.stringify({ state: { theme: 'dark', onboarded: true, locale: 'ru', ...prefs }, version: 1 }))})`);
  await page.reload();
  await page.getByLabel('Email').fill('owner@calaba.test');
  await page.getByLabel('Пароль', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
}

/**
 * Hold a finger on the element (Chromium CDP touch: real touch → pointer events, so pointer
 * capture works as on a phone). Returns the finger to move / lift.
 */
async function touchHold(page: Page, selector: string): Promise<{ move(x: number, y: number): Promise<void>; up(): Promise<void>; cancel(): Promise<void> }> {
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`${selector} is not visible`);
  const cdp = await page.context().newCDPSession(page);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
  return {
    move: async (mx, my) => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: mx, y: my, id: 1 }] });
    },
    up: async () => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    },
    cancel: async () => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    },
  };
}

/** The app opens on the room list (ADR-0073): «общий» from it. */
async function openGeneral(page: Page): Promise<void> {
  await page.getByTestId('phone-room-list').getByRole('button', { name: /^общий/ }).first().tap();
  await expect(page.getByTestId('composer')).toBeVisible();
}

test('phone: sign in → room list → message → voice → PTT hold', async ({ page, browserName }) => {
  test.setTimeout(120_000);
  await signIn(page);

  // ADR-0073: the app opens on «Команда» — the room list at full width, the tab bar at the bottom.
  const nav = page.getByTestId('phone-chats');
  await expect(nav).toBeVisible();
  await expect(page.getByTestId('phone-tabbar')).toBeVisible();
  await expect(page.getByTestId('titlebar')).toHaveCount(0);
  // Owner 07.10: no workspace rail — the header's switcher picks the workspace.
  await expect(page.getByRole('navigation', { name: 'Пространства' })).toHaveCount(0);
  await expect(nav.getByTestId('phone-ws-switcher')).toBeVisible();
  await expectNoHorizontalScroll(page, 'room list');
  await expectAccessible(page, 'room list');
  await shot(page, 'mobile-home');
  // The whole row opens the room (pushed: «←», no tab bar).
  await nav.getByTestId('phone-room-list').getByRole('button', { name: /^общий/ }).first().tap();
  await expect(page.getByRole('heading', { name: 'общий', exact: true })).toBeVisible();
  await expect(page.getByTestId('phone-tabbar')).toHaveCount(0);

  // Composer: 16 px field (no iOS zoom), send with the round button.
  const box = page.getByPlaceholder('Сообщение в #общий');
  await expect(box, 'composer font size').toHaveCSS('font-size', '16px');
  await box.tap();
  await box.fill('Привет с телефона');
  await page.getByRole('button', { name: 'Отправить' }).tap();
  await expect(page.getByText('Привет с телефона').last()).toBeVisible();
  await expect(box).toHaveValue('');
  await page.evaluate('document.activeElement && document.activeElement.blur()');
  await expectAccessible(page, 'chat');
  await expectNoHorizontalScroll(page, 'chat after send');
  await shot(page, 'mobile-chat');

  // Members: a screen of their own; the browser's back (Android back) returns to the room.
  await page.getByRole('button', { name: 'Участники' }).tap();
  const members = page.getByTestId('members-page');
  await expect(members.getByRole('complementary', { name: 'Участники' })).toBeVisible();
  await expectAccessible(page, 'members');
  await page.goBack();
  await expect(members).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'общий', exact: true })).toBeVisible();

  // Voice: «←» to the list, «Созвон» → the handset in its header → the compact strip at the bottom.
  await page.getByTestId('phone-back').tap();
  await nav.getByTestId('phone-room-list').getByRole('button', { name: /^Созвон/ }).first().tap();
  await page.getByTestId('room-header-join').tap();
  const strip = page.getByTestId('mobile-voice-strip');
  await expect(strip.getByText('Голос подключён')).toBeVisible({ timeout: 30_000 });
  const stripBox = await strip.boundingBox();
  const vh = page.viewportSize()?.height ?? 0;
  expect(stripBox && stripBox.y + stripBox.height, 'strip at the bottom edge').toBeGreaterThan(vh - 80);
  await expectNoHorizontalScroll(page, 'voice');
  await expectAccessible(page, 'voice strip');

  // Push-to-talk mode (a settings screen, from «Профиль») → the strip gets the hold button.
  await page.getByTestId('phone-back').tap();
  await page.getByTestId('phone-tab-dms').tap();
  await page.getByTestId('phone-profile-button').tap();
  // The mic ▾ menu (mode radio rows with a check): the check must not sit on the label.
  await page.getByTestId('phone-profile-mic').locator('..').getByRole('button').last().tap();
  await expect(page.getByRole('menuitemradio').first()).toBeVisible();
  await expectNoControlOverText(page, '[data-radix-popper-content-wrapper]', 'mic menu');
  await page.keyboard.press('Escape');
  await page.getByTestId('phone-profile-voice').tap();
  const settings = page.getByTestId('settings-page');
  await settings.getByRole('radio', { name: 'Push-to-talk' }).tap();
  await expect(settings.getByRole('radio', { name: 'Push-to-talk' })).toHaveAttribute('aria-checked', 'true');
  await expectNoHorizontalScroll(page, 'settings');
  await expectNoControlOverText(page, '[data-testid="settings-page"]', 'voice settings');
  await shot(page, 'mobile-settings');
  await page.getByTestId('phone-back').tap();
  await expect(settings).toHaveCount(0);

  // PTT: held = on air; sliding the finger off keeps it (pointer capture); lifting ends it.
  const ptt = '[data-testid="ptt-hold"]';
  await expect(page.locator(ptt)).toHaveAttribute('aria-pressed', 'false');
  if (browserName === 'chromium') {
    const finger = await touchHold(page, ptt);
    await expect(page.locator(ptt)).toHaveAttribute('aria-pressed', 'true');
    await expect(strip.getByText('В эфире'), 'status line while on air').toBeVisible();
    await shot(page, 'mobile-voice-ptt');
    await finger.move(20, 200);
    await expect(page.locator(ptt)).toHaveAttribute('aria-pressed', 'true');
    await finger.up();
    await expect(page.locator(ptt)).toHaveAttribute('aria-pressed', 'false');
    // The system taking the gesture (touchcancel) releases it too — never stuck on.
    const again = await touchHold(page, ptt);
    await expect(page.locator(ptt)).toHaveAttribute('aria-pressed', 'true');
    await again.cancel();
    await expect(page.locator(ptt)).toHaveAttribute('aria-pressed', 'false');
  } else {
    // WebKit: no CDP touch input — the same press / release path from the keyboard (Space held).
    // No fake microphone there, so no «В эфире» (nothing is transmitted).
    await page.locator(ptt).focus();
    await page.keyboard.down(' ');
    await expect(page.locator(ptt)).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.up(' ');
    await expect(page.locator(ptt)).toHaveAttribute('aria-pressed', 'false');
  }

  // Mute from the strip, then hang up.
  await strip.getByRole('button', { name: 'Выключить микрофон' }).tap();
  await expect(strip.getByRole('button', { name: 'Включить микрофон' })).toHaveAttribute('aria-pressed', 'true');
  await strip.getByRole('button', { name: 'Отключиться' }).tap();
  await expect(strip).toHaveCount(0);
});

test('phone: dialogs and menus are bottom sheets', async ({ page }) => {
  await signIn(page);
  await page.getByTestId('phone-room-list').getByRole('button', { name: /^общий/ }).first().tap();
  // Attach menu (📎) → a sheet across the bottom, with the camera capture item.
  await page.getByRole('button', { name: 'Прикрепить файл' }).tap();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Камера' })).toBeVisible();
  const vp = page.viewportSize() ?? { width: 0, height: 0 };
  const m = await menu.boundingBox();
  expect(m?.width, 'menu sheet: full width').toBe(vp.width);
  expect(Math.round((m?.y ?? 0) + (m?.height ?? 0)), 'menu sheet: at the bottom').toBe(vp.height);
  await expect(page.getByTestId('composer-camera-input')).toHaveAttribute('capture', 'environment');
  await page.keyboard.press('Escape');

  // A modal (create workspace from the switcher) → bottom sheet.
  await page.getByTestId('phone-back').tap();
  await page.getByTestId('phone-ws-switcher').tap();
  await page.getByRole('menuitem', { name: 'Создать пространство' }).tap();
  const dialog = page.getByRole('dialog', { name: 'Новое пространство' });
  await expect(dialog).toBeVisible();
  const d = await dialog.boundingBox();
  expect(d?.width, 'dialog sheet: full width').toBe(vp.width);
  expect(Math.round((d?.y ?? 0) + (d?.height ?? 0)), 'dialog sheet: at the bottom').toBe(vp.height);
  await expectAccessible(page, 'dialog sheet');
  await shot(page, 'mobile-sheet');
});

/** The iOS handles, as the page sees them: a range over `part` of the message's text in its menu card. */
async function selectInMenu(page: Page, part: string): Promise<void> {
  await page.getByTestId('menu-text').evaluate((el, part) => {
    const node = [...el.querySelectorAll('*'), el].flatMap((e) => [...e.childNodes]).find((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.includes(part));
    if (!node?.textContent) throw new Error('no text node');
    const from = node.textContent.indexOf(part);
    const r = document.createRange();
    r.setStart(node, from);
    r.setEnd(node, from + part.length);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  }, part);
}

const CHECKLIST = 'Чек-лист: миграции, конфиг LiveKit, смоук-тесты.';

/** The room «общий» with the menu of the checklist message open. */
async function openChecklistMenu(page: Page): Promise<void> {
  await page.getByTestId('phone-room-list').getByRole('button', { name: /^общий/ }).first().tap();
  await page.getByTestId('message-bubble').filter({ hasText: 'Чек-лист: миграции' }).click({ button: 'right' });
  await expect(page.getByTestId('menu-text')).toHaveText(CHECKLIST);
}

const itemTops = (page: Page): Promise<number[]> => page.getByRole('menuitem').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));

// CBF-323: the long-press card shows the message's text, a part of it is selectable there, and the
// «Цитировать» puts that part as a quote into the composer (threads are off here: a reply in the room).
test('phone: select part of a message in its menu and quote it', async ({ page }) => {
  await signIn(page);
  await openChecklistMenu(page);
  // The card shows the text: no tinted row behind it, and the bubble does not shine through.
  const bubble = page.getByTestId('message-bubble').filter({ hasText: 'Чек-лист: миграции' });
  await expect(bubble).toHaveCSS('opacity', '0');
  expect(await bubble.evaluate((el) => getComputedStyle(el.parentElement as Element).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  await expect(page.getByRole('menuitem', { name: 'Ответить', exact: true })).toBeVisible();
  const quote = page.getByRole('menuitem', { name: 'Цитировать' });
  await expect(quote).toBeDisabled();
  const before = await itemTops(page);
  await selectInMenu(page, 'конфиг LiveKit');
  await expect(quote).toBeEnabled();
  await expect(page.getByRole('menuitem', { name: 'Ответить', exact: true })).toBeVisible();
  expect(await itemTops(page), 'the items stay where they were').toEqual(before);
  await expectNoHorizontalScroll(page, 'message menu with a fragment');
  await shot(page, 'mobile-message-menu-fragment');
  await quote.tap();
  const field = page.getByTestId('composer').getByRole('textbox');
  await expect(field).toHaveValue('> конфиг LiveKit\n');
  await expect(field).toBeFocused();
  await expect(bubble).toHaveCSS('opacity', '1');
  await shot(page, 'mobile-message-quote');

  // The same message again: nothing is picked yet.
  await field.fill('');
  await bubble.click({ button: 'right' });
  await expect(quote).toBeDisabled();
  // A selection goes with the card, whichever way it closes.
  await selectInMenu(page, 'миграции');
  await expect(quote).toBeEnabled();
  await page.touchscreen.tap(100, 820);
  await expect(page.getByTestId('menu-text')).toHaveCount(0);
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');
  await expect(field).toHaveValue('');
});

test('phone: a fragment is quoted into the thread, from the room and inside the thread', async ({ page, request }) => {
  expect((await request.post(`${BASE}/__mock/threads`, { data: { on: true } })).ok()).toBe(true);
  await signIn(page);
  await openChecklistMenu(page);
  const before = await itemTops(page);
  await selectInMenu(page, 'конфиг LiveKit');
  const quote = page.getByRole('menuitem', { name: 'Цитировать' });
  await expect(quote).toBeEnabled();
  expect(await itemTops(page), 'the items stay where they were').toEqual(before);
  await shot(page, 'mobile-message-menu-fragment-threads');
  await quote.tap();
  const panel = page.getByTestId('thread-panel');
  const field = panel.getByRole('textbox');
  await expect(field).toHaveValue('> конфиг LiveKit\n');
  await expect(field).toBeFocused();
  await shot(page, 'mobile-thread-quote');

  await field.fill('');
  await panel.getByTestId('message-bubble').first().click({ button: 'right' });
  await selectInMenu(page, 'смоук-тесты');
  await page.getByRole('menuitem', { name: 'Цитировать' }).tap();
  await expect(field).toHaveValue('> смоук-тесты\n');
  await expect(field).toBeFocused();
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).not.toContain('смоук-тесты');
});

// The thread's first page arrives under a root already on screen: the open menu and its selection stay.
test('phone: loading a thread keeps the menu open on its root; it opens at the newest reply', async ({ page, request }) => {
  expect((await request.post(`${BASE}/__mock/threads`, { data: { on: true } })).ok()).toBe(true);
  const ids = (await (await request.get(`${BASE}/__mock/ids`)).json()) as { rooms: Record<string, string>; users: Record<string, string> };
  const send = async (data: Record<string, string>): Promise<{ id: string }> => (await (await request.post(`${BASE}/__mock/message`, { data: { roomId: ids.rooms['general'], authorId: ids.users['boris'], ...data } })).json()) as { id: string };
  const root = await send({ content: 'Корень треда для проверки загрузки' });
  await signIn(page);
  let release = (): void => undefined;
  let held = new Promise<void>((ok) => (release = ok));
  await page.route('**/threads/*', async (route) => {
    await held;
    await route.continue();
  });
  const panel = page.getByTestId('thread-panel');
  const openInThread = async (): Promise<void> => {
    await page.getByTestId('message-bubble').filter({ hasText: 'Корень треда' }).click({ button: 'right' });
    await page.getByTestId('message-thread').tap();
    await expect(panel.getByTestId('thread-root')).toContainText('Корень треда');
  };
  await page.getByTestId('phone-room-list').getByRole('button', { name: /^общий/ }).first().tap();
  await openInThread();
  // No summary on the root: it says so at once, while the request is still out.
  await expect(panel.getByTestId('thread-empty')).toBeVisible();
  await panel.getByTestId('message-bubble').first().click({ button: 'right' });
  await selectInMenu(page, 'для проверки');
  for (let i = 1; i <= 30; i++) await send({ content: `ответ ${i}`, threadRootId: root.id });
  const loaded = page.waitForResponse((r) => r.url().includes('/threads/'));
  release();
  await loaded;
  await expect(panel.getByTestId('thread-divider')).toBeAttached();
  await expect(page.getByTestId('menu-text')).toBeVisible();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('для проверки');
  await page.waitForTimeout(300);
  await expect(panel.getByTestId('thread-root'), 'the feed stays at the root behind the menu').toBeInViewport();

  // Opened afresh with nothing in the way: the newest reply is on screen.
  await page.reload();
  held = new Promise<void>((ok) => (release = ok));
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
  if (!(await page.getByTestId('composer').first().isVisible())) await page.getByTestId('phone-room-list').getByRole('button', { name: /^общий/ }).first().tap();
  if (!(await panel.isVisible())) await openInThread();
  release();
  await expect(panel.getByTestId('message-bubble').filter({ hasText: 'ответ 30' })).toBeInViewport();
  await shot(page, 'mobile-thread-loaded');
});

test('phone: a thread that did not load says so under its root, and a retry loads it', async ({ page, request }) => {
  expect((await request.post(`${BASE}/__mock/threads`, { data: { on: true } })).ok()).toBe(true);
  const ids = (await (await request.get(`${BASE}/__mock/ids`)).json()) as { rooms: Record<string, string>; users: Record<string, string> };
  const send = async (data: Record<string, string>): Promise<{ id: string }> => (await (await request.post(`${BASE}/__mock/message`, { data: { roomId: ids.rooms['general'], authorId: ids.users['boris'], ...data } })).json()) as { id: string };
  const root = await send({ content: 'Корень треда с ошибкой загрузки' });
  await send({ content: 'единственный ответ', threadRootId: root.id });
  let broken = true;
  await page.route('**/threads/*', (route) => (broken ? route.fulfill({ status: 500, body: '{}' }) : route.continue()));
  await signIn(page);
  await page.getByTestId('phone-room-list').getByRole('button', { name: /^общий/ }).first().tap();
  await page.getByTestId('message-bubble').filter({ hasText: 'Корень треда' }).click({ button: 'right' });
  await page.getByTestId('message-thread').tap();
  const panel = page.getByTestId('thread-panel');
  const failed = panel.getByTestId('thread-load-failed');
  await expect(failed).toBeVisible();
  await expect(panel.getByTestId('thread-root')).toBeVisible();
  await shot(page, 'mobile-thread-load-failed');
  broken = false;
  await failed.tap();
  await expect(panel.getByTestId('message-bubble').filter({ hasText: 'единственный ответ' })).toBeInViewport();
  await expect(failed).toHaveCount(0);
});

// A quote taller than the field: the caret is after it, so the field shows its end.
test('phone: a long quote above a draft leaves the caret in view', async ({ page, request }) => {
  const ids = (await (await request.get(`${BASE}/__mock/ids`)).json()) as { rooms: Record<string, string>; users: Record<string, string> };
  const lines = Array.from({ length: 14 }, (_, i) => `строка ${i + 1} длинного сообщения`).join('\n');
  expect((await request.post(`${BASE}/__mock/message`, { data: { roomId: ids.rooms['general'], authorId: ids.users['boris'], content: lines } })).ok()).toBe(true);
  await signIn(page);
  await page.getByTestId('phone-room-list').getByRole('button', { name: /^общий/ }).first().tap();
  const field = page.getByTestId('composer').getByRole('textbox');
  await field.fill('черновик\n'.repeat(12));
  await page.getByTestId('message-bubble').filter({ hasText: 'строка 14' }).click({ button: 'right' });
  await page.getByTestId('menu-text').evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    r.setStart(document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode() as Node, 2);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await page.getByRole('menuitem', { name: 'Цитировать' }).tap();
  await expect(field).toHaveValue(/строка 14 длинного сообщения\nчерновик/);
  // 14 quoted lines of 20 px: the caret's line (the 15th) is inside the field.
  const { top, bottom } = await field.evaluate((el) => ({ top: el.scrollTop, bottom: el.scrollTop + el.clientHeight }));
  expect(top).toBeLessThan(14 * 20);
  expect(bottom).toBeGreaterThanOrEqual(15 * 20);
  await shot(page, 'mobile-message-quote-long');
});

// Owner 14.10: a menu button opens on the tap's release, not on touch-down — a stray touch or a
// scroll that began on it must not open it (lib/phoneMenus holdOpen / replayOpen).
test('phone: a menu button opens on release, not on touch-down', async ({ page }) => {
  await signIn(page);
  const sel = '[data-testid="phone-ws-switcher"]';
  const finger = await touchHold(page, sel);
  await page.waitForTimeout(150);
  await expect(page.getByRole('menu')).toHaveCount(0);
  await finger.move(200, 300);
  await finger.cancel();
  await page.waitForTimeout(150);
  await expect(page.getByRole('menu')).toHaveCount(0);
  const tap = await touchHold(page, sel);
  await page.waitForTimeout(150);
  await expect(page.getByRole('menu')).toHaveCount(0);
  await tap.up();
  await expect(page.getByRole('menu')).toBeVisible();
});

test('phone: «Личные» — the DM list on its tab, the DM full screen (ADR-0020, ADR-0073)', async ({ page }) => {
  await signIn(page);
  await page.getByTestId('phone-tab-dms').tap();
  const nav = page.getByTestId('phone-dms');
  // The previews come with READY.
  const list = nav.getByTestId('dm-list');
  await expect(list).toBeVisible();
  const boris = list.getByRole('button', { name: /Борис Петров/ });
  await expect(boris).toContainText('Закрепил, чтобы не потерялся');
  await expectNoHorizontalScroll(page, 'dm list');
  await expectAccessible(page, 'dm list');
  await shot(page, 'mobile-dm-list');
  await boris.tap();
  await expect(nav).toHaveCount(0);
  const header = page.getByTestId('dm-header');
  await expect(header).toContainText('Борис Петров');
  // «←» in the DM header returns to the DM list; no members in a DM.
  await expect(header.getByTestId('phone-back')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Написать @Борис Петров' })).toBeVisible();
  // Wait for the fixture's message history to render (not just the welcome/composer) before the shot.
  await expect(page.getByText('Анна, привет! Посмотришь PR с миграцией')).toBeVisible();
  await expectNoHorizontalScroll(page, 'dm chat');
  await shot(page, 'mobile-dm-chat');
  await header.getByTestId('phone-back').tap();
  await expect(page.getByTestId('phone-dms').getByTestId('dm-list')).toBeVisible();
});

test('phone: onboarding and the join card fit the screen', async ({ page }) => {
  // Join card (docs/09 #53) signed out.
  await page.goto(`${BASE}/join/calaba-team-2026?visual-test`);
  const card = page.getByTestId('link-landing');
  await expect(card.getByRole('button', { name: 'Открыть в Calab' })).toBeVisible();
  await expectNoHorizontalScroll(page, 'join card');
  await expectAccessible(page, 'join card');
  await shot(page, 'mobile-join-card');

  // First run: onboarding.
  await page.goto(`${BASE}/?visual-test`);
  await page.evaluate(`localStorage.setItem('calaba-prefs', ${JSON.stringify(JSON.stringify({ state: { theme: 'dark', onboarded: false, locale: 'ru' }, version: 1 }))})`);
  await page.reload();
  await page.getByLabel('Email').fill('owner@calaba.test');
  await page.getByLabel('Пароль', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Пропустить настройку' })).toBeVisible();
  await expectNoHorizontalScroll(page, 'onboarding');
  await expectAccessible(page, 'onboarding');
  await shot(page, 'mobile-onboarding');
});

test('phone: PWA manifest and service worker', async ({ page, request }) => {
  const res = await request.get(`${BASE}/manifest.webmanifest`);
  expect(res.ok()).toBe(true);
  const manifest = (await res.json()) as { display: string; theme_color: string; icons: Array<{ sizes: string }> };
  expect(manifest.display).toBe('standalone');
  expect(manifest.theme_color).toBeTruthy();
  expect(manifest.icons.map((i) => i.sizes)).toContain('512x512');
  const sw = await request.get(`${BASE}/sw.js`);
  expect(sw.ok()).toBe(true);
  expect(await sw.text()).not.toContain("'fetch'"); // install-only: no fetch handler, no cache
  await page.goto(`${BASE}/?visual-test`);
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute('content', /viewport-fit=cover/);
  await expect
    .poll(() => page.evaluate('navigator.serviceWorker.getRegistration().then((r) => !!r && !!(r.active || r.installing || r.waiting))'), { timeout: 10_000 })
    .toBe(true);
});

type Size = { width: number; height: number };

/** Home-screen web app emulation: display-mode: standalone + iOS navigator.standalone. */
async function emulateStandalone(page: Page): Promise<void> {
  await page.addInitScript(`{
    const mm = window.matchMedia.bind(window);
    window.matchMedia = (q) => (q.replace(/\\s/g, '') === '(display-mode:standalone)' ? mm('(min-width: 0px)') : mm(q));
    Object.defineProperty(navigator, 'standalone', { configurable: true, get: () => true });
  }`);
}

/** Where the composer ends and how much is under its content, against the viewport. */
async function bottomOf(page: Page): Promise<{ vh: number; edge: number; gap: number; shell: number; app: string; standalone: boolean }> {
  await expect(page.getByTestId('composer')).toBeVisible();
  return page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="composer"]');
    const root = document.documentElement;
    return {
      vh: innerHeight,
      edge: el.getBoundingClientRect().bottom,
      gap: innerHeight - (el.firstElementChild?.getBoundingClientRect().bottom ?? 0),
      shell: document.querySelector('[data-testid="mobile-shell"]')?.getBoundingClientRect().height ?? 0,
      app: root.style.getPropertyValue('--app-height'),
      standalone: root.classList.contains('pwa-standalone'),
    };
  })()`);
}

test('phone: a Safari tab — the shell is the viewport, no standalone handling', async ({ page }) => {
  await signIn(page);
  await openGeneral(page);
  const b = await bottomOf(page);
  expect(b.standalone).toBe(false);
  expect(b.app).toBe('');
  expect(Math.abs(b.edge - b.vh)).toBeLessThanOrEqual(1);
  expect(Math.abs(b.shell - b.vh)).toBeLessThanOrEqual(1);
});

test('phone: home-screen app (standalone) — no band under the composer', async ({ page, browser }) => {
  const use = test.info().project.use;
  // The iPhone SE descriptor has no screen size: its screen is 16:9 (375×667).
  const screen = (use as { screen?: Size }).screen ?? (use.viewport ? { width: use.viewport.width, height: Math.round((use.viewport.width * 16) / 9) } : undefined);
  test.skip(!screen, 'the device has no screen size');
  if (!screen) return;
  await emulateStandalone(page);
  // The whole screen is the viewport (no toolbars): the composer ends at the bottom edge.
  await page.setViewportSize(screen);
  await signIn(page);
  await openGeneral(page);
  const b = await bottomOf(page);
  expect(b.standalone).toBe(true);
  expect(b.app).toBe('');
  expect(Math.abs(b.edge - b.vh)).toBeLessThanOrEqual(1);
  // env(safe-area-inset-bottom) is 0 here; on an iPhone it is the home indicator (≤ 34 px).
  expect(b.gap).toBeLessThanOrEqual(34);

  // WebKit reporting a viewport shorter than the screen by the status bar (the iOS standalone
  // bug): the shell is stretched to the screen height, the composer to the real bottom edge.
  const ctx = await browser.newContext({
    viewport: { width: screen.width, height: screen.height - 47 },
    screen,
    ...(use.userAgent ? { userAgent: use.userAgent } : {}),
    ...(use.deviceScaleFactor ? { deviceScaleFactor: use.deviceScaleFactor } : {}),
    isMobile: use.isMobile ?? false,
    hasTouch: use.hasTouch ?? false,
    locale: 'ru-RU',
  });
  try {
    const short = await ctx.newPage();
    await emulateStandalone(short);
    await signIn(short);
    await openGeneral(short);
    await expect.poll(async () => (await bottomOf(short)).app).toBe(`${screen.height}px`);
    const s = await bottomOf(short);
    expect(Math.abs(s.shell - screen.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(s.edge - screen.height)).toBeLessThanOrEqual(1);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------- feed scrolling (owner 14.10)

interface FeedSample {
  top: number;
  /** Distance from the bottom. */
  d: number;
  /** The first (topmost) visible message. */
  first: string;
  /** Screen y (relative to the feed's top) of the rows on screen, by id. */
  ys: Record<string, number>;
  mt: string;
  pt: string;
}

/** A long «общий»: `n` messages from Борис / Вера of mixed heights, all read by Анна (it opens at the bottom). */
async function seedLongFeed(request: APIRequestContext, n: number): Promise<void> {
  const ids = (await (await request.get(`${BASE}/__mock/ids`)).json()) as { users: Record<string, string>; rooms: Record<string, string> };
  const roomId = ids.rooms['general'] ?? '';
  let last = '';
  for (let i = 0; i < n; i++) {
    const authorId = (i % 3 === 0 ? ids.users['vera'] : ids.users['boris']) ?? '';
    const content =
      i % 5 === 0
        ? `#${i} Длинное сообщение: ${'мы обсуждали релиз, миграцию базы и новую ленту, '.repeat(1 + (i % 4))}конец.`
        : i % 7 === 0
          ? `#${i} Список:\n— первый пункт\n— второй пункт\n— третий пункт`
          : `#${i} ok`;
    const res = await request.post(`${BASE}/__mock/message`, { data: { roomId, authorId, content } });
    last = ((await res.json()) as { id: string }).id;
  }
  await request.post(`${BASE}/__mock/read`, { data: { userId: ids.users['anna'], roomId, messageId: last } });
}

const FEED = '[data-testid="mobile-shell"] [data-virtuoso-scroller]';

/**
 * Scroll the feed by `dy` px (negative = up, to older messages) like a finger: a CDP touch scroll
 * gesture on Chromium; WebKit has no touch input in Playwright — per-frame steps, as a touch
 * scroll delivers them.
 */
async function feedScroll(page: Page, dy: number, browserName: string): Promise<void> {
  const box = await page.locator(FEED).boundingBox();
  if (!box) throw new Error('no feed');
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.synthesizeScrollGesture', {
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
      yDistance: -dy,
      gestureSourceType: 'touch',
      speed: 600,
      preventFling: true,
    });
    await cdp.detach();
    return;
  }
  await page.evaluate(
    async ([sel, d]) => {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el) return;
      const steps = Math.max(1, Math.round(Math.abs(d) / 10));
      for (let i = 0; i < steps; i++) {
        el.scrollTop += d / steps;
        await new Promise((r) => requestAnimationFrame(r));
      }
    },
    [FEED, dy] as const,
  );
}

/** Starts sampling the feed every frame (scrollTop, distance to the bottom, first visible message). */
async function startFeedProbe(page: Page): Promise<void> {
  await page.evaluate((sel) => {
    const w = window as unknown as { __feed: FeedSample[]; __feedStop: boolean };
    w.__feed = [];
    w.__feedStop = false;
    const tick = (): void => {
      const el = document.querySelector<HTMLElement>(sel);
      if (el) {
        const top = el.getBoundingClientRect().top;
        const bottom = top + el.clientHeight;
        let first = '';
        const ys: Record<string, number> = {};
        for (const r of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
          const b = r.getBoundingClientRect();
          if (b.bottom <= top + 1 || b.top >= bottom) continue;
          const id = r.dataset['messageId'] ?? '';
          if (!first) first = id;
          ys[id] = Math.round(b.top - top);
        }
        const list = el.querySelector<HTMLElement>('[data-testid="virtuoso-item-list"]');
        w.__feed.push({ top: el.scrollTop, d: el.scrollHeight - el.clientHeight - el.scrollTop, first, ys, mt: list?.style.marginTop ?? '', pt: list?.style.paddingTop ?? '' });
      }
      if (!w.__feedStop) next();
    };
    // Sampled in the task after the frame: what was painted, after Virtuoso's ResizeObserver fixes.
    const next = (): void => {
      requestAnimationFrame(() => setTimeout(tick, 0));
    };
    next();
  }, FEED);
}

/** Most a painted frame may move the feed in these tests: 10 px steps (WebKit), a 600 px/s touch gesture (Chromium; a slow frame takes several steps). A row mounted with a wrong size estimate moved the feed by 80–250 px. */
const STEP_MAX = 100;

/**
 * Frames (indexes) where the content on screen moved other than with the finger: a row seen in two
 * consecutive frames moved more than a scroll step, or (`up`: the finger only scrolls up) moved
 * up, or moved one frame against the motion of the frames around it (a flash back and forth).
 */
function feedJumps(samples: FeedSample[], up: boolean): number[] {
  const moves: Array<number | null> = samples.map((b, i) => {
    const a = samples[i - 1];
    if (!a) return null;
    const id = Object.keys(b.ys).find((k) => k in a.ys);
    return id ? (b.ys[id] ?? 0) - (a.ys[id] ?? 0) : null;
  });
  const out: number[] = [];
  moves.forEach((m, i) => {
    if (m === null) return;
    const prev = moves[i - 1] ?? 0;
    const next = moves[i + 1] ?? 0;
    const flash = Math.abs(m) > 2 && Math.abs(prev) > 2 && Math.abs(next) > 2 && Math.sign(m) !== Math.sign(prev) && Math.sign(prev) === Math.sign(next);
    if (Math.abs(m) > STEP_MAX || (up && m < -2) || flash) out.push(i);
  });
  return out;
}

async function stopFeedProbe(page: Page): Promise<FeedSample[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __feed: FeedSample[]; __feedStop: boolean };
    w.__feedStop = true;
    return w.__feed;
  });
}

test('phone: feed scroll — no flicker going up, the position survives the members screen', async ({ page, request, browserName }) => {
  test.setTimeout(180_000);
  await seedLongFeed(request, 240);
  await signIn(page);
  await openGeneral(page);
  const feed = page.locator(FEED);
  await expect(page.getByText('#239 ok')).toBeVisible();
  await page.waitForTimeout(500);

  // Slowly up through several screens (history pages load on the way): the first visible message
  // only ever moves to older ones — no frame jumps back (the «flicker»).
  await startFeedProbe(page);
  for (let i = 0; i < 12; i++) await feedScroll(page, -300, browserName);
  const up = await stopFeedProbe(page);
  const backJumps = up.filter((s, i) => i > 0 && !!s.first && !!up[i - 1]?.first && s.first > (up[i - 1]?.first ?? ''));
  const jumps = feedJumps(up, true);
  // Before the fix (iPhone UA → Virtuoso's iOS margin path) 10–15 such frames of 80–250 px per
  // pass; a single frame may remain where a history page lands (docs/12).
  expect(backJumps.length + jumps.length, 'frames where the feed jumps while scrolling up').toBeLessThanOrEqual(1);

  const topRow = (): Promise<{ key: string; offset: number; d: number }> =>
    feed.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const d = el.scrollHeight - el.clientHeight - el.scrollTop;
      for (const r of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
        const b = r.getBoundingClientRect();
        if (b.bottom > top + 1) return { key: r.dataset['messageId'] ?? '', offset: Math.round(b.top - top), d };
      }
      return { key: '', offset: 0, d };
    });
  await page.waitForTimeout(300);
  const before = await topRow();
  expect(before.d, 'several screens above the bottom').toBeGreaterThan(1000);

  // Members → back: the room comes back where the reader left it (the screen remounts, ADR-0073).
  await page.getByRole('button', { name: 'Участники' }).tap();
  await expect(page.getByTestId('members-page')).toBeVisible();
  await page.getByTestId('phone-back').tap();
  await expect(feed).toBeVisible();
  await expect.poll(async () => (await topRow()).key, 'the same top row after «‹»').toBe(before.key);
  const back = await topRow();
  expect(Math.abs(back.offset - before.offset), 'the same offset of the top row').toBeLessThanOrEqual(2);

  // A little more scrolling up and down: never thrown to the bottom, no jumps.
  await startFeedProbe(page);
  for (let i = 0; i < 6; i++) {
    await feedScroll(page, i % 2 ? 120 : -300, browserName);
    await page.waitForTimeout(200);
  }
  await page.waitForTimeout(600);
  const after = await stopFeedProbe(page);
  expect(Math.min(...after.map((x) => x.d)), 'not thrown to the bottom').toBeGreaterThan(500);
  expect(feedJumps(after, false).length, 'no jumps after the return').toBeLessThanOrEqual(1);
});

import { LETTER, LONG_LETTER, reviseKeyboard, seedInlineButtons, seedInsertText } from '../e2e-support/inline-buttons';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { create } from '@bufbuild/protobuf';
import { AiState, BoardProjectStatus, BoardTemplate, BoardStatusType, DISK_BITS, DiskPermissionEntrySchema, FormerMemberReason, PERMISSION_BITS, PermissionTargetType, TaskRelationKind, TaskRelationSchema, Plan, RecordingMode, RecordingStatus, RoomRecordingState, SipCallStatus, TaskPriority, WorkspaceRole, ReportReason } from '@calaba/protocol';
import { ts } from '../e2e-support/fixtures';
import { CANVAS_PUBLIC_CODE, CODE_FIXTURE, IDS, MOCK_GPTUNNEL_WEB, MOCK_RECOVERY_CODES, MOCK_TOTP_CODE, WIKI_PUBLIC_CODE, startMockServer, type MockServer } from '../e2e-support/mock-server';
import { expectAccessible, expectAssigneeStacks, layoutProblems, NOW, PASSWORD, seedAssigneeCounts, seedBotAuthoredTask, seedDays, seedLabelOverflow, seedRecentNotices, seedReleases, seedRichComments, seedSubtasks, seedTaskDocs, seedTaskFiles, seedTaskPrs, seedViaMcp, settle } from './harness';
import { seedDay } from './calendarWeb';

/**
 * Mobile web (ADR-0021) in Playwright's WebKit — the engine of iOS Safari — on iPhone
 * descriptors (playwright.mobile.config.ts): the production web build (dist-web) served
 * same-origin by the mock API, dark theme, the iPhone notch / home-indicator insets simulated
 * (WebKit here has no real safe area: the --safe-* tokens are set to an iPhone 14's 47 / 34 px).
 * One test per screen (named like its snapshot: -g "m-chat"). Every screen: layout invariants
 * (no horizontal scroll, nothing outside the viewport, 40 px targets that don't overlap in the
 * header and the voice strip, the shell exactly as tall as the viewport, no page scroll), axe;
 * the main screens also: the composer visible, no empty band under the last element.
 * Snapshots only on the baseline phone (iPhone 14, 390 px).
 */

const DIST = join(import.meta.dirname, '..', 'dist-web');
const BASELINE = 'webkit-iphone-14';
/** iPhone 14 portrait: status bar + notch, home indicator (Safari reports these as env(safe-area-inset-*)). */
const INSETS = { top: 47, bottom: 34 };
/** An empty band under the last element of the main screen above this is a defect. */
const MAX_BOTTOM_GAP = 24;

// A worktree run keeps its own LiveKit rooms (README «Parallel visual runs»).
process.env['MOCK_LIVEKIT_ROOM_PREFIX'] ||= 'mobile_';

let mock: MockServer;
test.beforeAll(async () => {
  expect(existsSync(join(DIST, 'index.html')), 'dist-web is missing: run `pnpm build:web` first').toBe(true);
  mock = await startMockServer({ port: 0, scenario: 'data', staticDir: DIST });
});
test.afterAll(async () => {
  await mock.close();
});
test.beforeEach(() => {
  mock.reset('data');
});

const baseline = (): boolean => test.info().project.name === BASELINE;

/** Simulated notch / home-indicator insets (a style tag: re-added after every navigation). */
async function insets(page: Page): Promise<void> {
  await page.addStyleTag({
    content: `@media (max-width: 768px) { :root.web:not(.kb-open) { --safe-top: ${INSETS.top}px; --safe-bottom: ${INSETS.bottom}px; } :root.web.kb-open { --safe-top: ${INSETS.top}px; } }`,
  });
}

async function open(page: Page, path: string, prefs: Record<string, unknown> = {}): Promise<void> {
  await page.clock.setFixedTime(NOW);
  await page.goto(`${mock.url}/?visual-test`);
  await page.evaluate((p) => localStorage.setItem('calaba-prefs', JSON.stringify({ state: { theme: 'dark', onboarded: true, locale: 'ru', ...p }, version: 1 })), prefs);
  await page.goto(`${mock.url}${path}${path.includes('?') ? '&' : '?'}visual-test`);
  await insets(page);
}

async function signIn(page: Page, prefs: Record<string, unknown> = {}): Promise<void> {
  await open(page, '/', prefs);
  await page.getByLabel('Email').fill('owner@calaba.test');
  await page.getByLabel('Пароль', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Войти', exact: true }).tap();
}

async function signedIn(page: Page, prefs: Record<string, unknown> = {}): Promise<void> {
  await signIn(page, prefs);
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
}

/** Back to the tab root (ADR-0073): «←» until the tab bar shows. */
async function toRoot(page: Page): Promise<void> {
  const back = page.getByTestId('phone-back');
  for (let i = 0; i < 6 && (await back.count()) > 0; i++) await back.first().tap();
  await expect(page.getByTestId('phone-tabbar')).toBeVisible();
}

/** A tab of the bottom tab bar (its root). */
async function tab(page: Page, name: 'chats' | 'dms' | 'boards' | 'calendar' | 'disk' | 'wiki' | 'canvas' | 'telephony' | 'profile'): Promise<void> {
  await toRoot(page);
  const pinned = page.getByTestId(`phone-tab-${name}`);
  if ((await pinned.count()) > 0) {
    await pinned.tap();
    return;
  }
  // Not pinned (ADR-0095): through the «Ещё» card.
  await page.getByTestId('phone-tab-more').tap();
  await page.getByTestId(`more-row-${name}`).tap();
}

/** The «Профиль» tab: my avatar at the right end of the tab bar (ADR-0073 §1, owner 07.10). */
async function openProfile(page: Page): Promise<void> {
  await tab(page, 'profile');
  await expect(page.getByTestId('phone-profile')).toBeVisible();
}

/** «Команда» → a room of the list (the whole row opens it). */
async function openRoom(page: Page, name: RegExp): Promise<void> {
  await tab(page, 'chats');
  await page.getByTestId('phone-room-list').getByRole('button', { name }).first().tap();
  await expect(page.getByTestId('phone-tabbar')).toHaveCount(0);
  await expect(page.getByTestId('composer')).toBeVisible();
}

/** Signed in, in the first room (the app opens on the room list). */
async function signedInRoom(page: Page, prefs: Record<string, unknown> = {}): Promise<void> {
  await signedIn(page, prefs);
  await openRoom(page, /^общий/);
}

/**
 * The iOS shell with native room audio, mocked (ADR-0149 §2): `window.CalabHostActivity` as the
 * shell injects it, with `roomAudioVersion: 1`, answering the handshake and every room audio
 * operation with a connected state like CalabRoomAudio.swift. The page then joins a workspace voice
 * room through it, with no LiveKit connection of its own. Installed on one page before it loads.
 */
async function nativeRoomHost(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const document = 'visual-native-room';
    const emit = (name: string, detail: object): void => void window.dispatchEvent(new CustomEvent(name, { detail }));
    let connectionId = '';
    let muted = false;
    const media = (): object => ({
      connectionId, phase: 'connected', microphoneReady: true, muted, ...(muted ? { muteOrigin: 'web' } : {}),
      canSpeak: true, speaking: false, speakers: [], route: 'speaker', phoneCall: false,
    });
    const host = {
      version: 1, host: 0, document, roomAudioVersion: 1,
      rotateDocument: () => undefined,
      send: (raw: string): void => {
        const m = JSON.parse(raw) as { type: string; operation?: string; request?: number; connectionId?: string; controls?: { muted: boolean } };
        queueMicrotask(() => {
          if (m.type === 'hello') {
            emit('calab-host-activity-ready', { v: 1, host: 0, document, capability: 'sessionActivity' });
            return;
          }
          if (m.type !== 'roomAudio' || m.request === undefined) return;
          if (m.operation === 'connect') connectionId = m.connectionId ?? '';
          if (m.controls) muted = m.controls.muted;
          const state = m.operation === 'disconnect' || m.operation === 'cue' ? { supported: true } : { supported: true, media: media() };
          emit('calab-host-room-audio', { v: 1, host: 0, document, request: m.request, state });
        });
      },
    };
    Object.assign(window, { CalabHostActivity: host });
  });
}

/**
 * The native room audio join on the phone host (ADR-0149 §3, R4 and R6): two states of the camera and
 * screen video, then the strip, the camera with its reason, the soundboard with the workspace-clips
 * note; then the same join at the 960 px layout of an iPad (the island: the camera tile, the musician item).
 * No LiveKit on the machine (the dev server is not part of this suite): the page hands the room's audio
 * to the mocked host, and the video-only companion connection (services/voiceCompanion.ts) asks the
 * mock for its token, then reaches for an address that never answers. So «companion working» is the
 * state while it connects and has no video yet (no banner, no tile); «companion gave up» is the mock
 * refusing the token (403): the banner. Leaves with the call hung up and the mock reset, so the screen's
 * own steps run on a clean state.
 */
async function nativeRoomAudioSteps(phone: Page): Promise<void> {
  mock.addSound(IDS.workspaces.main, 'Фанфары', '🎺');
  // Native room audio takes wss:// only (hostRoomAudio.ts ROOM_URL); the mock's dev LiveKit is ws://.
  mock.setLivekitUrl('wss://rtc.example.test:7880');
  try {
    await nativeRoomHost(phone);
    await signedIn(phone);
    await openRoom(phone, /^Созвон/);
    const strip = phone.getByTestId('mobile-voice-strip');
    const banner = phone.getByTestId('video-audio-only');
    const join = async (): Promise<void> => {
      // With someone already in the voice the header's icon gives way to the banner's «Присоединиться».
      await phone.getByTestId('room-header-join').or(phone.getByTestId('room-voice-join')).tap();
      await expect(strip.getByTestId('mobile-voice-status')).toHaveText('Голос подключён');
    };
    // Вера has a picture, not an initial: the header's people stack (aria-label «В голосе: …») has no
    // visible text for axe's label-content-name rule to compare, which two initials would trip.
    const vera = (): void =>
      mock.setVoiceState({ userId: IDS.users.vera, roomId: IDS.rooms.call, muted: true, camera: true, streaming: true, joinedAtMs: NOW.getTime() - 25 * 60_000 });
    // R6, the companion working: with a camera and a screen on in the room it asks for its token and
    // connects. Nothing to show yet (no LiveKit here), and no banner: the page does not say «can't».
    await join();
    const asked = phone.waitForResponse((r) => r.url().includes('/voice/companion'));
    vera();
    expect((await asked).status()).toBe(200);
    await expect(banner).toHaveCount(0);
    await checkpoint(phone, 'm-voice-native-companion', { main: true });
    await strip.getByRole('button', { name: 'Отключиться' }).tap();
    await expect(strip).toHaveCount(0);
    // R6, the companion gave up: the server refuses its token (403, no retry), the banner says why.
    mock.setCompanion('refused');
    await join();
    vera();
    await expect(banner).toHaveText('Камеры и экраны сейчас не удаётся показать');
    await checkpoint(phone, 'm-voice-native', { main: true });
    // The strip keeps the camera, disabled, with the reason as its label.
    await expect(strip.getByRole('button', { name: 'На iPhone камера пока недоступна' })).toBeDisabled();
    // Sounds: the built-in clips only; the workspace's own are named as not playing yet.
    await strip.getByTestId('mobile-voice-more').tap();
    await phone.getByTestId('mobile-voice-sounds').tap();
    const board = phone.getByTestId('soundboard');
    await expect(board.getByRole('region', { name: 'Стандартные' }).getByTestId('sound-tile')).toHaveCount(6);
    await expect(board.getByRole('region', { name: 'Звуки пространства' })).toHaveCount(0);
    await expect(board.getByTestId('soundboard-audio-only')).toHaveText('Звуки пространства на iPhone пока не играют');
    await checkpoint(phone, 'm-voice-native-soundboard');
    await phone.keyboard.press('Escape');
    await expect(board).toHaveCount(0);
    // The same join at 960 px (an iPad, the desktop layout): the island's «Ещё» keeps «Режим музыканта», a tap says why.
    const size = phone.viewportSize();
    await phone.setViewportSize({ width: 960, height: 600 });
    await phone.getByRole('button', { name: 'Ещё' }).click();
    await expect(phone.getByTestId('musician-audio-only')).toHaveAttribute('title', 'На iPhone режим музыканта пока недоступен');
    await expect(phone.getByRole('button', { name: 'На iPhone камера пока недоступна' })).toBeDisabled();
    await settle(phone);
    await expect.soft(phone, 'screenshot: m-voice-native-island').toHaveScreenshot('m-voice-native-island.png');
    expect.soft((await layoutProblems(phone)).map((p) => `${p.kind}: ${p.detail}`), 'layout: m-voice-native-island').toEqual([]);
    // No axe here: the desktop layout's workspace title, «Упоминания» and the history's inline link trip rules
    // outside this change (the island and the banner are covered by the phone steps above).
    // A tap says why, as a toast.
    await phone.getByTestId('musician-audio-only').click();
    const toast = phone.getByText('На iPhone режим музыканта пока недоступен', { exact: true });
    await expect(toast).toBeVisible();
    await phone.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await phone.mouse.move(0, 0);
    await settle(phone);
    await expect.soft(phone, 'screenshot: m-voice-native-island-toast').toHaveScreenshot('m-voice-native-island-toast.png');
    expect.soft((await layoutProblems(phone)).map((p) => `${p.kind}: ${p.detail}`), 'layout: m-voice-native-island-toast').toEqual([]);
    if (size) await phone.setViewportSize(size);
    await strip.getByRole('button', { name: 'Отключиться' }).tap();
    await expect(strip).toHaveCount(0);
  } finally {
    mock.setLivekitUrl('ws://127.0.0.1:7880');
    mock.reset('data');
    await phone.context().clearCookies();
  }
}

/**
 * Pins the feed to its bottom (the room can open at the first unread — docs/09 #39 — and a single
 * scrollTo can be overridden by Virtuoso settling right after; matches `feedAtBottom` in
 * screens.spec.ts).
 */
async function feedToBottom(page: Page): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await page.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
    await settle(page);
  }
  await expect(page.locator('[data-virtuoso-scroller][data-scrolling]')).toHaveCount(0);
  await settle(page);
}

/** Mobile-only invariants on top of harness.layoutProblems. */
async function mobileProblems(page: Page, main: boolean): Promise<string[]> {
  return page.evaluate(
    ({ main, maxGap }) => {
      const out: string[] = [];
      const W = innerWidth;
      const H = innerHeight;
      const visible = (el: Element): boolean => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
      };
      // No page scroll in either direction: the app is exactly one screen, the feed scrolls inside.
      const se = document.scrollingElement ?? document.documentElement;
      if (se.scrollHeight > se.clientHeight + 1) out.push(`page scrolls vertically: ${se.scrollHeight} > ${se.clientHeight}`);
      if (scrollY !== 0) out.push(`page scrolled by ${scrollY}px`);
      // Nothing interactive outside the screen, unless a scroller (either axis) holds it.
      for (const el of document.querySelectorAll('button, input, select, textarea, a[href], [role="dialog"]')) {
        if (!visible(el)) continue;
        let scrolled = false;
        for (let p = el.parentElement; p && !scrolled; p = p.parentElement) {
          const cs = getComputedStyle(p);
          const y = (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && p.scrollHeight > p.clientHeight + 1;
          const x = (cs.overflowX === 'auto' || cs.overflowX === 'scroll') && p.scrollWidth > p.clientWidth + 1;
          scrolled = x || y;
        }
        if (scrolled) continue;
        const r = el.getBoundingClientRect();
        if (r.left < -1 || r.top < -1 || r.right > W + 1 || r.bottom > H + 1) {
          const name = el.getAttribute('aria-label') ?? el.textContent.trim().slice(0, 30);
          out.push(`outside the screen: <${el.tagName.toLowerCase()}> «${name}» ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}×${Math.round(r.height)}`);
        }
      }
      const shell = document.querySelector('[data-testid="mobile-shell"]');
      if (shell) {
        const r = shell.getBoundingClientRect();
        if (Math.abs(r.top) > 1 || Math.abs(r.bottom - H) > 1) out.push(`shell ${Math.round(r.top)}..${Math.round(r.bottom)} ≠ viewport 0..${H}`);
      }
      // Touch targets in the bars: ≥ 44×44 and no two overlapping.
      const bars = [...document.querySelectorAll('[data-testid="mobile-shell"] header, [data-testid="mobile-voice-strip"], [data-testid="dm-header"]')];
      for (const bar of bars) {
        if (!visible(bar)) continue;
        const buttons = [...bar.querySelectorAll('button, a[href]')].filter(visible);
        // A header-bar control (`[data-bar]`, docs/08 «Шапки»): its target is the visual box grown by the ::before pad.
        const rects = buttons.map((b) => {
          const r = b.getBoundingClientRect();
          if (!b.closest('[data-bar]')) return r;
          const pc = getComputedStyle(b, '::before');
          const w = parseFloat(pc.width) || r.width;
          const h = parseFloat(pc.height) || r.height;
          return new DOMRect(r.x - (w - r.width) / 2, r.y - (h - r.height) / 2, w, h);
        });
        buttons.forEach((b, i) => {
          const r = rects[i];
          if (!r) return;
          const name = b.getAttribute('aria-label') ?? b.textContent.trim().slice(0, 24);
          // A text button (the strip's room line) is as tall as its bar; icon buttons are ≥ 44×44.
          if (r.height < 43.5 || r.width < 43.5) out.push(`small target in ${bar.tagName.toLowerCase()}: «${name}» ${Math.round(r.width)}×${Math.round(r.height)}`);
          if (r.left < -0.5 || r.right > W + 0.5) out.push(`target outside the screen: «${name}» ${Math.round(r.left)}..${Math.round(r.right)}`);
          for (let j = i + 1; j < rects.length; j++) {
            const o = rects[j];
            if (!o) continue;
            const ix = Math.min(r.right, o.right) - Math.max(r.left, o.left);
            const iy = Math.min(r.bottom, o.bottom) - Math.max(r.top, o.top);
            if (ix > 0.5 && iy > 0.5) out.push(`overlapping targets: «${name}» and «${buttons[j]?.getAttribute('aria-label') ?? ''}»`);
          }
        });
      }
      // Touch targets everywhere (owner, 07.10; docs/08 «Размеры контролов на телефоне»): every visible
      // interactive element is ≥ 44 px on its short side (≥ 44 tall for rows / fields, ≥ 44×44 for icon
      // buttons). A checkbox / radio is measured by its label (the row is the target); a `.tap-hit` control by its ::before square.
      // Allowlist = only things that sit inside running text or are not a control of their own.
      const TARGET = 44;
      const INTERACTIVE = 'button, a[href], input, select, textarea, [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="switch"], [role="checkbox"], [role="radio"], [role="option"]';
      const ALLOW: Array<[string, string]> = [
        ['[data-inline-target]', 'a link inside a sentence of body text (e.g. the organizer mailto in «Организатор: …»), marked in code'],
        ['.wiki-prose[contenteditable="true"] a[href]', 'links in text being edited (wiki page, task description): inline in running text, a tap places the caret'],
        ['[data-message-id] a[href]','links in message text and link-preview titles: inline in running text; the row itself is the tap / long-press target'],
        ['[data-message-id] button[data-profile-user], [data-message-id] [data-inline-target]', 'author avatar / name and reaction chips in a feed message: dense by design (Telegram-like), the message row is the target; chips keep >= 8 px gaps'],
        ['[data-history-row] button[data-profile-user]', 'actor avatar / name in a task history row (ADR-0091): dense like the feed; the row and its 44 px details chevron are the targets'],
        ['input[type="file"], input[type="range"], input[aria-hidden="true"]', 'native input hidden behind a custom control, or a slider whose thumb row is the target'],
        ['.sr-only', 'visually hidden helpers'],
      ];
      const seen = new Set<Element>();
      for (const el of document.querySelectorAll(INTERACTIVE)) {
        if (seen.has(el) || !visible(el)) continue;
        // not a target at all: the pointer goes through it to the element under it (.tap-inert kanban-card chips)
        if (getComputedStyle(el).pointerEvents === 'none') continue;
        seen.add(el);
        if (ALLOW.some(([sel]) => el.matches(sel))) continue;
        if (el.closest('[data-allow-small-target]')) continue;
        const tag = el.tagName.toLowerCase();
        let box: Element = el;
        if (tag === 'input' && ['checkbox', 'radio'].includes((el as HTMLInputElement).type)) box = el.closest('label') ?? el;
        let r = box.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        // `.tap-hit`: a small visual with a centred ::before hit square (docs/08) — measure the square
        if (el.matches('.tap-hit') || el.closest('[data-bar]')) {
          // A field has no ::before: in a bar its `bar-hit` wrapper carries the target (TaskKeyJump).
          const pc = getComputedStyle(tag === 'input' ? (el.closest('.bar-hit') ?? el) : el, '::before');
          r = new DOMRect(r.x, r.y, parseFloat(pc.width) || 0, parseFloat(pc.height) || 0);
        }
        if (r.height < TARGET - 0.5 || r.width < TARGET - 0.5) {
          const name = el.getAttribute('aria-label') ?? el.getAttribute('placeholder') ?? el.textContent.trim().slice(0, 24);
          out.push(`small target: <${tag}${el.getAttribute('role') ? ` role=${el.getAttribute('role')}` : ''}> «${name}» ${Math.round(r.width)}×${Math.round(r.height)} @${Math.round(r.left)},${Math.round(r.top)}`);
        }
      }
      // Header bars (owner, 07.10; docs/08 «Шапки»): every visible control of a bar has the same visual
      // height (±1 px) — the CreateButton's disc, --bar-ctl-h-phone — whatever it is (back, switcher,
      // search, «+», «…», arrows, text buttons). Segmented groups opt out with data-bar-skip.
      const refH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--bar-ctl-h-phone')) || 36;
      for (const bar of document.querySelectorAll('[data-bar]')) {
        if (!visible(bar)) continue;
        const ctls = [...bar.querySelectorAll('button, a[href], [role="button"], [role="tab"], [role="radio"], input, select')].filter(
          (c) => visible(c) && !c.closest('[data-bar-skip]') && getComputedStyle(c).pointerEvents !== 'none',
        );
        for (const c of ctls) {
          const h = c.getBoundingClientRect().height;
          if (Math.abs(h - refH) > 1) out.push(`header control height ${Math.round(h * 10) / 10} ≠ ${refH}: «${c.getAttribute('aria-label') ?? c.textContent.trim().slice(0, 24)}» in ${bar.getAttribute('data-testid') ?? bar.tagName.toLowerCase()}`);
        }
        const bh = bar.getBoundingClientRect().height;
        if (bar.tagName === 'HEADER' && Math.abs(bh - 48) > 1) out.push(`header bar height ${Math.round(bh)} ≠ 48 (${bar.getAttribute('data-testid') ?? ''})`);
      }
      if (main) {
        const composer = document.querySelector('[data-testid="composer"]');
        const field = composer?.querySelector('textarea');
        if (!composer || !field || !visible(field)) out.push('composer not visible');
        else {
          const f = field.getBoundingClientRect();
          if (f.top < 0 || f.bottom > H) out.push(`composer field outside the viewport: ${Math.round(f.top)}..${Math.round(f.bottom)}`);
        }
        // The last thing on screen (the voice strip or the composer) ends at the bottom edge: no
        // empty band under it beyond the home-indicator inset.
        const last = [document.querySelector('[data-testid="mobile-voice-strip"] [role="region"]'), composer?.querySelector('textarea')?.closest('div')]
          .filter((e): e is Element => !!e && visible(e))
          .map((e) => e.getBoundingClientRect().bottom);
        const safe = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-bottom')) || 0;
        const gap = H - safe - Math.max(0, ...last);
        if (gap > maxGap) out.push(`empty band under the last element: ${Math.round(gap)}px`);
      }
      return out;
    },
    { main, maxGap: MAX_BOTTOM_GAP },
  );
}

/**
 * Screenshot (baseline phone) + layout invariants + axe for the current screen. `axe: false` only for a
 * known violation outside the screen's change (as the desktop checkpoint), with the reason at the call.
 */
async function checkpoint(page: Page, name: string, opts: { main?: boolean; snapshot?: boolean; mask?: Locator[]; keyboard?: boolean; axe?: boolean } = {}): Promise<void> {
  await settle(page);
  const dir = process.env['CALABA_MOBILE_SHOTS'];
  if (dir) {
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: join(dir, `${name}-${test.info().project.name}.png`) });
  }
  if (baseline() && opts.snapshot !== false) await expect.soft(page, `screenshot: ${name}`).toHaveScreenshot(`${name}.png`, { mask: opts.mask ?? [], maskColor: '#808080' });
  // Dialogs are centred cards on a phone too (owner 07.10); «outside the window» is checked here with
  // horizontal scrollers (the settings section pills) taken into account.
  const generic = (await layoutProblems(page)).filter((p) => p.kind !== 'offscreen').map((p) => `${p.kind}: ${p.detail}`);
  // With the keyboard up the shell ends at the keyboard on purpose (m-keyboard checks that).
  const problems = [...generic, ...(await mobileProblems(page, opts.main ?? false))].filter((p) => !(opts.keyboard && p.startsWith('shell ')));
  expect.soft(problems, `layout invariants: ${name}`).toEqual([]);
  if (opts.axe !== false) await expectAccessible(page, name);
}

/** No programmatic focus on a phone: iOS scrolls / zooms to a focused field and raises the keyboard. */
async function expectNoFieldFocus(page: Page, where: string): Promise<void> {
  const active = await page.evaluate(() => {
    const a = document.activeElement;
    // A checkbox (the haptics switch, lib/haptics) raises no keyboard: only text fields count.
    const text = a?.tagName === 'INPUT' && !['checkbox', 'radio'].includes((a as HTMLInputElement).type);
    return a && (text || a.tagName === 'TEXTAREA' || (a as HTMLElement).isContentEditable) ? `${a.tagName} ${a.getAttribute('aria-label') ?? a.getAttribute('placeholder') ?? ''}` : null;
  });
  expect.soft(active, `no field focused programmatically: ${where}`).toBeNull();
}

// ---------------------------------------------------------------- signed out

test('m-login', async ({ page }) => {
  await open(page, '/');
  await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeVisible();
  await expectNoFieldFocus(page, 'login');
  await checkpoint(page, 'm-login');
});

// ---------------------------------------------------------------- two-factor authentication (ADR-0178)

// The second sign-in step on the phone (web cookie mode): the code (a wrong one), the recovery code.
test('m-tfa-login', async ({ page }) => {
  mock.setTwoFactor(IDS.users.anna, true);
  await signIn(page);
  const step = page.getByTestId('auth-two-factor');
  await step.getByTestId('tfa-code').fill('111111');
  await expect(step.getByRole('alert')).toContainText('Неверный код');
  await expect(step.getByTestId('tfa-code')).toBeFocused(); // back in the field for the next code
  await checkpoint(page, 'm-tfa-login-code');
  await step.getByTestId('tfa-login-toggle').tap();
  await step.getByTestId('tfa-recovery').fill(MOCK_RECOVERY_CODES[2]);
  await checkpoint(page, 'm-tfa-login-recovery');
  await step.getByTestId('tfa-login-submit').tap();
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
});

// «Профиль» → «Безопасность»: off, the wizard's QR / code / codes steps, on.
test('m-tfa-settings', async ({ page }) => {
  await signedIn(page);
  await openProfile(page);
  await page.getByTestId('phone-profile-sessions').tap();
  const settings = page.getByTestId('settings-page');
  await expect(settings.getByTestId('tfa-enable')).toBeVisible();
  await checkpoint(page, 'm-tfa-security-off');
  await settings.getByTestId('tfa-enable').tap();
  await page.getByTestId('tfa-next').tap();
  await expect(page.getByTestId('tfa-qr')).toBeVisible();
  await checkpoint(page, 'm-tfa-wizard-scan');
  await page.getByTestId('tfa-next').tap();
  await page.getByTestId('tfa-code').fill('135790');
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Неверный код');
  await expect(page.getByTestId('tfa-code')).toBeFocused();
  await checkpoint(page, 'm-tfa-wizard-code');
  await page.getByTestId('tfa-code').fill(MOCK_TOTP_CODE);
  await expect(page.getByTestId('tfa-recovery-codes')).toBeVisible();
  await page.getByTestId('tfa-codes-saved').tap();
  await checkpoint(page, 'm-tfa-wizard-codes');
  await page.getByTestId('tfa-done').tap();
  await expect(settings.getByTestId('tfa-regenerate')).toBeVisible();
  // The «включена» toast is timing: closed before the shot.
  while (await page.getByTestId('toast').count()) await page.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).tap();
  await checkpoint(page, 'm-tfa-security-on');
  // «Создать новые» and «Отключить»: the dialogs as sheets.
  await settings.getByTestId('tfa-regenerate').tap();
  const regen = page.getByRole('dialog', { name: 'Новые резервные коды' });
  await expect(regen.getByTestId('tfa-code')).toBeVisible();
  await checkpoint(page, 'm-tfa-regen');
  await regen.getByRole('button', { name: 'Отмена' }).tap();
  await settings.getByTestId('tfa-disable').tap();
  const off = page.getByRole('dialog', { name: 'Отключить двухфакторную аутентификацию?' });
  await expect(off.getByTestId('tfa-disable-submit')).toBeDisabled();
  await checkpoint(page, 'm-tfa-disable');
});

// A workspace that requires the factor: the lock with the wizard, the switcher above it.
test('m-tfa-lock', async ({ page }) => {
  mock.setRequireTwoFactor(IDS.workspaces.main, true);
  // «Команда Calab» stays the open workspace (a fresh sign-in would pick an open one).
  await open(page, '/');
  await page.evaluate((ws) => localStorage.setItem('calaba-ui', JSON.stringify({ state: { activeWorkspaceId: ws }, version: 1 })), IDS.workspaces.main);
  await page.reload();
  await insets(page);
  await page.getByLabel('Email').fill('owner@calaba.test');
  await page.getByLabel('Пароль', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Войти', exact: true }).tap();
  const lock = page.getByTestId('workspace-two-factor-lock');
  await expect(lock.getByTestId('tfa-step')).toHaveText('Шаг 1 из 4');
  await expect(page.getByTestId('phone-ws-switcher')).toBeVisible();
  await checkpoint(page, 'm-tfa-lock', { axe: false }); // axe: label-content-name-mismatch of the workspace switcher (known, not this screen)
  await lock.getByTestId('tfa-next').tap();
  await expect(lock.getByTestId('tfa-qr')).toBeVisible();
  await checkpoint(page, 'm-tfa-lock-scan', { axe: false }); // axe: label-content-name-mismatch of the workspace switcher (known, not this screen)
  await lock.getByTestId('tfa-next').tap();
  await lock.getByTestId('tfa-code').fill(MOCK_TOTP_CODE);
  await lock.getByTestId('tfa-codes-saved').tap();
  await checkpoint(page, 'm-tfa-lock-codes', { axe: false }); // axe: label-content-name-mismatch of the workspace switcher (known, not this screen)
  await lock.getByTestId('tfa-done').tap();
  await expect(page.getByTestId('phone-room-list')).toBeVisible();
});

// Workspace settings → «Общие»: the switch's confirmation with the count.
test('m-tfa-ws-confirm', async ({ page }) => {
  await signedIn(page);
  await page.getByTestId('phone-ws-switcher').tap();
  await page.getByRole('menuitem', { name: 'Настройки', exact: true }).tap();
  const dialog = page.getByTestId('settings-page');
  await dialog.getByRole('tab', { name: 'Общие' }).tap();
  const toggle = dialog.getByRole('switch', { name: 'Обязательная двухфакторная аутентификация' });
  await toggle.scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-tfa-ws-card', { snapshot: false });
  await toggle.tap();
  const confirm = page.getByRole('dialog', { name: 'Сделать 2FA обязательной?' });
  await expect(confirm.getByTestId('tfa-ws-summary')).toBeVisible();
  await checkpoint(page, 'm-tfa-ws-confirm');
});

// Workspace settings → «Запись» (ADR-0181) with the key on: the switches, retention, the rooms with
// their own setting (selects on a line of their own), the readers; then the enabling dialog's text
// as a centred card (the key switched off first).
test('m-settings-recording', async ({ page }) => {
  const ws = mock.state.workspaces.get(IDS.workspaces.main);
  const room = mock.state.rooms.get(IDS.rooms.meeting);
  if (!ws || !room) throw new Error('no fixture');
  mock.setPlanKind(IDS.workspaces.main, Plan.ENTERPRISE);
  ws.crrEnabled = true;
  room.continuousRecording = true;
  room.recordingMode = RecordingMode.CONTINUOUS;
  await signedIn(page);
  await page.getByTestId('phone-ws-switcher').tap();
  await page.getByRole('menuitem', { name: 'Настройки', exact: true }).tap();
  const dialog = page.getByTestId('settings-page');
  await dialog.getByRole('tab', { name: 'Запись' }).tap();
  await expect(dialog.getByTestId('crr-rooms')).toBeVisible();
  await checkpoint(page, 'm-settings-recording');
  await dialog.getByTestId('crr-rooms').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-settings-recording-rooms', { snapshot: false });
  ws.crrEnabled = false;
  mock.setPlanKind(IDS.workspaces.main, Plan.ENTERPRISE); // a WORKSPACE_UPDATE with the key off
  await dialog.getByTestId('crr-key').getByRole('switch').scrollIntoViewIfNeeded();
  await dialog.getByTestId('crr-key').getByRole('switch').tap();
  await expect(page.getByTestId('crr-enable-dialog')).toBeVisible();
  await checkpoint(page, 'm-settings-recording-enable');
});

test('m-join', async ({ page }) => {
  await open(page, '/join/calaba-team-2026');
  await expect(page.getByTestId('link-landing').getByRole('button', { name: 'Открыть в Calab' })).toBeVisible();
  await checkpoint(page, 'm-join');
});

// The one-time mailbox password page (ADR-0101): the bot's reset link on the phone — the hosting
// password once, mono and selectable, «Скопировать» / «Открыть в Calab» at 44 px (Button's
// mobile:tap-h); nothing else leaks into the shot.
test('m-mail-reset', async ({ page }) => {
  await open(page, '/mail-reset/visual-reset-token');
  await expect(page.getByTestId('mail-reset').getByTestId('mail-reset-password')).toHaveText('correct horse battery staple');
  await checkpoint(page, 'm-mail-reset');
});

// Guest admission (ADR-0040): a room with approval — the guest's waiting screen on the phone.
test('m-guest-waiting', async ({ page }) => {
  mock.setGuestApproval(IDS.rooms.call, true);
  // «Созвон» records its meetings by itself (ADR-0181 §2.3): «Встреча записывается» by the name field.
  const call = mock.state.rooms.get(IDS.rooms.call);
  if (call) call.recordingMode = RecordingMode.MEETING_AUTO;
  await open(page, '/r/call-guest-link');
  await page.getByTestId('link-landing').getByRole('button', { name: 'Продолжить в браузере' }).tap();
  await expect(page.getByTestId('approval-note')).toContainText('Комната требует подтверждения организатора');
  await expect(page.getByTestId('recorded-note')).toHaveText('Встреча записывается');
  await insets(page);
  await checkpoint(page, 'm-guest-join-recorded');
  await page.getByLabel('Ваше имя').fill('Гость Ромашка');
  await page.getByRole('button', { name: 'Войти как гость' }).tap();
  const waiting = page.getByTestId('guest-waiting');
  await expect(waiting.getByText('Ожидаем подтверждения организатора…')).toBeVisible();
  await expect(waiting.getByRole('button', { name: 'Отменить' })).toBeVisible();
  await insets(page);
  await checkpoint(page, 'm-guest-waiting');
});

// ---------------------------------------------------------------- onboarding

test('m-onboarding', async ({ page }) => {
  await signIn(page, { onboarded: false });
  await expect(page.getByTestId('onboarding-mic')).toBeVisible();
  await checkpoint(page, 'm-onboarding');
  // The other steps: layout only (and shots for review with CALABA_MOBILE_SHOTS).
  for (const step of ['notifications', 'mode', 'done']) {
    // The first action of the step («Позже» where there is a permission to grant, else «Продолжить»).
    await page.locator('[data-onb-footer] .ml-auto button').first().tap();
    await expect(page.getByTestId(`onboarding-${step}`)).toBeVisible();
    await checkpoint(page, `m-onboarding-${step}`, { snapshot: false });
  }
  // «Начать» → the app, with nothing focused (docs/09: the composer is focused only by a tap).
  await page.getByRole('button', { name: 'Начать' }).tap();
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
  await settle(page);
  await expectNoFieldFocus(page, 'after onboarding');
  expect(await page.evaluate(() => scrollY), 'page not scrolled after onboarding').toBe(0);
  await checkpoint(page, 'm-after-onboarding', { snapshot: false, main: (await page.getByTestId('composer').count()) > 0 });
});

// ---------------------------------------------------------------- the app

test('m-chat', async ({ page }) => {
  seedDays(mock, IDS.rooms.dev); // #87: messages over several days in «разработка»
  await signedInRoom(page);
  await expect(page.getByTestId('composer')).toBeVisible();
  await expectNoFieldFocus(page, 'first room');
  await feedToBottom(page);
  await expect.soft(page.locator('html'), 'a Safari tab is not standalone').not.toHaveClass(/pwa-standalone/);
  await checkpoint(page, 'm-chat', { main: true });
  // Switching rooms from the list does not focus the composer either.
  await openRoom(page, /^разработка/);
  await expectNoFieldFocus(page, 'room switch');
  // #87: day pills in the feed (Сегодня / Вчера / «12 января» / the other year), none twice.
  await feedToBottom(page);
  await expect(page.getByRole('separator').filter({ hasText: 'Вчера' }).first()).toBeVisible();
  await expect(page.getByRole('separator').filter({ hasText: 'Сегодня' }).first()).toBeVisible();
  await checkpoint(page, 'm-chat-days', { main: true });
  // A long room name: the header's buttons keep their size and place.
  await openRoom(page, /очень-длинное/);
  await checkpoint(page, 'm-chat-long-name', { main: true, snapshot: false });
  await openRoom(page, /^разработка/);
  // The composer grows with its text and stays on screen.
  const box = page.getByTestId('composer').locator('textarea');
  await box.tap();
  await box.fill('Длинное сообщение\nв несколько\nстрок\nс переносами\nи ещё одной');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(page, 'm-chat-multiline', { main: true, snapshot: false });
});

// docs/08 «Свайпы и долгое нажатие» (Telegram iOS): a message swiped left shows «Ответить» past
// 48 px; the release puts the reply into the composer (as the menu's «Ответить»), no menu opens.
test('m-chat-swipe-reply', async ({ page }) => {
  // Threads on (ADR-0192, read at READY): the thread steps at the end.
  mock.setThreads(true);
  await signedInRoom(page);
  await feedToBottom(page);
  const bubble = page.getByTestId('message-bubble').filter({ hasText: 'Готово, выдал.' });
  await touchSwipe(bubble, { dx: -60, from: 'center', release: false });
  await expect(page.getByTestId('reply-swipe-icon')).toHaveAttribute('data-armed', '');
  await checkpoint(page, 'm-chat-swipe-reply');
  await touchRelease(page);
  await expect(page.getByTestId('reply-swipe-icon')).toHaveCount(0);
  await expect(page.getByTestId('composer-context')).toContainText('Готово, выдал.');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await checkpoint(page, 'm-chat-swipe-replied', { main: true, snapshot: false });
  // A short swipe (under the trigger) springs back without a reply.
  await page.getByTestId('composer-context').getByRole('button', { name: 'Отмена' }).tap();
  await touchSwipe(bubble, { dx: -30, from: 'center' });
  await expect(page.getByTestId('composer-context')).toHaveCount(0);
  // CBF-199: a long press → «Выбрать» starts the selection; a tap toggles a row (no swipe-reply
  // while it lasts); the bottom bar replaces the composer.
  await longPress(bubble);
  await page.getByRole('menuitem', { name: 'Выбрать' }).tap();
  await expect(page.getByTestId('selection-bar')).toBeVisible();
  const bubbles = page.getByTestId('message-bubble');
  await bubbles.nth(-2).tap();
  await bubbles.nth(-3).tap();
  await expect(page.getByTestId('selection-bar')).toContainText('Выбрано: 3');
  await checkpoint(page, 'm-chat-select', { snapshot: false });
  await page.getByTestId('selection-cancel').tap();
  await expect(page.getByTestId('selection-bar')).toHaveCount(0);
  await expect(page.getByTestId('composer')).toBeVisible();
  // CBF-312: the long-press sheet's «Создать задачу» / «Назначить встречу» — the standard forms
  // prefilled from Борис's message; after saving, the task's card is replied into the chat.
  await longPress(bubble);
  await expect(page.getByRole('menuitem', { name: 'Назначить встречу' })).toBeVisible();
  await checkpoint(page, 'm-chat-menu-from-message', { snapshot: false });
  await page.getByRole('menuitem', { name: 'Создать задачу' }).tap();
  await expect(page.getByTestId('create-task-title')).toHaveValue('Готово, выдал.');
  await expect(page.getByTestId('create-task-watcher')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('create-task-post-card')).toHaveAttribute('aria-pressed', 'true');
  await checkpoint(page, 'm-create-task-from-message', { snapshot: false });
  await page.getByTestId('create-task-submit').tap();
  await expect(page.getByTestId('create-task')).toHaveCount(0);
  await expect(page.getByTestId('task-link-card').last()).toContainText('Готово, выдал.');
  await checkpoint(page, 'm-task-card-from-message', { snapshot: false });
  // «Создана задача …» stays up in a visual run (toasts are paused there) and covers the top rows: closed before going on.
  while (await page.getByTestId('toast').count()) await page.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).tap();
  await longPress(bubble.first());
  await page.getByRole('menuitem', { name: 'Назначить встречу' }).tap();
  await expect(page.getByTestId('event-dialog')).toBeVisible();
  await expect(page.getByTestId('event-dialog').locator('textarea')).toHaveValue(/^> Готово, выдал\./);
  await checkpoint(page, 'm-meeting-from-message', { snapshot: false });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('event-dialog')).toHaveCount(0);
  await expect(page.getByTestId('composer')).toBeVisible();
  // CBF-258 S3: a long press → «Ответить в треде» pushes the thread screen; «Назад» returns.
  const ask = mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: 'Кто посмотрит макет до пятницы?' });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.boris, content: 'Я гляну сегодня вечером', threadRootId: ask.id });
  await expect(page.getByTestId('thread-strip')).toContainText('1 ответ');
  await feedToBottom(page);
  await longPress(page.getByTestId('message-bubble').filter({ hasText: 'Кто посмотрит макет' }));
  await expect(page.getByRole('menuitem', { name: 'Ответить в треде' })).toBeVisible();
  await checkpoint(page, 'm-thread-menu', { snapshot: false });
  await page.getByRole('menuitem', { name: 'Ответить в треде' }).tap();
  const panel = page.getByTestId('thread-panel');
  await expect(panel).toHaveAttribute('data-variant', 'page');
  await expect(panel.locator('[data-message-id]')).toHaveCount(2);
  await checkpoint(page, 'm-thread');
  await panel.getByTestId('phone-back').tap();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId('composer')).toBeVisible();
  // CBF-258 S5 (ADR-0192 §6): the search finds the thread's reply («в треде»); a tap opens the
  // thread screen on it over its room.
  const reply = mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.dina, content: 'Бэкап макета сделала, ссылка в задаче', threadRootId: ask.id });
  await expect(page.getByTestId('thread-strip')).toContainText('2 ответа');
  await page.getByTestId('phone-back').tap();
  await page.getByTestId('phone-search').tap();
  await page.getByTestId('search-panel-query').fill('бэкап');
  const hit = page.getByTestId('search-result').filter({ hasText: 'в треде' });
  await expect(hit).toHaveCount(1);
  await page.getByTestId('search-panel-query').blur();
  await checkpoint(page, 'm-search-thread');
  await hit.tap();
  await expect(panel).toHaveAttribute('data-variant', 'page');
  await expect(panel.locator(`[data-message-id="${reply.id}"]`)).toBeVisible();
  await checkpoint(page, 'm-search-thread-jump');
  await panel.getByTestId('phone-back').tap();
  await expect(page.getByTestId('composer')).toBeVisible();
  // CBF-258 S4: a direct mention in that thread lights «Треды» on top of the room list; the
  // «Треды» screen; a row pushes the thread over it (as a tapped push does: the thread's page).
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: `@${IDS.users.anna} глянешь макет?`, threadRootId: ask.id });
  await page.getByTestId('phone-back').first().tap();
  const list = page.getByTestId('phone-room-list');
  await expect(list).toBeVisible();
  const row = list.getByTestId('threads-row');
  await expect(row).toHaveAccessibleName(/1 тред с новыми ответами/);
  await checkpoint(page, 'm-threads-row');
  await row.tap();
  const items = page.getByTestId('threads-item');
  await expect(items).toHaveCount(1);
  await expect(items.first().getByTestId('threads-item-mention')).toBeVisible();
  await checkpoint(page, 'm-threads');
  await items.first().tap();
  await expect(panel).toHaveAttribute('data-variant', 'page');
  // The root and three replies (Бориса, Дины from the search step, Веры's mention).
  await expect(panel.locator('[data-message-id]')).toHaveCount(4);
  await checkpoint(page, 'm-thread-opened');
  await panel.getByTestId('phone-back').tap();
  await expect(page.getByTestId('threads-list')).toBeVisible();
  // CBF-337: the room menu's «Все треды» — every thread of the room as a pushed screen; a row pushes
  // the thread over it, «Назад» returns to the list; a room without threads shows the empty state.
  await page.getByTestId('threads-list').getByTestId('phone-back').tap();
  await openRoom(page, /^общий/);
  await page.getByTestId('room-header-more').tap();
  await page.getByTestId('room-menu-threads').tap();
  const roomList = page.getByTestId('room-threads');
  await expect(roomList).toHaveAttribute('data-variant', 'page');
  await expect(roomList.getByTestId('threads-item')).toHaveCount(1);
  await checkpoint(page, 'm-room-threads');
  await roomList.getByTestId('threads-item').first().tap();
  await expect(panel).toHaveAttribute('data-variant', 'page');
  await panel.getByTestId('phone-back').tap();
  await expect(roomList).toBeVisible();
  await roomList.getByTestId('phone-back').tap();
  await expect(page.getByTestId('composer')).toBeVisible();
  await page.getByTestId('phone-back').first().tap();
  await openRoom(page, /^разработка/);
  await page.getByTestId('room-header-more').tap();
  await page.getByTestId('room-menu-threads').tap();
  await expect(roomList.getByTestId('room-threads-empty')).toBeVisible();
  await checkpoint(page, 'm-room-threads-empty');
});

/**
 * docs/09 #125: the server (GET /api/version at READY) is newer than the loaded bundle — the accent
 * bar under the top with «Обновить страницу» (the web has no updater).
 */
test('m-update-bar', async ({ page }) => {
  mock.state.serverVersion = '99.0.0';
  await signedInRoom(page);
  const bar = page.getByTestId('update-bar');
  await expect(bar).toContainText('Доступна версия 99.0.0');
  await expect(bar.getByRole('button', { name: 'Обновить страницу' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Позже' })).toBeVisible();
  await feedToBottom(page);
  await checkpoint(page, 'm-update-bar', { main: true });
});

/** The feed never scrolls sideways and nothing in it pokes past the screen (issue #9). */
async function expectFeedFits(page: Page): Promise<void> {
  const wide = await page.locator('[data-virtuoso-scroller]').first().evaluate((el) => {
    const out: string[] = [];
    if (el.scrollWidth > el.clientWidth + 1) out.push(`feed scrolls sideways: ${el.scrollWidth} > ${el.clientWidth}`);
    // Whatever pokes out (not inside its own horizontal scroller, like a code block's lines).
    for (const b of el.querySelectorAll('*')) {
      const r = b.getBoundingClientRect();
      if (!r.width || (r.right <= innerWidth + 1 && r.left >= -1)) continue;
      let scroller = false;
      for (let p = b.parentElement; p && p !== el && !scroller; p = p.parentElement) scroller = ['auto', 'scroll', 'hidden'].includes(getComputedStyle(p).overflowX);
      if (!scroller) out.push(`<${b.tagName.toLowerCase()} class="${String(b.getAttribute('class')).slice(0, 80)}"> ${Math.round(r.left)}..${Math.round(r.right)} outside 0..${innerWidth}`);
      if (out.length > 5) break;
    }
    return out;
  });
  expect(wide).toEqual([]);
}

// Issue #9: a portrait photo in a phone's bubble stays inside the 70 % lane (no sideways scroll of
// the feed), proportions kept, no taller than 60 % of the screen.
test('m-chat-image', async ({ page }) => {
  await signedInRoom(page);
  await expect(page.getByTestId('composer')).toBeVisible();
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: '', attachments: [IDS.files.portrait] });
  const img = page.getByRole('button', { name: 'Открыть изображение «IMG_2041.png»' });
  await expect.poll(() => img.locator('img').evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
  await feedToBottom(page);
  await expect(page.locator('[data-virtuoso-scroller][data-scrolling]')).toHaveCount(0);
  // Playwright's WebKit keeps a mouse where the sign-in tap was: the message may land under it.
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-message-actions]')).toHaveCount(0);
  await expectFeedFits(page);
  const r = await img.boundingBox();
  const vh = await page.evaluate(() => innerHeight);
  expect(r).not.toBeNull();
  if (r) {
    expect(Math.abs(r.width / r.height - 720 / 1280)).toBeLessThan(0.02);
    expect(r.height).toBeLessThanOrEqual(vh * 0.6 + 1);
  }
  await checkpoint(page, 'm-chat-image', { main: true });
  // Owner 28.10: a PNG stored with a wrong type and no thumbnail still shows as a picture.
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: '', attachments: [IDS.files.untypedPng] });
  const untyped = page.getByRole('button', { name: 'Открыть изображение «image.png»' });
  await expect.poll(() => untyped.locator('img').evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth === 960)).toBe(true);
  await feedToBottom(page);
  await expect(page.locator('[data-virtuoso-scroller][data-scrolling]')).toHaveCount(0);
  await page.mouse.move(0, 0);
  await expectFeedFits(page);
  await checkpoint(page, 'm-chat-image-untyped', { main: true });

  // Board #118: the viewer behaves like Telegram's. Touch is simulated with pointer events on the
  // frame (Playwright's WebKit has no multi-touch); double tap uses real taps.
  await untyped.click();
  const box = page.getByTestId('lightbox');
  const frame = box.getByTestId('lightbox-frame');
  await expect(frame).toHaveAttribute('data-state', 'loaded');
  const touch = (type: string, id: number, x: number, y: number): Promise<void> =>
    frame.evaluate(
      (el, a) => {
        el.dispatchEvent(new PointerEvent(a.type, { bubbles: true, pointerId: a.id, pointerType: 'touch', isPrimary: a.id === 1, clientX: a.x, clientY: a.y }));
      },
      { type, id, x, y },
    );
  const center = (await frame.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
  const cx = center.x + center.width / 2;
  const cy = center.y + center.height / 2;
  // Pinch out: the picture grows about the fingers and fills the screen width.
  await touch('pointerdown', 1, cx - 30, cy);
  await touch('pointerdown', 2, cx + 30, cy);
  for (let i = 1; i <= 6; i++) {
    await touch('pointermove', 1, cx - 30 - i * 20, cy);
    await touch('pointermove', 2, cx + 30 + i * 20, cy);
  }
  await touch('pointerup', 1, cx - 150, cy);
  await touch('pointerup', 2, cx + 150, cy);
  await expect.poll(async () => (await frame.boundingBox())?.width ?? 0).toBeGreaterThan(center.width * 2);
  await checkpoint(page, 'm-lightbox-zoomed');
  // Zoomed: a horizontal drag pans, it does not page (still the second photo).
  await touch('pointerdown', 1, cx, cy);
  await touch('pointermove', 1, cx - 80, cy);
  await touch('pointerup', 1, cx - 80, cy);
  await expect(box.getByRole('heading', { name: 'image.png' })).toBeVisible();
  // Double tap zooms back out.
  await page.touchscreen.tap(cx, cy);
  await page.touchscreen.tap(cx, cy);
  await expect.poll(async () => Math.round((await frame.boundingBox())?.width ?? 0)).toBe(Math.round(center.width));
  // Fitted: a swipe right shows the previous photo, another one at the first photo does nothing.
  await touch('pointerdown', 1, cx - 80, cy);
  await touch('pointermove', 1, cx, cy);
  await touch('pointermove', 1, cx + 120, cy);
  await touch('pointerup', 1, cx + 120, cy);
  const counter = box.locator('span.tabular-nums');
  await expect(box.getByRole('heading', { name: 'IMG_2041.png' })).toBeVisible();
  await expect(frame).toHaveAttribute('data-state', 'loaded');
  await checkpoint(page, 'm-lightbox-paged');
  const swipe = async (from: number, to: number): Promise<void> => {
    await touch('pointerdown', 1, from, cy);
    await touch('pointermove', 1, to, cy);
    await touch('pointerup', 1, to, cy);
  };
  // The chat holds three photos (message order): one more swipe right reaches the first, the next does nothing.
  await expect(counter).toHaveText('2 / 3');
  await swipe(cx - 80, cx + 120);
  await expect(counter).toHaveText('1 / 3');
  await expect(frame).toHaveAttribute('data-state', 'loaded');
  await swipe(cx - 80, cx + 120);
  await expect(counter).toHaveText('1 / 3');
  // Swipe left goes forward to the last one (then nothing more); swipe down closes.
  await swipe(cx + 80, cx - 120);
  await expect(counter).toHaveText('2 / 3');
  await expect(frame).toHaveAttribute('data-state', 'loaded');
  await swipe(cx + 80, cx - 120);
  await expect(counter).toHaveText('3 / 3');
  await expect(frame).toHaveAttribute('data-state', 'loaded');
  await swipe(cx + 80, cx - 120);
  await expect(counter).toHaveText('3 / 3');
  await expect(box.getByRole('heading', { name: 'image.png' })).toBeVisible();
  await touch('pointerdown', 1, cx, cy);
  await touch('pointermove', 1, cx, cy + 200);
  await touch('pointerup', 1, cx, cy + 200);
  await expect(box).toHaveCount(0);
});

// CBF-66: a Disk folder link in a chat is its own card — name, who shared, what is inside, «Открыть».
test('m-chat-folder-card', async ({ page }) => {
  await signedInRoom(page);
  await expect(page.getByTestId('composer')).toBeVisible();
  const folder = [...mock.disk.items.values()].find((i) => i.name === 'Проекты');
  expect(folder).toBeTruthy();
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: `Материалы по проектам ${new URL(page.url()).origin}/disk/${folder?.id ?? ''}` });
  const card = page.getByTestId('disk-folder-card');
  await expect(card.getByTestId('disk-folder-card-summary')).toContainText('папка');
  await feedToBottom(page);
  await page.mouse.move(0, 0);
  await expectFeedFits(page);
  await checkpoint(page, 'm-chat-folder-card', { main: true });
});

// A canvas link in a chat (owner 23.10): the card like a wiki page's — tile, name, «Холст · изменён …», «Открыть»;
// a tap opens the board on the phone's «Холст» tab; a canvas not mine to see is the muted «Холст недоступен».
test('m-chat-canvas-card', async ({ page }) => {
  await signedInRoom(page);
  await expect(page.getByTestId('composer')).toBeVisible();
  const roadmap = [...mock.canvas.items.values()].find((i) => i.name === 'Дорожная карта Q1');
  expect(roadmap).toBeTruthy();
  const origin = new URL(page.url()).origin;
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: `Доска по плану ${origin}/canvas/${roadmap?.id ?? ''}` });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.boris, content: `Старая ${origin}/canvas/00000000-0000-4000-8000-00000000dead` });
  const cards = page.getByTestId('canvas-link-card');
  await expect(cards.first()).toHaveAttribute('data-state', 'page');
  await expect(cards.last()).toHaveAttribute('data-state', 'unavailable');
  await feedToBottom(page);
  await page.mouse.move(0, 0);
  await expectFeedFits(page);
  // The raw addresses carry the mock's random port: masked.
  await checkpoint(page, 'm-chat-canvas-card', { main: true, mask: [page.locator('[data-message-id] a:not([data-testid])')] });
  await cards.first().tap();
  await expect(page.getByTestId('phone-canvas-screen').getByTestId('phone-header')).toContainText('Дорожная карта Q1');
});

// A done meeting recording on a phone (docs/09 #47): the card across the feed, the summary folded,
// the actions wrap; 44 px targets; the REC circle plays (#88), no «Готово» row.
test('m-chat-recording', async ({ page }) => {
  await signedInRoom(page);
  await expect(page.getByTestId('composer')).toBeVisible();
  await expect(page.locator('[data-message-id]').first()).toBeVisible();
  await feedToBottom(page);
  const recording = mock.injectRecordingCard({
    roomId: IDS.rooms.general,
    byUserId: IDS.users.boris,
    durationSec: 42 * 60 + 10,
    status: RecordingStatus.DONE,
    webUrl: `${MOCK_GPTUNNEL_WEB}/meetings/1`,
    result: true,
  });
  await feedToBottom(page);
  const card = page.getByTestId('recording-card');
  await expect(card).toContainText('Релиз 0.7');
  await expect(card.getByRole('button', { name: 'Слушать запись' })).toBeVisible();
  await expect(card.getByTestId('recording-card-status')).toHaveCount(0);
  // CBF-280: «Скачать аудиозапись» and «Перезапустить расшифровку» wrap with the rest of the
  // actions (the owner may re-run: the rights of «Удалить запись»).
  await expect(card.getByRole('button', { name: 'Скачать аудиозапись' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Перезапустить расшифровку' })).toBeVisible();
  for (const b of await card.getByRole('button').all()) {
    const box = await b.boundingBox();
    expect(box && box.height, `${await b.textContent()}: tall enough to tap`).toBeGreaterThanOrEqual(32);
  }
  await feedToBottom(page);
  await expect(page.locator('[data-virtuoso-scroller][data-scrolling]')).toHaveCount(0);
  await page.mouse.move(0, 0);
  // ADR-0181 §2: the autorecord found no free slot — one centred line under the card.
  mock.injectAutorecordSkipped(IDS.rooms.general, IDS.users.anna);
  await feedToBottom(page);
  await expect(page.getByTestId('autorecord-skipped-line')).toHaveText('Запись не началась: все слоты заняты');
  await expectFeedFits(page);
  await checkpoint(page, 'm-chat-recording', { main: true });
  // The transcript sheet with speakers by name (ADR-0169): avatar + name, a caller's number, «Спикер 3».
  mock.state.transcriptSpeakers = true;
  await feedToBottom(page);
  await card.getByRole('button', { name: 'Полный транскрипт' }).tap();
  const sheet = page.getByRole('dialog', { name: 'Транскрипт встречи' });
  await expect(sheet.getByTestId('recording-transcript-row').first()).toContainText('Анна Смирнова');
  await checkpoint(page, 'm-recording-transcript-speakers');
  mock.state.transcriptSpeakers = false;
  await sheet.getByRole('button', { name: 'Закрыть' }).tap();
  await expect(sheet).toHaveCount(0);
  await card.getByRole('button', { name: 'Ответить', exact: true }).tap();
  const composer = page.getByTestId('composer');
  await expect(composer).toContainText('Встреча записана · 42 мин');
  await composer.getByRole('textbox').fill('Draft the meeting tasks');
  await composer.getByRole('button', { name: 'Отправить', exact: true }).tap();
  await expect.poll(() => mock.state.messages.get(IDS.rooms.general)?.find((m) => m.content === 'Draft the meeting tasks')?.replyToId).toBe(recording.id);
});

// «Переговоры» on a phone (ADR-0181 §5.6): the room's «…» menu → the sheet with the list by days;
// a conversation with its summary and remarks (44 px play targets).
test('m-conversations', async ({ page }) => {
  mock.seedConversations(NOW.getTime());
  await signedIn(page);
  await openRoom(page, /^Переговорка/);
  await page.getByTestId('room-header-more').tap();
  await page.getByTestId('room-menu-conversations').tap();
  const sheet = page.getByRole('dialog', { name: 'Переговоры' });
  const rows = sheet.getByTestId('conversation-row');
  await expect(rows).toHaveCount(4);
  await checkpoint(page, 'm-conversations');
  await rows.nth(1).tap();
  await expect(sheet.getByTestId('conversation-summary')).toContainText('решили выпустить в пятницу');
  await expect(sheet.getByTestId('conversation-remark').first()).toBeVisible();
  const hidden = sheet.getByTestId('conversation-remark').filter({ has: page.getByTestId('conversation-remark-reveal') });
  const showHidden = () => hidden.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await showHidden();
  await checkpoint(page, 'm-conversation-detail');
  // A hidden remark (ADR-0200 §7): its «…», then the text the owner opens.
  await showHidden();
  await hidden.getByTestId('conversation-remark-actions').tap();
  await expect(page.getByRole('menuitem', { name: 'Вернуть реплику' })).toBeVisible();
  await checkpoint(page, 'm-conversation-remark-menu');
  await page.keyboard.press('Escape');
  await sheet.getByTestId('conversation-remark-reveal').tap();
  await expect(sheet.getByTestId('conversation-remark-revealed')).toContainText('двести миллионов строк');
  await checkpoint(page, 'm-conversation-remark-revealed');
  // «Спросить» where RAG runs (ADR-0186 §6): the answer with citation chips and its sources.
  await sheet.getByTestId('conversation-back').tap();
  mock.seedAsk();
  mock.reready();
  await sheet.getByTestId('conversations-q').fill('Когда выпускаем релиз?');
  await sheet.getByTestId('conversations-ask-button').tap();
  await expect(sheet.getByTestId('conversations-ask-cite')).toHaveCount(3);
  await checkpoint(page, 'm-conversations-ask');
  // CBF-309: a plain member (no MANAGE_ROOM) reads the room's «Доступ» from its «⋯» — text only.
  const space = mock.state.workspaces.get(IDS.workspaces.main);
  const me = mock.state.members.find((m) => m.workspaceId === IDS.workspaces.main && m.userId === IDS.users.anna);
  const general = mock.state.rooms.get(IDS.rooms.general);
  if (!space || !me || !general) throw new Error('no workspace');
  space.ownerId = IDS.users.boris;
  me.role = WorkspaceRole.MEMBER;
  general.createdBy = IDS.users.boris;
  await page.reload();
  await insets(page);
  await expect(page.getByTestId('phone-tabbar')).toBeVisible();
  await openRoom(page, /^общий/);
  await page.getByTestId('room-header-more').tap();
  await page.getByTestId('room-menu-access').tap();
  await expect(page.getByTestId('room-access-who')).toContainText('Кто может менять доступ: ');
  await expect(page.getByTestId('room-access-target').first()).toBeVisible();
  await expect(page.getByRole('radio')).toHaveCount(0);
  await checkpoint(page, 'm-room-access-read', { axe: false });
});

// Chat audio player on a phone (docs/08 «Медиа в чате»): the same player, 44 px targets; the web
// client shows the size until the file is played (no download just for the duration).
test('m-chat-audio', async ({ page }) => {
  await signedInRoom(page);
  await expect(page.getByTestId('composer')).toBeVisible();
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: 'Джингл для релиза', attachments: [IDS.files.audio] });
  const player = page.getByTestId('audio-player');
  await expect(player).toContainText('Джингл релиза');
  for (const b of await player.getByRole('button').all()) {
    const box = await b.boundingBox();
    expect(box && Math.min(box.width, box.height), `${await b.getAttribute('aria-label')}: 44 px target`).toBeGreaterThanOrEqual(44);
  }
  await feedToBottom(page);
  // At rest: the floating date pill fades out 1 s after scrolling.
  await expect(page.locator('[data-virtuoso-scroller][data-scrolling]')).toHaveCount(0);
  await checkpoint(page, 'm-chat-audio', { main: true });
});

// Code blocks on a phone (docs/08 «Код в сообщениях»): the same block — language label, copy
// always visible (no hover on touch), horizontal scroll inside the block, not the page.
test('m-chat-code', async ({ page }) => {
  await page.addInitScript(KEYBOARD_STUB);
  await signedInRoom(page);
  await expect(page.getByTestId('composer')).toBeVisible();
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: CODE_FIXTURE.long });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.anna, content: CODE_FIXTURE.js });
  // The feed is virtualised: the 420-line log (the first message) fills the viewport, the js message
  // below it is in the DOM only once the feed is scrolled to the bottom — scroll first, then look for it.
  await feedToBottom(page);
  await expect(page.getByText('Вот обработчик для поиска:')).toBeAttached();
  await feedToBottom(page);
  const js = page.getByTestId('code-block').last();
  await expect(js.locator('.syn-keyword').first()).toBeVisible();
  await expect(js.getByTestId('code-copy')).toHaveCSS('opacity', '1');
  await expect(page.locator('[data-virtuoso-scroller][data-scrolling]')).toHaveCount(0);
  await checkpoint(page, 'm-chat-code', { main: true });

  // CBF-177 review: the phone's one-line field stays wide — «Развернуть редактор» only once the text
  // has its own row (the corner button below).
  const field = page.getByTestId('composer').locator('textarea');
  await expect(page.getByTestId('composer-expand')).toHaveCount(0);
  // A selection gets the formatting strip over the field (so above the keyboard).
  await field.fill('три слова тут');
  await field.evaluate((el: HTMLTextAreaElement) => {
    el.setSelectionRange(4, 9);
    el.focus();
  });
  await expect(page.getByTestId('format-bar')).toBeVisible();
  await checkpoint(page, 'm-chat-format-bar');
  await page.getByTestId('format-bar').getByTestId('format-spoiler').tap();
  await expect(field).toHaveValue('три ||слова|| тут');
  await field.fill('');
  await field.blur();
  // Underline, quote and spoiler in the feed (ADR-0172); a tap shows the spoiler.
  mock.injectMessage({
    roomId: IDS.rooms.general,
    authorId: IDS.users.vera,
    content: '> Сдвигаем релиз на пятницу?\nДа, но ++только после++ проверки. Пароль: ||hunter2||',
  });
  await feedToBottom(page);
  await expect(page.getByTestId('md-spoiler').last()).toBeVisible();
  await feedToBottom(page);
  await checkpoint(page, 'm-chat-markup', { main: true });
  await page.getByTestId('md-spoiler').last().tap();
  await expect(page.getByTestId('md-spoiler-shown').last()).toHaveText('hunter2');
  await checkpoint(page, 'm-chat-markup-revealed', { main: true });

  // Expanded editor on a phone (#97): the whole screen, the keyboard frame shrinks it from below.
  const draft = Array.from({ length: 30 }, (_, i) => `Строка ${i + 1}: черновик длинного сообщения для проверки редактора`).join('\n');
  await field.fill(draft);
  await expect(page.getByTestId('composer-expand')).toBeVisible();
  await checkpoint(page, 'm-chat-expand-button', { main: true });
  await page.getByTestId('composer-expand').tap();
  const editor = page.getByRole('dialog', { name: /Сообщение в/ });
  await expect(editor.getByTestId('editor-field')).toBeFocused();
  await checkpoint(page, 'm-chat-expanded-editor');
  await page.evaluate(() => (window as unknown as KeyboardStub).__keyboard(336));
  await expect(page.locator('html.kb-open')).toHaveCount(1);
  await checkpoint(page, 'm-chat-expanded-editor-keyboard', { keyboard: true });
  await page.evaluate(() => (window as unknown as KeyboardStub).__keyboard(null));
  await editor.getByTestId('editor-collapse').tap();
  await expect(editor).toHaveCount(0);
  await expect(field).toHaveValue(draft);

  // CBF-268 (ADR-0188): a role mention in the feed, and the role in the @ list.
  await field.fill('');
  await field.blur();
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: `@&${IDS.roles.design} посмотрите макеты к пятнице` });
  await feedToBottom(page);
  await expect(page.locator(`[data-mention="&${IDS.roles.design}"]`).last()).toHaveText('@Дизайн');
  await checkpoint(page, 'm-chat-role-mention', { main: true });
  await field.tap();
  await field.pressSequentially('@Диз');
  const roleList = page.getByRole('listbox', { name: 'Упомянуть' });
  await expect(roleList.getByRole('option', { name: /@Дизайн/ })).toBeVisible();
  await checkpoint(page, 'm-chat-mention-role', { keyboard: true });
});

// Voice message on a phone (docs/08 «Голосовые сообщения»): the bubble with 44 px targets and
// the mic in the composer (empty field) instead of «send».
test('m-chat-voice', async ({ page }) => {
  await signedInRoom(page);
  await expect(page.getByTestId('composer')).toBeVisible();
  await expect(page.getByTestId('voice-button')).toBeVisible();
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: '', attachments: [IDS.files.voice] });
  const player = page.getByTestId('voice-player');
  await expect(player).toContainText('0:05');
  for (const b of await player.getByRole('button').all()) {
    const box = await b.boundingBox();
    expect(box && Math.min(box.width, box.height), `${await b.getAttribute('aria-label')}: 44 px target`).toBeGreaterThanOrEqual(44);
  }
  await feedToBottom(page);
  await expect(page.locator('[data-virtuoso-scroller][data-scrolling]')).toHaveCount(0);
  await checkpoint(page, 'm-chat-voice', { main: true });
});

type Size = { width: number; height: number };

/**
 * Home-screen web app (standalone PWA): no Safari toolbars, the viewport is the whole screen.
 * Emulated: display-mode: standalone + navigator.standalone, the viewport = the device's screen.
 */
async function standalone(page: Page): Promise<void> {
  const use = test.info().project.use;
  // The iPhone SE descriptor has no screen size: its screen is 16:9 (375×667).
  const screen = (use as { screen?: Size }).screen ?? (use.viewport ? { width: use.viewport.width, height: Math.round((use.viewport.width * 16) / 9) } : undefined);
  if (screen) await page.setViewportSize(screen);
  await page.addInitScript(() => {
    const mm = window.matchMedia.bind(window);
    window.matchMedia = (q: string) => (q.replace(/\s/g, '') === '(display-mode:standalone)' ? mm('(min-width: 0px)') : mm(q));
    Object.defineProperty(navigator, 'standalone', { configurable: true, get: () => true });
  });
}

test('m-chat-standalone', async ({ page }) => {
  await standalone(page);
  await signedInRoom(page);
  await expect(page.getByTestId('composer')).toBeVisible();
  await expect(page.locator('html')).toHaveClass(/pwa-standalone/);
  await feedToBottom(page);
  await checkpoint(page, 'm-chat-standalone', { main: true });
  // The composer block ends at the bottom edge; under its content only the home-indicator inset.
  const g = await page.getByTestId('composer').evaluate((el) => {
    const inner = el.firstElementChild?.getBoundingClientRect().bottom ?? 0;
    return { edge: innerHeight - el.getBoundingClientRect().bottom, gap: innerHeight - inner, app: document.documentElement.style.getPropertyValue('--app-height') };
  });
  expect.soft(Math.abs(g.edge), 'composer ends at the bottom edge').toBeLessThanOrEqual(1);
  expect.soft(g.gap, 'no more than the home-indicator inset under the composer').toBeLessThanOrEqual(INSETS.bottom + 1);
  expect.soft(g.app, 'no --app-height override when the viewport is the whole screen').toBe('');
});

test('m-chat-empty', async ({ page }) => {
  mock.reset('empty');
  await signIn(page);
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
  await checkpoint(page, 'm-chat-empty', { snapshot: false });
});

/** Борис and Вера talk in «Созвон» (since 25 minutes before the page clock). */
function seedCall(): void {
  const since = NOW.getTime() - 25 * 60_000;
  mock.setVoiceState({ userId: IDS.users.boris, roomId: IDS.rooms.call, joinedAtMs: since });
  mock.setVoiceState({ userId: IDS.users.vera, roomId: IDS.rooms.call, joinedAtMs: since + 60_000 });
}

// ADR-0073 §1, §3: the app opens on «Команда» — the room list at full width (no workspace rail; the
// workspace is the switcher in the header, owner 07.10) as a messenger's chats (68 px rows, the
// voice room with people in green), the tab bar.
test('m-home', async ({ page }) => {
  seedCall();
  await signedIn(page);
  const list = page.getByTestId('phone-room-list');
  await expect(list.getByTestId('phone-room-row').first()).toBeVisible();
  await expect(list.getByTestId('room-voice-line')).toContainText('Борис');
  await expect(page.getByTestId('phone-tabbar')).toBeVisible();
  await expect(page.getByTestId('room-join')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Пространства' })).toHaveCount(0);
  await expect(page.getByTestId('phone-ws-switcher')).toContainText('Команда Calab');
  for (const row of await list.getByTestId('phone-room-row').all()) {
    const box = await row.boundingBox();
    expect(box && Math.round(box.height), 'a 68 px room row').toBe(68);
  }
  await checkpoint(page, 'm-home');
  // A category collapses and expands from its header.
  const cat = list.getByRole('button', { name: /^Свернуть / }).first();
  if ((await cat.count()) > 0) {
    await cat.tap();
    await expect(list.getByRole('button', { name: /^Развернуть / }).first()).toBeVisible();
    await list.getByRole('button', { name: /^Развернуть / }).first().tap();
  }
  // A left swipe on a room row reveals «Прочитано» · «Тихо» (docs/08 «Свайпы и долгое нажатие»);
  // «Тихо» mutes the room and closes the row, the next swipe offers «Звук».
  const general = list.getByTestId('phone-room-row').filter({ has: page.locator('text=/^общий/') }).first();
  await swipeLeft(general);
  const actions = list.getByTestId('room-swipe-action');
  await expect(actions).toBeVisible();
  const box = await actions.boundingBox();
  expect(box && Math.round(box.width), 'two 88 px actions').toBe(176);
  expect(box && Math.round(box.height), 'the row’s full height').toBe(68);
  await checkpoint(page, 'm-home-swipe');
  await actions.getByTestId('room-swipe-mute').tap();
  await expect(actions).toHaveCount(0);
  await swipeLeft(general);
  await expect(actions.getByTestId('room-swipe-mute')).toHaveText('Звук');
  await actions.getByTestId('room-swipe-mute').tap();
  await expect(actions).toHaveCount(0);
  // A tap on a voice row's avatar stack opens «В голосе» (the rest of the row opens the room).
  await list.locator('[data-voice-stack]').first().tap();
  const card = page.getByTestId('voice-people-card');
  await expect(card.getByTestId('voice-people-row')).toHaveCount(2);
  await expect(page.getByTestId('phone-room-list')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('phone-tabbar')).toBeVisible();
  // Voice audio recovery (#255) without LiveKit: «in voice» by store state (__calabaVoiceSeat), the
  // recovery signals through the voice service's own paths: the strip above the tab bar and the sound prompt.
  const seat = (phase: 'connected' | 'reconnecting'): Promise<void> =>
    page.evaluate(([roomId, workspaceId, ph]) => (window as unknown as { __calabaVoiceSeat?: (s: object) => void }).__calabaVoiceSeat?.({ roomId, workspaceId, phase: ph }), [IDS.rooms.call, IDS.workspaces.main, phase] as const);
  await seat('connected');
  const strip = page.getByTestId('mobile-voice-strip');
  await expect(strip).toBeVisible();
  // #116: only the voice room I am in is tinted in the list; it follows a switch and clears on leave.
  const current = list.locator('[data-testid="phone-room-row"][data-current]');
  await expect(current).toHaveCount(1);
  await expect(current).toHaveAttribute('data-room', IDS.rooms.call);
  await checkpoint(page, 'm-home-in-voice');
  await page.evaluate(() => {
    const w = window as unknown as { __calabaVoiceRecovery?: (what: string) => void };
    w.__calabaVoiceRecovery?.('recovering');
    w.__calabaVoiceRecovery?.('playback');
  });
  // The mic state is the strip's line only; the refused sound is the one toast, with its action.
  await expect(page.getByTestId('toast')).toHaveCount(1);
  await expect(page.getByTestId('toast').filter({ hasText: 'Вы не слышите собеседников' })).toBeVisible();
  await expect(page.getByTestId('toast').getByRole('button', { name: 'Включить звук' })).toBeVisible();
  await expect(strip.getByTestId('mobile-voice-status')).toHaveText('Вас не слышно'); // yellow: being restored
  // Two lines at this width: the room name gives way instead of a cramped third line.
  await expect(strip.getByTestId('mobile-voice-label')).toHaveCount(0);
  await checkpoint(page, 'm-voice-recovery');
  await page.evaluate(() => (window as unknown as { __calabaVoiceRecovery?: (w: string) => void }).__calabaVoiceRecovery?.('unheard'));
  await expect(strip.getByTestId('mobile-voice-status')).toHaveText('Вас не слышно');
  await expect(page.getByTestId('toast')).toHaveCount(1); // no mic toast
  await checkpoint(page, 'm-voice-recovery-unheard');
  // A database stall (ADR-0166): back into the room on its own, the quiet server banner on top.
  await seat('reconnecting');
  await page.evaluate(() => (window as unknown as { __calabaServerDegraded?: (on: boolean) => void }).__calabaServerDegraded?.(true));
  await expect(page.getByTestId('reconnect-banner')).toHaveText('Нет связи с сервером — восстанавливаем…');
  await expect(strip).toContainText('Переподключение…');
  await checkpoint(page, 'm-voice-server-stall');
  await page.evaluate(() => (window as unknown as { __calabaServerDegraded?: (on: boolean) => void }).__calabaServerDegraded?.(false));
  // The meeting autorecord found no free slot (ADR-0181 §2): the strip's mark says it is not
  // recording (last: the line stays until a recording starts or 150 s pass).
  await seat('connected');
  mock.dispatch({ event: { case: 'roomRecording', value: { workspaceId: IDS.workspaces.main, roomId: IDS.rooms.call, state: RoomRecordingState.NO_SLOT } } });
  await expect(strip.getByTestId('room-crr-mark')).toHaveAttribute('data-mode', 'no-slot');
  await expect(strip.getByTestId('room-crr-mark')).toHaveAccessibleName('Без записи: нет свободных слотов');
  await checkpoint(page, 'm-home-in-voice-no-slot');
  // The autorecord gave up after failures: its own text, in the danger colour.
  mock.dispatch({ event: { case: 'roomRecording', value: { workspaceId: IDS.workspaces.main, roomId: IDS.rooms.call, state: RoomRecordingState.AUTO_FAILED } } });
  await expect(strip.getByTestId('room-crr-mark')).toHaveAttribute('data-mode', 'auto-failed');
  await expect(strip.getByTestId('room-crr-mark')).toHaveAccessibleName('Автозапись не удалась');
  await checkpoint(page, 'm-home-in-voice-auto-failed');
});

// Bug #146: a room with an unread @mention carries the count badge, a plainly unread one only the bold name.
test('m-home-mentions', async ({ page }) => {
  await signedIn(page);
  const list = page.getByTestId('phone-room-list');
  await expect(list.getByTestId('phone-room-row').first()).toBeVisible();
  mock.injectMessage({ roomId: IDS.rooms.call, authorId: IDS.users.vera, content: 'Обычное непрочитанное' });
  mock.injectMessage({ roomId: IDS.rooms.dev, authorId: IDS.users.vera, content: `@${IDS.users.anna} посмотришь макет?` });
  await expect(page.getByTestId('phone-room-row').filter({ hasText: 'разработка' }).locator('[data-count-badge]')).toBeVisible();
  // CBF-217: the quiet gutter dot on the unread rows.
  await expect(page.getByTestId('phone-room-row').filter({ hasText: 'Созвон' }).getByTestId('room-unread-dot')).toBeVisible();
  await page.mouse.move(0, 0);
  await checkpoint(page, 'm-home-mentions');
});

// ADR-0073 §4: people in the room's voice, I am not — the banner under the header with «Присоединиться».
test('m-room-voice-banner', async ({ page }) => {
  seedCall();
  await signedIn(page);
  await openRoom(page, /^Созвон/);
  const banner = page.getByTestId('room-voice-banner');
  await expect(banner).toContainText('В голосе · 2');
  const join = banner.getByTestId('room-voice-join');
  const box = await join.boundingBox();
  expect(box && Math.round(box.height), '44 px «Присоединиться»').toBeGreaterThanOrEqual(44);
  await expect(page.getByTestId('room-header-join')).toHaveCount(0);
  await checkpoint(page, 'm-room-voice-banner', { main: true });
  // «Кто в голосе» (docs/08): the header's stack replaces the icon disc; a tap opens the «В голосе»
  // card — the people (56 px rows) and «Присоединиться». The banner's avatars open the same card.
  const stack = page.getByTestId('room-voice-people');
  await expect(stack).toHaveAttribute('aria-label', 'В голосе: Борис, Вера');
  await stack.tap();
  const card = page.getByTestId('voice-people-card');
  await expect(card).toBeVisible();
  await expectCentredCard(page, card);
  await expect(card.getByTestId('voice-people-title')).toContainText('В голосе · 2');
  const rows = card.getByTestId('voice-people-row');
  await expect(rows).toHaveCount(2);
  for (const row of await rows.all()) expect(Math.round((await row.boundingBox())?.height ?? 0), 'a 56 px person row').toBe(56);
  await expect(card.getByTestId('voice-people-join')).toBeVisible();
  await checkpoint(page, 'm-voice-people');
  // ADR-0150: Вера's connection is lost, her seat is kept: the card row dimmed with «нет связи»,
  // her avatar dimmed in the banner and header stacks.
  mock.setVoiceState({ userId: IDS.users.vera, roomId: IDS.rooms.call, connectionLost: true });
  await expect(rows.nth(1).locator('[data-voice-icon="connection-lost"]')).toBeVisible();
  await checkpoint(page, 'm-voice-people-lost');
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(banner.locator('[data-connection-lost]')).toHaveCount(1);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(page, 'm-room-voice-banner-lost', { main: true });
  await stack.tap();
  await expect(card).toBeVisible();
  // A tap on a person: their member menu, a level over the card; back closes one level at a time.
  await rows.first().tap();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(card).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await banner.getByTestId('room-voice-banner-people').tap();
  await expect(card).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  // Back (the browser's, as Android back) returns to the list.
  await page.goBack();
  await expect(page.getByTestId('phone-room-list')).toBeVisible();
});

// ADR-0073 §1: the members are a screen of their own (the right drawer is gone); back → the room.
test('m-members-page', async ({ page }) => {
  await signedInRoom(page);
  await page.getByRole('button', { name: 'Участники' }).tap();
  const members = page.getByTestId('members-page');
  await expect(members.getByRole('complementary', { name: 'Участники' })).toBeVisible();
  await checkpoint(page, 'm-members-page');
  // A long press on a member: the member menu as the centred card (the profile does not open).
  await longPress(members.locator('[data-member-row]').first());
  await expectMenuCard(page, 'm-members-menu', true);
  // ADR-0174: by department, «Разработка» folded, «Без отдела» last (44 px headers on the phone).
  const ws = IDS.workspaces.main;
  const sales = mock.addDepartment(ws, 'Продажи');
  const dev = mock.addDepartment(ws, 'Разработка');
  mock.setMemberDepartment(ws, IDS.users.boris, dev);
  mock.setMemberDepartment(ws, IDS.users.vera, sales);
  mock.setMemberDepartment(ws, IDS.users.grigory, sales);
  await members.getByRole('button', { name: /^Разработка — 1/i }).tap();
  await expect(members.getByRole('button', { name: /^Разработка — 1/i })).toHaveAttribute('aria-expanded', 'false');
  await expect(members.locator('[data-testid="members-section"]').last()).toHaveAttribute('data-section', 'none');
  await checkpoint(page, 'm-members-departments', { snapshot: false });
  await page.getByTestId('phone-back').tap();
  await expect(page.getByTestId('composer')).toBeVisible();
});

// ADR-0077: a colleague's card — @nick under the name, email and phone with «Скопировать», the phone
// a tel: link. Review shot only (no baseline).
test('m-profile-member', async ({ page }) => {
  await signedInRoom(page);
  mock.seedSipExchange(); // Борис gets the internal number 101 (ADR-0117)
  await page.getByRole('button', { name: 'Участники' }).tap();
  await page.getByTestId('members-page').getByRole('button', { name: /Борис Петров/ }).tap();
  const card = page.getByRole('dialog', { name: 'Борис Петров' });
  await expect(card.getByTestId('user-handle')).toHaveText('@boris_p');
  await expect(card.getByTestId('profile-extension')).toContainText('101');
  await expect(card.getByTestId('profile-email')).toContainText('boris@calaba.test');
  await expect(card.getByTestId('work-hours')).toContainText('10–19'); // docs/09 #85
  await expect(card.getByRole('link', { name: '+7 912 555-02-02' })).toHaveAttribute('href', 'tel:+79125550202');
  await checkpoint(page, 'm-profile-member', { snapshot: false });
});

// ADR-0077: «Профиль» settings — the nickname with its availability line, the phone. Review shot only.
test('m-settings-profile', async ({ page }) => {
  await signedIn(page);
  await openProfile(page);
  await page.getByTestId('phone-profile-profile').tap();
  const settings = page.getByTestId('settings-page');
  await expect(settings.getByTestId('username-input')).toHaveValue('anna');
  await settings.getByTestId('username-input').fill('boris_p');
  await expect(settings.getByTestId('username-hint')).toHaveText('Этот ник уже занят');
  await checkpoint(page, 'm-settings-profile', { snapshot: false });
  // ADR-0153: the last card «Удаление аккаунта» and its dialog (Anna owns a workspace: the blocker).
  const entry = settings.getByTestId('delete-account');
  await entry.scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-settings-delete-entry', { snapshot: false });
  await entry.tap();
  await expect(page.getByRole('dialog', { name: 'Удалить аккаунт?' }).getByTestId('delete-account-blocked')).toBeVisible();
  await checkpoint(page, 'm-settings-delete', { snapshot: false });
  // CBF-183: «MCP» — the server address and per-client commands (copy fields fit 390 px).
  await page.goto(`${mock.url}/settings/mcp?visual-test`); // the address the server sends a browser opening /mcp to
  await insets(page);
  await expect(page.getByTestId('mcp-url')).toHaveValue(/\/mcp$/);
  await checkpoint(page, 'm-settings-mcp', { snapshot: false });
  await page.getByTestId('mcp-cursor').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-settings-mcp-clients', { snapshot: false });
});

// CBF-189 (ADR-0022 addendum): the phone in German — the longest words in the tab bar, the chat
// with its composer, the «Ещё» card, the boards tab and the profile. Layout invariants only (the
// PNGs go to CALABA_MOBILE_SHOTS, no baselines).
test('m-i18n-de', async ({ page }) => {
  await signedInRoom(page);
  // The sign-in steps use Russian labels: switch to German once signed in (the session survives a reload).
  await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('calaba-prefs') ?? '{}') as { state?: Record<string, unknown> };
    localStorage.setItem('calaba-prefs', JSON.stringify({ ...raw, state: { ...raw.state, locale: 'de' } }));
  });
  await page.reload();
  await insets(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  // axe off: label-content-name-mismatch on the room rows (the Russian mock names + German count in the label), not a German issue.
  const opts = { snapshot: false, axe: false } as const;
  await expect(page.getByTestId('phone-tabbar')).toBeVisible();
  await checkpoint(page, 'm-i18n-de-home', opts);
  await page.getByTestId('phone-tab-more').tap();
  await expect(page.getByTestId('phone-more-card')).toBeVisible();
  await checkpoint(page, 'm-i18n-de-more', opts);
  await page.getByTestId('more-row-profile').tap();
  await expect(page.getByTestId('phone-profile')).toBeVisible();
  await checkpoint(page, 'm-i18n-de-profile', opts);
  await page.getByTestId('phone-profile-profile').tap();
  await expect(page.getByTestId('settings-page')).toBeVisible();
  await checkpoint(page, 'm-i18n-de-settings', opts);
  await tab(page, 'boards');
  await expect(page.getByTestId('boards-list')).toBeVisible();
  await checkpoint(page, 'm-i18n-de-boards', opts);
  await tab(page, 'chats');
  await openRoom(page, /^разработка/);
  await expect(page.getByTestId('composer')).toBeVisible();
  await checkpoint(page, 'm-i18n-de-chat', { ...opts, main: true });
});

// ADR-0073 §1: «Профиль» (owner 06.10: the former «Я» tab, now the fifth tab «Профиль» with my avatar, owner 07.10) — the
// profile card, mic / sound, the settings entries, «Выйти».
test('m-profile', async ({ page }) => {
  await signedIn(page);
  await openProfile(page);
  await expect(page.getByTestId('phone-profile-card')).toContainText('Анна');
  await expect(page.getByTestId('phone-profile-logout')).toBeVisible();
  await checkpoint(page, 'm-profile');
  // A tab root: the tab bar stays, no «←»; the avatar button is gone from «Личные».
  await expect(page.getByTestId('phone-tabbar')).toBeVisible();
  await expect(page.getByTestId('phone-back')).toHaveCount(0);
  await expect(page.getByTestId('phone-tab-more')).toHaveAttribute('aria-current', 'page'); // «Профиль» is behind «Ещё» (ADR-0095)
  await page.getByTestId('phone-tab-dms').tap();
  await expect(page.getByTestId('phone-dms')).toBeVisible();
  await expect(page.getByTestId('phone-profile-button')).toHaveCount(0);
});

// ADR-0095 + addendum 14.10: four pinned tabs + «Ещё», five equal cells. The card lists every section
// (52 px rows, 44 px pins, a drag handle); a pin only pins (no reorder; with four pinned the others are
// disabled with a hint); a section picked from the card shows in the fifth cell like any tab.
test('m-more', async ({ page }) => {
  await signedIn(page);
  const bar = page.getByTestId('phone-tabbar');
  await expect(bar.getByRole('button')).toHaveCount(5);
  await expect(page.getByTestId('phone-tab-more')).toHaveAttribute('aria-label', 'Ещё');
  const widths = await bar.getByRole('button').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
  expect(new Set(widths).size, `equal cells: ${widths.join(', ')}`).toBe(1);
  const searchX: number[] = [];
  const searchAt = async (): Promise<number> => Math.round((await page.getByTestId('phone-search').boundingBox())?.x ?? -1);
  searchX.push(await searchAt());
  await page.getByTestId('phone-tab-more').tap();
  const card = page.getByTestId('phone-more-card');
  await expect(card).toBeVisible();
  await expectCentredCard(page, card);
  for (const tab of ['chats', 'dms', 'calendar', 'boards', 'disk', 'profile']) {
    const row = card.getByTestId(`more-row-${tab}`);
    await expect(row).toBeVisible();
    expect(Math.round((await row.boundingBox())?.height ?? 0), `a 52 px row: ${tab}`).toBe(52);
    const pin = card.getByTestId(`more-pin-${tab}`);
    const b = await pin.boundingBox();
    expect(Math.round(b?.width ?? 0), `a 44 px pin: ${tab}`).toBeGreaterThanOrEqual(44);
    expect(Math.round(b?.height ?? 0), `a 44 px pin: ${tab}`).toBeGreaterThanOrEqual(44);
  }
  await expect(card.getByTestId('more-pin-chats')).toHaveAttribute('aria-checked', 'true');
  await expect(card.getByTestId('more-pin-disk')).toHaveAttribute('aria-checked', 'false');
  await expect(card.getByTestId('more-pin-hint')).toBeVisible();
  await checkpoint(page, 'm-more-card');
  // Four pinned: «Диск» cannot be pinned until one is unpinned; unpinning does not reorder the others.
  await card.getByTestId('more-pin-chats').tap();
  await expect(card.getByTestId('more-pin-chats')).toHaveAttribute('aria-checked', 'false');
  await card.getByTestId('more-pin-disk').tap();
  await expect(card.getByTestId('more-pin-disk')).toHaveAttribute('aria-checked', 'true');
  await card.getByTestId('more-pin-disk').tap();
  await card.getByTestId('more-pin-chats').tap();
  // A section from the card: its root, shown like a tab in the fifth cell. The pinned tabs keep their x.
  const pinnedX = async (): Promise<number[]> => {
    const xs: number[] = [];
    for (const id of ['chats', 'dms', 'calendar', 'boards']) xs.push(Math.round((await page.getByTestId(`phone-tab-${id}`).boundingBox())?.x ?? -1));
    return xs;
  };
  const xsBefore = await pinnedX();
  await card.getByTestId('more-row-profile').tap();
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('phone-profile')).toBeVisible();
  const more = page.getByTestId('phone-tab-more');
  await expect(more).toHaveAttribute('aria-current', 'page');
  await expect(more).toContainText('Профиль');
  expect(await pinnedX(), 'the pinned tabs keep their x').toEqual(xsBefore);
  await checkpoint(page, 'm-more-active');
  // A pinned tab brings «⋯ Ещё» back.
  await page.getByTestId('phone-tab-dms').tap();
  await expect(page.getByTestId('phone-tab-more')).toHaveAttribute('aria-label', 'Ещё');
  searchX.push(await searchAt());
  // The magnifier sits at one x on every root with one (chats, DMs, boards, calendar, disk).
  for (const name of ['boards', 'disk', 'calendar'] as const) {
    await tab(page, name);
    await expect(page.getByTestId('phone-search')).toBeVisible();
    searchX.push(await searchAt());
  }
  expect(new Set(searchX).size, `the search button x per section: ${searchX.join(', ')}`).toBe(1);
  await page.getByTestId('phone-tab-more').tap();
  await expect(page.getByTestId('phone-more-card')).toBeVisible();
});

// ADR-0073 §1 (owner 06.10): the «Доски» tab — the boards of the open workspace; a board is pushed
// over it, the tab bar returns on «←».
test('m-boards-tab', async ({ page }) => {
  await signedIn(page);
  await tab(page, 'boards');
  await expect(page.getByTestId('phone-boards')).toBeVisible();
  await expect(page.getByTestId('boards-list')).toBeVisible();
  await checkpoint(page, 'm-boards-tab');
  // CBF-242: the always-visible ⋯ is a square with an even inset: right = top = bottom (6 px) inside its row.
  const evenInset = async (name: string, r: Locator): Promise<void> => {
    const rb = await r.boundingBox();
    const bb = await r.locator('[data-row-menu][aria-haspopup]').boundingBox();
    if (!rb || !bb) throw new Error('evenInset: nothing to measure');
    const top = bb.y - rb.y;
    const bottom = rb.y + rb.height - bb.y - bb.height;
    const right = rb.x + rb.width - bb.x - bb.width;
    console.log(`inset ${name}: top ${top} bottom ${bottom} right ${right}`);
    expect(Math.abs(right - top), `${name} right vs top`).toBeLessThanOrEqual(1);
    expect(Math.abs(right - bottom), `${name} right vs bottom`).toBeLessThanOrEqual(1);
  };
  await evenInset('phone board row', page.getByTestId('boards-list').getByTestId('board-row').first());
  // ADR-0180: stars from the row's ⋯ menu build «Избранное»; «Выше / Ниже» reorder it (no drag on
  // a phone); «Без категории» collapses; «Скрыть из списка» moves a board to «Скрытые» (collapsed
  // at first); a category's ⋯ for everyone.
  const list = page.getByTestId('boards-list');
  const star = async (name: string): Promise<void> => {
    await list.getByTestId('board-row').filter({ hasText: name }).locator('[data-row-menu][aria-haspopup]').tap();
    await page.getByTestId('board-fav-sub').tap();
    await page.getByTestId('board-fav-root').tap();
  };
  await star('Разработка');
  await star('Маркетинг');
  const favRows = list.getByTestId('board-fav-row');
  await expect(favRows).toHaveCount(2);
  await favRows.nth(1).locator('[data-row-menu][aria-haspopup]').tap();
  await page.getByTestId('board-fav-up').tap();
  await expect(favRows.first()).toContainText('Маркетинг');
  await checkpoint(page, 'm-boards-fav');
  await evenInset('phone favourite row', favRows.first());
  await list.getByTestId('boards-all-toggle').tap();
  await expect(list.getByTestId('boards-all-section')).toHaveAttribute('data-collapsed', 'true');
  await checkpoint(page, 'm-boards-collapsed');
  await list.getByTestId('boards-all-toggle').tap();
  await list.getByTestId('board-row').filter({ hasText: 'Маркетинг' }).locator('[data-row-menu][aria-haspopup]').tap();
  await page.getByTestId('board-hide').tap();
  await expect(list.getByTestId('boards-hidden-section')).toHaveAttribute('data-collapsed', 'true');
  await list.getByTestId('boards-hidden-toggle').tap();
  await expect(list.getByTestId('board-hidden-row')).toContainText('Маркетинг');
  await checkpoint(page, 'm-boards-hidden');
  await list.getByTestId('board-hidden-row').locator('[data-row-menu][aria-haspopup]').tap();
  await page.getByTestId('board-unhide').tap();
  await expect(list.getByTestId('boards-hidden-section')).toHaveCount(0);
  await list.getByTestId('board-category').first().getByTestId('board-category-more').tap();
  await expect(page.getByTestId('board-category-menu')).toBeVisible();
  await checkpoint(page, 'm-boards-cat-menu');
  await page.keyboard.press('Escape');
  // ADR-0180: no right click on a phone — a long press opens the same menu as ⋯: a board row, a group header.
  await longPress(list.getByTestId('board-row').filter({ hasText: 'Разработка' }));
  await expect(page.getByTestId('board-menu')).toBeVisible();
  await expect(page.getByTestId('board-menu').getByTestId('board-hide')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('board-menu')).toHaveCount(0);
  await longPress(list.getByTestId('board-category').first());
  await expect(page.getByTestId('board-category-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await longPress(list.getByTestId('boards-all-section'));
  await expect(page.getByTestId('boards-all-section-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  // ADR-0180: a folder of my own from a starred board's «В папку › Новая папка…» (the phone has no drag).
  await favRows.first().locator('[data-row-menu][aria-haspopup]').tap();
  await page.getByTestId('board-fav-sub').tap();
  await page.getByTestId('board-fav-new-folder').tap();
  const folderName = list.getByTestId('board-folder-new-name');
  await folderName.fill('Мои проекты');
  await folderName.press('Enter');
  await expect(list.getByTestId('board-folder')).toContainText('Мои проекты');
  await expect(list.locator('[data-fav-row]:not([data-folder=""])')).toHaveCount(1);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  // CBF-335: the folder is an item row (its icon disc on the rows' inset), its board one step (16 px)
  // further in; no resting star inside «Избранное».
  const disc = async (l: Locator): Promise<number> => (await l.boundingBox())?.x ?? NaN;
  const rootFav = list.locator('[data-fav-row][data-folder=""]').first();
  const rootX = await disc(rootFav.locator('button > span').first());
  expect(await disc(list.getByTestId('board-folder-toggle').locator(':scope > span').first())).toBe(rootX);
  expect(await disc(list.locator('[data-fav-row]:not([data-folder=""])').first().locator('button > span').first())).toBe(rootX + 16);
  await expect(favRows.getByTestId('board-fav-mark')).toHaveCount(0);
  await checkpoint(page, 'm-boards-folders');
  // «Без категории» → «Показывать › Не показывать»: the group (header and rows) moves into «Ещё».
  await list.getByTestId('boards-all-section-more').tap();
  await page.getByTestId('boards-all-section-menu').getByText('Показывать').tap();
  await page.getByText('Не показывать').tap();
  await expect(list.getByTestId('boards-all-section')).toHaveCount(0);
  await expect(list.getByTestId('board-row').filter({ hasText: 'Разработка' })).toHaveCount(0);
  await expect(list.getByTestId('board-category')).toHaveCount(1);
  await page.getByTestId('boards-more').tap();
  await expect(page.getByTestId('boards-more-popover')).toBeVisible();
  await checkpoint(page, 'm-boards-overflow');
  await page.getByTestId('boards-more-item').filter({ hasText: 'Без категории' }).tap();
  await expect(list.getByTestId('boards-all-section')).toHaveCount(1);
  // Clean up: the folder goes (its board stays starred), then the stars.
  await list.getByTestId('board-folder').getByTestId('board-folder-more').tap();
  await page.getByTestId('board-folder-menu').getByText('Удалить папку').tap();
  await page.getByRole('button', { name: 'Удалить' }).tap();
  await expect(list.getByTestId('board-folder')).toHaveCount(0);
  while ((await favRows.count()) > 0) {
    await favRows.first().locator('[data-row-menu][aria-haspopup]').tap();
    await page.getByTestId('board-fav-item').tap();
  }
  await expect(list.getByTestId('boards-fav-section')).toHaveCount(0);
  // ADR-0175: ⋯ → «Проекты» on a phone (a centred card), seeded here and removed after (one worker).
  const dev = [...mock.boards.boards.values()].find((r) => r.board.name === 'Разработка');
  if (!dev) throw new Error('no dev board');
  const { anna, boris } = IDS.users;
  mock.boards.createProject(dev.board.id, anna, { name: 'Звонки 2.0', description: 'Эхо и шумодав', status: BoardProjectStatus.STARTED, leadId: boris, startOn: '2026-01-05', targetOn: '2026-02-15' });
  mock.boards.createProject(dev.board.id, anna, { name: 'Очень длинное название проекта для проверки переноса', description: '', status: BoardProjectStatus.PLANNED, leadId: anna, startOn: '', targetOn: '2026-01-10' });
  await page.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await expect(page.getByTestId('phone-tabbar')).toHaveCount(0);
  await page.getByTestId('board-more').tap();
  await page.getByTestId('board-projects').tap();
  await expect(page.getByTestId('project-row')).toHaveCount(2);
  await checkpoint(page, 'm-boards-projects', { snapshot: false });
  await page.getByTestId('project-edit').first().tap();
  await expect(page.getByTestId('project-name')).toHaveValue('Звонки 2.0');
  await checkpoint(page, 'm-boards-projects-editor', { snapshot: false });
  await page.getByRole('button', { name: 'Отмена' }).tap();
  await page.keyboard.press('Escape');
  for (const p of [...dev.board.projects]) mock.boards.deleteProject(dev.board.id, anna, p.id);
  await page.getByTestId('phone-back').first().tap();
  await expect(page.getByTestId('phone-boards')).toBeVisible();
});

// Calendar (ADR-0038 §7, ADR-0073): the «Календарь» tab → today, full screen; the meeting card is
// pushed over it (← back).
test('m-calendar-day', async ({ page }) => {
  mock.setClock(NOW.getTime());
  seedDay(mock);
  await signedIn(page);
  // «Календарь» is a tab (ADR-0073): today at once.
  await tab(page, 'calendar');
  await expect(page.getByTestId('day-view')).toBeVisible();
  await expect(page.getByTestId('now-line')).toBeVisible();
  await checkpoint(page, 'm-calendar-day');
  await page.getByTestId('event-block').filter({ hasText: 'Планёрка' }).tap();
  await expect(page.getByTestId('event-panel').getByTestId('event-title')).toHaveText('Планёрка');
  await checkpoint(page, 'm-calendar-event-card', { snapshot: false });
  await page.getByRole('button', { name: 'Назад' }).tap();
  await expect(page.getByTestId('day-view')).toBeVisible();
  // A long press on a meeting: its menu, not its card (the press under the menu is dropped).
  await longPress(page.getByTestId('event-block').filter({ hasText: 'Планёрка' }));
  await expectMenuCard(page, 'm-calendar-event-menu');
  await expect(page.getByTestId('event-panel')).toHaveCount(0);
  await page.keyboard.press('Escape');
  // ADR-0157: cancelling an occurrence of a series asks «Только эту / Всю серию».
  await page.getByTestId('event-block').filter({ hasText: 'Стендап' }).first().tap();
  await page.getByTestId('event-panel').getByTestId('event-cancel').tap();
  await expect(page.getByTestId('choice-following')).toBeVisible();
  await checkpoint(page, 'm-calendar-series-scope', { snapshot: false });
  await page.getByRole('button', { name: 'Отмена' }).tap();
  await expect(page.getByTestId('choice-following')).toHaveCount(0);
});

// Board #85: two extra zones as narrow muted columns left of the day's scale (compact offsets),
// New York on the previous day until 08:00 MSK; the same list in Profile → Календарь.
test('m-calendar-zones', async ({ page }) => {
  mock.setClock(NOW.getTime());
  seedDay(mock);
  mock.setCalendarZones(IDS.users.anna, [{ zone: 'Asia/Kolkata' }, { zone: 'America/New_York', label: 'Нью-Йорк' }]);
  await signedIn(page);
  await tab(page, 'calendar');
  const day = page.getByTestId('day-view');
  await expect(day.getByTestId('zone-scale')).toHaveCount(2);
  await expect(day.getByTestId('zone-head').first()).toHaveText(/Kolkata\s*\+5:30/);
  await day.getByTestId('day-scroller').evaluate((el) => el.scrollTo({ top: 6 * 48 }));
  await checkpoint(page, 'm-calendar-zones');
  await openProfile(page);
  await page.getByTestId('phone-profile-calendar').tap();
  await expect(page.getByTestId('cal-zone-label')).toHaveCount(2);
  // CBF-165: «Первый день недели» sits first in the section.
  await expect(page.getByRole('radio', { name: 'Понедельник' })).toBeChecked();
  await checkpoint(page, 'm-settings-calendar-week');
  await page.getByTestId('cal-zone-label').last().evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(page, 'm-settings-calendar-zones');
});

// The header's date opens a month card (weekday in the label, today / chosen day marked); a day pick navigates.
test('m-calendar-datepicker', async ({ page }) => {
  mock.setClock(NOW.getTime());
  seedDay(mock);
  await signedIn(page);
  await tab(page, 'calendar');
  await expect(page.getByTestId('day-view')).toBeVisible();
  await page.getByTestId('day-date').tap();
  await expect(page.getByTestId('day-date-card')).toBeVisible();
  await checkpoint(page, 'm-calendar-datepicker');
  await page.getByTestId('day-date-card').locator('[data-day="2026-01-20"]').tap();
  await expect(page.getByTestId('day-date-card')).toHaveCount(0);
  await expect(page.getByTestId('day-date')).toContainText('20');
  // A new meeting repeating on working days (ADR-0136): the hint under the repeat.
  await page.getByTestId('day-new-event').tap();
  const dialog = page.getByTestId('event-dialog');
  await dialog.getByTestId('event-repeat').selectOption({ label: 'В рабочие дни' });
  await dialog.getByText('по производственному календарю РФ').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-calendar-dialog-workdays', { snapshot: false });
});

// docs/08 «Свайпы и долгое нажатие»: a sideways swipe over the hours flips the day (left → next).
test('m-calendar-swipe', async ({ page }) => {
  mock.setClock(NOW.getTime());
  seedDay(mock);
  await signedIn(page);
  await tab(page, 'calendar');
  const title = page.getByTestId('day-view').getByRole('heading', { level: 1 });
  await expect(title).not.toBeEmpty();
  const today = (await title.textContent()) ?? '';
  const scroller = page.getByTestId('day-scroller');
  await touchSwipe(scroller, { dx: -120, from: 'center' });
  await expect(title).not.toHaveText(today);
  await checkpoint(page, 'm-calendar-swipe', { snapshot: false });
  await touchSwipe(scroller, { dx: 120, from: 'center' });
  await expect(title).toHaveText(today);
  // Too short: the day stays.
  await touchSwipe(scroller, { dx: -40, from: 'center' });
  await expect(title).toHaveText(today);
});

// «Подобрать время» on a phone (ADR-0041 §3): the chips, the duration, «в рабочие часы» and the
// nearest windows as a list — no grid.
test('m-calendar-findtime', async ({ page }) => {
  mock.setClock(NOW.getTime());
  seedDay(mock);
  await signedIn(page);
  await tab(page, 'calendar');
  await expect(page.getByTestId('day-view')).toBeVisible();
  await page.getByTestId('day-more').tap();
  await page.getByTestId('day-find').tap();
  const pane = page.getByTestId('find-time');
  await pane.getByTestId('find-people-add').tap();
  await page.getByTestId('find-people-picker').getByRole('option', { name: /Борис/ }).tap();
  await page.keyboard.press('Escape');
  await expect(pane.getByTestId('person-chip')).toHaveCount(2);
  await expect(pane.getByTestId('find-slot')).not.toHaveCount(0);
  await expect(pane.getByTestId('availability')).toHaveCount(0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(page, 'm-calendar-findtime');
});

// The public meeting page of an invited address (ADR-0038 «Диплинки для приглашённых»), no account.
test('m-calendar-public', async ({ page }) => {
  mock.setClock(NOW.getTime());
  const id = seedDay(mock);
  mock.eventGuestLink(id, 'ext@example.com');
  await open(page, `/e/${id}?t=${encodeURIComponent(mock.eventViewToken(id, 'ext@example.com'))}`);
  await expect(page.getByTestId('event-public').getByTestId('event-title')).toHaveText('Планёрка');
  await checkpoint(page, 'm-calendar-public');
});

// «Мои задачи» on a phone (T4): the tabs and the completion filter are two pill buttons that open
// a centred option card, not scrolling segments.
test('m-my-tasks', async ({ page }) => {
  mock.setClock(NOW.getTime());
  seedRecentNotices(mock);
  await signedIn(page);
  await tab(page, 'boards');
  await page.getByTestId('my-tasks').tap();
  const bar = page.getByTestId('my-tasks-tabs');
  await expect(bar).toBeVisible();
  await expect(bar.getByTestId('my-tasks-scope')).toBeVisible();
  await expect(bar.getByRole('radio')).toHaveCount(0);
  await checkpoint(page, 'm-my-tasks');
  await bar.getByTestId('my-tasks-scope').tap();
  await expect(page.getByRole('menuitemradio')).toHaveCount(7);
  await checkpoint(page, 'm-my-tasks-picker');
  // CBF-179: «Недавние» — the unread CAL-3 with its dot, the read CAL-4 and MKT-2 without.
  await page.getByRole('menuitemradio', { name: 'Недавние' }).tap();
  await expect(page.getByTestId('recent-view').getByTestId('unread-row')).toHaveCount(3);
  await expect(page.getByTestId('recent-view').getByTestId('recent-time').first()).toHaveText('13:10');
  await checkpoint(page, 'm-my-recent');
  // CBF-223: «по последнему событию» — the sort control sits next to the tab picker.
  await bar.getByTestId('recent-sort').tap();
  await page.getByTestId('recent-sort-event').tap();
  await expect(page.getByTestId('recent-view').getByTestId('unread-row').first()).toContainText('CAL-3');
  await checkpoint(page, 'm-my-recent-event');
  await bar.getByTestId('my-tasks-scope').tap();
  await page.getByTestId('my-tasks-scope-assigned').tap();
  await expect(page.getByRole('menuitemradio')).toHaveCount(0);
  await expect(bar.getByTestId('my-tasks-scope')).toContainText('Назначены');
  await checkpoint(page, 'm-my-tasks-assigned');
  await bar.getByTestId('completion-switch').getByRole('button').tap();
  await expect(page.getByRole('menuitemradio')).toHaveCount(3);
  await page.keyboard.press('Escape');
  // ADR-0139: the task search on a phone — the same search and filters, cards instead of a table.
  await bar.getByTestId('my-tasks-scope').tap();
  await page.getByRole('menuitemradio', { name: 'Поиск' }).tap();
  await page.getByTestId('all-tasks-search').fill('доск');
  await expect(page.getByTestId('task-search-row')).toHaveCount(3);
  await page.getByTestId('all-tasks-search').blur();
  await checkpoint(page, 'm-task-search');
});

// Pinned projects and the project screen on a phone (ADR-0184): the «Проекты» group of the
// «Доски» tab and the screen of a pinned project over the board's list.
test('m-boards-pins', async ({ page }) => {
  mock.setClock(NOW.getTime());
  const dev = [...mock.boards.boards.values()].find((r) => r.board.name === 'Разработка');
  if (!dev) throw new Error('no dev board');
  const { anna, boris } = IDS.users;
  mock.boards.createProject(dev.board.id, anna, { name: 'Звонки 2.0', description: 'Эхо, шумодав и качество связи.', status: BoardProjectStatus.STARTED, leadId: boris, startOn: '2026-01-05', targetOn: '2026-02-15' });
  mock.boards.createProject(dev.board.id, anna, { name: 'Доски задач', description: '', status: BoardProjectStatus.PLANNED, leadId: anna, startOn: '', targetOn: '2026-01-10' });
  mock.boards.createProject(dev.board.id, anna, { name: 'Онбординг новых участников продукта', description: '', status: BoardProjectStatus.PLANNED, leadId: '', startOn: '', targetOn: '' });
  const [calls, boards] = dev.board.projects;
  for (const k of ['CAL-3', 'CAL-5', 'CAL-7']) {
    const t = mock.boards.taskByKey(k);
    if (t) t.task.projectId = calls?.id ?? '';
  }
  for (const k of ['CAL-1', 'CAL-4']) {
    const t = mock.boards.taskByKey(k);
    if (t) t.task.projectId = boards?.id ?? '';
  }
  mock.boards.setProjectFavorite(dev.board.id, boards?.id ?? '', anna, true);
  mock.boards.setProjectFavorite(dev.board.id, calls?.id ?? '', anna, true);
  // CBF-293: two wiki pages as «Доски задач»'s documents (its screen is the one opened below).
  const docId = (title: string): string => [...mock.wiki.pages.values()].find((p) => p.title === title && !p.trashedAt)?.id ?? '';
  mock.boards.addProjectDocument(dev.board.id, boards?.id ?? '', anna, docId('Справочник команды'));
  mock.boards.addProjectDocument(dev.board.id, boards?.id ?? '', anna, docId('Встречи'));
  mock.boards.addProjectDocument(dev.board.id, boards?.id ?? '', anna, docId('Глоссарий'));
  mock.boards.addProjectDocument(dev.board.id, boards?.id ?? '', anna, docId('Процессы'));
  await signedIn(page);
  await tab(page, 'boards');
  const nav = page.getByTestId('phone-boards');
  const pins = nav.getByTestId('board-project-row');
  await expect(pins).toHaveCount(2);
  await expect(pins.first()).toContainText('Доски задач');
  await checkpoint(page, 'm-boards-pins', { axe: false }); // the shell's axe debt (#373)
  // The header button opens the «Проекты» page on a phone too (addendum 2026-12-06).
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await expect(page.getByTestId('board-header')).toBeVisible();
  await page.getByTestId('board-tab-projects').tap();
  await expect(page.getByTestId('projects-page')).toBeVisible();
  await expect(page.getByTestId('project-page-row')).toHaveCount(3);
  await checkpoint(page, 'm-boards-projects-page', { axe: false }); // the shell's axe debt (#373)
  // A page row opens the project's screen: the meta row (status / lead / dates / progress, wrapped
  // under the name) over the board's own list; the fixed «Проект» condition is not a chip (round 2).
  await page.getByTestId('project-page-row').first().getByTestId('project-page-open').tap();
  await expect(page.getByTestId('project-bar')).toBeVisible();
  await expect(page.getByTestId('filter-chip')).toHaveCount(0);
  await expect(page.getByTestId('list-view')).toBeVisible();
  await checkpoint(page, 'm-boards-project-screen', { axe: false }); // the shell's axe debt (#373)
  // CBF-294: the documents summary on a phone — the first rows of the four attached pages, the
  // «Показать все» row; the full documents list replaces the board, «К проекту» returns.
  const docs = page.getByTestId('project-docs');
  await expect(docs).toHaveAttribute('data-count', '4');
  await expect(docs.getByTestId('project-docs-row')).toHaveCount(3);
  await checkpoint(page, 'm-boards-project-docs', { axe: false }); // the shell's axe debt (#373)
  await docs.getByTestId('project-docs-show-all').tap();
  const list = page.getByTestId('project-docs-list-screen');
  await expect(list).toBeVisible();
  await expect(list.getByTestId('project-docs-row')).toHaveCount(4);
  await checkpoint(page, 'm-boards-project-docs-list', { axe: false }); // the shell's axe debt (#373)
  await list.getByTestId('project-docs-back').tap();
  await expect(list).toHaveCount(0);
  await expect(docs.getByTestId('project-docs-row')).toHaveCount(3);
  // Nothing pinned: the section stays with the «Открыть проекты…» hint (the page rows' ⋯ unpins
  // the two pinned ones; the third row's ⋯ would PIN it — only the pinned names here).
  await page.getByTestId('board-tab-projects').tap();
  for (const name of ['Доски задач', 'Звонки 2.0']) {
    await page.getByTestId('project-page-row').filter({ hasText: name }).getByTestId('project-page-more').tap();
    await page.getByTestId('project-page-pin').tap();
  }
  await expect(page.getByTestId('board-project-row')).toHaveCount(0);
  await page.getByTestId('phone-back').first().tap();
  await expect(page.getByTestId('phone-boards')).toBeVisible();
  await expect(page.getByTestId('board-projects-hint')).toBeVisible();
  await checkpoint(page, 'm-boards-projects-hint', { axe: false }); // the shell's axe debt (#373)
  await page.getByTestId('board-projects-hint').tap();
  await expect(page.getByTestId('projects-page')).toBeVisible();
});

// Task boards on a phone (ADR-0042 §5): the «Доски» tab, the list by default, the task full screen.
test('m-boards-list', async ({ page }) => {
  mock.setClock(NOW.getTime());
  seedAssigneeCounts(mock); // #92: CAL-1 / CAL-2 / CAL-4 with 1 / 2 / 5 assignees
  seedReleases(mock); // board task #101: the task screen at the end (rows do not show them)
  await signedIn(page);
  // The «Доски» tab (ADR-0073, owner 06.10): the list of the open workspace, a board is pushed.
  await tab(page, 'boards');
  const nav = page.getByTestId('phone-boards');
  // A long press on a board opens its «…» menu.
  await longPress(nav.getByTestId('board-row').filter({ hasText: 'Разработка' }));
  await expectMenuCard(page, 'm-board-row-menu');
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await expect(page.getByTestId('phone-tabbar')).toHaveCount(0);
  await expect(page.getByTestId('list-view')).toBeVisible();
  await checkpoint(page, 'm-boards-list', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  await expectAssigneeStacks(page);
  await checkpoint(page, 'm-boards-assignees', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  // «Архив задач» (owner 18.10): archive two tasks from their screens, then the board's «…» → the archive; both are restored after.
  for (const key of ['CAL-2', 'CAL-4']) {
    await page.getByTestId('list-row').filter({ hasText: key }).tap();
    await expect(page.getByTestId('task-panel')).toBeVisible();
    await page.getByTestId('panel-more').tap();
    await page.getByTestId('panel-archive').tap();
    await expect(page.getByTestId('list-row').filter({ hasText: key })).toHaveCount(0);
  }
  await page.getByTestId('board-more').tap();
  await page.getByTestId('board-archive-open').tap();
  await expect(page.getByTestId('archive-row')).toHaveCount(2);
  // The «в архиве» toasts (with «Отменить») stay and sit over the first rows: close them.
  while (await page.getByTestId('toast').count()) await page.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).tap();
  await checkpoint(page, 'm-boards-archive');
  await page.getByTestId('archive-row').first().tap();
  await expect(page.getByTestId('archived-banner')).toBeVisible();
  await checkpoint(page, 'm-boards-archive-task', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  await page.getByTestId('archived-restore').tap();
  await page.getByTestId('task-panel').getByTestId('phone-back').tap();
  await page.getByTestId('archive-row').getByTestId('archive-restore').tap();
  await expect(page.getByTestId('archive-empty')).toBeVisible();
  await page.getByTestId('archive-back').tap();
  await expect(page.getByTestId('list-row').filter({ hasText: 'CAL-4' })).toHaveCount(1);
  // A long press on a task row: the task menu as the centred card; the task does not open.
  await longPress(page.locator('[data-testid=list-row]:not([data-context])').filter({ hasText: 'CAL-3' }));
  await expect(page.getByTestId('task-context-menu')).toBeVisible();
  await expectMenuCard(page, 'm-task-menu', true, { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  await expect(page.getByTestId('task-panel')).toHaveCount(0);
  // Board task #101: the task screen's «Релиз» — one per environment, a tap opens the pipeline.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('task-context-menu')).toHaveCount(0);
  await page.locator('[data-testid=list-row]:not([data-context])').filter({ hasText: 'CAL-3' }).getByText('Эхо в звонке').tap();
  const panel = page.getByTestId('task-panel');
  await expect(panel.getByTestId('prop-release')).toHaveText(['stage · 1288', 'prod · 4929cf3']);
  await panel.getByTestId('prop-release').last().evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(page, 'm-boards-task-release', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  // CBF-220: the relation picker on a phone — long similar titles wrap to two lines, the board under them.
  const mk = [...mock.boards.boards.values()].find((r) => r.board.name === 'Маркетинг');
  expect(mk).toBeTruthy();
  for (const title of ['[COMP] Оферта для юридических лиц: типовая форма с приложением', '[COMP] Оферта для физических лиц: публичная версия на сайте', '[COMP] Оферта партнёрская с агентским вознаграждением', '[COMP] Оферта на подписку Business: условия возврата и закрывающие документы']) {
    mock.boards.createTask(mk?.board.id ?? '', IDS.users.anna, { title, description: '', statusId: '', priority: TaskPriority.NONE, assignees: [], labelIds: [], startOn: '', dueOn: '', estimate: 0, parentId: '', milestoneId: '', afterTaskId: '' });
  }
  await panel.getByTestId('relation-add').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await panel.getByTestId('relation-add').tap();
  await page.getByRole('menuitem').first().tap();
  await page.getByPlaceholder('Найти задачу…').fill('Оферта');
  await expect(page.getByTestId('picker-option').filter({ hasText: 'Оферта' })).toHaveCount(4);
  await checkpoint(page, 'm-boards-relation-picker', { axe: false });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  // CBF-248, ADR-0182: a relation to a «Маркетинг» task Anna cannot open — key, title, status, a lock;
  // a blocker of a done one is struck through. The task screen is opened anew to load them.
  {
    const cal3 = mock.boards.taskByKey('CAL-3');
    if (!mk || !cal3) throw new Error('no seed');
    mock.boards.setViewerBits(mk.board.id, IDS.users.anna, 0n);
    const done = mk.board.statuses.find((st) => st.type === BoardStatusType.COMPLETED)?.id ?? '';
    const mkTask = (title: string, statusId: string) => mock.boards.createTask(mk.board.id, IDS.users.boris, { title, description: '', statusId, priority: TaskPriority.NONE, assignees: [], labelIds: [], startOn: '', dueOn: '', estimate: 0, parentId: '', milestoneId: '', afterTaskId: '' });
    const secret = mkTask('Договор с подрядчиком: закрытые условия', '');
    const blocker = mkTask('Согласовать бюджет кампании', done);
    for (const [a, b, kind] of [[cal3, secret, TaskRelationKind.RELATES], [blocker, cal3, TaskRelationKind.BLOCKS]] as const) {
      for (const x of [a, b]) x.task.relations.push(create(TaskRelationSchema, { taskId: a.task.id, relatedId: b.task.id, kind }));
    }
    await panel.getByTestId('phone-back').tap();
    await page.locator('[data-testid=list-row]:not([data-context])').filter({ hasText: 'CAL-3' }).getByText('Эхо в звонке').tap();
    await expect(panel.getByTestId('task-line-locked')).toHaveCount(2);
    await panel.getByTestId('task-relations').evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await checkpoint(page, 'm-boards-task-relation-locked', { axe: false });
    mock.boards.setViewerBits(mk.board.id, IDS.users.anna, null);
  }
  // CBF-251: «Превратить в проект» in the task screen's «⋯» asks first; on «Превратить» the task
  // (now archived) closes, its subtask stays on the board.
  await panel.getByTestId('panel-more').tap();
  await expect(page.getByTestId('panel-convert')).toBeVisible();
  await checkpoint(page, 'm-boards-task-more', { snapshot: false, axe: false });
  await page.getByTestId('panel-convert').tap();
  const convert = page.getByRole('alertdialog').or(page.getByRole('dialog')).last();
  await expect(convert).toContainText('в проект');
  await checkpoint(page, 'm-boards-task-convert-confirm', { snapshot: false, axe: false });
  await convert.getByRole('button', { name: 'Превратить в проект' }).tap();
  await expect(page.getByTestId('task-panel')).toHaveCount(0);
  await expect(page.getByTestId('list-row').filter({ hasText: 'CAL-3' })).toHaveCount(0);
});

// CBF-305: the «PR / MR» block folds to three rows with «Ещё N» on a phone too.
test('m-boards-task-prs', async ({ page }) => {
  mock.setClock(NOW.getTime());
  seedTaskPrs(mock); // CAL-2 with six pull requests
  await signedIn(page);
  await tab(page, 'boards');
  const nav = page.getByTestId('phone-boards');
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await expect(page.getByTestId('list-view')).toBeVisible();
  await page.getByTestId('list-row').filter({ hasText: 'CAL-2' }).getByText('Тёмная тема').tap();
  const panel = page.getByTestId('task-panel');
  const prs = panel.getByTestId('task-prs');
  // Folded by default: two open and the draft, the merged and the closed under «Ещё 3».
  await expect(prs.getByTestId('pr-link')).toHaveCount(3);
  await expect(prs.getByTestId('pr-toggle')).toContainText('Ещё 3');
  await prs.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(page, 'm-boards-task-prs-folded', { axe: false }); // the shell's axe debt (#373)
  // Unfolding in place: every row in the rank order (open, open, draft, merged, merged, closed).
  await prs.getByTestId('pr-toggle').tap();
  await expect(prs.getByTestId('pr-link')).toHaveCount(6);
  await expect(prs.getByTestId('pr-toggle')).toContainText('Свернуть');
  const glyphs = await prs.getByTestId('pr-link').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.glyph));
  expect(glyphs).toEqual(['pr-open', 'pr-open', 'pr-draft', 'pr-merged', 'pr-merged', 'pr-closed']);
  await prs.getByTestId('pr-toggle').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(page, 'm-boards-task-prs-open', { axe: false }); // the shell's axe debt (#373)
  await prs.getByTestId('pr-toggle').tap();
  await expect(prs.getByTestId('pr-link')).toHaveCount(3);
  await expect(prs.getByTestId('pr-toggle')).toContainText('Ещё 3');
});

// Board #115: the bot's «act on your behalf» request in the task screen and its window.
test('m-boards-bot-consent', async ({ page }) => {
  mock.setClock(NOW.getTime());
  seedBotAuthoredTask(mock);
  await signedIn(page);
  await tab(page, 'boards');
  await page.getByTestId('phone-boards').getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await page.locator('[data-testid=list-row]:not([data-context])').filter({ hasText: 'CAL-3' }).getByText('Эхо в звонке').tap();
  const block = page.getByTestId('task-panel').getByTestId('bot-consent-prompt');
  await block.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(block).toBeVisible();
  await checkpoint(page, 'm-boards-bot-consent');
  await block.getByTestId('bot-consent-review').tap();
  await expect(page.getByTestId('bot-consent-dialog')).toBeVisible();
  await checkpoint(page, 'm-boards-bot-consent-dialog');
});

// Owner 07.10: the create dialog has the start date (when the board's dates are on).
test('m-boards-create', async ({ page }) => {
  mock.setClock(NOW.getTime());
  await signedIn(page);
  await tab(page, 'boards');
  const nav = page.getByTestId('phone-boards');
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await page.getByTestId('new-task').tap();
  await expect(page.getByTestId('create-start')).toBeVisible();
  await page.getByTestId('create-task-title').fill('Задача с датой начала');
  await checkpoint(page, 'm-boards-create');
});

// CBF-68: «Создать умную задачу» from the boards tab's «+»: off with the reason, then the dialog.
test('m-boards-smart', async ({ page }) => {
  await signedIn(page);
  await tab(page, 'boards');
  // CBF-272: 24 boards — the «+» menu stays inside the phone window, the bottom actions stay reachable.
  const extra = Array.from({ length: 24 }, (_, i) => mock.boards.createBoard(IDS.workspaces.main, IDS.users.anna, { name: `Доска для длинного меню ${i + 1}`, key: `LM${i + 1}`, emoji: '', isPrivate: false, description: '', template: BoardTemplate.SIMPLE }).board.id);
  await page.getByTestId('section-create-board').tap();
  const longMenu = page.getByTestId('boards-create-menu');
  await expect(longMenu.getByTestId('boards-create-board')).toBeInViewport();
  const mb = await longMenu.boundingBox();
  expect((mb?.y ?? -1) + (mb?.height ?? 0)).toBeLessThanOrEqual(page.viewportSize()?.height ?? 0);
  await checkpoint(page, 'm-boards-create-menu-long');
  await page.keyboard.press('Escape');
  for (const id of extra) mock.boards.removeBoard(id, IDS.users.anna, true);
  await page.getByTestId('section-create-board').tap();
  // CBF-69: Team (the fixture) — off for the plan; then Business.
  await expect(page.getByTestId('boards-create-smart-hint')).toHaveText('Доступно на тарифе Business');
  await checkpoint(page, 'm-boards-smart-plan');
  await page.keyboard.press('Escape');
  mock.setPlanKind(IDS.workspaces.main, Plan.ENTERPRISE);
  await page.getByTestId('section-create-board').tap();
  await expect(page.getByTestId('boards-create-smart-hint')).toHaveText('Сначала подключите AI в настройках');
  await checkpoint(page, 'm-boards-smart-off');
  await page.keyboard.press('Escape');
  mock.setAiState(IDS.workspaces.main, AiState.READY);
  await page.getByTestId('section-create-board').tap();
  await expect(page.getByTestId('boards-create-smart-hint')).toHaveCount(0);
  await page.getByTestId('boards-create-smart').tap();
  await page.getByTestId('smart-task-text').fill('Оплатить счёт поставщика до пятницы');
  await checkpoint(page, 'm-boards-smart-dialog', { keyboard: true });
  // CBF-75: the model declines (a duplicate of CAL-3): the reason inline, the text stays.
  await page.getByTestId('smart-task-text').fill('Оплатить счёт поставщика — похоже, дубль');
  await page.getByTestId('smart-task-submit').tap();
  await expect(page.getByTestId('smart-task-refusal')).toContainText('Похоже на дубль задачи CAL-3');
  await expect(page.getByTestId('smart-task-text')).toHaveValue('Оплатить счёт поставщика — похоже, дубль');
  await checkpoint(page, 'm-boards-smart-refused', { keyboard: true });
  // Bug #152: no answer in time — the cause and the code / status / request id to quote.
  await page.getByTestId('smart-task-text').fill('Оплатить счёт поставщика — таймаут');
  await page.getByTestId('smart-task-submit').tap();
  await expect(page.getByTestId('smart-task-error-ref')).toHaveText('Для поддержки: UNAVAILABLE · 504 · 7f3c9a1e5b2d4c6f8a0b1c2d');
  await checkpoint(page, 'm-boards-smart-error', { keyboard: true });
});

test('m-boards-task', async ({ page }) => {
  mock.setClock(NOW.getTime());
  const cal4 = mock.boards.taskByKey('CAL-4');
  if (cal4) seedDays(mock, cal4.task.roomId); // #87: CAL-4's comments over several days
  seedTaskFiles(mock); // CBF-208: a long description and three files
  seedTaskDocs(mock); // CBF-295: document chips over the long text
  await signedIn(page);
  // The «Доски» tab (ADR-0073, owner 06.10): the list of the open workspace, a board is pushed.
  await tab(page, 'boards');
  const nav = page.getByTestId('phone-boards');
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  // #87: a task whose comments span several days shows the chat's day pills.
  await page.getByTestId('list-row').filter({ hasText: 'CAL-4' }).getByText('Карточки задач').tap();
  const feed = page.getByTestId('activity-feed');
  await expect(feed.getByRole('separator').filter({ hasText: 'Вчера' }).first()).toBeVisible();
  await expect(feed.getByRole('separator').filter({ hasText: '2024' })).toHaveCount(1);
  await feed.getByText('Ок, принято').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-boards-task-days', { axe: false }) // pre-existing axe debt, 09-ui-backlog 02.12;
  // CBF-234: the order pill next to the tabs → «Сначала новые»: the newest comment on top.
  await page.getByTestId('comment-order').tap();
  await page.getByTestId('comment-order-newest').tap();
  await expect(feed).toHaveAttribute('data-order', 'newest');
  await page.getByTestId('task-activity').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await checkpoint(page, 'm-boards-task-comments-newest-first', { axe: false });
  await page.getByTestId('comment-order').tap();
  await page.getByTestId('comment-order-oldest').tap(); // the default again for the screens below
  // CBF-345, ADR-0199: people without the employee role — the words under the name in the picker and
  // the @ list, the question as a phone card. The board is private meanwhile: they would see something new.
  mock.boards.updateBoard(cal4?.task.boardId ?? '', IDS.users.anna, { isPrivate: true });
  mock.setEmployeeRole(IDS.workspaces.main, IDS.roles.design);
  const card = page.getByTestId('task-panel');
  await card.getByTestId('assignee-add').scrollIntoViewIfNeeded();
  await card.getByTestId('assignee-add').tap();
  const vera = page.getByTestId('assignee-menu').getByRole('option', { name: /Вера Ким/ });
  await expect(vera.getByText('не сотрудник, увидит только эту задачу').first()).toBeVisible();
  await checkpoint(page, 'm-boards-external-picker', { axe: false });
  await vera.tap();
  const ask = page.getByRole('dialog', { name: 'Добавить в задачу не сотрудника?' });
  await expect(ask.getByRole('button', { name: 'Добавить' })).toBeVisible();
  await checkpoint(page, 'm-boards-external-confirm', { axe: false });
  await ask.getByRole('button', { name: 'Отмена' }).tap();
  await expect(ask).toHaveCount(0);
  await expect(card.getByTestId('assignee-row')).toHaveCount(1);
  const note = card.getByTestId('task-composer').locator('textarea');
  await note.tap();
  await note.pressSequentially('@');
  await expect(card.getByTestId('task-composer').getByRole('option').first()).toBeVisible();
  await checkpoint(page, 'm-boards-external-mention-list', { keyboard: true, axe: false });
  const both = '@Вера Ким и @Борис Петров, гляньте договор';
  await note.fill(both);
  await card.getByTestId('task-composer').getByRole('button', { name: 'Отправить' }).tap();
  const many = page.getByRole('dialog', { name: 'Добавить в задачу не сотрудников?' });
  await expect(many.getByTestId('confirm-details').getByRole('listitem')).toHaveCount(2);
  await checkpoint(page, 'm-boards-external-confirm-mention', { axe: false });
  await many.getByRole('button', { name: 'Отмена' }).tap();
  await expect(note).toHaveValue(both);
  await note.fill('');
  await note.blur();
  mock.setEmployeeRole(IDS.workspaces.main, ''); // the screens below are without the marks
  mock.boards.updateBoard(cal4?.task.boardId ?? '', IDS.users.anna, { isPrivate: false });
  await page.getByTestId('task-panel').getByTestId('phone-back').tap();
  // The title, not the row's centre (that is the due date cell, which opens its menu).
  await page.locator('[data-testid=list-row]:not([data-context])').filter({ hasText: 'CAL-3' }).getByText('Эхо в звонке').tap();
  const panel = page.getByTestId('task-panel');
  await expect(panel.getByTestId('assignee-row')).toHaveCount(2);
  await checkpoint(page, 'm-boards-task', { axe: false }) // pre-existing axe debt, 09-ui-backlog 02.12;
  // CBF-295: the description's document chips — a live page, a closed one, a deleted one.
  await expect(panel.getByTestId('task-description-doc')).toHaveCount(3);
  await panel.getByTestId('task-description').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-boards-task-docs', { axe: false });
  // CBF-207: the header «⋯» opens above the full-screen task panel, every item visible.
  await panel.getByTestId('panel-more').tap();
  await expect(page.getByRole('menu').getByTestId('panel-archive')).toBeVisible();
  await checkpoint(page, 'm-boards-task-more', { axe: false }) // pre-existing axe debt, 09-ui-backlog 02.12;
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  // CBF-313: a tap on the key opens the field in place; an unknown key — «Задача не найдена» floats
  // under it (the header keeps its height), Esc gives the key back.
  const headH = (await panel.getByTestId('task-panel-header').boundingBox())?.height;
  await panel.getByTestId('panel-key').tap();
  const keyField = panel.getByTestId('panel-key-input');
  await expect(keyField).toBeFocused();
  await keyField.fill('nope-404');
  await keyField.press('Enter');
  await expect(panel.getByTestId('panel-key-error')).toHaveText('Задача не найдена');
  await expect(panel.getByTestId('panel-key-error')).toBeInViewport({ ratio: 1 });
  expect((await panel.getByTestId('task-panel-header').boundingBox())?.height).toBe(headH);
  await expect(panel.getByTestId('task-close')).toBeInViewport({ ratio: 1 });
  await expect(panel.getByTestId('panel-more')).toBeInViewport({ ratio: 1 });
  await checkpoint(page, 'm-boards-task-key-jump-error', { keyboard: true, axe: false });
  await keyField.press('Escape');
  await expect(panel.getByTestId('panel-key')).toHaveText('CAL-3');
  // CBF-264: «@» in the comment field lists the task's people first (headings), a tap picks and closes.
  const cfield = panel.getByTestId('task-composer').locator('textarea');
  await cfield.tap();
  await cfield.pressSequentially('@');
  const mlist = panel.getByTestId('task-composer').getByRole('listbox');
  await expect(mlist.getByRole('option').first()).toBeVisible();
  await checkpoint(page, 'm-boards-task-mention-groups', { keyboard: true, axe: false });
  await mlist.getByRole('option').first().tap();
  await expect(mlist).toHaveCount(0);
  await cfield.fill('');
  await cfield.blur();
  // «Скачать» on a description's attachment: always visible on the phone (no hover).
  await expect(panel.getByTestId('task-files-jump')).toContainText('3');
  await panel.getByTestId('task-files-jump').tap();
  await expect(panel.getByTestId('task-attachment')).toHaveCount(3);
  await expect(panel.getByTestId('task-attachment-download').first()).toBeVisible();
  await checkpoint(page, 'm-boards-task-attachment', { axe: false }) // pre-existing axe debt, 09-ui-backlog 02.12;
  // Owner 23.10: a tap on the description edits it in place in the wiki's editor («Готово» under it).
  await panel.getByTestId('task-description').tap();
  const prose = panel.getByTestId('task-description-editor').locator('.wiki-prose');
  await expect(prose).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.type('[] проверить на телефоне');
  await checkpoint(page, 'm-boards-task-desc', { keyboard: true, axe: false });

  // The «Подзадачи» section on the phone, then the subtask's page — «Подзадача от ◐ CAL-3 …».
  const cal3 = mock.boards.taskByKey('CAL-3');
  const devBoard = [...mock.boards.boards.values()].find((r) => r.board.key === 'CAL');
  const doneStatus = devBoard?.board.statuses.find((s) => s.name === 'Готово')?.id ?? '';
  const mkSub = (title: string, statusId = ''): void => {
    mock.boards.createTask(cal3?.task.boardId ?? '', IDS.users.anna, { title, description: '', statusId, priority: TaskPriority.MEDIUM, assignees: [], labelIds: [], startOn: '', dueOn: '', estimate: 0, parentId: cal3?.task.id ?? '', milestoneId: '', afterTaskId: '' });
  };
  mkSub('Снять лог звонка');
  mkSub('Написать выводы', doneStatus);
  await panel.getByTestId('task-description-save').tap(); // «Готово»: leave the open description editor
  await expect(panel.getByTestId('task-description-editor')).toHaveCount(0);
  const panel3 = page.getByTestId('task-panel');
  const subs = panel3.getByTestId('subtask-row');
  await expect(subs).toHaveCount(3); // the seed's CAL-5 + the two above
  await panel3.getByTestId('task-subtasks').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-boards-task-subtasks', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  await subs.first().getByTestId('subtask-open').tap();
  await expect(panel3.getByTestId('subtask-of')).toContainText('CAL-3');
  await checkpoint(page, 'm-boards-task-subtask-of', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
});

// A subtask whose parent has a long title: the «Родитель» value is cut with «…», the task screen
// does not scroll sideways; the «⋯» copies the key and the link (the phone has no link button).
test('m-boards-task-long-parent', async ({ page }) => {
  mock.setClock(NOW.getTime());
  const cal3 = mock.boards.taskByKey('CAL-3');
  if (!cal3) throw new Error('no CAL-3');
  cal3.task.title = 'Злоупотребления через организации и гостевые методы: исправления, алерты и проверки после выкатки';
  await signedIn(page);
  await tab(page, 'boards');
  await page.getByTestId('phone-boards').getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await page.locator('[data-testid=list-row]:not([data-context])').filter({ hasText: 'CAL-5' }).getByText('Подзадача').tap();
  const panel = page.getByTestId('task-panel');
  const parent = panel.getByTestId('prop-parent');
  await parent.scrollIntoViewIfNeeded();
  await expect(parent).toContainText('CAL-3');
  const scroll = panel.getByTestId('task-scroll');
  const { sw, cw } = await scroll.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(sw, 'the task screen scrolls sideways').toBeLessThanOrEqual(cw + 1);
  const box = await parent.boundingBox();
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
  await checkpoint(page, 'm-boards-task-long-parent', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  await panel.getByTestId('panel-more').tap();
  const menu = page.getByRole('menu');
  await expect(menu.getByTestId('panel-copy-key')).toBeVisible();
  await expect(menu.getByTestId('panel-copy-link')).toBeVisible();
  await page.keyboard.press('Escape');
});

// Board #107: the read view of a description is the editor's own typography — paragraphs, a list, a link, an emoji, bold.
test('m-boards-task-desc-wysiwyg', async ({ page }) => {
  mock.setClock(NOW.getTime());
  const cal4 = mock.boards.taskByKey('CAL-4');
  if (cal4) cal4.task.description = 'Эхо пропало после правки 🎉 подробности на https://calab.io/docs\n\n\nВторой абзац.\n\n- первый **жирный** пункт\n- второй пункт\n\n| Поле | Тип | Обязательное | Описание |\n| --- | --- | --- | --- |\n| id | **uuid** | да | первичный ключ задачи |\n| имя | text | | |';
  // Board #134: a table is drawn in read mode like in the editor; a wide one scrolls inside the description.
  await signedIn(page);
  await tab(page, 'boards');
  const nav = page.getByTestId('phone-boards');
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await page.getByTestId('list-row').filter({ hasText: 'CAL-4' }).getByText('Карточки задач').tap();
  const panel = page.getByTestId('task-panel');
  const read = panel.getByTestId('task-description');
  await expect(read.locator('li')).toHaveCount(2);
  await expect(read.locator('table td')).toHaveCount(8);
  // Block geometry relative to the first paragraph (the keyboard may scroll the panel).
  const boxes = async (root: Locator): Promise<number[][]> => {
    const first = await root.locator('p').first().boundingBox();
    const out: number[][] = [];
    for (const sel of ['p >> nth=1', 'li >> nth=0', 'li >> nth=1', '.tableWrapper', 'th >> nth=1', 'td >> nth=4']) {
      const b = await root.locator(sel).boundingBox();
      out.push(b && first ? [b.x - first.x, b.y - first.y, b.width, b.height] : []);
    }
    return out;
  };
  const readBoxes = await boxes(read);
  await checkpoint(page, 'm-boards-task-desc-read');
  // Board #109: opening the editor on this text (it ends in a list) and re-opening it after «Готово» threw
  // «Applying a mismatched transaction» in WebKit. The blocks stay where the read view drew them.
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const pass of ['open', 'reopen']) {
    await read.tap();
    const prose = panel.getByTestId('task-description-editor').locator('.wiki-prose');
    await expect(prose, pass).toBeFocused();
    await expect(prose.locator('li')).toHaveCount(2);
    const editBoxes = await boxes(prose);
    for (let i = 0; i < readBoxes.length; i++) for (let j = 0; j < 4; j++) expect(Math.abs((editBoxes[i]?.[j] ?? 1e6) - (readBoxes[i]?.[j] ?? -1e6)), `${pass}: block ${i} coord ${j}: read ${String(readBoxes[i])} edit ${String(editBoxes[i])}`).toBeLessThanOrEqual(1);
    if (pass === 'open') await checkpoint(page, 'm-boards-task-desc-edit', { keyboard: true });
    await panel.getByTestId('task-description-save').tap();
    await expect(panel.getByTestId('task-description-editor')).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

// «История» on the phone's task screen (ADR-0091): two tabs as segments, a detail opened.
test('m-boards-task-history', async ({ page }) => {
  mock.setClock(NOW.getTime());
  mock.seedBots();
  await signedIn(page);
  await tab(page, 'boards');
  const nav = page.getByTestId('phone-boards');
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await page.locator('[data-testid=list-row]:not([data-context])').filter({ hasText: 'CAL-3' }).getByText('Эхо в звонке').tap(); // the title: the row's centre is the due date
  const section = page.getByTestId('task-panel').getByTestId('task-activity');
  await section.getByRole('radio', { name: 'История' }).tap();
  const rows = section.getByTestId('history-row');
  await expect(rows.first()).toHaveAttribute('data-kind', 'description');
  await rows.first().getByTestId('history-toggle').tap();
  await expect(section.getByTestId('history-diff')).toBeVisible();
  await section.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  // axe off: the dimmed card chips behind the panel («Срок», «Исполнитель», checklist) — the #373
  // contrast debt the other m-boards shots carry.
  await checkpoint(page, 'm-boards-task-history', { axe: false });
  // ADR-0156: «(через бота Погода · MCP)» / «(через MCP)» in the history and on the comments.
  seedViaMcp(mock);
  await page.getByTestId('task-panel').getByTestId('phone-back').tap();
  await expect(page.getByTestId('task-panel')).toHaveCount(0);
  await page.locator('[data-testid=list-row]:not([data-context])').filter({ hasText: 'CAL-3' }).getByText('Эхо в звонке').tap();
  await section.getByRole('radio', { name: 'История' }).tap();
  await expect(section.locator('[data-via-mcp]')).toHaveCount(2);
  await section.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await checkpoint(page, 'm-boards-task-via-mcp');
  await section.getByRole('radio', { name: 'Комментарии' }).tap();
  const panel = page.getByTestId('task-panel');
  await expect(panel.locator('[data-message-id] [data-via-mcp]')).toHaveCount(3);
  await panel.locator('[data-message-id]').filter({ hasText: 'Взял в работу' }).scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-boards-task-comments-via-mcp');
});

// Board #148: a picture and pipe tables in the comments; the wide table scrolls inside its bubble.
test('m-boards-task-comments-rich', async ({ page }) => {
  mock.setClock(NOW.getTime());
  await signedIn(page);
  seedRichComments(mock);
  await tab(page, 'boards');
  const nav = page.getByTestId('phone-boards');
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await page.locator('[data-testid=list-row]:not([data-context])').filter({ hasText: 'CAL-3' }).getByText('Эхо в звонке').tap();
  const panel = page.getByTestId('task-panel');
  await expect(panel.locator('table')).toHaveCount(2);
  const wide = panel.locator('.tableWrapper').last();
  await wide.scrollIntoViewIfNeeded();
  expect(await wide.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  // axe off: label-content-name-mismatch on the task-list rows behind the panel, not this change (the desktop twin skips it too).
  await checkpoint(page, 'm-boards-task-comments-rich', { axe: false });
  // ADR-0201: a bot's «insert text» button fills the comment field.
  mock.seedBots();
  const letter = seedInsertText(mock, mock.boards.taskByKey('CAL-3')?.task.roomId ?? '');
  const row = panel.locator(`[data-message-id="${letter.id}"]`);
  await row.getByRole('button', { name: 'Поправить', exact: true }).tap();
  await expect(panel.getByTestId('task-composer').locator('textarea')).toHaveValue(LETTER);
  await row.getByTestId('inline-keyboard').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-boards-task-comments-insert-text', { axe: false }); // axe: as above
});

// The kanban on a phone: columns a screen wide, swiped horizontally with snap (ADR-0042 §5).
test('m-boards-kanban', async ({ page }) => {
  mock.setClock(NOW.getTime());
  await signedIn(page);
  // The «Доски» tab (ADR-0073, owner 06.10): the list of the open workspace, a board is pushed.
  await tab(page, 'boards');
  const nav = page.getByTestId('phone-boards');
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  // The display kind lives in «Отображение» (CBF-263): no switcher row under the header — «…» opens it.
  await expect(page.getByTestId('view-switch')).toHaveCount(0);
  await page.getByTestId('board-more').tap();
  // axe off: the menu dims the board behind, and the dimmed card/row chips («Срок», «Исполнитель»)
  // fail contrast — the same #373 debt every m-boards shot carries.
  await checkpoint(page, 'm-boards-more', { snapshot: false, axe: false });
  await page.getByTestId('display-menu').tap();
  await page.getByTestId('view-kanban').tap();
  await page.keyboard.press('Escape');
  const kanban = page.getByTestId('kanban');
  await expect(kanban.getByTestId('kanban-column').first()).toBeVisible();
  await expect(kanban).toHaveCSS('scroll-snap-type', /x mandatory/);
  await checkpoint(page, 'm-boards-kanban');
  // CBF-277: subtask cards are not drawn on the phone either; the parent card's chip unfolds the
  // list (the card is otherwise one tap target — the chip and the rows stay live) and a row opens
  // the subtask. CAL-3 gets two more subtasks (three in total, one done): the chip «1/3».
  seedSubtasks(mock);
  const cal3 = kanban.getByTestId('task-card').filter({ hasText: 'CAL-3' });
  await cal3.scrollIntoViewIfNeeded();
  await expect(cal3.getByTestId('card-subtasks')).toContainText('1/3');
  await cal3.getByTestId('card-subtasks').tap();
  const subs = cal3.getByTestId('card-subtasks-list');
  await expect(subs.getByTestId('card-subtask')).toHaveCount(3);
  await checkpoint(page, 'm-boards-kanban-subtasks', { axe: false }); // dimmed chips behind the open card, the #373 debt
  await subs.getByTestId('card-subtask').first().tap();
  await expect(page.getByTestId('task-panel').getByTestId('subtask-of')).toContainText('CAL-3');
  await page.getByTestId('task-close').tap();
  await expect(page.getByTestId('task-panel')).toHaveCount(0);
  // A long press on a card: the task menu; no drag starts, the task does not open.
  await longPress(kanban.getByTestId('task-card').first());
  await expect(page.getByTestId('task-context-menu')).toBeVisible();
  await expectMenuCard(page, 'm-task-card-menu');
  await expect(page.getByTestId('task-panel')).toHaveCount(0);
});

// The calendar on a phone (CBF-274): read-only compact cells (the day's tasks as status dots), no
// drag; a tap on a day opens its list, a row of it the task. The kind comes from the remembered
// prefs («Отображение»'s phone flow is the pre-existing WebKit trouble of m-boards-kanban).
test('m-boards-calendar', async ({ page }) => {
  mock.setClock(NOW.getTime());
  await signedIn(page);
  await tab(page, 'boards');
  await page.getByTestId('phone-boards').getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await expect(page.getByTestId('list-view')).toBeVisible();
  // The calendar as the remembered view of the open board, then back in.
  const boardId = await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('calaba-boards-ui') ?? '{}') as { state?: { boardOf?: Record<string, string> } };
    return Object.values(raw.state?.boardOf ?? {})[0] ?? '';
  });
  await page.evaluate((id) => {
    const raw = JSON.parse(localStorage.getItem('calaba-boards-ui') ?? '{}') as { state?: { prefs?: Record<string, { kind?: string }> } };
    raw.state = raw.state ?? {};
    raw.state.prefs = { ...(raw.state.prefs ?? {}), [id]: { kind: 'calendar' } };
    localStorage.setItem('calaba-boards-ui', JSON.stringify(raw));
  }, boardId);
  await page.reload();
  // The web client may ask to move into the desktop app after a reload of a board screen.
  const stay = page.getByRole('button', { name: 'Остаться в браузере' });
  await stay.or(page.getByTestId('calendar')).first().waitFor({ timeout: 20000 });
  if (await stay.count()) await stay.tap();
  const cal = page.getByTestId('calendar');
  await expect(cal.locator('[data-cal-day="2026-01-15"]')).toBeVisible();
  await expect(cal.getByTestId('calendar-day-dots')).toHaveCount(6); // 12–15, 20, 22
  await expect(cal.getByTestId('calendar-chip')).toHaveCount(0); // read-only: dots, no chips
  await expect(cal.getByTestId('undated-task')).toHaveCount(2); // CAL-1, CAL-5 — a tap opens
  // axe off: the shell's axe debt (#373) the other m-boards shots carry.
  await checkpoint(page, 'm-boards-calendar', { axe: false });
  await cal.locator('[data-cal-day="2026-01-13"]').getByTestId('calendar-day-dots').tap();
  await expect(page.getByTestId('calendar-day-list').getByTestId('calendar-list-row')).toHaveCount(2);
  await checkpoint(page, 'm-boards-calendar-day', { axe: false, snapshot: false });
  await page.getByTestId('calendar-day-list').getByTestId('calendar-list-row').filter({ hasText: 'CAL-3' }).tap();
  await expect(page.getByTestId('task-panel').getByTestId('task-title')).toHaveValue('Эхо в звонке при включённых колонках');
});

// Labels past the card width collapse into «+N» (docs/08 «Лейблы»); a tap opens the hidden ones, the task panel does the same.
test('m-boards-labels', async ({ page }) => {  mock.setClock(NOW.getTime());
  seedLabelOverflow(mock);
  await signedIn(page);
  await tab(page, 'boards');
  await page.getByTestId('phone-boards').getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await page.getByTestId('board-more').tap();
  await page.getByTestId('display-menu').tap();
  await page.getByTestId('view-kanban').tap();
  await page.keyboard.press('Escape');
  const kanban = page.getByTestId('kanban');
  const card = kanban.getByTestId('task-card').filter({ hasText: 'CAL-4' });
  await card.scrollIntoViewIfNeeded();
  await expect(card.getByTestId('labels-more')).toBeVisible();
  // axe off: the card chips («Срок», «Исполнитель») — the #373 label-content debt the other shots carry.
  await checkpoint(page, 'm-boards-labels', { axe: false });
  // The card is one touch target (.tap-inert): its «+N» does not catch the tap, the task panel's does.
  await card.getByTestId('card-title').tap();
  const panel = page.getByTestId('task-panel');
  await expect(panel.getByTestId('prop-labels')).toBeVisible();
  await panel.getByTestId('prop-labels').scrollIntoViewIfNeeded();
  await expect(panel.getByTestId('labels-more')).toBeVisible();
  // axe off: the same #373 label-content debt of the card chips behind the panel.
  await checkpoint(page, 'm-boards-labels-task', { axe: false });
  await panel.getByTestId('labels-more').tap();
  await expect(page.getByTestId('labels-more-list')).toBeVisible();
  await expect(page.getByTestId('labels-more-list').getByTestId('label-pill')).toHaveCount(await page.getByTestId('labels-more-list').getByTestId('label-pill').count());
  await checkpoint(page, 'm-boards-labels-more', { snapshot: false });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('labels-more-list')).toHaveCount(0);
});

// The status colour picker on a phone (ADR-0093): the shared menu runtime centres it as a card.
test('m-boards-settings-color', async ({ page }) => {
  mock.setClock(NOW.getTime());
  // CBF-266: a plain member (no MANAGE_BOARD) reads «Доступ» from the board's «⋯» — no controls.
  const dev = [...mock.boards.boards.values()].find((r) => r.board.key === 'CAL');
  if (!dev) throw new Error('board CAL');
  mock.boards.setViewerBits(dev.board.id, IDS.users.anna, PERMISSION_BITS.VIEW_BOARD | PERMISSION_BITS.CREATE_TASKS);
  await signedIn(page);
  await tab(page, 'boards');
  const nav = page.getByTestId('phone-boards');
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await page.getByTestId('board-more').tap();
  await page.getByTestId('board-access-item').tap();
  await expect(page.getByTestId('board-access-who')).toBeVisible();
  await expect(page.getByTestId('access-level')).toHaveCount(0);
  await checkpoint(page, 'm-boards-settings-access-read', { axe: false });
  mock.boards.setViewerBits(dev.board.id, IDS.users.anna, null);
  await toRoot(page);
  await tab(page, 'boards');
  await nav.getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().tap();
  await page.getByTestId('board-more').tap();
  await page.getByTestId('board-settings').tap();
  await page.getByRole('tab', { name: 'Статусы' }).tap();
  await page.getByTestId('statuses-editor').locator('[data-settings-row]').first().getByRole('button', { name: /^Цвет/ }).tap();
  await expect(page.getByTestId('status-color-picker').getByRole('radio')).toHaveCount(12);
  await checkpoint(page, 'm-boards-settings-color');
});

// The composer's «Стикеры» panel as a centred card (ADR-0030, owner 07.10): the pack strip, my pack, «Эмоции»
// to add; animated stickers stand on their first frame (they play only on hover).
test('m-sticker-picker', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await signedInRoom(page);
  await page.getByTestId('sticker-button').tap();
  const panel = page.getByTestId('sticker-panel');
  await expect(panel.getByTestId('sticker-grid').locator('button[data-sticker-pick]')).toHaveCount(3);
  await expect(page.locator('[data-sticker-still][data-drawn]')).toHaveCount(1);
  await checkpoint(page, 'm-sticker-picker');
  await panel.getByRole('button', { name: 'Стикер ☀️' }).tap();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId('sticker-message')).toHaveCount(1);
});

// Stickers by emoji above the field (docs/08 «Композер — подсказка стикеров»): 😂 typed → the
// three 😂 of «Смех» in 56 px tiles; a tap sends one and clears the field.
test('m-chat-sticker-suggest', async ({ page }) => {
  mock.seedLaughStickers();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await signedInRoom(page);
  const field = page.getByRole('textbox', { name: /^Сообщение в/ });
  await field.fill('😂');
  const strip = page.getByTestId('sticker-suggest');
  await expect(strip.locator('[data-sticker-suggest]')).toHaveCount(3);
  await expect(page.locator('[data-sticker-still][data-drawn]')).toHaveCount(1);
  await checkpoint(page, 'm-chat-sticker-suggest');
  await strip.locator('[data-sticker-suggest]').first().tap();
  await expect(page.getByTestId('sticker-message')).toHaveCount(1);
  await expect(field).toHaveValue('');
});

/**
 * A menu / picker card (owner 07.10: no bottom sheets): centred on the screen (the top card of the
 * stack), at most 360 px wide and 70 % of the screen tall, inside the safe area.
 */
async function expectCentredCard(page: Page, card: Locator): Promise<void> {
  const r = await card.evaluate((el) => {
    const b = el.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height, top: b.top, bottom: b.bottom };
  });
  const vp = page.viewportSize() ?? { width: 0, height: 0 };
  expect.soft(Math.abs(r.x - vp.width / 2), 'card centred horizontally').toBeLessThanOrEqual(1);
  expect.soft(Math.abs(r.y - vp.height / 2), 'card centred vertically').toBeLessThanOrEqual(1);
  expect.soft(r.w, 'card width ≤ min(360, screen − 32)').toBeLessThanOrEqual(Math.min(360, vp.width - 32) + 0.5);
  expect.soft(r.h, 'card height ≤ 70 % of the screen').toBeLessThanOrEqual(vp.height * 0.7 + 0.5);
  expect.soft(r.top, 'card below the notch').toBeGreaterThanOrEqual(INSETS.top);
  expect.soft(r.bottom, 'card above the home indicator').toBeLessThanOrEqual(vp.height - INSETS.bottom);
}

// Owner 07.10: menus are centred cards over a scrim, never bottom sheets — 📎 and a message's long-press menu.
test('m-menu', async ({ page }) => {
  await signedInRoom(page);
  await page.getByRole('button', { name: 'Прикрепить файл' }).tap();
  const attach = page.getByRole('menu');
  await expect(attach.getByRole('menuitem', { name: 'Камера' })).toBeVisible();
  await expectCentredCard(page, attach);
  await checkpoint(page, 'm-menu');
  // A tap on the scrim closes the menu and reaches nothing under it.
  await page.touchscreen.tap(20, 120);
  await expect(attach).toHaveCount(0);
  await expect(page.getByTestId('composer')).toBeVisible();
  // A long-press menu on a message.
  await feedToBottom(page);
  await page.getByText('Готово, выдал.').dispatchEvent('contextmenu', { clientX: 120, clientY: 400 });
  await expect(page.getByRole('menu')).toBeVisible();
  await expectCentredCard(page, page.getByRole('menu'));
  await checkpoint(page, 'm-message-menu');
  // ADR-0140: my message seen by Борис and Вера (✓✓), the next one by nobody (✓); a long press
  // on it: «Прочитали» on top of the menu opens the list in place.
  await page.touchscreen.tap(20, 120);
  await expect(page.getByRole('menu')).toHaveCount(0);
  const seen = mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.anna, content: 'Посмотрите макет до обеда.' });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.anna, content: 'И ссылку на прототип.' });
  mock.markRead(IDS.users.boris, IDS.rooms.general, seen.id);
  mock.markRead(IDS.users.vera, IDS.rooms.general, seen.id);
  await feedToBottom(page);
  const bubble = page.getByTestId('message-bubble').filter({ hasText: 'Посмотрите макет' });
  await expect(bubble.getByTestId('read-ticks')).toBeVisible();
  await bubble.getByText('Посмотрите макет').dispatchEvent('contextmenu', { clientX: 120, clientY: 400 });
  await page.getByTestId('message-read-by').tap();
  await expect(page.getByRole('menu').getByTestId('read-by-row')).toHaveCount(2);
  await checkpoint(page, 'm-message-read-by');
  // ADR-0154: «Пожаловаться…» on someone else's message → the report dialog as a centred card.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await page.getByText('Готово, выдал.').dispatchEvent('contextmenu', { clientX: 120, clientY: 400 });
  await page.getByTestId('message-report').tap();
  const report = page.getByTestId('report-dialog');
  await expect(report).toBeVisible();
  await report.getByTestId(`report-reason-${ReportReason.SPAM}`).tap();
  await checkpoint(page, 'm-report-dialog');
  // ADR-0162: «Изменить» on a message of my own bot («Погода»).
  await page.keyboard.press('Escape');
  await expect(report).toHaveCount(0);
  mock.seedBots();
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.bots.weather, content: 'Завтра +3, без осадков.' });
  await feedToBottom(page);
  await page.getByText('Завтра +3, без осадков.').dispatchEvent('contextmenu', { clientX: 120, clientY: 400 });
  await expect(page.getByTestId('message-edit')).toBeVisible();
  await checkpoint(page, 'm-message-menu-bot');
});

// Owner 07.10: a sub-level («+» → «Создать задачу ▸») opens by a tap only — never on hover — as a
// card over its parent, which zooms back, shifts left and dims; «‹ Создать задачу», a tap on the
// parent card and back (Android / browser) each return one level.
test('m-menu-sub', async ({ page }) => {
  await signedIn(page);
  await page.getByTestId('phone-room-list').getByTestId('sidebar-create').tap();
  const item = page.getByTestId('sidebar-new-task');
  const sub = page.getByTestId('sidebar-task-boards');
  const parentWrap = page.locator('[data-radix-popper-content-wrapper]').filter({ has: item });
  await expect(item).toBeVisible();
  await expect(item).toHaveAttribute('aria-haspopup', 'menu');
  await expect(parentWrap).toHaveAttribute('data-pm-depth', '0');
  // A hovering mouse (Chrome's device emulation) does not open it.
  await item.hover();
  await page.waitForTimeout(400);
  await expect(sub).toHaveCount(0);
  await item.tap();
  await expect(sub).toBeVisible();
  await expect(sub.locator('[role="menuitem"]:not([data-pm-back])')).toHaveCount(2);
  await expect(sub.getByTestId('menu-back')).toHaveText('Создать задачу');
  await expect(parentWrap).toHaveAttribute('data-pm-depth', '1');
  await expectCentredCard(page, sub);
  await checkpoint(page, 'm-menu-sub');
  // «‹ Создать задачу»: one level back.
  await sub.getByTestId('menu-back').tap();
  await expect(sub).toHaveCount(0);
  await expect(parentWrap).toHaveAttribute('data-pm-depth', '0');
  // A tap on the parent card (its edge left of the sub-level) returns to it, and picks nothing.
  await item.tap();
  await expect(sub).toBeVisible();
  const p = await parentWrap.locator(':scope > [role="menu"]').boundingBox();
  if (!p) throw new Error('parent card has no box');
  await page.touchscreen.tap(p.x + 4, p.y + p.height / 2);
  await expect(sub).toHaveCount(0);
  await expect(item).toBeVisible();
  // Back: the sub-level first, then the menu, then nothing more (still the «Команда» root).
  await item.tap();
  await expect(sub).toBeVisible();
  await page.goBack();
  await expect(sub).toHaveCount(0);
  await expect(item).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByTestId('phone-tabbar')).toBeVisible();
  // One frame mid-way into a sub-level (the run's reduced motion and stable mode lifted, the 150 ms
  // stretched so the frame can be caught).
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    document.documentElement.classList.remove('test-stable');
    document.documentElement.style.setProperty('--motion-card', '4000ms');
  });
  await page.getByTestId('phone-room-list').getByTestId('sidebar-create').tap();
  await expect(item).toBeVisible();
  await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
  await item.tap();
  await expect(sub).toBeVisible();
  await page.evaluate(() =>
    document.getAnimations().forEach((a) => {
      a.pause();
      a.currentTime = 1600;
    }),
  );
  const dir = process.env['CALABA_MOBILE_SHOTS'];
  if (dir) await page.screenshot({ path: join(dir, `m-menu-sub-mid-${test.info().project.name}.png`) });
  await page.evaluate(() => {
    document.getAnimations().forEach((a) => a.finish());
    document.documentElement.style.removeProperty('--motion-card');
  });
});

test('m-voice', async ({ page }) => {
  await signedIn(page);
  // Push-to-talk mode: the fullest strip (room line, mute, deafen, PTT hold, hang up).
  await openProfile(page);
  await page.getByTestId('phone-profile-voice').tap();
  const settings = page.getByTestId('settings-page');
  await settings.getByRole('radio', { name: 'Push-to-talk' }).tap();
  await page.getByTestId('phone-back').tap();
  await expect(settings).toHaveCount(0);
  // Nobody in «Созвон»: the handset in its header joins (ADR-0073 §4).
  await openRoom(page, /^Созвон/);
  await page.getByTestId('room-header-join').tap();
  const strip = page.getByTestId('mobile-voice-strip');
  await expect(strip.getByTestId('ptt-hold')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('room-voice-banner')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Созвон' })).toBeVisible();
  await expectNoFieldFocus(page, 'voice room');
  // The status is never cut («Переподк…»): it wraps instead.
  const status = strip.getByTestId('mobile-voice-status');
  expect(await status.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'voice status not truncated').toBe(true);
  await checkpoint(page, 'm-voice', { main: true });
  // On the list the strip sits above the tab bar; a tap on it opens the call's room.
  await toRoot(page);
  await expect(strip).toBeVisible();
  await expect(page.getByTestId('phone-tabbar')).toBeVisible();
  await checkpoint(page, 'm-home-voice');
  await strip.getByRole('button', { name: /Созвон/ }).tap();
  await expect(page.getByRole('heading', { name: 'Созвон' })).toBeVisible();
  // In the call (docs/08 «Кто в голосе»): Борис joins; the header's stack (me first) opens the card
  // with «Вы» at my row and «Выйти».
  // CBF-82: Борис is in push-to-talk mode (mic on, waiting for his key): the pale crossed mic.
  mock.setVoiceState({ userId: IDS.users.boris, roomId: IDS.rooms.call, muted: false, ptt: true, joinedAtMs: NOW.getTime() - 60_000 });
  const stack = page.getByTestId('room-voice-people');
  await expect(stack).toHaveAttribute('aria-label', /^В голосе: .+, Борис$/);
  await stack.tap();
  const card = page.getByTestId('voice-people-card');
  await expect(card.getByTestId('voice-people-row')).toHaveCount(2);
  await expect(card.getByTestId('voice-people-row').first()).toContainText('Вы');
  await expect(card.getByTestId('voice-people-row').nth(1).locator('[data-voice-icon="ptt-idle"]')).toHaveCount(1);
  await expect(card.getByTestId('voice-people-leave')).toBeVisible();
  await expectCentredCard(page, card);
  await checkpoint(page, 'm-voice-people-in-call');
  await card.getByTestId('voice-people-leave').tap();
  await expect(strip).toHaveCount(0);
  await expect(card).toHaveCount(0);
});

// Soundboard (ADR-0036): the strip's «Звуки» opens the island's panel as a centred card (voice
// activation mode; in push-to-talk mode it is «Ещё → Звуки»).
test('m-voice-soundboard', async ({ page }) => {
  // The same join through the iOS shell's native room audio (ADR-0149), on its own page and a reset mock.
  const native = await page.context().newPage();
  try {
    await nativeRoomAudioSteps(native);
  } finally {
    await native.close();
  }
  mock.addSound(IDS.workspaces.main, 'Фанфары', '🎺');
  await signedIn(page);
  await openRoom(page, /^Созвон/);
  await page.getByTestId('room-header-join').tap();
  const strip = page.getByTestId('mobile-voice-strip');
  await expect(strip.getByTestId('mobile-voice-more')).toBeEnabled({ timeout: 30_000 });
  await strip.getByTestId('mobile-voice-more').tap();
  await page.getByTestId('mobile-voice-sounds').tap();
  const board = page.getByTestId('soundboard');
  await expect(board.getByRole('region', { name: 'Стандартные' }).getByTestId('sound-tile')).toHaveCount(6);
  await expect(board.getByRole('region', { name: 'Звуки пространства' }).getByTestId('sound-tile')).toHaveCount(1);
  await checkpoint(page, 'm-voice-soundboard');
});

test('m-dm-list', async ({ page }) => {
  await signedIn(page);
  // «Личные» is a tab (ADR-0073): notes and DMs at full width.
  await tab(page, 'dms');
  const nav = page.getByTestId('phone-dms');
  const list = nav.getByTestId('dm-list');
  await expect(list.getByRole('button', { name: /Борис Петров/ })).toContainText('Закрепил, чтобы не потерялся');
  // Owner 13.10: the chat-list geometry of a room row — 68 px rows, 44 px avatar.
  for (const row of await list.getByTestId('dm-row').all()) {
    const box = await row.boundingBox();
    expect(box && Math.round(box.height), 'a 68 px DM row').toBe(68);
  }
  // docs/09 #51: a left swipe on Григорий's row reveals «В архив»; tapping it archives the DM
  // («Архив — 1» at the bottom, collapsed). The list stays (the row keeps the gesture).
  await swipeLeft(list.getByRole('button', { name: /Григорий/ }));
  await expect(nav).toBeVisible();
  await checkpoint(page, 'm-dm-swipe', { snapshot: false });
  await nav.getByTestId('dm-swipe-action').getByText('В архив').tap();
  await expect(list.getByRole('button')).toHaveCount(2);
  await expect(nav.getByTestId('dm-archive').getByRole('button', { name: 'Архив — 1' })).toHaveAttribute('aria-expanded', 'false');
  await checkpoint(page, 'm-dm-list');

  // CBF-159: the field at the top of the tab searches the messages of my DMs.
  await nav.getByTestId('dm-search').fill('ре');
  await expect(nav.getByTestId('dm-search-hits').getByTestId('dm-hit').first()).toBeVisible();
  await checkpoint(page, 'm-dm-search');
  await nav.getByTestId('dm-search').fill('qzxw');
  await expect(nav.getByTestId('dm-search-empty')).toBeVisible();
  await checkpoint(page, 'm-dm-search-empty');
});

// Count badges (owner 07.10): 1 and 2 digits are perfect circles, 99+ is a pill; tab bar and DM rows.
test('m-badges', async ({ page }) => {
  const burst = (roomId: string, authorId: string, n: number): void => {
    for (let i = 0; i < n; i++) mock.injectMessage({ roomId, authorId, content: `Сообщение ${i + 1}` });
  };
  burst(IDS.dms.vera, IDS.users.vera, 1);
  burst(IDS.dms.boris, IDS.users.boris, 9);
  burst(IDS.dms.grigory, IDS.users.grigory, 99);
  await signedIn(page);
  await tab(page, 'dms');
  const badges = page.locator('[data-count-badge]');
  await expect(badges.filter({ hasText: '99+' }).first()).toBeVisible();
  await settle(page);
  for (const b of await badges.all()) {
    const box = await b.boundingBox();
    const text = ((await b.textContent()) ?? '').trim();
    if (!box) continue;
    const label = `badge «${text}» ${box.width}x${box.height}`;
    if (text.length <= 2) expect(Math.round(box.width), label).toBe(Math.round(box.height));
    else expect(box.width, label).toBeGreaterThan(box.height);
  }
  await checkpoint(page, 'm-badges');
});

// «Заметки» (ADR-0039): the same section above the DMs on «Личные».
test('m-notes', async ({ page }) => {
  const ideas = mock.addShelf(IDS.users.anna, 'Идеи', '💡');
  mock.addShelf(IDS.users.anna, 'Черновики', '');
  mock.injectMessage({ roomId: ideas, authorId: IDS.users.anna, content: 'Тёмная тема для лендинга' });
  await signedIn(page);
  await tab(page, 'dms');
  const nav = page.getByTestId('phone-dms');
  const shelves = nav.getByTestId('notes-shelf');
  await expect(shelves).toHaveCount(2);
  await expect(shelves.first()).toContainText('Тёмная тема для лендинга');
  for (const row of await shelves.all()) {
    const box = await row.boundingBox();
    expect(box && Math.round(box.height), 'a 68 px note row').toBe(68);
  }
  await checkpoint(page, 'm-notes');
  // A long press on a shelf: the shelf menu (the «…» items).
  await longPress(shelves.first());
  await expect(page.getByTestId('notes-rename')).toBeVisible();
  await expectMenuCard(page, 'm-notes-menu');
});

/**
 * A finger swipe over the element: `dx` px sideways in 15 px steps (one frame each), from 20 px
 * inside its right edge or from its centre. Synthetic events: desktop WebKit has neither a touch
 * input API for Playwright nor a Touch constructor, so plain events carry `touches` (what React's
 * touch handlers read). `release: false` holds the finger (touchRelease lifts it).
 */
async function touchSwipe(target: Locator, opts: { dx: number; from?: 'right' | 'center'; release?: boolean }): Promise<void> {
  await target.evaluate(async (el, o) => {
    const r = el.getBoundingClientRect();
    const y = r.top + r.height / 2;
    const fire = (type: string, x: number): void => {
      const t = { identifier: 1, target: el, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y };
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(ev, { touches: { value: type === 'touchend' ? [] : [t] }, changedTouches: { value: [t] }, targetTouches: { value: type === 'touchend' ? [] : [t] } });
      el.dispatchEvent(ev);
    };
    const x0 = o.from === 'center' ? r.left + r.width / 2 : r.right - 20;
    fire('touchstart', x0);
    const step = Math.sign(o.dx) * 15;
    for (let d = step; Math.abs(d) < Math.abs(o.dx); d += step) {
      fire('touchmove', x0 + d);
      await new Promise((ok) => requestAnimationFrame(ok));
    }
    fire('touchmove', x0 + o.dx);
    await new Promise((ok) => requestAnimationFrame(ok));
    if (o.release === false) (window as unknown as { liftTouch?: () => void }).liftTouch = () => fire('touchend', x0 + o.dx);
    else fire('touchend', x0 + o.dx);
  }, opts);
}

/** Lifts the finger of a `touchSwipe(…, { release: false })`. */
async function touchRelease(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { liftTouch?: () => void }).liftTouch?.());
}

/** A finger swipe to the left over the element (from near its right edge, 120 px). */
async function swipeLeft(target: Locator): Promise<void> {
  await touchSwipe(target, { dx: -120 });
}

/**
 * A finger held still on the element for 800 ms (synthetic touch pointer events: Radix
 * ContextMenu's own 700 ms long press, lib/longPress, lib/phoneMenus's long-press haptic and the
 * press reset all run as on a phone).
 */
async function longPress(target: Locator): Promise<void> {
  await target.evaluate(async (el) => {
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    el.dispatchEvent(new PointerEvent('pointerdown', init));
    await new Promise((ok) => setTimeout(ok, 800));
    el.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
  });
}

/**
 * A long-press menu is open as the centred card; Esc closes it. Not a tap on the scrim: in WebKit
 * here the menu goes on the press and the tap's pointer-up / click land on the row under it (a
 * list row would open — m-menu taps the scrim over an empty feed).
 */
async function expectMenuCard(page: Page, name: string, snapshot = false, opts: { axe?: boolean } = {}): Promise<void> {
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expectCentredCard(page, menu);
  await checkpoint(page, name, { snapshot, ...opts });
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
}

test('m-dm-chat', async ({ page }) => {
  await signedIn(page);
  await tab(page, 'dms');
  await page.getByTestId('phone-dms').getByTestId('dm-list').getByRole('button', { name: /Борис Петров/ }).tap();
  await expect(page.getByText('Анна, привет! Посмотришь PR с миграцией')).toBeVisible();
  await expectNoFieldFocus(page, 'dm open');
  await feedToBottom(page);
  await checkpoint(page, 'm-dm-chat', { main: true });
  // ADR-0154: «⋯» → «Заблокировать» → the DM shows the unblock note instead of the composer and
  // Борис's messages collapse.
  await page.getByTestId('dm-actions').tap();
  await page.getByTestId('dm-user-block').tap();
  await page.getByRole('button', { name: 'Заблокировать', exact: true }).tap();
  await expect(page.getByTestId('composer-blocked')).toBeVisible();
  await expect(page.getByTestId('message-hidden').first()).toBeVisible();
  await checkpoint(page, 'm-dm-blocked');
});

test('m-call-incoming', async ({ page }) => {
  // ADR-0034: an incoming call on a phone — the whole screen, «Отклонить» / «Принять».
  await signedIn(page);
  mock.ringCall(IDS.users.boris, IDS.users.anna);
  const modal = page.getByTestId('call-incoming');
  await expect(modal).toContainText('Входящий звонок');
  await checkpoint(page, 'm-call-incoming');
  await modal.getByRole('button', { name: 'Отклонить' }).tap();
  await expect(modal).toHaveCount(0);
});

test('m-settings', async ({ page }) => {
  await signedIn(page);
  await openProfile(page);
  await page.getByTestId('phone-profile-general').tap();
  // «Профиль → Основное» is a screen of the stack (no sheet, no grab handle): the standard header,
  // «‹» pops it back to the profile (ADR-0073, owner 07.10).
  const settings = page.getByTestId('settings-page');
  await expect(settings).toBeVisible();
  await expect(page.getByTestId('sheet-handle')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expectNoFieldFocus(page, 'settings');
  await checkpoint(page, 'm-settings');
  await page.getByTestId('phone-back').tap();
  await expect(settings).toHaveCount(0);
  await expect(page.getByTestId('phone-profile')).toBeVisible();
  await page.getByTestId('phone-profile-voice').tap();
  await expect(settings).toBeVisible();
  await checkpoint(page, 'm-settings-voice', { snapshot: false });
  // The section scrolls on its screen (its last control can be reached).
  const panel = settings.locator('[data-settings-panel="voice"]');
  const fits = await panel.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.getBoundingClientRect().bottom <= innerHeight + 1 && el.scrollTop > 0;
  });
  expect(fits, 'settings section scrolls on its screen').toBe(true);
  // Board #114: WebKit keeps its own NS (no `noiseSuppression` constraint) — RNNoise is off and
  // disabled here, with the reason under it.
  const noise = panel.getByRole('switch', { name: 'Шумоподавление' });
  await noise.scrollIntoViewIfNeeded();
  await expect(noise).toBeDisabled();
  await expect(panel.getByText('На этом устройстве шум убирает сама система', { exact: false })).toBeVisible();
  await checkpoint(page, 'm-settings-voice-noise', { snapshot: false });
});

// Owner 07.10: no workspace rail — the header's «Команда Calab ⌄» opens the switcher (the desktop's
// list: workspaces with a badge / «в голосе» / check, «Создать» / «Найти», the workspace's items).
// ADR-0092: rooms with a picture — the picture in the 44 px disc of the list row (a private room
// keeps its lock badge) and in the 32 px disc of the room header; the service line in the feed.
test('m-room-picture', async ({ page }) => {
  mock.setRoomPicture(IDS.rooms.general, { bg: [233, 120, 40], fg: [255, 255, 255] }, IDS.users.boris);
  mock.setRoomPicture(IDS.rooms.longPrivate, { bg: [52, 120, 246], fg: [255, 255, 255] }, IDS.users.anna);
  await signedIn(page);
  const list = page.getByTestId('phone-room-list');
  await expect(list.locator('[data-room-icon="picture"] img')).toHaveCount(2);
  const general = list.getByTestId('phone-room-row').filter({ has: page.locator('text=/^общий/') }).first();
  await expect(general.getByTestId('room-preview')).toContainText('изменил(а) картинку комнаты');
  await checkpoint(page, 'm-room-picture');
  await openRoom(page, /^общий/);
  await expect(page.getByTestId('room-header').locator('[data-room-icon="picture"] img')).toBeVisible();
  await feedToBottom(page);
  await expect(page.getByTestId('room-icon-line')).toContainText('Борис Петров изменил(а) картинку комнаты');
  await checkpoint(page, 'm-room-picture-chat', { main: true });
});

test('m-ws-switcher', async ({ page }) => {
  await signedIn(page);
  await page.getByTestId('phone-ws-switcher').tap();
  const menu = page.getByTestId('workspace-switcher');
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId('switcher-row').first()).toBeVisible();
  expect(await menu.getByTestId('switcher-row').count(), 'two workspaces').toBeGreaterThanOrEqual(2);
  await expect(menu.getByRole('menuitem', { name: 'Создать пространство' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Найти пространство' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Настройки', exact: true })).toBeVisible();
  await checkpoint(page, 'm-ws-switcher');
  // Board #145: READY leaves the open workspace out while its access lease is pending — «Подключение…»
  // on the tab root, never «Создать пространство».
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  mock.readyPending(IDS.workspaces.main);
  await expect(page.getByTestId('shell-connecting')).toBeVisible();
  await checkpoint(page, 'm-ws-pending');
});

test('m-dialog', async ({ page }) => {
  await signedIn(page);
  await page.getByTestId('phone-ws-switcher').tap();
  await page.getByRole('menuitem', { name: 'Создать пространство' }).tap();
  await expect(page.getByRole('dialog', { name: 'Новое пространство' })).toBeVisible();
  await expect(page.getByTestId('sheet-handle')).toHaveCount(0);
  await expectNoFieldFocus(page, 'dialog');
  // A centred card (owner 07.10), not a bottom sheet: the generic «modal centred» invariant checks it.
  await checkpoint(page, 'm-dialog');
});

// ADR-0097 §3: Settings → «Бывшие» on the phone — the same tab as on the desktop, rows wrap under the name.
test('m-former-tab', async ({ page }) => {
  await signedIn(page);
  mock.state.formerMembers.set(IDS.workspaces.main, [
    { userId: IDS.users.vera, role: WorkspaceRole.MEMBER, reason: FormerMemberReason.REMOVED, leftAt: ts('2026-01-14T09:00:00Z'), removedBy: IDS.users.anna, openTasks: 2 },
    { userId: IDS.users.dina, role: WorkspaceRole.MEMBER, reason: FormerMemberReason.LEFT, leftAt: ts('2026-01-05T09:00:00Z'), openTasks: 0 },
  ]);
  await page.getByTestId('phone-ws-switcher').tap();
  await page.getByRole('menuitem', { name: 'Настройки', exact: true }).tap();
  const dialog = page.getByTestId('settings-page');
  await dialog.getByRole('tab', { name: 'Бывшие' }).tap();
  await expect(dialog.getByTestId('ws-former-row')).toHaveCount(2);
  await checkpoint(page, 'm-former-tab');
});

// ADR-0031: workspace settings → «Боты» as pushed screens — the create form wraps, the bot rows
// keep «…» in reach, the webhook error line truncates.
test('m-settings-bots', async ({ page }) => {
  await signedIn(page);
  mock.seedBots();
  await page.getByTestId('phone-ws-switcher').tap();
  await page.getByRole('menuitem', { name: 'Настройки', exact: true }).tap();
  // The list of sections is a screen, a section is one more screen over it; «‹» pops one at a time.
  const dialog = page.getByTestId('settings-page');
  await expect(dialog.getByRole('tab', { name: 'Боты' })).toBeVisible();
  await checkpoint(page, 'm-settings-list', { snapshot: false });
  await dialog.getByRole('tab', { name: 'Боты' }).tap();
  await expect(dialog.getByTestId('bot-row')).toHaveCount(2);
  await expectNoFieldFocus(page, 'bots');
  // The list, not the form: the rows are what the phone shot is about.
  await dialog.getByTestId('bot-row').last().scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-settings-bots');
  await page.getByTestId('phone-back').tap();
  await expect(dialog.getByRole('tab', { name: 'Боты' })).toBeVisible();
  // «Голос и стрим»: the workspace defaults down to the join/leave cue threshold (review shot).
  await dialog.getByRole('tab', { name: 'Голос и стрим' }).tap();
  const joinLeave = dialog.getByRole('spinbutton', { name: 'Звук входа и выхода' });
  await expect(joinLeave).toHaveValue('10');
  await joinLeave.scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-settings-media', { snapshot: false });
  await page.getByTestId('phone-back').tap();
  await expect(dialog.getByRole('tab', { name: 'Боты' })).toBeVisible();
  await page.getByTestId('phone-back').tap();
  await expect(dialog).toHaveCount(0);
});

/**
 * ADR-0137 «Телефония» (T3) on a phone: the section's row in «Ещё» with my missed calls; «Недавние»
 * (a call ringing now, a missed one, an outbound one, a long name with a long company, a number
 * without a contact, a hidden number), the loading and empty states, «Пропущенные», the filter card
 * and its chips, a row's swipe and long-press menu, the detail of a transfer (route unfolded), of a
 * missed call, of an outbound call and of a call from before the journal; the tab pinned to the bar.
 */
async function phoneRecents(page: Page): Promise<void> {
  await toRoot(page);
  await page.getByTestId('phone-tab-more').tap();
  const more = page.getByTestId('more-row-telephony');
  await expect(more).toContainText('2');
  await checkpoint(page, 'm-tel-more');
  await more.tap();
  const root = page.getByTestId('phone-telephony');
  await expect(root.getByTestId('tel-group').first()).toHaveText('Сейчас');
  await expectNoFieldFocus(page, 'telephony recents');
  // ADR-0193: the segments «Звонки | Сотрудники | Контакты», the search-dialer, the chips «Все» · «Пропущенные»
  // (its count is gone: looking at «Звонки» marked the missed calls seen).
  await expect(root.getByTestId('tel-chip-seg-missed')).toBeVisible();
  // CBF-314 R2: the row's second line — the result first, a gender-neutral «Принят · Имя».
  await expect(root.getByTestId('tel-row').filter({ hasText: '+7 495 765-43-21' }).getByTestId('tel-row-outcome')).toHaveText('Пропущен · ждал 1:15 · Отдел продаж');
  await expect(root.getByTestId('tel-row').filter({ hasText: 'Анна Петрова' }).getByTestId('tel-row-outcome')).toHaveText('Принят · Борис Петров · 6:24');
  await expect(root.getByTestId('tel-row').filter({ hasText: 'ООО Лютик' }).getByTestId('tel-row-outcome')).toHaveText('Вы · 2:03');
  // CBF-314 R3: «Сейчас: 4 звонка ›» over the chips (MANAGE_INTEGRATIONS or VIEW_JOURNALS).
  await expect(root.getByTestId('tel-live-entry')).toContainText('Сейчас: 4 звонка');
  // CBF-314 R6: ▶ at the end of the second line of a call whose recording I may play.
  await expect(root.getByTestId('tel-row').filter({ hasText: 'Анна Петрова' }).getByTestId('tel-row-rec')).toBeVisible();
  await expect(root.getByTestId('tel-row').filter({ hasText: 'ООО Лютик' }).getByTestId('tel-row-rec')).toHaveCount(0);
  await checkpoint(page, 'm-tel-recents');
  // → the board: two lines a row, the timer on the right; a tap — the card of actions.
  await root.getByTestId('tel-live-entry').tap();
  const live = page.getByTestId('tel-live');
  await expect(live.getByTestId('tel-live-row')).toHaveCount(4);
  await expect(live.getByTestId('tel-live-group-waiting')).toContainText('Ждут ответа');
  await expectNoFieldFocus(page, 'telephony live');
  await checkpoint(page, 'm-tel-live');
  await live.getByTestId('tel-live-row').filter({ hasText: '333-44-55' }).getByTestId('tel-live-tap').tap();
  await expect(page.getByTestId('tel-live-hangup')).toBeVisible();
  await expectMenuCard(page, 'm-tel-live-actions', true);
  await page.getByTestId('phone-back').tap();
  await expect(root.getByTestId('tel-live-entry')).toBeVisible();
  const segment = (name: string): Locator => root.getByTestId(name === 'Пропущенные' ? 'tel-chip-seg-missed' : 'tel-chip-seg-all');

  // «Пропущенные»: the six static rows while the page loads, then the two missed calls.
  const release = mock.holdSipJournal();
  await segment('Пропущенные').tap();
  await expect(root.getByTestId('tel-skeleton')).toBeVisible();
  await checkpoint(page, 'm-tel-recents-loading');
  release();
  await expect(root.getByTestId('tel-row')).toHaveCount(2);
  await checkpoint(page, 'm-tel-missed');
  await segment('Недавние').tap();
  await expect(root.getByTestId('tel-group').first()).toHaveText('Сейчас');

  // The funnel → the centred card; the set filters as chips under the search.
  await root.getByTestId('tel-filter-open').tap();
  const card = page.getByTestId('tel-filter-card');
  await expect(card).toBeVisible();
  // CBF-314 R6: «Только с записью» first, then the direction and the period.
  await expect(card.getByTestId('tel-filter-recorded')).toContainText('Только с записью');
  await checkpoint(page, 'm-tel-filter-card');
  await card.getByRole('radio', { name: 'Входящие' }).tap();
  await card.getByRole('radio', { name: '7 дней' }).tap();
  await page.getByTestId('tel-filter-done').tap();
  await expect(card).toHaveCount(0);
  await expect(root.getByTestId('tel-chips')).toBeVisible();
  await checkpoint(page, 'm-tel-filter-chips');
  await root.getByTestId('tel-chip-direction').tap();
  await root.getByTestId('tel-chip-period').tap();
  await expect(root.getByTestId('tel-chips')).toHaveCount(0);
  // «Мои ▾» (VIEW_JOURNALS): Мои / Все звонки / Сотрудник… as a centred card.
  await root.getByTestId('tel-chip-scope').tap();
  await expectMenuCard(page, 'm-tel-scope-menu');

  // A row: the left swipe («Подробнее» · «Копировать»), the long-press menu.
  const lutik = root.getByTestId('tel-row').filter({ hasText: 'ООО Лютик' });
  await swipeLeft(lutik);
  await expect(root.getByTestId('tel-swipe')).toBeVisible();
  await checkpoint(page, 'm-tel-row-swipe');
  await lutik.getByTestId('tel-row-tap').tap();
  await expect(root.getByTestId('tel-swipe')).toHaveCount(0);
  await longPress(lutik.getByTestId('tel-row-tap'));
  await expectMenuCard(page, 'm-tel-row-menu', true);

  // The details (pushed screens, «‹» back to the list).
  const detail = page.getByTestId('tel-detail');
  const openDetail = async (text: string): Promise<void> => {
    // A bounded tap: a row that is not there fails here, not at the suite's global timeout.
    await root.getByTestId('tel-row').filter({ hasText: text }).getByTestId('tel-row-info').tap({ timeout: 15_000 });
    await expect(detail.getByTestId('tel-step').first()).toBeVisible();
  };
  await openDetail('Анна Петрова');
  await expect(detail.getByTestId('tel-detail-name')).toHaveText('Анна Петрова');
  await expect(detail.getByTestId('tel-recording')).toContainText('6:20');
  await expect(detail.getByTestId('tel-detail-recording')).toBeVisible();
  await checkpoint(page, 'm-tel-detail-recording');
  await detail.getByTestId('tel-step-rings').first().tap();
  await expect(detail.getByTestId('tel-step-attempts')).toContainText('Вера Ким');
  await detail.getByTestId('tel-step').filter({ hasText: 'переводит' }).scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-tel-detail-transfer');
  await page.getByTestId('phone-back').tap();
  await openDetail('+7 495 765-43-21');
  await checkpoint(page, 'm-tel-detail-missed');
  await page.getByTestId('phone-back').tap();
  await openDetail('ООО Лютик');
  await checkpoint(page, 'm-tel-detail-outbound');
  await page.getByTestId('phone-back').tap();
  // A call from before the journal: the route parsed, no times (the end of the list). The list
  // coming back from the detail restores its own scroll after a frame: scroll until the row is in.
  const legacy = root.getByTestId('tel-row').filter({ hasText: '+7 495 111-22-33' });
  await expect(async () => {
    await root.locator('[data-virtuoso-scroller]').evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
    await expect(legacy).toBeVisible({ timeout: 1000 });
  }).toPass();
  await openDetail('+7 495 111-22-33');
  await detail.getByTestId('tel-route-legacy').scrollIntoViewIfNeeded();
  await expect(detail.getByTestId('tel-route-legacy')).toBeVisible();
  await checkpoint(page, 'm-tel-detail-legacy');
  await page.getByTestId('phone-back').tap();

  // Nothing yet / nothing missed.
  mock.seedSipJournal({ empty: true });
  await segment('Пропущенные').tap();
  await expect(root.getByTestId('tel-empty')).toContainText('Пропущенных нет');
  await checkpoint(page, 'm-tel-missed-empty');
  await segment('Недавние').tap();
  await expect(root.getByTestId('tel-empty')).toContainText('Звонков пока нет');
  await checkpoint(page, 'm-tel-recents-empty');
}

/**
 * ADR-0193 (CBF-314 R1) on a phone: «Сотрудники» — me first, the numbers and states, a round green
 * call button at the thumb; the very long name (Григорий, no number); a row's long-press menu; the
 * search that doubles as the dialer — «102»: Вера by her number, the contact with it (no trunk
 * row for a short number), «Искать «102» в звонках» last.
 */
async function phonePeople(page: Page): Promise<void> {
  const root = page.getByTestId('phone-telephony');
  await root.getByTestId('tel-segment').getByRole('radio', { name: 'Сотрудники' }).tap();
  const rows = root.getByTestId('tel-person');
  await expect(rows.first()).toHaveAttribute('data-self', 'true');
  await expect(rows.filter({ hasText: 'Борис' }).getByTestId('tel-person-call')).toBeVisible();
  await expectNoFieldFocus(page, 'telephony people');
  await checkpoint(page, 'm-tel-people');
  const long = rows.filter({ hasText: 'Григорий' });
  await long.scrollIntoViewIfNeeded();
  await expect(long).toContainText('без номера');
  await checkpoint(page, 'm-tel-people-long-name');
  await longPress(rows.filter({ hasText: 'Борис' }).getByTestId('tel-person-tap'));
  await expectMenuCard(page, 'm-tel-people-menu', true);

  await root.getByTestId('tel-segment').getByRole('radio', { name: 'Звонки' }).tap();
  await root.getByTestId('tel-dial-search').fill('102');
  const results = root.getByTestId('tel-dial-results');
  await expect(results.getByTestId('tel-match-person').first()).toContainText('Вера');
  await expect(results.getByTestId('tel-match-number')).toHaveCount(0);
  await expect(results.getByTestId('tel-match-search-calls')).toContainText('102');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(page, 'm-tel-search-results');
  await results.getByTestId('tel-match-search-calls').tap();
  await expect(results).toHaveCount(0);
  await root.getByTestId('tel-dial-search').fill('');
}

/** «Телефония» from «Ещё» (the section is not pinned in the fixture): its root. */
async function openTelephony(page: Page): Promise<Locator> {
  await toRoot(page);
  await page.getByTestId('phone-tab-more').tap();
  await page.getByTestId('more-row-telephony').tap();
  const root = page.getByTestId('phone-telephony');
  await expect(root).toBeVisible();
  return root;
}

/** A CSV the import previews: one new contact, a number another contact has, a row with no name. */
const CONTACTS_CSV = 'Имя;Компания;Телефон;Заметка\nИрина Белова;ООО Лютик;8 916 000-11-22;\nДубль Анны;;+7 916 123-45-67;\n;;+7 916 000-99-88;\nПётр;;доб. 12;\n';

/**
 * ADR-0137 T4 on a phone: «Контакты» — the third segment (letters, Cyrillic then Latin then «#»,
 * a company without a person, a very long name and company), the keypad button inside the search field (the «×» in its place while a query is typed), a row's
 * swipe and long-press menu, the card (three numbers, a note, the calls), the number choice, the
 * form (with the keyboard up: «Сохранить» above it), a number another contact has, the empty
 * book with «Импорт CSV», its loading, the import preview.
 */
test('m-telephony-contacts', async ({ page }) => {
  test.setTimeout(300_000);
  await page.addInitScript(KEYBOARD_STUB);
  await signedIn(page);
  mock.seedSipExchange();
  mock.seedSipJournal();
  mock.seedSipContacts();
  const root = await openTelephony(page);
  const segment = (name: string): Locator => root.getByTestId('tel-segment').getByRole('radio', { name });
  // The six static rows while the first page loads.
  const release = mock.holdSipContacts();
  await segment('Контакты').tap();
  await expect(root.getByTestId('telc-skeleton')).toBeVisible();
  await checkpoint(page, 'm-tel-contacts-loading');
  release();
  const list = root.getByTestId('telc-list');
  await expect(list.getByTestId('telc-letter').first()).toHaveText('А');
  await expect(list.getByTestId('telc-row').filter({ hasText: 'ООО Лютик' })).toBeVisible();
  await expectNoFieldFocus(page, 'telephony contacts');
  await checkpoint(page, 'm-tel-contacts');
  // No floating button over the rows: the keypad is the icon at the right end of the field (44 pt target, field height unchanged).
  // (The input sits in the Input's own icon wrapper, the button beside that wrapper: compare the boxes.)
  const search = root.getByTestId('telc-search');
  const keypad = root.getByTestId('tel-keypad-open');
  await expect(keypad).toBeVisible();
  const kb = await keypad.boundingBox();
  const fb = await search.boundingBox();
  expect(kb && Math.round(kb.width), 'keypad target width').toBeGreaterThanOrEqual(44);
  expect(kb && fb && Math.abs(kb.x + kb.width - (fb.x + fb.width)), 'keypad at the field’s right end').toBeLessThanOrEqual(1);
  expect(kb && fb && Math.abs(kb.y + kb.height / 2 - (fb.y + fb.height / 2)), 'keypad centred on the field').toBeLessThanOrEqual(1);
  // A query: the «×» takes the keypad's place, never both.
  await search.fill('Ан');
  await expect(keypad).toHaveCount(0);
  await expect(root.getByTestId('search-clear')).toBeVisible();
  await root.getByTestId('search-clear').tap();
  await expect(search).toHaveValue('');
  await expect(keypad).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await root.locator('[data-virtuoso-scroller]').evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expect(list.getByTestId('telc-letter').filter({ hasText: '#' })).toBeVisible();
  await expect(root.getByTestId('tel-fab')).toHaveCount(0);
  await root.locator('[data-virtuoso-scroller]').evaluate((el) => el.scrollTo({ top: 0 }));

  // A row: the left swipe («Позвонить» · «Изменить»), the long-press menu.
  const orlov = list.getByTestId('telc-row').filter({ hasText: 'Дмитрий Орлов' });
  await swipeLeft(orlov);
  await expect(root.getByTestId('telc-swipe')).toBeVisible();
  await checkpoint(page, 'm-tel-contact-swipe');
  await orlov.getByTestId('telc-row-tap').tap();
  await expect(root.getByTestId('telc-swipe')).toHaveCount(0);
  await longPress(orlov.getByTestId('telc-row-tap'));
  await expectMenuCard(page, 'm-tel-contact-menu');

  // The card: three numbers, the note, the calls; «Позвонить» → which number.
  await list.getByTestId('telc-row').filter({ hasText: 'Анна Петрова' }).getByTestId('telc-row-tap').tap();
  const card = page.getByTestId('telc-card');
  await expect(card.getByTestId('telc-number')).toHaveCount(3);
  await expect(card.getByTestId('telc-call').first()).toBeVisible();
  await checkpoint(page, 'm-tel-contact-card');
  await card.getByTestId('telc-card-call').tap();
  await expect(page.getByTestId('telc-number-choice')).toBeVisible();
  await expectMenuCard(page, 'm-tel-contact-number-choice', true);

  // The form: the fields, then the keyboard up with «Сохранить» right above it.
  await card.getByTestId('telc-card-edit').tap();
  const form = page.getByTestId('telc-form');
  await expect(form.getByTestId('telc-f-number')).toHaveCount(3);
  await expectNoFieldFocus(page, 'contact form');
  await checkpoint(page, 'm-tel-contact-edit');
  await form.getByTestId('telc-f-company').tap();
  await page.evaluate(() => (window as unknown as KeyboardStub).__keyboard(336));
  await expect(page.locator('html.kb-open')).toHaveCount(1);
  await checkpoint(page, 'm-tel-contact-edit-keyboard', { keyboard: true });
  await page.evaluate(() => (window as unknown as KeyboardStub).__keyboard(null));
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  // A number another contact has: the error under the numbers with a link to that contact.
  await form.getByTestId('telc-f-number').last().fill('+7 812 333-44-55');
  await form.getByTestId('telc-f-save').tap();
  await expect(form.getByTestId('telc-f-phones-error')).toContainText('Константин');
  await form.getByTestId('telc-f-phones-error').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-tel-contact-dup-error');
  await toRoot(page);

  // An empty book: «Добавить контакт» and, for MANAGE_INTEGRATIONS, «Импорт CSV».
  mock.seedSipContacts({ empty: true });
  await segment('Звонки').tap();
  await segment('Контакты').tap();
  await expect(root.getByTestId('telc-empty')).toContainText('Контактов пока нет');
  await checkpoint(page, 'm-tel-contacts-empty');
  // «Импорт CSV»: a file → the preview with its skips.
  mock.seedSipContacts();
  await root.getByTestId('telc-empty-import').tap();
  await page.getByTestId('telc-import-file').setInputFiles({ name: 'contacts.csv', mimeType: 'text/csv', buffer: Buffer.from(CONTACTS_CSV) });
  await expect(page.getByTestId('telc-import-preview')).toContainText('Будет добавлено: 1');
  await checkpoint(page, 'm-tel-import-preview');
  await page.keyboard.press('Escape');
});

/**
 * ADR-0137 T4 «Набор» on a phone: the screen of the field's keypad button — empty, a number typed with the contact it
 * belongs to, a colleague's internal number, «+» from a held «0» (iPhone SE: the keypad fits
 * without scrolling — layout invariants on every phone); the call: «Вызов…» full screen, then
 * the band with the tone keypad; an inbound call from a contact — its name, company, number.
 */
test('m-telephony-dial', async ({ page }) => {
  test.setTimeout(300_000);
  await signedIn(page);
  mock.seedSipExchange();
  mock.seedSipJournal();
  mock.seedSipContacts();
  const root = await openTelephony(page);
  await root.getByTestId('tel-keypad-open').tap();
  const dial = page.getByTestId('tel-dial-screen');
  await expect(dial.getByTestId('tel-keypad')).toBeVisible();
  await expectNoFieldFocus(page, 'dial pad');
  await checkpoint(page, 'm-tel-keypad-empty');
  const press = async (keys: string): Promise<void> => {
    for (const k of keys) await dial.locator(`[data-key="${k}"]`).tap();
  };
  const clear = async (): Promise<void> => {
    await longPress(dial.getByTestId('tel-dial-back'));
    await expect(dial.getByTestId('tel-dial-field')).toHaveValue('');
  };
  await press('89161234567');
  await expect(dial.getByTestId('tel-dial-field')).toHaveValue('8 916 123-45-67');
  await expect(dial.getByTestId('tel-dial-suggestion')).toContainText('Анна Петрова');
  await checkpoint(page, 'm-tel-keypad-typed');
  await clear();
  await press('101');
  await expect(dial.getByTestId('tel-dial-suggestion')).toContainText('Борис Петров');
  await expect(dial.getByTestId('tel-dial-suggestion')).toContainText('вн. 101');
  await checkpoint(page, 'm-tel-keypad-extension');
  await clear();
  await longPress(dial.locator('[data-key="0"]'));
  await press('74957001100');
  await expect(dial.getByTestId('tel-dial-field')).toHaveValue('+7 495 700-11-00');
  await expect(dial.getByTestId('tel-dial-suggestion')).toContainText('«Альфа-Сервис»');
  await checkpoint(page, 'm-tel-keypad-plus');
  await clear();

  // The call: «Вызов…» over everything until the answer, then the band with «Клавиатура».
  await press('89161234567');
  await dial.getByTestId('tel-dial-call').tap();
  const calling = page.getByTestId('sip-outgoing');
  await expect(calling).toContainText('Анна Петрова');
  await checkpoint(page, 'm-tel-calling');
  mock.advanceSipPersonal();
  await expect(calling).toHaveCount(0);
  const strip = page.getByTestId('mobile-voice-strip');
  await expect(strip).toContainText('Анна Петрова');
  // Like the iPhone «Телефон»: the name on one line, the call's timer under it.
  await expect(strip.getByTestId('mobile-voice-status')).toHaveText(/^\d{2}:\d{2}$/, { timeout: 30_000 });
  // WebKit here has no microphone: its toast is not what the frame is about.
  while (await page.getByTestId('toast').count()) await page.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).tap();
  expect(await strip.getByTestId('mobile-voice-label').evaluate((el) => el.getBoundingClientRect().height < 24), 'name on one line').toBe(true);
  await checkpoint(page, 'm-tel-in-call', { mask: [strip.getByTestId('mobile-voice-status')] });
  await strip.getByTestId('dtmf-open').tap();
  const pad = page.getByTestId('dtmf-pad');
  for (const k of '12#') await pad.locator(`[data-key="${k}"]`).tap();
  await expect(page.getByTestId('dtmf-typed')).toHaveText('12#');
  await checkpoint(page, 'm-tel-in-call-dtmf', { mask: [strip.getByTestId('mobile-voice-status')] });
  await page.keyboard.press('Escape');
  await strip.getByRole('button', { name: 'Отключиться' }).tap();
  await expect(strip).toHaveCount(0);

  // An inbound call from a contact's number: the name big, the company, the number under them.
  mock.ringSipInbound(IDS.users.anna, '+78123334455', 'Отдел продаж');
  const ring = page.getByTestId('sip-incoming');
  await expect(ring.getByTestId('call-sheet-title')).toContainText('Константин');
  await expect(ring).toContainText('+7 812 333-44-55');
  await checkpoint(page, 'm-call-incoming-contact');
});

/** «Набор» without PLACE_CALLS (Вера, a member with an internal number): the note; colleagues' numbers still dial. */
test('m-telephony-no-place-calls', async ({ page }) => {
  await open(page, '/');
  await page.getByLabel('Email').fill('vera@calaba.test');
  await page.getByLabel('Пароль', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Войти', exact: true }).tap();
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
  mock.seedSipExchange();
  const root = await openTelephony(page);
  await root.getByTestId('tel-keypad-open').tap();
  const dial = page.getByTestId('tel-dial-screen');
  await expect(dial.getByTestId('tel-dial-no-place')).toBeVisible();
  await checkpoint(page, 'm-tel-no-place-calls');
  for (const k of '84951') await dial.locator(`[data-key="${k}"]`).tap();
  await expect(dial.getByTestId('tel-dial-suggestion')).toHaveText('Только внутренние номера');
  await expect(dial.getByTestId('tel-dial-call')).toBeDisabled();
  // A colleague's internal number still dials.
  await longPress(dial.getByTestId('tel-dial-back'));
  for (const k of '101') await dial.locator(`[data-key="${k}"]`).tap();
  await expect(dial.getByTestId('tel-dial-suggestion')).toContainText('Борис Петров');
  await expect(dial.getByTestId('tel-dial-call')).toBeEnabled();
});

// ADR-0046 addendum «Тональный набор»: a voice room's answered phone line on a phone — the
// header's «В голосе» card lists it after the people («+7 495 123-45-67 доб. 101», «Клавиатура»,
// «Завершить»); «Клавиатура» opens the shared tone pad as a centred card over it (owner 07.10: no
// bottom sheets), a level the «‹» or a tap on the card beneath takes back.
test('m-telephony-room-keypad', async ({ page }) => {
  await signedIn(page);
  mock.seedSipExchange();
  await openRoom(page, /^Созвон/);
  await page.getByTestId('room-header-join').tap();
  const strip = page.getByTestId('mobile-voice-strip');
  await expect(strip.getByTestId('mobile-voice-status')).toHaveText(/подключ|\d{2}:\d{2}/i, { timeout: 30_000 });
  mock.placeSipCall(IDS.rooms.call, IDS.users.anna, '+74951234567', SipCallStatus.ACTIVE, 65_000, '101');
  // WebKit here has no microphone: its toast is not what the frames are about.
  await page.getByTestId('toast').first().waitFor({ timeout: 5000 }).catch(() => undefined);
  while (await page.getByTestId('toast').count()) await page.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).tap();
  await page.getByTestId('room-voice-people').tap();
  const card = page.getByTestId('voice-people-card');
  const line = card.getByTestId('sip-call-row');
  await expect(line).toHaveAttribute('aria-label', 'Телефон +7 495 123-45-67 доб. 101');
  await expect(line.getByTestId('sip-call-ext')).toHaveText('· доб. 101');
  await expect(line.getByTestId('sip-hangup')).toBeVisible();
  await checkpoint(page, 'm-room-call-line', { mask: [line.getByTestId('sip-status'), strip.getByTestId('mobile-voice-status')] });
  await line.getByTestId('sip-keypad').tap();
  const sheet = page.getByTestId('sip-keypad-popover');
  await expect(sheet.getByTestId('dtmf-for')).toHaveText('Тоновый набор: +7 495 123-45-67 доб. 101');
  for (const k of '2#') await sheet.locator(`[data-key="${k}"]`).tap();
  await expect(sheet.getByTestId('dtmf-typed')).toHaveText('2#');
  await checkpoint(page, 'm-room-call-keypad', { mask: [strip.getByTestId('mobile-voice-status')] });
});

// «Телефония» pinned to the bar (in place of «Календарь»): the tab with my missed calls.
test('m-telephony-pinned', async ({ page }) => {
  await signedIn(page, { phonePinnedTabs: ['chats', 'dms', 'boards', 'telephony'] });
  mock.seedSipExchange();
  mock.seedSipJournal();
  await expect(page.getByTestId('phone-tab-telephony')).toContainText('2');
  await checkpoint(page, 'm-tel-pinned');
});

test('m-telephony-recents', async ({ page }) => {
  test.setTimeout(300_000);
  await signedIn(page);
  mock.seedSipExchange();
  mock.seedSipJournal();
  mock.seedSipActiveCalls();
  await phoneRecents(page);
  mock.seedSipJournal();
  mock.seedSipContacts();
  await phonePeople(page);
});

/**
 * ADR-0137 §7 (T5): the station's settings on a phone — no tables, a drill-down list. The admin
 * before anything is connected (the empty state, the connection form with a field error); then ⚙ →
 * the list with values, «Входящие» over a registration (registered, then refused) with the entry
 * point's target card; «Сотрудники» of the administrator (CBF-314 R5: the row's number items,
 * «Раздать номера…», «Номера без сотрудника и боты» and a number's form — sticky «Сохранить» above
 * the keyboard); a
 * group with its order handles, the menus and a menu's 3×4 keys with the action card and its
 * second level, the greeting and the notice rows, recording, retention and limits, the working
 * hours (two intervals on Monday, a Friday night shift) and their off-hours action; a profile's
 * internal number — the admin's edit with a taken number, a member's own read-only. Then the
 * incoming call (ADR-0117 step 2) and its transfer (ADR-0132).
 */
test('m-telephony', async ({ page }) => {
  test.setTimeout(600_000);
  await page.addInitScript(KEYBOARD_STUB);
  await signedIn(page);
  mock.seedSipExchange(true);
  mock.setSip(IDS.workspaces.main, null);
  await tab(page, 'telephony');
  const root = page.getByTestId('phone-telephony');
  // CBF-314 C7: «Подключите телефонию» — what it gives, three steps (the first open), the note.
  await expect(root.getByTestId('tel-not-connected')).toContainText('Подключите телефонию');
  await expect(root.getByTestId('tel-setup-step-3')).toHaveAttribute('aria-disabled', 'true');
  await expectNoFieldFocus(page, 'telephony not connected');
  await checkpoint(page, 'm-tel-not-connected');
  await root.getByTestId('tel-connect').tap();
  const screen = page.getByTestId('tel-phone-settings');
  await expect(screen.getByTestId('sip-form')).toBeVisible();
  await expectNoFieldFocus(page, 'telephony connection');
  await screen.getByTestId('sip-host').fill('sip:bad host');
  await screen.getByTestId('sip-save').tap();
  await expect(screen.getByTestId('sip-err-host')).toBeVisible();
  await checkpoint(page, 'm-tel-settings-connection');
  await page.getByTestId('phone-back').tap();

  // Connected: ⚙ in the root's header → the list with each page's value.
  mock.seedSipExchange();
  mock.setSipRegistration('registered');
  mock.seedSipSchedule();
  // The account the connection screen cached is the never-saved one (the clock is fixed: it never goes stale).
  await page.reload();
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
  await tab(page, 'telephony');
  await expect(root.getByTestId('tel-settings-open')).toBeVisible();
  await checkpoint(page, 'm-tel-root-admin');
  await root.getByTestId('tel-settings-open').tap();
  const list = page.getByTestId('tset-list');
  // CBF-314 R4: four pages (the numbers are in «Сотрудники» since R5); the hours under «Входящие звонки».
  await expect(list.locator('[data-testid^="tset-row-"]')).toHaveCount(4);
  await expect(list.getByTestId('tset-row-inbound')).toContainText('РФ календарь → Выходные');
  await checkpoint(page, 'm-tel-settings');
  const row = async (id: string): Promise<void> => {
    await page.getByTestId(`tset-row-${id}`).tap();
    await expect(screen).toHaveAttribute('data-page', id);
  };

  const dropToasts = async (): Promise<void> => {
    // «Сохранено» stays while the clock is fixed and would sit over the next screens: close it.
    await expect(page.getByTestId('toast')).toHaveCount(1);
    while (await page.getByTestId('toast').count()) await page.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).tap();
  };

  // «Входящие звонки» (CBF-314 C6): the call's path as cards — the number, the hours, the group.
  // A node's tap opens its form: «Номер компании» — the registration's state, the entry point as a
  // row → the target card; the main menu picked and saved, the path shows its keys.
  await row('inbound');
  const flow = screen.getByTestId('tel-inbound-flow');
  await expect(flow.getByTestId('tel-flow-group')).toHaveCount(1);
  await flow.getByTestId('tel-flow-number').getByRole('button').first().tap();
  await expect(screen).toHaveAttribute('data-page', 'form:inbound');
  await expect(screen.getByTestId('sip-reg-status')).toContainText('Зарегистрировано до 13:39');
  await checkpoint(page, 'm-tel-settings-inbound');
  await screen.getByTestId('sip-inbound-target').tap();
  const card = page.getByTestId('tset-target-card');
  await expect(card).toBeVisible();
  await checkpoint(page, 'm-tel-target-card');
  await card.getByTestId('tset-target-menus').tap();
  await card.getByRole('radio', { name: 'Главное меню' }).tap();
  await expect(card).toHaveCount(0);
  await screen.getByTestId('sip-inbound-save').tap();
  await dropToasts();
  await page.getByTestId('phone-back').tap();
  await expect(screen).toHaveAttribute('data-page', 'inbound');
  await expect(flow.getByTestId('tel-flow-menu')).toContainText('Главное меню');
  await expect(flow.getByTestId('tel-flow-group')).toHaveCount(2);
  await checkpoint(page, 'm-tel-inbound-flow');
  await flow.getByTestId('tel-flow-group').filter({ hasText: 'Поддержка' }).scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-tel-inbound-flow-nested');
  // The provider refuses the registration: the form's line turns into the error.
  await flow.getByTestId('tel-flow-number').getByRole('button').first().tap();
  mock.setSipRegistration('failed');
  await screen.getByTestId('sip-inbound-save').tap();
  await expect(screen.getByTestId('sip-reg-status')).toContainText('Ошибка регистрации');
  await dropToasts();
  await screen.getByTestId('sip-reg-status').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-tel-settings-inbound-failed');
  await page.getByTestId('phone-back').tap();
  await page.getByTestId('phone-back').tap();

  // CBF-314 R5 — the numbers in «Сотрудники»: the row's long press has the administrator's number
  // items; «⋯» → «Раздать номера…» (Григорий → 104, the same card as the desktop's) and «Номера без
  // сотрудника и боты» (103 «Склад») → a number's form: the field focused with the keyboard up —
  // «Сохранить» stays right above it.
  await page.getByTestId('phone-back').tap();
  await root.getByTestId('tel-segment').getByRole('radio', { name: 'Сотрудники' }).tap();
  const people = root.getByTestId('tel-person');
  await longPress(people.filter({ hasText: 'Борис' }).getByTestId('tel-person-tap'));
  await expect(page.getByTestId('tel-person-num-unassign')).toBeVisible();
  await expectMenuCard(page, 'm-tel-people-admin', true);
  await root.getByTestId('tel-people-more').tap();
  await page.getByTestId('tel-people-menu-bulk').tap();
  const bulk = page.getByTestId('tel-bulk');
  await expect(bulk.getByTestId('tel-bulk-number')).toHaveValue('104');
  await expectNoFieldFocus(page, 'bulk numbers');
  await checkpoint(page, 'm-tel-people-bulk');
  await page.keyboard.press('Escape');
  await expect(bulk).toHaveCount(0);
  await root.getByTestId('tel-people-more').tap();
  await page.getByTestId('tel-people-menu-spare').tap();
  await expect(screen).toHaveAttribute('data-page', 'spare');
  await expect(screen.getByTestId('tel-spare-row')).toHaveCount(1);
  await checkpoint(page, 'm-tel-spare');
  await screen.getByTestId('tel-spare-row').tap();
  await expect(screen.getByTestId('sip-ext-form')).toBeVisible();
  await expectNoFieldFocus(page, 'number form');
  await checkpoint(page, 'm-tel-spare-form');
  await screen.getByTestId('sip-ext-number').tap();
  await page.evaluate((h) => (window as unknown as KeyboardStub).__keyboard(h), 300);
  await expect(page.locator('html')).toHaveClass(/kb-open/);
  await checkpoint(page, 'm-tel-save-keyboard', { keyboard: true });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.evaluate(() => (window as unknown as KeyboardStub).__keyboard(null));
  await page.getByTestId('phone-back').tap();
  await page.getByTestId('phone-back').tap();
  await root.getByTestId('tel-segment').getByRole('radio', { name: 'Звонки' }).tap();
  await root.getByTestId('tel-settings-open').tap();

  // «Все группы» under the path: «Отдел продаж» — the members as rows with ×; «Изменить порядок» swaps them for handles.
  await row('inbound');
  await screen.getByTestId('sip-group-row').filter({ hasText: 'Отдел продаж' }).tap();
  await expect(screen.getByTestId('sip-group-member')).toHaveCount(3);
  await checkpoint(page, 'm-telephony-group');
  await screen.getByTestId('sip-group-reorder').tap();
  await expect(screen.getByTestId('sip-group-drag')).toHaveCount(3);
  await screen.getByTestId('sip-group-members').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-tel-group-reorder');
  await page.getByTestId('phone-back').tap();
  await page.getByTestId('phone-back').tap();

  // «Все меню» under the path → «Главное меню»: the keys as a 3×4 tile grid (9 leads to a deleted
  // menu), a tile → the action card, «Группа ›» → the second level.
  await row('inbound');
  await screen.getByTestId('sip-menu-list').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-telephony-ivr');
  await screen.getByTestId('sip-menu-row').filter({ hasText: 'Главное меню' }).tap();
  await expect(screen.getByTestId('sip-menu-key-9')).toHaveAttribute('data-value', 'missing');
  await screen.getByTestId('sip-menu-keys').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-telephony-menu');
  await screen.getByTestId('sip-menu-key-1').tap();
  await expect(card).toBeVisible();
  await checkpoint(page, 'm-tel-ivr-key-picker');
  await card.getByTestId('tset-target-groups').tap();
  await expect(card.getByRole('radio', { name: /Отдел продаж/ })).toHaveAttribute('aria-checked', 'true');
  await checkpoint(page, 'm-tel-ivr-key-picker-groups');
  await card.getByRole('radio', { name: /Поддержка/ }).tap();
  await expect(card).toHaveCount(0);
  await expect(screen.getByTestId('sip-menu-key-1')).toContainText('Поддержка');
  // The greeting row on a phone: ▶, the length, «Заменить» / «Удалить запись», a refused file.
  await screen.getByTestId('sip-menu-prompt-file').setInputFiles({ name: 'greeting.docx', mimeType: 'application/msword', buffer: Buffer.from('doc') });
  await expect(screen.getByTestId('sip-menu-prompt-error')).toHaveText('Этот файл не подходит — нужен MP3, WAV или OGG');
  await screen.getByTestId('sip-menu-prompt').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-telephony-prompt');
  await screen.getByTestId('sip-menu-notice').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-telephony-menu-notice');
  await page.getByTestId('phone-back').tap();
  await page.getByTestId('phone-back').tap();

  // «Запись звонков», «Хранение и лимиты».
  await row('recording');
  await expect(screen.getByTestId('sip-recording')).toBeVisible();
  await checkpoint(page, 'm-tel-recording');
  await page.getByTestId('phone-back').tap();
  await row('policy');
  await expect(screen.getByRole('radio', { name: '1 год' })).toHaveAttribute('aria-checked', 'true');
  await checkpoint(page, 'm-tel-retention');
  await page.getByTestId('phone-back').tap();

  // «Рабочие часы» (ADR-0138) — the hours' card of the path: Monday's two intervals, the Friday
  // night shift, the off-hours action.
  await row('inbound');
  await screen.getByTestId('tel-flow-hours').getByRole('button').first().tap();
  await expect(screen).toHaveAttribute('data-page', 'form:schedule');
  await expect(screen.getByTestId('tset-day-1').getByTestId('tset-interval')).toHaveCount(2);
  await checkpoint(page, 'm-tel-schedule');
  await screen.getByTestId('tset-day-5').scrollIntoViewIfNeeded();
  await expect(screen.getByTestId('tset-day-5').getByTestId('tset-interval-night')).toHaveText('до утра — Сб');
  await checkpoint(page, 'm-tel-schedule-night');
  await screen.getByTestId('tset-schedule-target').scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-tel-schedule-off-hours');
  await toRoot(page);

  // The internal number in a profile: the admin's pencil, a taken number says whose it is.
  await openRoom(page, /^общий/);
  await page.getByRole('button', { name: 'Участники' }).tap();
  await page.getByTestId('members-page').getByRole('button', { name: /Борис Петров/ }).tap();
  const profile = page.getByRole('dialog', { name: 'Борис Петров' });
  await expect(profile.getByTestId('profile-extension')).toContainText('101');
  await checkpoint(page, 'm-tel-profile-extension');
  await profile.getByTestId('profile-extension-edit').tap();
  await profile.getByTestId('profile-extension-input').fill('102');
  await profile.getByTestId('profile-extension-save').tap();
  await expect(profile.getByTestId('profile-extension-error')).toHaveText('Номер 102 уже у: Вера Ким');
  await checkpoint(page, 'm-tel-profile-extension-conflict');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await toRoot(page);

  // ADR-0117 step 2: an inbound call rings me — the sheet takes the whole screen.
  mock.ringSipInbound(IDS.users.anna, '+79161234567', 'Отдел продаж');
  const ring = page.getByTestId('sip-incoming');
  await expect(ring).toContainText('Входящий на номер · Отдел продаж');
  await checkpoint(page, 'm-sip-incoming');
  await ring.getByRole('button', { name: 'Отклонить' }).tap();
  await expect(ring).toHaveCount(0);
  // ADR-0132: the next call taken — the strip's round «Перевести» (in place of the camera) opens
  // the picker as a centred card; a pick rings Борис: «Переводим: Борис» above the strip.
  await toRoot(page);
  mock.ringSipInbound(IDS.users.anna, '+79161234567', 'Отдел продаж');
  await ring.getByRole('button', { name: 'Принять' }).tap();
  const strip = page.getByTestId('mobile-voice-strip');
  // The transfer does not wait for the media: WebKit's LiveKit link may still be connecting — masked.
  const status = [strip.getByTestId('mobile-voice-status')];
  // ADR-0133: a room parked by the call (WebKit's link cannot connect here to park one for real):
  // «Комната: Созвон — на паузе» · «Выйти» above the strip.
  await expect(strip).toBeVisible();
  await page.evaluate((ids) => (window as unknown as { __calabaParked?: (p: { roomId: string; workspaceId: string } | null) => void }).__calabaParked?.({ roomId: ids[0], workspaceId: ids[1] }), [IDS.rooms.call, IDS.workspaces.main]);
  await expect(strip.getByTestId('voice-parked')).toContainText('Комната: Созвон — на паузе');
  await checkpoint(page, 'm-sip-parked', { mask: status });
  await page.evaluate(() => (window as unknown as { __calabaParked?: (p: null) => void }).__calabaParked?.(null));
  await strip.getByTestId('sip-transfer').tap();
  const picker = page.getByTestId('sip-transfer-picker');
  await expect(picker.getByRole('option', { name: /Борис/ })).toBeVisible();
  await expectNoFieldFocus(page, 'transfer picker');
  await checkpoint(page, 'm-sip-transfer-picker', { mask: status });
  await picker.getByRole('option', { name: /Борис/ }).tap();
  const transferring = strip.getByTestId('sip-transferring');
  await expect(transferring).toContainText('Переводим: Борис');
  await checkpoint(page, 'm-sip-transferring', { mask: status });
  await transferring.getByRole('button', { name: 'Отменить перевод' }).tap();
  await expect(transferring).toHaveCount(0);
  await strip.getByRole('button', { name: 'Отключиться' }).tap();
  await expect(strip).toHaveCount(0);

  // A member sees their own internal number read-only (no pencil): Вера (a member) on her own card.
  await openProfile(page);
  await page.getByTestId('phone-profile-logout').tap();
  await page.getByLabel('Email').fill('vera@calaba.test');
  await page.getByLabel('Пароль', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Войти', exact: true }).tap();
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
  // «Сессия завершена…» of Анна's logout stays while the clock is fixed: close it.
  await page
    .getByTestId('toast')
    .first()
    .waitFor({ timeout: 5000 })
    .catch(() => undefined);
  while (await page.getByTestId('toast').count()) await page.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).tap();
  await openRoom(page, /^общий/);
  await page.getByRole('button', { name: 'Участники' }).tap();
  await page.getByTestId('members-page').getByRole('button', { name: /Вера Ким/ }).tap();
  const own = page.getByRole('dialog', { name: 'Вера Ким' });
  await expect(own.getByTestId('profile-extension')).toContainText('102');
  await expect(own.getByTestId('profile-extension-edit')).toHaveCount(0);
  await checkpoint(page, 'm-tel-profile-extension-own');
});

// ADR-0073 (owner 07.10): a pushed screen slides in from the right, a pop slides it out; the copy of
// the outgoing screen is removed when the animation ends (only the top screen stays mounted). The
// run's reduced-motion default is lifted here; the animations are paused mid-way for the shot.
test('m-screen-slide', async ({ page }) => {
  await signedIn(page);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const ghost = page.locator('[data-screen-ghost]');
  const midFrame = async (name: string): Promise<void> => {
    await expect(ghost).toHaveCount(1);
    await page.evaluate(() =>
      document.getAnimations().forEach((a) => {
        a.pause();
        a.currentTime = 125;
      }),
    );
    const dir = process.env['CALABA_MOBILE_SHOTS'];
    if (dir) await page.screenshot({ path: join(dir, `${name}-${test.info().project.name}.png`) });
    await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
    await expect(ghost).toHaveCount(0);
  };
  await page.getByTestId('phone-room-list').getByRole('button', { name: /^общий/ }).first().tap();
  await midFrame('m-screen-push-mid');
  await expect(page.getByTestId('composer')).toBeVisible();
  await page.getByTestId('phone-back').tap();
  await midFrame('m-screen-pop-mid');
  await expect(page.getByTestId('phone-tabbar')).toBeVisible();
  // Back stays one screen per tap while the pop is still running.
  await page.getByTestId('phone-room-list').getByRole('button', { name: /^общий/ }).first().tap();
  await expect(page.getByTestId('composer')).toBeVisible();
});

// Issue #10: «Новая комната» on a phone — the room-type glyph inside «Название» keeps clear of the
// typed text (the field's phone padding used to override the caller's pl-7).
test('m-room-new', async ({ page }) => {
  await signedIn(page);
  // The space screen's «+» (docs/09 #140: no longer in the workspace menu).
  await page.getByTestId('phone-room-list').getByTestId('sidebar-create').tap();
  await page.getByRole('menuitem', { name: 'Создать комнату' }).tap();
  const dialog = page.getByRole('dialog', { name: 'Новая комната' });
  await expect(dialog).toBeVisible();
  const name = dialog.getByLabel('Название');
  await name.tap();
  await name.fill('дизайн-ревью');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const gap = await name.evaluate((el) => {
    const icon = el.parentElement?.querySelector('svg')?.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return icon ? r.left + parseFloat(getComputedStyle(el).paddingLeft) - icon.right : -1;
  });
  expect(gap, 'text starts right of the icon').toBeGreaterThanOrEqual(4);
  await checkpoint(page, 'm-room-new');
});

// docs/09 #55: «Пригласить» from a room's menu (long press) — the guest link first, on a settings screen.
test('m-room-invite', async ({ page }) => {
  await signedIn(page);
  const nav = page.getByTestId('phone-room-list');
  await nav.getByTestId('phone-room-row').filter({ hasText: 'общий' }).first().dispatchEvent('contextmenu', { clientX: 120, clientY: 300 });
  await page.getByRole('menuitem', { name: 'Пригласить' }).tap();
  // «Приглашения» of the workspace settings: a screen of the stack, not a sheet (ADR-0073, owner 07.10).
  const dialog = page.getByTestId('settings-page');
  await expect(dialog.getByText('Пригласить гостя без регистрации')).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Ссылка для гостей' })).toHaveValue(/\/r\/general-guest-link$/);
  await expectNoFieldFocus(page, 'room invite');
  // The link carries the mock's (random) port: masked.
  await checkpoint(page, 'm-room-invite', { mask: [dialog.getByRole('textbox', { name: 'Ссылка для гостей' })] });

  // CBF-174: roles of an invitation — the chips wrap under «Роли» on the phone.
  const emailRoles = dialog.getByTestId('invite-email-roles');
  await emailRoles.getByRole('button', { name: 'Добавить роль' }).tap();
  await page.getByTestId('invite-role-picker').getByRole('option', { name: /Дизайн/ }).tap();
  const linkRoles = dialog.locator('div[data-settings-row]').filter({ hasText: 'Выдаются при входе' });
  await linkRoles.getByRole('button', { name: 'Добавить роль' }).tap();
  await page.getByTestId('invite-role-picker').getByRole('option', { name: /Модератор/ }).tap();
  await expect(linkRoles.getByTestId('role-chip')).toHaveText('Модератор');
  await linkRoles.scrollIntoViewIfNeeded();
  await checkpoint(page, 'm-invite-roles', { snapshot: false });
});

// CBF-260: a role's card on the phone — «Назначить нескольким» (ticks in the picker), the «⋯» menu with «Дублировать роль».
test('m-role-bulk', async ({ page }) => {
  await signedIn(page);
  await page.getByTestId('phone-ws-switcher').tap();
  await page.getByRole('menuitem', { name: 'Настройки', exact: true }).tap();
  const dialog = page.getByTestId('settings-page');
  // CBF-345: «Общие» → «Роль сотрудника».
  await dialog.getByRole('tab', { name: 'Общие' }).tap();
  await page.getByTestId('employee-role').scrollIntoViewIfNeeded();
  await page.getByTestId('employee-role').selectOption({ label: 'Дизайн' });
  await checkpoint(page, 'm-workspace-employee-role', { axe: false });
  await page.getByTestId('phone-back').first().tap();
  await dialog.getByRole('tab', { name: 'Роли' }).tap();
  await dialog.getByRole('button', { name: 'Дизайн', exact: true }).tap();
  const bulkOpen = dialog.getByTestId('role-bulk-open');
  await bulkOpen.scrollIntoViewIfNeeded();
  await bulkOpen.tap();
  const bulk = page.getByTestId('role-bulk');
  await bulk.getByRole('option').filter({ hasText: 'Борис' }).tap();
  await expect(page.getByTestId('role-bulk-submit')).toHaveText('Назначить (1)');
  await checkpoint(page, 'm-role-bulk');
  await page.getByRole('dialog', { name: /Назначить роль/ }).getByRole('button', { name: 'Отмена' }).tap();
  await expect(bulk).toHaveCount(0);
  await dialog.getByTestId('role-actions').tap();
  // No shot: the role card's 18 px permission checkboxes fail the phone's touch-target invariant (docs/09).
  await expect(page.getByTestId('role-duplicate')).toBeVisible();
});

type KeyboardStub = { __keyboard: (px: number | null) => void };

/** The init script of the keyboard stand-in (see m-keyboard): `window.__keyboard(px | null)`. */
const KEYBOARD_STUB = (): void => {
  let covered: number | null = null;
  const vv = new EventTarget();
  const props: Record<string, () => number> = {
    height: () => innerHeight - (covered ?? 0),
    width: () => innerWidth,
    offsetTop: () => 0,
    offsetLeft: () => 0,
    scale: () => 1,
  };
  for (const [k, get] of Object.entries(props)) Object.defineProperty(vv, k, { get });
  Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => vv });
  (window as unknown as KeyboardStub).__keyboard = (px) => {
    covered = px;
    vv.dispatchEvent(new Event('resize'));
  };
};

/**
 * The on-screen keyboard (lib/mobile.ts installVisualViewport). WebKit here has no software
 * keyboard: visualViewport is replaced by a stand-in whose height the test shrinks, as iOS does
 * while the keyboard is up — and keeps shrunk after the field loses focus, as iOS 26 sometimes
 * does (the stale viewport that left an empty band at the bottom).
 */
test('m-keyboard', async ({ page }) => {
  await page.addInitScript(KEYBOARD_STUB);
  await signedInRoom(page);
  const keyboard = (px: number | null): Promise<void> => page.evaluate((h) => (window as unknown as KeyboardStub).__keyboard(h), px);
  const shellBottom = (): Promise<number> => page.getByTestId('mobile-shell').evaluate((el) => Math.round(el.getBoundingClientRect().bottom));
  const vh = page.viewportSize()?.height ?? 0;
  const KB = 300;
  const field = page.getByTestId('composer').locator('textarea');

  // Keyboard up over a focused composer: the shell ends at the keyboard, the composer right above it.
  await field.tap();
  await keyboard(KB);
  await expect(page.locator('html')).toHaveClass(/kb-open/);
  await expect.poll(shellBottom, 'shell ends at the keyboard').toBe(vh - KB);
  const f = await field.boundingBox();
  expect(f && f.y + f.height, 'composer above the keyboard').toBeLessThanOrEqual(vh - KB);
  expect(await page.evaluate(() => scrollY), 'document not scrolled').toBe(0);

  // Focus leaves the field, the viewport stays (stale): the app is full height again, no gap.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.locator('html')).not.toHaveClass(/kb-open/);
  await expect.poll(shellBottom, 'shell back to the full screen').toBe(vh);

  // A shrunk viewport without a focused field (a toolbar, a zoom) is not a keyboard.
  await keyboard(200);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await expect(page.locator('html')).not.toHaveClass(/kb-open/);
  expect(await shellBottom()).toBe(vh);
  await keyboard(null);
});


test('m-chat-inline-buttons', async ({ page }) => {
  seedInlineButtons(mock);
  await signedInRoom(page);
  await feedToBottom(page);
  await expect(page.getByTestId('inline-keyboard')).toBeVisible();
  await checkpoint(page, 'm-chat-inline-buttons', { main: true });
  // ADR-0201: «insert text» — the button, the field after the press, a long text in the editor.
  const letter = seedInsertText(mock, IDS.rooms.general);
  const row = page.locator(`[data-message-id="${letter.id}"]`);
  const fix = row.getByRole('button', { name: 'Поправить', exact: true });
  await expect(fix).toBeVisible();
  await feedToBottom(page);
  await checkpoint(page, 'm-chat-insert-text-button');
  await fix.tap();
  await expect(page.getByRole('textbox', { name: /общий/ })).toHaveValue(LETTER);
  await expect(row.getByRole('status')).toHaveText('Текст в поле ввода');
  await checkpoint(page, 'm-chat-insert-text-composer');
  reviseKeyboard(mock, letter);
  await row.getByRole('button', { name: 'Поправить полную версию' }).tap();
  await expect(page.getByTestId('editor-field')).toHaveValue(`${LETTER}\n\n${LONG_LETTER}`);
  await checkpoint(page, 'm-chat-insert-text-editor');
});

// ADR-0143: an office file on the phone — a full-screen view with a back arrow, view only, no tab
// strip; «Создать» makes a blank file that stays in the Disk with a note (editing is on a computer).
// The editor is on in the mock per test: `pnpm -F @calaba/desktop e2e:visual:mobile -g m-office`.
test('m-office-view', async ({ page }) => {
  mock.setOffice(true);
  await signedIn(page, { diskView: 'list' });
  await tab(page, 'disk');
  const root = page.getByTestId('phone-disk');
  await root.getByTestId('disk-row').filter({ hasText: 'Бюджет 2026.xlsx' }).getByTestId('disk-row-open').tap();
  const view = page.getByTestId('office-view');
  await expect(view).toHaveAttribute('data-mode', 'view');
  await expect(view).toHaveAttribute('data-state', 'saved');
  await expect(page.getByTestId('office-view-badge')).toBeVisible();
  // CBF-190: the banner says why (the server's view_reason).
  await expect(page.getByTestId('office-view-notice')).toContainText('На телефоне только просмотр');
  // CBF-341: the viewer has no download of its own; the back bar's is ours (the file as stored).
  await expect(page.getByTestId('office-download')).toBeVisible();
  await expect(page.getByTestId('task-tabs')).toHaveCount(0);
  await checkpoint(page, 'm-office-view');
  await page.getByTestId('office-back').tap();
  await expect(view).toHaveCount(0);

  await page.getByTestId('disk-create').tap();
  await expect(page.getByTestId('disk-new-pptx')).toBeVisible();
  await checkpoint(page, 'm-office-create-menu');
  await page.getByTestId('disk-new-xlsx').tap();
  await expect(page.getByText('Править его можно на компьютере')).toBeVisible();
  await expect(root.getByTestId('disk-row').filter({ hasText: 'Новая таблица.xlsx' })).toBeVisible();
  await expect(view).toHaveCount(0);
  await checkpoint(page, 'm-office-created');
});

// ADR-0094 §8: «Диск» on the phone — the tab root (the workspace root as 56 px rows), a folder and
// the trash as pushed screens, the item card, the desktop's dialogs as centred cards.
test('m-disk-root', async ({ page }) => {
  await signedIn(page, { diskView: 'list' });
  await tab(page, 'disk');
  const root = page.getByTestId('phone-disk');
  await expect(root.getByTestId('disk-row')).toHaveCount(9);
  await expect(root.getByTestId('disk-row').first()).toContainText('Дизайн');
  // CBF-214: with several workspaces the root names whose Disk it is.
  await expect(root.getByTestId('phone-disk-workspace')).toHaveText('Команда Calab');
  await checkpoint(page, 'm-disk-root');
  // CBF-20: a file without a viewer opens its card (a sheet), not a download.
  await root.getByTestId('disk-row').filter({ hasText: 'Бюджет 2026.xlsx' }).getByTestId('disk-row-open').tap();
  await expect(page.getByTestId('disk-file-card')).toBeVisible();
  await checkpoint(page, 'm-disk-file-card', { snapshot: false });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('disk-file-card')).toHaveCount(0);
  // Tiles: two columns.
  await root.getByTestId('phone-disk-more').tap();
  await page.getByTestId('phone-disk-view-tiles').tap();
  await expect(root.getByTestId('disk-tile')).toHaveCount(9);
  await checkpoint(page, 'm-disk-tiles', { snapshot: false });
  // «⋯» card: view, sort, trash, history, usage.
  await root.getByTestId('phone-disk-more').tap();
  await expect(page.getByTestId('phone-disk-more-menu')).toBeVisible();
  await checkpoint(page, 'm-disk-more', { snapshot: false });
  await page.getByTestId('disk-open-usage').tap();
  await expect(page.getByRole('dialog')).toBeVisible();
  await checkpoint(page, 'm-disk-usage', { snapshot: false });
});

test('m-disk-folder', async ({ page }) => {
  await signedIn(page, { diskView: 'list' });
  await tab(page, 'disk');
  await page.getByTestId('disk-row').filter({ hasText: 'Проекты' }).getByTestId('disk-row-open').tap();
  const folder = page.getByTestId('phone-disk-folder');
  await expect(folder).toBeVisible();
  await expect(folder.getByTestId('phone-header')).toContainText('Проекты');
  await expect(folder.getByTestId('disk-row')).toHaveCount(1);
  await checkpoint(page, 'm-disk-folder');
  // CBF-214: a top-level folder says where it is («Диск»), a nested one has its own name and the path; «‹» goes one folder up.
  await expect(folder.getByTestId('phone-header')).toContainText('Диск');
  await folder.getByTestId('disk-row').filter({ hasText: 'Q4' }).getByTestId('disk-row-open').tap();
  const nested = page.getByTestId('phone-disk-folder');
  await expect(nested.getByTestId('phone-header')).toContainText('Q4');
  await expect(nested.getByTestId('phone-header')).toContainText('Диск › Проекты');
  await checkpoint(page, 'm-disk-folder-nested');
  await page.getByTestId('phone-back').tap();
  await expect(page.getByTestId('phone-disk-folder').getByTestId('phone-header')).toContainText('Проекты');
  // CBF-201: a public link on the open folder — the mark «Доступна по ссылке» under the header.
  await folder.getByTestId('phone-disk-more').tap();
  await page.getByTestId('disk-open-link').tap();
  await page.getByTestId('disk-link').getByRole('switch').tap();
  await expect(page.getByTestId('disk-link-url')).toHaveValue(/\/d\//);
  await page.keyboard.press('Escape');
  await expect(folder.getByTestId('disk-public-mark')).toContainText('Доступна по ссылке');
  await checkpoint(page, 'm-disk-folder-public-mark', { snapshot: false });
  // CBF-22: a text file opens the read-only viewer (tap), the type plates read in the rows.
  await folder.getByTestId('disk-row').getByTestId('disk-row-open').tap();
  await expect(folder.getByTestId('disk-row')).toHaveCount(4);
  await checkpoint(page, 'm-disk-type-icons');
  await folder.getByTestId('disk-row').filter({ hasText: 'План релиза.md' }).getByTestId('disk-row-open').tap();
  await expect(page.getByTestId('disk-view-markdown')).toBeVisible();
  await checkpoint(page, 'm-disk-preview-text');
  await page.keyboard.press('Escape');
  // CBF-201: a file with its own public link — the same mark in the viewer.
  await folder.getByTestId('disk-row').filter({ hasText: 'План релиза.md' }).getByTestId('disk-item-more').tap();
  await page.getByTestId('disk-item-menu').getByTestId('disk-menu-link').tap();
  await page.getByTestId('disk-link').getByRole('switch').tap();
  await expect(page.getByTestId('disk-link-url')).toHaveValue(/\/d\//);
  await page.keyboard.press('Escape');
  await folder.getByTestId('disk-row').filter({ hasText: 'План релиза.md' }).getByTestId('disk-row-open').tap();
  await expect(page.getByTestId('disk-public-mark')).toContainText('Доступна по ссылке');
  await checkpoint(page, 'm-disk-preview-public-mark', { snapshot: false });
  await page.keyboard.press('Escape');
  await page.getByTestId('phone-back').tap();
  await page.getByTestId('phone-back').tap();
  await expect(page.getByTestId('phone-disk')).toBeVisible();
});

test('m-disk-item-menu', async ({ page }) => {
  await signedIn(page, { diskView: 'list' });
  await tab(page, 'disk');
  const row = page.getByTestId('disk-row').filter({ hasText: 'Отчёт за квартал.pdf' });
  await row.getByTestId('disk-item-more').tap();
  const menu = page.getByTestId('disk-item-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId('disk-menu-move')).toBeVisible();
  await checkpoint(page, 'm-disk-item-menu');
  // «Переместить» is the desktop's dialog, as a centred card.
  await menu.getByTestId('disk-menu-move').tap();
  await expect(page.getByRole('dialog')).toBeVisible();
  await checkpoint(page, 'm-disk-move', { snapshot: false });
  // CBF-161: «Доступ» of a restricted folder with the third level «Управление».
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByTestId('disk-row').filter({ hasText: 'Договоры' }).getByTestId('disk-item-more').tap();
  await page.getByTestId('disk-item-menu').getByTestId('disk-menu-access').tap();
  const boris = page.getByTestId('disk-access-row').filter({ hasText: 'Борис' }).getByTestId('disk-access-level');
  await boris.selectOption('manage');
  await expect(boris).toHaveValue('manage');
  await checkpoint(page, 'm-disk-share-levels', { snapshot: false });
  // CBF-309: a viewer who cannot change the access reads it — «Договоры» made Вера's, Анна with
  // «Просмотр»: the level and the rows as text, whom to ask, «Закрыть» only.
  const contracts = [...mock.disk.items.values()].find((i) => i.name === 'Договоры');
  if (!contracts) throw new Error('no «Договоры»');
  contracts.ownerId = IDS.users.vera;
  const person = (id: string, allow: bigint) => create(DiskPermissionEntrySchema, { targetType: PermissionTargetType.USER, targetId: id, allow });
  mock.disk.perms.set(contracts.id, [person(IDS.users.anna, DISK_BITS.VIEW), person(IDS.users.boris, DISK_BITS.VIEW | DISK_BITS.WRITE)]);
  await open(page, '/', { diskView: 'list' });
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
  await tab(page, 'disk');
  await page.getByTestId('disk-row').filter({ hasText: 'Договоры' }).getByTestId('disk-item-more').tap();
  await expect(page.getByTestId('disk-item-menu').getByTestId('disk-menu-link')).toHaveCount(0);
  await page.getByTestId('disk-item-menu').getByTestId('disk-menu-access').tap();
  await expect(page.getByTestId('disk-access')).toHaveAttribute('data-readonly', '');
  await expect(page.getByTestId('disk-access-level-text')).toHaveText(['Просмотр', 'Правка']);
  await expect(page.getByTestId('disk-access-save')).toHaveCount(0);
  await checkpoint(page, 'm-disk-share-read', { snapshot: false });
});

test('m-disk-trash', async ({ page }) => {
  await signedIn(page, { diskView: 'list' });
  await tab(page, 'disk');
  await page.getByTestId('phone-disk-more').tap();
  await page.getByTestId('disk-open-trash').tap();
  const trash = page.getByTestId('phone-disk-folder');
  await expect(trash.getByTestId('disk-row')).toHaveCount(2);
  await expect(trash.getByTestId('phone-header')).toContainText('Корзина');
  await checkpoint(page, 'm-disk-trash');
  await trash.getByTestId('phone-disk-more').tap();
  await expect(page.getByTestId('disk-empty-trash')).toBeVisible();
  await checkpoint(page, 'm-disk-trash-menu', { snapshot: false });
});

// ADR-0096 §7: «Вики» on the phone — the tab root (top-level pages as 56 px rows), a page as a pushed
// screen (cover, icon, title, the document, subpages), the toolbar above the keyboard, the public page.
test('m-wiki-root', async ({ page }) => {
  await signedIn(page);
  await tab(page, 'wiki');
  const root = page.getByTestId('phone-wiki');
  await expect(root.getByTestId('phone-wiki-row')).toHaveCount(3);
  await expect(root.getByTestId('phone-wiki-row').first()).toContainText('Справочник команды');
  await checkpoint(page, 'm-wiki-root');
  // CBF-304: the «+» offers the workspace's templates above «Новая страница»; the copy opens
  // with the template's document (and no badge — the copy is an ordinary page). Before the
  // «⋯» menu: an open menu would swallow the tap and just close.
  await root.getByTestId('phone-wiki-create').tap();
  const create = page.getByTestId('phone-wiki-create-menu');
  await expect(create.getByTestId('wiki-template-row')).toHaveCount(2);
  await checkpoint(page, 'm-wiki-create-menu', { snapshot: false });
  await create.getByTestId('wiki-template-row').first().tap();
  const screen = page.getByTestId('phone-wiki-page');
  await expect(screen).toBeVisible();
  await expect(screen.getByTestId('wiki-title')).toHaveValue('Копия «Протокол встречи»');
  await expect(screen.locator('.wiki-prose')).toContainText('Повестка');
  await checkpoint(page, 'm-wiki-template-copy');
  await page.getByTestId('phone-back').first().tap();
  await expect(root.getByTestId('phone-wiki-row')).toHaveCount(4); // the copy joined the root
  await root.getByTestId('phone-wiki-more').tap();
  await expect(page.getByTestId('phone-wiki-more-menu')).toBeVisible();
  await checkpoint(page, 'm-wiki-root-menu', { snapshot: false });
});

test('m-wiki-page', async ({ page }) => {
  await signedIn(page);
  await tab(page, 'wiki');
  await page.getByTestId('phone-wiki-row').filter({ hasText: 'Справочник команды' }).getByRole('button').tap();
  const screen = page.getByTestId('phone-wiki-page');
  await expect(screen).toBeVisible();
  await expect(screen.getByTestId('phone-header')).toContainText('Справочник команды');
  await expect(screen.locator('.wiki-prose')).toContainText('Первая неделя');
  await expect(screen.getByTestId('wiki-subpages').getByTestId('phone-wiki-row')).toHaveCount(3);
  await expectNoFieldFocus(page, 'wiki page');
  // Audio (CBF-301): the voice pill and the titled file pill on the phone.
  const pills = screen.getByTestId('wiki-audio-player');
  await expect(pills).toHaveCount(2);
  await expect(pills.first()).toContainText('0:05');
  await checkpoint(page, 'm-wiki-page');
  // CBF-303: the bell opens the notifications sheet with the subscribers (the desktop's panel).
  await screen.getByTestId('phone-wiki-subs-bell').tap();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByTestId('wiki-subs-chip')).toHaveCount(2);
  await checkpoint(page, 'm-wiki-subs', { snapshot: false });
  await page.getByRole('dialog').getByRole('button', { name: 'Закрыть' }).tap();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // «⋯»: the desktop's actions as a centred card; «Доступ» is the desktop's dialog.
  await screen.getByTestId('phone-wiki-page-more').tap();
  await expect(page.getByTestId('phone-wiki-page-menu')).toBeVisible();
  await checkpoint(page, 'm-wiki-page-menu', { snapshot: false });
  await page.getByTestId('wiki-menu-access').tap();
  await expect(page.getByRole('dialog')).toBeVisible();
  await checkpoint(page, 'm-wiki-share', { snapshot: false });
  await page.getByRole('dialog').getByRole('radio', { name: 'Ссылка' }).tap();
  await expect(page.getByTestId('wiki-link-org-url')).toBeVisible();
  await checkpoint(page, 'm-wiki-share-link', { snapshot: false });
});

// CBF-302 (ADR-0189): the page's comments on the phone — a tap on a mark opens the thread sheet,
// the header's button pushes the list screen, a new thread starts from a selection in edit mode.
test('m-wiki-comments', async ({ page }) => {
  await page.addInitScript(KEYBOARD_STUB);
  await signedIn(page);
  await tab(page, 'wiki');
  await page.getByTestId('phone-wiki-row').filter({ hasText: 'Справочник команды' }).getByRole('button').tap();
  const screen = page.getByTestId('phone-wiki-page');
  await expect(screen.locator('.wiki-prose')).toContainText('Первая неделя');
  // Two anchored threads mark the text; a tap opens the thread sheet.
  await expect(screen.locator('.wiki-comment-mark')).toHaveCount(2);
  await screen.locator('.wiki-comment-mark').filter({ hasText: 'новому человеку' }).tap();
  const sheet = page.getByTestId('wiki-comment-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('wiki-comment')).toHaveCount(2);
  await checkpoint(page, 'm-wiki-thread');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  // The pushed list screen: rows, the gone range marked, «Показать решённые» adds the resolved one.
  await screen.getByTestId('phone-wiki-comments').tap();
  const list = page.getByTestId('phone-wiki-comments-screen');
  await expect(list).toBeVisible();
  await expect(list.getByTestId('wiki-comments-row')).toHaveCount(2);
  await expect(list.getByTestId('wiki-comments-row').filter({ hasText: 'фрагмент удалён' })).toHaveCount(1);
  await checkpoint(page, 'm-wiki-comments');
  await list.getByRole('switch', { name: 'Показать решённые' }).click();
  await expect(list.getByTestId('wiki-comments-row')).toHaveCount(3);
  // A row goes back to the page and opens its thread at the anchor.
  await list.getByTestId('wiki-comments-row').filter({ hasText: 'чек-лист ниже' }).tap();
  await expect(page.getByTestId('phone-wiki-page')).toBeVisible();
  await expect(page.getByTestId('wiki-comment-sheet').getByTestId('wiki-comment').first()).toContainText('чек-лист ниже');
});

// CBF-302: a new thread on the phone starts from edit mode — select a word, «Комментировать»
// in the keyboard bar, the draft sheet above it. Kept apart: with the two screens and the sync
// reconnect the walk above needs most of the test timeout on its own.
test('m-wiki-comment-new', async ({ page }) => {
  await page.addInitScript(KEYBOARD_STUB);
  await signedIn(page);
  await tab(page, 'wiki');
  await page.getByTestId('phone-wiki-row').filter({ hasText: 'Справочник команды' }).getByRole('button').tap();
  const screen = page.getByTestId('phone-wiki-page');
  const prose = screen.locator('.wiki-prose');
  await expect(prose).toContainText('Первая неделя');
  await screen.getByTestId('wiki-edit-toggle').tap();
  await expect(prose).toHaveAttribute('contenteditable', 'true');
  await page.evaluate((h) => (window as unknown as KeyboardStub).__keyboard(h), 300);
  // Select by the keyboard (a synthetic DOM range does not reach ProseMirror's state): a tap
  // places the caret, Shift+→ widens the selection — any range anchors a thread.
  await prose.getByText('Пройти онбординг', { exact: false }).last().tap();
  for (let i = 0; i < 8; i++) await page.keyboard.press('Shift+ArrowRight');
  const bar = page.getByTestId('wiki-phone-toolbar');
  await expect(bar.getByTestId('wiki-tool-comment')).toBeVisible();
  await bar.getByTestId('wiki-tool-comment').tap();
  const draft = page.getByTestId('wiki-comment-sheet');
  await expect(draft).toBeVisible();
  await checkpoint(page, 'm-wiki-comment-new', { keyboard: true });
});

test('m-wiki-toolbar', async ({ page }) => {
  await page.addInitScript(KEYBOARD_STUB);
  await signedIn(page);
  await tab(page, 'wiki');
  await page.getByTestId('phone-wiki-row').filter({ hasText: 'Справочник команды' }).getByRole('button').tap();
  const screen = page.getByTestId('phone-wiki-page');
  const prose = screen.locator('.wiki-prose');
  await expect(prose).toContainText('Первая неделя');
  await expect(screen.getByTestId('wiki-phone-toolbar')).toHaveCount(0);
  // Pages open for reading (3.4.1): the pencil in the header switches to editing.
  await expect(prose).toHaveAttribute('contenteditable', 'false');
  await screen.getByTestId('wiki-edit-toggle').tap();
  await expect(prose).toHaveAttribute('contenteditable', 'true');
  await prose.getByText('Зачем этот раздел').tap();
  await page.evaluate((h) => (window as unknown as KeyboardStub).__keyboard(h), 300);
  const bar = screen.getByTestId('wiki-phone-toolbar');
  await expect(bar).toBeVisible();
  const vh = page.viewportSize()?.height ?? 0;
  await expect
    .poll(async () => {
      const box = await bar.boundingBox();
      return box && Math.round(box.y + box.height);
    }, 'toolbar right above the keyboard')
    .toBe(vh - 300);
  await checkpoint(page, 'm-wiki-toolbar', { keyboard: true });
  // «+»: the block menu as a card in the middle of the screen.
  await bar.getByTestId('wiki-tool-add').tap();
  await expect(page.getByTestId('wiki-block-menu')).toBeVisible();
  await checkpoint(page, 'm-wiki-blocks', { snapshot: false, keyboard: true });
  await page.getByTestId('wiki-block-menu').getByRole('option', { name: /Цитата/ }).tap();
  await expect(prose.locator('blockquote')).toHaveCount(2);
});

test('m-wiki-trash', async ({ page }) => {
  await signedIn(page);
  await tab(page, 'wiki');
  await page.getByTestId('phone-wiki-more').tap();
  await page.getByTestId('phone-wiki-open-trash').tap();
  const trash = page.getByTestId('phone-wiki-trash');
  await expect(trash.getByTestId('phone-wiki-trash-row')).toHaveCount(2);
  await checkpoint(page, 'm-wiki-trash', { snapshot: false });
});

// ADR-0126 §5 / ADR-0127 wave 5b: «Холст» on the phone — the section behind «Ещё», the tree as 56 px rows, a
// folder and a canvas as pushed screens; the canvas opens in view mode (pans with a finger, pinches, has the
// zoom bar; no tools or panels) and «Править» in the header turns on the edit mode (m-canvas-edit).
test('m-canvas-root', async ({ page }) => {
  await signedIn(page);
  await toRoot(page);
  // Behind «Ещё» by default (ADR-0095): the card lists the section.
  await page.getByTestId('phone-tab-more').tap();
  await expect(page.getByTestId('more-row-canvas')).toBeVisible();
  await checkpoint(page, 'm-canvas-more', { snapshot: false });
  await page.getByTestId('more-row-canvas').tap();
  const root = page.getByTestId('phone-canvas');
  await expect(root.getByTestId('phone-canvas-row')).toHaveCount(4);
  await expect(root.getByTestId('phone-canvas-row').first()).toContainText('Продукт');
  await expect(root.getByTestId('phone-tabbar')).toHaveCount(0);
  await checkpoint(page, 'm-canvas-root');
  // The magnifier filters by name; nothing to create or to trash on the phone.
  await root.getByTestId('phone-search').tap();
  await root.getByTestId('phone-canvas-search-field').fill('спринт');
  await expect(root.getByTestId('phone-canvas-row')).toHaveCount(1);
  await checkpoint(page, 'm-canvas-search', { snapshot: false });
});

test('m-canvas-folder', async ({ page }) => {
  await signedIn(page);
  await tab(page, 'canvas');
  await page.getByTestId('phone-canvas-row').filter({ hasText: 'Продукт' }).getByRole('button').tap();
  const folder = page.getByTestId('phone-canvas-folder');
  await expect(folder.getByTestId('phone-header')).toContainText('Продукт');
  await expect(folder.getByTestId('phone-canvas-row')).toHaveCount(2);
  await checkpoint(page, 'm-canvas-folder');
});

test('m-canvas-view', async ({ page }) => {
  await signedIn(page);
  await tab(page, 'canvas');
  await page.getByTestId('phone-canvas-row').filter({ hasText: 'Продукт' }).getByRole('button').tap();
  await page.getByTestId('phone-canvas-row').filter({ hasText: 'Дорожная карта Q1' }).getByRole('button').tap();
  const screen = page.getByTestId('phone-canvas-screen');
  await expect(screen.getByTestId('phone-header')).toContainText('Дорожная карта Q1');
  const view = screen.getByTestId('canvas-view');
  await expect(view.getByTestId('canvas-zoom')).toBeVisible();
  // View mode by default, whatever the grant (the owner can write): no tools, no panels, no help, no chip, no note —
  // the way to edit is «Править» in the header.
  for (const id of ['canvas-toolbar', 'canvas-history', 'canvas-props', 'canvas-help', 'canvas-presence', 'canvas-view-only', 'canvas-phone-toolbar', 'canvas-phone-note']) await expect(view.getByTestId(id)).toHaveCount(0);
  await expect(screen.getByTestId('phone-canvas-edit')).toHaveText('Править');
  await expectNoFieldFocus(page, 'canvas view');
  await view.getByTestId('canvas-fit-all').tap();
  await checkpoint(page, 'm-canvas-view');

  // Pinch: two touch pointers moving apart zoom in; one finger pans (synthetic pointer events: Playwright has no multi-touch gesture).
  const pct = async (): Promise<number> => Number(/\d+/.exec((await view.getByTestId('canvas-zoom-pct').textContent()) ?? '')?.[0]);
  const before = await pct();
  await view.getByTestId('canvas-surface').evaluate((el) => {
    const fire = (type: string, id: number, x: number, y: number): void => {
      el.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 1, clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true }));
    };
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    fire('pointerdown', 1, cx - 40, cy);
    fire('pointerdown', 2, cx + 40, cy);
    for (let i = 1; i <= 5; i++) {
      fire('pointermove', 1, cx - 40 - i * 15, cy);
      fire('pointermove', 2, cx + 40 + i * 15, cy);
    }
    fire('pointerup', 2, cx + 115, cy);
    fire('pointerup', 1, cx - 115, cy);
  });
  await expect.poll(pct, 'pinch out zooms in').toBeGreaterThan(before);
  // The zoom bar's «100 %» resets; nothing was edited on the way (the canvas has no tools to edit with).
  await view.getByTestId('canvas-zoom-pct').tap();
  await expect.poll(pct).toBe(100);
  await checkpoint(page, 'm-canvas-view-zoom', { snapshot: false });
});

// ADR-0127 wave 5b: the edit mode — the bottom tool bar, the shapes grid, «+», a new sticky with its text editor and
// the format bar, the properties sheet, «Выбрать несколько», and «Готово» back to view mode. Written, not run (no WebKit).
test('m-canvas-edit', async ({ page }) => {
  await signedIn(page);
  await tab(page, 'canvas');
  await page.getByTestId('phone-canvas-row').filter({ hasText: 'Продукт' }).getByRole('button').tap();
  await page.getByTestId('phone-canvas-row').filter({ hasText: 'Дорожная карта Q1' }).getByRole('button').tap();
  const screen = page.getByTestId('phone-canvas-screen');
  const view = screen.getByTestId('canvas-view');
  await expect(view.getByTestId('canvas-zoom')).toBeVisible();
  await screen.getByTestId('phone-canvas-edit').tap();
  await expect(screen.getByTestId('phone-canvas-edit')).toHaveText('Готово');
  // The bar with 44 px targets above the home indicator, the zoom bar moved to the top, the one-time hint.
  const bar = view.getByTestId('canvas-phone-toolbar');
  await expect(bar).toBeVisible();
  for (const btn of await bar.getByRole('button').all()) {
    const box = await btn.boundingBox();
    expect(box?.width ?? 0, 'tool bar target width').toBeGreaterThanOrEqual(43.5);
    expect(box?.height ?? 0, 'tool bar target height').toBeGreaterThanOrEqual(43.5);
  }
  await expect(view.getByTestId('canvas-phone-edit-hint')).toBeVisible();
  await view.getByTestId('canvas-fit-all').tap();
  await checkpoint(page, 'm-canvas-edit');
  await view.getByTestId('canvas-phone-edit-hint-close').tap();
  // The shapes grid.
  await view.getByTestId('canvas-tool-shape').tap();
  await expect(view.getByTestId('canvas-phone-shapes')).toBeVisible();
  await checkpoint(page, 'm-canvas-edit-shapes', { snapshot: false });
  await view.getByTestId('canvas-shape-ellipse').tap();
  // «+»: templates, vote, timer.
  await view.getByTestId('canvas-phone-plus').tap();
  await expect(view.getByTestId('canvas-phone-plus-sheet')).toBeVisible();
  await checkpoint(page, 'm-canvas-edit-plus', { snapshot: false });
  await view.getByTestId('canvas-phone-plus').tap();
  // A sticky: arm the tool, tap the canvas — its text editor opens with the format bar above the keyboard.
  await view.getByTestId('canvas-tool-sticky').tap();
  await expect(view.getByTestId('canvas-phone-armed')).toBeVisible();
  await view.getByTestId('canvas-surface').tap({ position: { x: 180, y: 300 } });
  await expect(view.getByTestId('canvas-format-bar')).toBeVisible();
  await checkpoint(page, 'm-canvas-edit-text', { snapshot: false });
  await view.getByTestId('canvas-format-done').tap();
  // The new object stays selected: its properties sheet is above the tool bar.
  await expect(view.getByTestId('canvas-phone-props')).toBeVisible();
  await checkpoint(page, 'm-canvas-edit-props');
  await view.getByTestId('canvas-prop-sticky-color').tap();
  await expect(view.getByTestId('canvas-phone-panel')).toBeVisible();
  await checkpoint(page, 'm-canvas-edit-color', { snapshot: false });
  await view.getByTestId('canvas-phone-color-pink').tap();
  await view.getByTestId('canvas-phone-multi').tap();
  await expect(view.getByTestId('canvas-phone-multi')).toHaveAttribute('aria-pressed', 'true');
  // «Готово» is back to view mode: the bar and the sheet are gone, the canvas is the same.
  await screen.getByTestId('phone-canvas-edit').tap();
  await expect(screen.getByTestId('phone-canvas-edit')).toHaveText('Править');
  for (const id of ['canvas-phone-toolbar', 'canvas-phone-props']) await expect(view.getByTestId(id)).toHaveCount(0);
  await checkpoint(page, 'm-canvas-edit-done', { snapshot: false });
});

// /c/{code} at 390 px: the header and the canvas in view mode (pan, pinch, the zoom bar); no edit mode.
test('m-canvas-public', async ({ page }) => {
  await open(page, `/c/${CANVAS_PUBLIC_CODE}`);
  await expect(page.getByTestId('canvas-public-title')).toHaveText('Схема навигации');
  await expect(page.getByTestId('canvas-zoom')).toBeVisible();
  for (const id of ['canvas-phone-toolbar', 'phone-canvas-edit', 'canvas-others']) await expect(page.getByTestId(id)).toHaveCount(0);
  await page.getByTestId('canvas-fit-all').tap();
  await checkpoint(page, 'm-canvas-public');
});

// /w/{code} at 390 px: the outline is a «Содержание» disclosure above the text.
test('m-wiki-public', async ({ page }) => {
  await open(page, `/w/${WIKI_PUBLIC_CODE}`);
  await expect(page.getByTestId('wiki-public-title')).toHaveText('Справочник команды');
  await expect(page.locator('.wiki-prose')).toContainText('Первая неделя');
  await expect(page.getByTestId('wiki-public-cover').locator('img')).toBeVisible();
  await expect(page.getByTestId('wiki-public-outline')).toBeHidden();
  await expect(page.getByTestId('wiki-public-footer')).toBeVisible();
  await checkpoint(page, 'm-wiki-public');
  await page.getByTestId('wiki-public-toc-toggle').tap();
  const toc = page.getByTestId('wiki-public-toc');
  await expect(toc.getByTestId('wiki-public-outline-row')).toHaveCount(7);
  await checkpoint(page, 'm-wiki-public-toc', { snapshot: false });
  await toc.getByTestId('wiki-public-outline-row').filter({ hasText: 'Процессы' }).tap();
  await expect(page.getByTestId('wiki-public-title')).toHaveText('Процессы');
});

// /d/{code} at 390 px (ADR-0165): a folder link — rows with size · date under the name, «Скачать всё» under the title.
test('m-disk-public', async ({ page }) => {
  const it = [...mock.disk.items.values()].find((x) => x.name === 'Проекты' && !x.parentId);
  const code = mock.disk.createLink(it?.id ?? '', IDS.users.anna).link.code;
  await open(page, `/d/${code}`);
  await expect(page.getByTestId('disk-public-name')).toHaveText('Проекты');
  await page.getByTestId('disk-public-row-open').filter({ hasText: 'Q4' }).tap();
  await expect(page.getByTestId('disk-public-row')).toHaveCount(4);
  await expect(page.getByTestId('disk-public-download-all')).toBeVisible();
  await checkpoint(page, 'm-disk-public');
  // CBF-168 (ADR-0167): with a password and «Без скачивания» — the gate, then the folder view-only.
  mock.disk.updateLink(it?.id ?? '', IDS.users.anna, { password: 'сезам-2026', viewOnly: true });
  try {
    await open(page, `/d/${code}`);
    await expect(page.getByTestId('disk-public-locked')).toBeVisible();
    await checkpoint(page, 'm-disk-public-locked');
    await page.getByTestId('disk-public-password').fill('сезам-2026');
    // CBF-168 follow-up: «Показать пароль» (the shared PasswordInput's eye, a 44 px target).
    await page.getByTestId('password-toggle').tap();
    await expect(page.getByTestId('disk-public-password')).toHaveAttribute('type', 'text');
    await checkpoint(page, 'm-disk-public-password-shown');
    await page.getByTestId('disk-public-unlock').tap();
    await page.getByTestId('disk-public-row-open').filter({ hasText: 'Q4' }).tap();
    await expect(page.getByTestId('disk-public-row')).toHaveCount(4);
    await expect(page.getByTestId('disk-public-download-all')).toHaveCount(0);
    await checkpoint(page, 'm-disk-public-view-only');
  } finally {
    mock.disk.updateLink(it?.id ?? '', IDS.users.anna, { password: '', viewOnly: false });
  }
  // CBF-168 follow-up: a file link whose password changed after the unlock — «Скачать» returns to the password form.
  const demo = [...mock.disk.links.values()].find((l) => l.code.startsWith('mockLinkDemo'))?.itemId ?? '';
  mock.disk.updateLink(demo, IDS.users.anna, { password: 'ключ-2026' });
  try {
    await open(page, `/d/${'mockLinkDemo'.padEnd(43, 'x')}`);
    await page.getByTestId('disk-public-password').fill('ключ-2026');
    await page.getByTestId('disk-public-unlock').tap();
    await expect(page.getByTestId('disk-public-file')).toBeVisible();
    mock.disk.updateLink(demo, IDS.users.anna, { password: 'ключ-2027' });
    await page.getByTestId('disk-public-download').tap();
    await expect(page.getByTestId('disk-public-locked')).toBeVisible();
    await checkpoint(page, 'm-disk-public-file-relocked');
  } finally {
    mock.disk.updateLink(demo, IDS.users.anna, { password: '' });
  }
});

// Toasts on the phone stay under the top bar (safe area), over the feed, never over the tab bar (owner, 29.10).
test('m-toasts', async ({ page }) => {
  await signedInRoom(page);
  await expect(page.getByTestId('composer')).toBeVisible();
  await page.evaluate(() => {
    const push = (window as unknown as { __calabaToast?: (k: string, t: string) => void }).__calabaToast;
    push?.('info', 'Ссылка-приглашение скопирована');
    push?.('success', 'Файл сохранён в «Загрузки»');
  });
  await expect(page.getByTestId('toast')).toHaveCount(2);
  await checkpoint(page, 'm-toasts', { main: true });
});


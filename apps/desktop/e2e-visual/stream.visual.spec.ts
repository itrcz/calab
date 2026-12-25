import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { AnnotKind, AnnotMessageSchema, type AnnotMessage } from '@calaba/protocol';
import type { Locator, Page } from '@playwright/test';
import { IDS } from '../e2e-support/mock-server';
import { expect, test } from './app';
import { checkpoint, settle } from './harness';
import { qualitySummary, startPublisher, type Publisher } from './publisher';
import { FRAME_VISUAL_BOUNDS, type FrameOverlayStatus } from '../src/shared/screenFrame';

/**
 * Stream UX (docs/09 #17, #18): the source picker with one screen and my own stream on the stage.
 * Project `stream-dark-960` (playwright.visual.config.ts); run one screen with -g:
 *
 *   CALABA_VISUAL_MOCK_PORT=40070 MOCK_LIVEKIT_ROOM_PREFIX=str_ \
 *     pnpm -F @calaba/desktop e2e:visual -g "stream-picker-screen|voice-stream-self"
 *
 * Annotations (ADR-0028): -g "stream-annotate" — the viewer's pen and «Очистить» reach the
 * presenter, the presenter's pointer and stroke show on the stage (the shot); the presenter's
 * side (-g "stream-annotate-presenter") — viewers' pointers on my own stream, «X указывает» in my
 * stream's panel (the shot) and the switch.
 *
 * «Качество стрима» (CBF-257): `stream-quality-viewer` (in stream-annotate: real inbound stats + a
 * summary sent as Вера) and `stream-quality-presenter` (in stream-annotate-presenter: my real summary
 * reaches Борис after his watch announcement; my own panel).
 *
 * The mode of a running stream (CBF-338), also in stream-annotate-presenter: `stream-quality-mode-before`,
 * `-applying`, `-economy` (dark and light), `-retry` (dark and light), `-retried` — the faults through
 * `window.__calabaShareModeFault` (lib/media/shareModeFault.ts).
 *
 * Two shares side by side (CBF-339): -g "stream-compare" — Вера and Борис both share, I compare:
 * `stream-compare-menu` (the thumbnail's menu, opened from the keyboard), `stream-compare-pair`
 * (dark and light), `stream-view-switch-single` and `stream-view-switch-pair` (CBF-344: the switch in
 * the corner under the stage, the second with its tooltip), `stream-compare-stacked` (a tall window: one under the other),
 * `stream-compare-audio-menu`, `stream-compare-enlarged` («К паре»), `stream-compare-failed`
 * («Повторить», through `window.__calabaPairFault`), `stream-compare-ended-others` (dark and light) and
 * `-ended-last` (CBF-344: the notice when a share of the pair ends). The same test reads the `calaba.watch`
 * messages both presenters got: one view each, nothing on a swap.
 */

test.describe.configure({ mode: 'parallel' });

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

/** «общий» at the bottom, then «Переговорка» (dev LiveKit), muted, signal bars steady. */
async function inVoice(page: Page): Promise<void> {
  await page.locator('aside').getByRole('button', { name: /общий/ }).first().click();
  await expect(page.getByRole('heading', { name: 'общий' })).toBeVisible();
  await page.locator('aside').getByRole('button', { name: /Переговорка/ }).first().hover();
  await page.getByRole('button', { name: 'Войти в голос «Переговорка»' }).click();
  await expect(page.getByText('Голос подключён')).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press(`${MOD}+Shift+m`);
  await expect(page.getByRole('button', { name: 'Включить микрофон' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Качество связи: Хорошее/ })).toBeVisible({ timeout: 15_000 });
  await settle(page);
}

/** The picker with one synthetic screen: one large centred card, «Весь экран» selected. */
async function openPicker(page: Page, oneScreen: boolean): Promise<void> {
  await page.evaluate((one) => {
    (window as unknown as { __calabaVisualOneScreen?: boolean }).__calabaVisualOneScreen = one;
  }, oneScreen);
  await page.getByRole('button', { name: 'Показать экран' }).first().click();
  await expect(page.getByTestId('stream-source').first()).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Весь экран' })).toHaveAttribute('aria-checked', 'true');
}

/** The frame overlay's state in main (CBF-275), read through the preload bridge. */
function frameStatus(page: Page): Promise<FrameOverlayStatus> {
  return page.evaluate(() =>
    (window as unknown as { calaba: { frameOverlay: { status(): Promise<FrameOverlayStatus> } } }).calaba.frameOverlay.status(),
  );
}

test('stream-picker-screen', async ({ open, win, shot }) => {
  await open();
  await inVoice(win);
  await openPicker(win, true);
  const picker = win.getByTestId('stream-picker');
  await expect(picker.locator('[data-layout="single"]')).toBeVisible();
  await expect(picker.getByTestId('stream-source')).toHaveCount(1);
  // Sharp: the thumbnail is drawn at its natural size (fetched for this box × devicePixelRatio).
  const img = picker.getByTestId('stream-source').locator('img').first();
  await expect
    .poll(() =>
      img.evaluate((el: HTMLImageElement) => {
        const r = el.getBoundingClientRect();
        return Math.abs(el.naturalWidth / devicePixelRatio - r.width) <= 1;
      }),
    )
    .toBe(true);
  // The selected card's ring stays inside the card (inset).
  await expect(picker.getByTestId('stream-source').first()).toHaveCSS('box-shadow', /inset/);
  await checkpoint(shot, 'stream-picker-screen');
});

test('voice-stream-self', async ({ open, win, shot }) => {
  await open();
  await inVoice(win);
  await openPicker(win, true);
  await win.getByRole('button', { name: 'Начать стрим' }).click();
  // My own stream shows up like anyone's (docs/09 #18a): on the stage or in the PiP, «Вы стримите».
  const video = win.getByTestId('stream-stage').or(win.getByTestId('stream-pip'));
  await expect(video.first()).toBeVisible({ timeout: 30_000 });
  if ((await win.getByTestId('stream-stage').count()) === 0) {
    await win.getByTestId('stream-pip').getByRole('button', { name: 'Развернуть' }).first().click();
  }
  await expect(win.getByTestId('stream-stage')).toBeVisible();
  await expect(win.getByTestId('stream-stage').getByTestId('stream-self-badge')).toHaveText('Вы стримите');
  // CBF-275: main opens the frame overlay for a whole-screen source — protected (out of the
  // capture) and, in visual tests, hidden at the fixed rectangle (nothing on this machine's
  // screen). Only the size is asserted: a host-side test hook may move windows off-screen.
  await expect.poll(() => frameStatus(win), { timeout: 15_000 }).toMatchObject({ open: true, protection: true, shown: false });
  const frame = await frameStatus(win);
  expect(frame.bounds?.width).toBe(FRAME_VISUAL_BOUNDS.width);
  expect(frame.bounds?.height).toBe(FRAME_VISUAL_BOUNDS.height);
  // The captured page (a synthetic source) changes every run: hide the pixels, keep the chrome.
  await win.addStyleTag({ content: 'video { visibility: hidden !important; }' });
  try {
    await checkpoint(shot, 'voice-stream-self');
    // «На весь экран»: the video-only layout (the window's native full screen is not photographed).
    await win.getByTestId('stream-controls').getByRole('button', { name: 'На весь экран' }).focus();
    await win.getByTestId('stream-controls').getByRole('button', { name: 'На весь экран' }).click();
    await expect(win.getByTestId('stream-fullscreen')).toBeVisible();
    await win.keyboard.press('Escape');
    await expect(win.getByTestId('stream-fullscreen')).toHaveCount(0);
  } finally {
    // The voice panel's share button (VoiceBar, «Остановить показ»).
    await win.getByRole('button', { name: 'Остановить показ' }).first().click().catch(() => undefined);
  }
  await expect(win.getByTestId('stream-stage').or(win.getByTestId('stream-pip'))).toHaveCount(0, { timeout: 15_000 });
  // The stream ended: the frame goes with it.
  await expect.poll(() => frameStatus(win)).toMatchObject({ open: false });
});

// ---------------------------------------------------------------- annotations (ADR-0028)

/** Annotation packets a LiveKit participant received, decoded. */
async function annotsOf(p: Publisher): Promise<AnnotMessage[]> {
  return (await p.received()).filter((d) => d.topic === 'annot').map((d) => fromBinary(AnnotMessageSchema, new Uint8Array(d.data)));
}

/**
 * Anything drawn on the annotation canvas of `view` at frame point (fx, fy)? Reads the canvas
 * pixel (the frame box is letterbox-aware, like the layer itself).
 */
async function inkAt(page: Page, view: string, fx: number, fy: number): Promise<boolean> {
  return page.locator(`[data-testid="${view}"] [data-testid="annot-layer"]`).evaluate(
    (c: HTMLCanvasElement, [fx, fy]) => {
      const v = c.parentElement?.querySelector('video');
      const vw = v?.videoWidth || c.clientWidth;
      const vh = v?.videoHeight || c.clientHeight;
      const k = Math.min(c.clientWidth / vw, c.clientHeight / vh);
      const x = (c.clientWidth - vw * k) / 2 + fx * vw * k;
      const y = (c.clientHeight - vh * k) / 2 + fy * vh * k;
      const dpr = c.width / Math.max(1, c.clientWidth);
      const px = c.getContext('2d')?.getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data;
      return (px?.[3] ?? 0) > 0;
    },
    [fx, fy] as const,
  );
}

/** Opens «Качество стрима» from the stage's control bar and waits for a verdict (not «Измеряем»). */
async function openQuality(page: Page): Promise<Locator> {
  const stage = page.getByTestId('stream-stage');
  await stage.hover();
  await stage.getByTestId('stream-quality-button').click();
  const panel = page.getByTestId('stream-quality');
  await expect(panel).toBeVisible();
  await expect(panel.locator('[data-verdict]')).not.toHaveAttribute('data-verdict', 'measuring', { timeout: 20_000 });
  return panel;
}

/** Sends annotations as a LiveKit participant would, with a growing seq. */
interface AnnotInit {
  streamSid: string;
  kind: AnnotKind;
  points?: number[];
  color?: number;
  strokeId?: number;
}

function annotSender(p: Publisher): (m: AnnotInit) => Promise<void> {
  let seq = 0;
  return (m) => p.send(toBinary(AnnotMessageSchema, create(AnnotMessageSchema, { color: 0x30d158, ...m, seq: ++seq })), 'annot');
}

test('stream-annotate', async ({ open, win, mock, shot }) => {
  await open();
  await inVoice(win);
  // Вера streams (and, as the presenter, points and draws); I watch on the stage.
  const vera = await startPublisher({ userId: IDS.users.vera, name: 'Вера Ким', roomId: IDS.rooms.meeting, data: true });
  let ping: NodeJS.Timeout | null = null;
  try {
    const stage = win.getByTestId('stream-stage');
    const pip = win.getByTestId('stream-pip');
    await expect(stage.or(pip).first()).toBeVisible({ timeout: 30_000 });
    if ((await stage.count()) === 0) await pip.getByRole('button', { name: 'Развернуть' }).first().click();
    await expect(stage).toBeVisible();
    await expect.poll(() => stage.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBeGreaterThan(0);
    await win.addStyleTag({ content: 'video { visibility: hidden !important; }' });
    const sid = await vera.trackSid();
    expect(sid).not.toBe('');

    // CBF-257: «Качество стрима» — real inbound stats on my side, Вера's summary (CPU-bound encoder).
    await vera.send(qualitySummary(sid), 'calaba.sq');
    const quality = await openQuality(win);
    await expect(quality.getByTestId('stream-quality-verdict')).toContainText('Проблема на стороне ведущего: компьютер не успевает кодировать');
    await expect(quality.getByTestId('stream-quality-sent')).toContainText('упирается в процессор');
    await expect(quality.getByTestId('stream-quality-received')).toContainText('кадр/с');
    console.log('stream quality panel (viewer):\n' + (await quality.innerText()));
    // The received values are live (bitrate, fps, jitter): masked in the shot.
    await checkpoint(shot, 'stream-quality-viewer', { mask: [quality.getByTestId('stream-quality-received')] });
    // The panel in the light theme too (a new popover): the same screen with the root flipped.
    await win.evaluate(() => (document.documentElement.dataset['theme'] = 'light'));
    await checkpoint({ ...shot, theme: 'light' }, 'stream-quality-viewer', { mask: [quality.getByTestId('stream-quality-received')] });
    await win.evaluate(() => (document.documentElement.dataset['theme'] = 'dark'));
    await win.keyboard.press('Escape');
    await expect(quality).toHaveCount(0);
    // Focus returns to the button and its tooltip would sit in the next shot.
    await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

    // Pen: a stroke across the frame is drawn here and reaches the presenter.
    await stage.hover();
    await stage.getByTestId('annot-tools').getByRole('button', { name: 'Карандаш' }).click();
    const layer = stage.getByTestId('annot-layer');
    await expect(layer).toHaveAttribute('data-tool', 'pen');
    const box = await layer.boundingBox();
    if (!box) throw new Error('no annotation layer');
    await win.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.6);
    await win.mouse.down();
    for (let i = 1; i <= 12; i++) await win.mouse.move(box.x + box.width * (0.3 + i * 0.03), box.y + box.height * 0.6, { steps: 2 });
    await win.mouse.up();
    await expect.poll(async () => (await annotsOf(vera)).some((m) => m.kind === AnnotKind.STROKE && m.strokeEnd && m.streamSid === sid), { timeout: 10_000 }).toBe(true);
    const strokes = (await annotsOf(vera)).filter((m) => m.kind === AnnotKind.STROKE);
    expect(strokes.flatMap((m) => m.points).every((v) => v >= 0 && v <= 1)).toBe(true);
    expect(new Set(strokes.map((m) => m.strokeId)).size).toBe(1);
    // Drawn here too, where the presenter got it (frame coordinates, letterbox-aware).
    const pts = strokes.flatMap((m) => m.points);
    const mid = Math.floor(pts.length / 4) * 2;
    const [mx, my] = [pts[mid] ?? -1, pts[mid + 1] ?? -1];
    expect(await inkAt(win, 'stream-stage', mx, my)).toBe(true);

    // «Очистить»: my strokes go here and for everyone.
    await stage.getByTestId('annot-tools').getByRole('button', { name: 'Очистить' }).click();
    await expect.poll(async () => (await annotsOf(vera)).some((m) => m.kind === AnnotKind.CLEAR && m.streamSid === sid)).toBe(true);
    await expect.poll(() => inkAt(win, 'stream-stage', mx, my)).toBe(false);

    // The presenter points and draws; kept alive (pointer 1 s, stroke 5 s) for a steady shot:
    // the pointer repeats its position, the stroke its last point.
    const send = annotSender(vera);
    const path = [0.18, 0.3, 0.3, 0.22, 0.42, 0.3, 0.54, 0.22];
    await send({ streamSid: sid, kind: AnnotKind.STROKE, points: path, strokeId: 7 });
    const tick = (): void => {
      void send({ streamSid: sid, kind: AnnotKind.POINTER, points: [0.7, 0.45], color: 0xff453a }).catch(() => undefined);
      void send({ streamSid: sid, kind: AnnotKind.STROKE, points: path.slice(-2), strokeId: 7 }).catch(() => undefined);
    };
    tick();
    ping = setInterval(tick, 150);
    await expect.poll(() => inkAt(win, 'stream-stage', 0.7, 0.45)).toBe(true);
    await expect.poll(() => inkAt(win, 'stream-stage', 0.3, 0.22)).toBe(true);
    await checkpoint(shot, 'stream-annotate');

    // Issue #110 setup: one message read (the chat shows once collapsed), so the reopened room has a read marker.
    mock.injectMessage({ roomId: IDS.rooms.meeting, authorId: IDS.users.vera, content: 'Начинаем' });
    // CBF-67: with another chat selected, the LIVE row opens the room and the stream on the stage.
    await stage.getByRole('button', { name: 'Свернуть' }).first().click();
    await expect(stage).toHaveCount(0);
    await win.locator('aside').getByRole('button', { name: /общий/ }).first().click();
    await expect(win.getByRole('heading', { name: 'общий' })).toBeVisible();
    await win.locator('aside').getByRole('listitem', { name: /Вера Ким/ }).first().click();
    await expect(win.getByRole('heading', { name: 'Переговорка', exact: true })).toBeVisible();
    await expect(stage).toBeVisible();
    await checkpoint(shot, 'stream-live-other-chat');

    // Issue #110: a message in this room while the stage hides the feed. The blue banner sits
    // below the streamer chip / «Chat» row (no overlap) and its text opens the chat like «Чат».
    mock.injectMessage({ roomId: IDS.rooms.meeting, authorId: IDS.users.vera, content: 'Видно слайд?' });
    const banner = win.getByTestId('unread-banner');
    await expect(banner).toBeVisible();
    const chatBtn = stage.getByRole('button', { name: /^Чат/ });
    const [bb, cb] = [await banner.boundingBox(), await chatBtn.boundingBox()];
    if (!bb || !cb) throw new Error('banner / Chat button not laid out');
    expect(bb.y).toBeGreaterThanOrEqual(cb.y + cb.height);
    await checkpoint(shot, 'stream-new-message-banner');
    await banner.getByRole('button', { name: /новое сообщение/ }).click();
    await expect(stage).toHaveCount(0);
    await expect(win.getByTestId('stream-pip')).toBeVisible();
    await expect(win.getByTestId('unread-banner')).toHaveCount(0);
    await checkpoint(shot, 'stream-new-message-chat-open');
    await win.getByTestId('stream-pip').getByRole('button', { name: 'Развернуть' }).first().click();
    await expect(stage).toBeVisible();
  } finally {
    if (ping) clearInterval(ping);
    await vera.stop();
  }
});

// CBF-172: the sharing speaker mutes / unmutes — the LIVE chip (and the camera / icons next to it)
// must not move: the same bounding boxes with the mic crossed out and without.
test('stream-live-chip-mic', async ({ open, win, mock, shot }) => {
  await open();
  await inVoice(win);
  const vera = await startPublisher({ userId: IDS.users.vera, name: 'Вера Ким', roomId: IDS.rooms.meeting });
  try {
    const row = win.locator('aside').getByRole('listitem', { name: /Вера Ким/ }).first();
    const chip = row.getByText('LIVE', { exact: true });
    await expect(chip).toBeVisible({ timeout: 30_000 });
    await win.addStyleTag({ content: 'video { visibility: hidden !important; }' });
    const setMuted = async (muted: boolean): Promise<void> => {
      mock.setVoiceState({ userId: IDS.users.vera, roomId: IDS.rooms.meeting, muted });
      if (muted) await expect(row.getByRole('img', { name: 'Микрофон выключен' })).toBeVisible();
      else await expect(row.getByRole('img', { name: 'Микрофон выключен' })).toHaveCount(0);
      await settle(win);
    };
    await setMuted(false);
    const open0 = await chip.boundingBox();
    const name0 = await row.getByTestId('speaker-name').boundingBox();
    await checkpoint(shot, 'stream-live-chip-unmuted', { axe: false });
    await setMuted(true);
    const open1 = await chip.boundingBox();
    const name1 = await row.getByTestId('speaker-name').boundingBox();
    await checkpoint(shot, 'stream-live-chip-muted', { axe: false });
    const mic = await row.getByRole('img', { name: 'Микрофон выключен' }).boundingBox();
    const rb = await row.boundingBox();
    expect(open0).not.toBeNull();
    expect(open1).toEqual(open0);
    expect(name1?.x).toBe(name0?.x);
    // The crossed mic sits right of LIVE, inside the row.
    expect(mic?.x ?? 0).toBeGreaterThanOrEqual((open1?.x ?? 0) + (open1?.width ?? 0));
    expect((mic?.x ?? 0) + (mic?.width ?? 0)).toBeLessThanOrEqual((rb?.x ?? 0) + (rb?.width ?? 0));
  } finally {
    await vera.stop();
  }
});

test('stream-annotate-presenter', async ({ open, win, shot }) => {
  await open();
  await inVoice(win);
  await openPicker(win, true);
  await win.getByRole('button', { name: 'Начать стрим' }).click();
  const video = win.getByTestId('stream-stage').or(win.getByTestId('stream-pip'));
  await expect(video.first()).toBeVisible({ timeout: 30_000 });
  if ((await win.getByTestId('stream-stage').count()) === 0) await win.getByTestId('stream-pip').getByRole('button', { name: 'Развернуть' }).first().click();
  // Борис watches my stream and points at it (a member with SPEAK).
  const boris = await startPublisher({ userId: IDS.users.boris, name: 'Борис Петров', roomId: IDS.rooms.meeting, source: 'none', data: true });
  let ping: NodeJS.Timeout | null = null;
  try {
    await expect.poll(() => boris.remoteScreenSid(), { timeout: 30_000 }).not.toBe('');
    const sid = await boris.remoteScreenSid();
    const send = annotSender(boris);
    // CBF-257: Борис announces he watches → my real send summary reaches him (calaba.sq, ADR-0183).
    const summaries = async (): Promise<Array<{ sid?: string; L?: unknown[]; e?: string }>> =>
      (await boris.received()).filter((d) => d.topic === 'calaba.sq').map((d) => JSON.parse(new TextDecoder().decode(new Uint8Array(d.data))) as { sid?: string; L?: unknown[] });
    // Re-sent until it lands (a fresh data-only participant's first packets may go before its channel is up).
    await expect
      .poll(async () => {
        await boris.send(new TextEncoder().encode(JSON.stringify({ sid, on: true })), 'calaba.watch');
        return (await summaries()).some((m) => m.sid === sid && (m.L?.length ?? 0) > 0);
      }, { timeout: 15_000 })
      .toBe(true);
    console.log('stream quality summary received by the viewer:', JSON.stringify((await summaries()).at(-1)));
    const quality = await openQuality(win);
    await expect(quality.getByTestId('stream-quality-sent')).toContainText('Смотрят: 1');
    console.log('stream quality panel (presenter):\n' + (await quality.innerText()));
    await checkpoint(shot, 'stream-quality-presenter', { mask: [quality.getByTestId('stream-quality-sent')] });

    // CBF-338: the mode of the running stream — «Включить экономию» / «Применяем…» / «Вернуть …» /
    // «Повторить». The same publication all along: Борис keeps the track sid, his summary says the mode.
    const mode = quality.getByTestId('stream-quality-mode');
    const action = mode.getByTestId('stream-quality-mode-action');
    // The live numbers under the mode block (bitrate, fps) are masked; the block itself is the shot.
    const live = { mask: [quality.getByTestId('stream-quality-sent-stats')] };
    const fault = (f: 'hold' | 'undo-fails' | undefined): Promise<void> =>
      win.evaluate((v) => {
        (window as unknown as { __calabaShareModeFault?: string }).__calabaShareModeFault = v;
      }, f);
    const lastPreset = async (): Promise<number | undefined> => ((await summaries()).at(-1) as { ps?: number } | undefined)?.ps;
    await expect(action).toHaveText('Включить экономию');
    await expect(mode).toContainText('Для всех зрителей · до 720p и 5 кадров/с. Движение станет менее плавным');
    await checkpoint(shot, 'stream-quality-mode-before', live);
    await fault('hold');
    await action.click();
    await expect(action).toHaveText('Применяем…');
    await expect(action).toBeDisabled();
    await checkpoint(shot, 'stream-quality-mode-applying', live);
    // Closing the panel does not cancel the switch; reopened, it shows the result.
    await win.keyboard.press('Escape');
    await expect(quality).toHaveCount(0);
    await fault(undefined);
    await openQuality(win);
    await expect(mode).toContainText('Выбранный режим: Экономия · до 5 кадров/с');
    await expect(action).toHaveText(/^Вернуть .+ кадров\/с$/);
    await expect(mode).not.toContainText('Включить экономию');
    await expect.poll(lastPreset, { timeout: 15_000 }).toBe(1);
    expect(await boris.remoteScreenSid()).toBe(sid);
    await checkpoint(shot, 'stream-quality-mode-economy', live);
    await win.evaluate(() => (document.documentElement.dataset['theme'] = 'light'));
    await checkpoint({ ...shot, theme: 'light' }, 'stream-quality-mode-economy', live);
    await win.evaluate(() => (document.documentElement.dataset['theme'] = 'dark'));
    // The encoder refuses the way back and the capture refuses the undo: what is set, and «Повторить».
    await fault('undo-fails');
    await action.click();
    await expect(action).toHaveText('Повторить');
    await expect(mode.getByTestId('stream-quality-mode-error')).toContainText(/Режим сменился не полностью\. Показ продолжается\. Сейчас: \d+×\d+ · /);
    // The warning stands alone: no «всё в порядке» with «пресет выше» above it.
    const verdict = quality.getByTestId('stream-quality-verdict');
    const warning = mode.getByTestId('stream-quality-mode-error');
    const warningAlone = async (): Promise<void> => {
      await expect(warning).toBeVisible();
      await expect(quality).not.toContainText('Всё в порядке');
      await expect(quality).not.toContainText('пресет выше');
    };
    await warningAlone();
    await checkpoint(shot, 'stream-quality-mode-retry', live);
    await win.evaluate(() => (document.documentElement.dataset['theme'] = 'light'));
    await checkpoint({ ...shot, theme: 'light' }, 'stream-quality-mode-retry', live);
    await win.evaluate(() => (document.documentElement.dataset['theme'] = 'dark'));
    // «Повторить» in flight, then refused again: the warning stays all along.
    await fault('hold');
    await action.click();
    await expect(action).toHaveText('Применяем…');
    await warningAlone();
    await fault('undo-fails');
    await expect(action).toHaveText('Повторить');
    await warningAlone();
    await fault(undefined);
    await action.click();
    await expect(action).toHaveText('Включить экономию');
    await expect(warning).toHaveCount(0);
    await expect(verdict).toBeVisible();
    await checkpoint(shot, 'stream-quality-mode-retried', { mask: [...live.mask, verdict] });
    await expect.poll(lastPreset, { timeout: 15_000 }).not.toBe(1);
    expect(await boris.remoteScreenSid()).toBe(sid);
    await win.keyboard.press('Escape');
    await expect(quality).toHaveCount(0);
    // Focus returns to the button and its tooltip would sit in the next shot.
    await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    // No tools on my own stream; the viewers' pointer shows on my self-preview (the overlay over
    // the real screen is off in visual tests: synthetic source).
    await expect(win.getByTestId('stream-stage').getByTestId('annot-tools')).toHaveCount(0);
    await expect
      .poll(async () => {
        await send({ streamSid: sid, kind: AnnotKind.POINTER, points: [0.5, 0.5] });
        return inkAt(win, 'stream-stage', 0.5, 0.5);
      }, { timeout: 10_000 })
      .toBe(true);
    // Issue #102: the panel says who points and, with no overlay here (visual tests), offers the
    // preview; kept alive for a steady shot. The hint under the switch comes back when quiet.
    const status = win.getByTestId('my-stream-annot-status');
    ping = setInterval(() => void send({ streamSid: sid, kind: AnnotKind.POINTER, points: [0.5, 0.5] }).catch(() => undefined), 300);
    await expect(status).toContainText('указывает на экран');
    await expect(status.getByRole('button', { name: 'Показать' })).toBeVisible();
    await checkpoint(shot, 'stream-annotate-presenter');
    clearInterval(ping);
    ping = null;
    await expect(status).toHaveText('Рисунки видны в превью вашего стрима', { timeout: 10_000 });
    // Not a live stream / malformed: ignored.
    await send({ streamSid: 'TR_gone', kind: AnnotKind.POINTER, points: [0.2, 0.2] });
    // The switch in my stream's panel: off → Борис is told, his pointer is ignored.
    const toggle = win.getByTestId('my-stream-annot').getByRole('switch', { name: 'Зрители могут рисовать' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect.poll(async () => (await annotsOf(boris)).some((m) => m.kind === AnnotKind.POLICY && !m.allow && m.streamSid === sid)).toBe(true);
    await expect.poll(() => inkAt(win, 'stream-stage', 0.5, 0.5), { timeout: 5_000 }).toBe(false);
    for (let i = 0; i < 5; i++) await send({ streamSid: sid, kind: AnnotKind.POINTER, points: [0.25, 0.25] });
    await win.waitForTimeout(500);
    expect(await inkAt(win, 'stream-stage', 0.25, 0.25)).toBe(false);
    await toggle.click();
    await expect.poll(async () => (await annotsOf(boris)).some((m) => m.kind === AnnotKind.POLICY && m.allow)).toBe(true);
  } finally {
    if (ping) clearInterval(ping);
    await boris.stop();
    await win.getByRole('button', { name: 'Остановить показ' }).first().click().catch(() => undefined);
  }
});

// ---------------------------------------------------------------- two shares side by side (CBF-339)

/** The `calaba.watch` messages a presenter got, in order. */
async function watchesOf(p: Publisher): Promise<Array<{ sid: string; on: boolean }>> {
  return (await p.received()).filter((d) => d.topic === 'calaba.watch').map((d) => JSON.parse(Buffer.from(d.data).toString('utf8')) as { sid: string; on: boolean });
}

test('stream-compare', async ({ open, win, shot, env }) => {
  await open();
  await inVoice(win);
  const resize = (width: number, height: number): Promise<void> =>
    env.app.evaluate(({ BrowserWindow }, v) => BrowserWindow.getAllWindows()[0]?.setContentSize(v.width, v.height), { width, height });
  const setFault = (on: boolean): Promise<void> =>
    win.evaluate((v) => {
      (window as unknown as { __calabaPairFault?: boolean }).__calabaPairFault = v;
    }, on);
  // Вера shares first (I watch her on the stage), then Борис: his share is a thumbnail in the strip.
  const vera = await startPublisher({ userId: IDS.users.vera, name: 'Вера Ким', roomId: IDS.rooms.meeting, data: true });
  let boris: Publisher | null = null;
  let grigory: Publisher | null = null;
  try {
    const stage = win.getByTestId('stream-stage');
    const pip = win.getByTestId('stream-pip');
    await expect(stage.or(pip).first()).toBeVisible({ timeout: 30_000 });
    if ((await stage.count()) === 0) await pip.getByRole('button', { name: 'Развернуть' }).first().click();
    await expect(stage).toBeVisible();
    await expect.poll(() => stage.locator('video').first().evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBeGreaterThan(0);
    // One share: no strip, so no «Показать два экрана рядом» anywhere and no view switch.
    await expect(win.getByTestId('share-view')).toHaveCount(0);
    await expect(win.getByTestId('stream-preview-menu')).toHaveCount(0);
    boris = await startPublisher({ userId: IDS.users.boris, name: 'Борис Петров', roomId: IDS.rooms.meeting, data: true });
    const strip = win.getByTestId('stream-strip');
    await expect(strip.getByTestId('stream-preview')).toHaveCount(2, { timeout: 30_000 });
    await win.addStyleTag({ content: 'video { visibility: hidden !important; }' });
    const [veraSid, borisSid] = [await vera.trackSid(), await boris.trackSid()];
    // I am counted at Вера only: a thumbnail is not a view.
    await expect.poll(() => watchesOf(vera), { timeout: 15_000 }).toEqual([{ sid: veraSid, on: true }]);
    expect(await watchesOf(boris)).toEqual([]);

    // Two shares, one large: the switch is in the corner under the stage, «one screen» active.
    const oneScreen = win.getByTestId('share-view').getByRole('radio', { name: 'Показать 1 выбранный экран' });
    const sideBySide = win.getByTestId('share-view').getByRole('radio', { name: 'Показать все экраны рядом' });
    await expect(oneScreen).toHaveAttribute('aria-checked', 'true');
    await expect(sideBySide).toHaveAttribute('aria-checked', 'false');
    const cornerGap = async (): Promise<number> => {
      const [s, sw] = [await stage.boundingBox(), await win.getByTestId('share-view').boundingBox()];
      return (s?.x ?? 0) + (s?.width ?? 0) - (sw?.x ?? 0) - (sw?.width ?? 0);
    };
    expect(await cornerGap()).toBeCloseTo(12, 0);
    await checkpoint(shot, 'stream-view-switch-single');

    // The menu is on the other share's thumbnail only, and opens from the keyboard.
    await expect(strip.getByTestId('stream-preview-menu')).toHaveCount(1);
    const borisTile = strip.getByTestId('stream-preview').filter({ has: win.getByRole('button', { name: 'Стрим: Борис Петров' }) });
    await borisTile.getByTestId('stream-preview-menu').focus();
    await win.keyboard.press('Enter');
    const command = win.getByRole('menuitem', { name: 'Показать два экрана рядом' });
    await expect(command).toBeVisible();
    await checkpoint(shot, 'stream-compare-menu');
    await command.press('Enter');

    // Вера first, Борис second, in two equal areas; nothing of the pair is left in the strip.
    const pair = win.getByTestId('compare-pair');
    const [tileA, tileB] = [win.getByTestId('compare-tile-a'), win.getByTestId('compare-tile-b')];
    await expect(pair).toHaveAttribute('data-layout', 'row');
    await expect(tileA).toHaveAttribute('data-sid', veraSid);
    await expect(tileB).toHaveAttribute('data-sid', borisSid);
    await expect(tileB).toHaveAttribute('data-status', 'ok');
    await expect(win.getByTestId('stream-preview')).toHaveCount(0);
    const [boxA, boxB] = [await tileA.boundingBox(), await tileB.boundingBox()];
    expect(Math.abs((boxA?.width ?? 0) - (boxB?.width ?? 1))).toBeLessThanOrEqual(1);
    expect(boxA?.x ?? 0).toBeLessThan(boxB?.x ?? 0);
    // The presenters' names are whole: in a narrow tile «Увеличить» gives way (icon only), not the name.
    for (const [tile, name] of [[tileA, 'Вера Ким'], [tileB, 'Борис Петров']] as const) {
      const label = tile.getByText(name, { exact: true });
      expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    if ((boxA?.width ?? 0) < 440) await expect(tileA.getByTestId('compare-enlarge')).toHaveAttribute('data-compact', 'true');
    // Once at each presenter: Борис gets his first «watching», Вера nothing new.
    await expect.poll(() => watchesOf(boris), { timeout: 15_000 }).toEqual([{ sid: borisSid, on: true }]);
    expect(await watchesOf(vera)).toEqual([{ sid: veraSid, on: true }]);
    await checkpoint(shot, 'stream-compare-pair');
    await win.evaluate(() => (document.documentElement.dataset['theme'] = 'light'));
    await checkpoint({ ...shot, theme: 'light' }, 'stream-compare-pair');
    await win.evaluate(() => (document.documentElement.dataset['theme'] = 'dark'));

    // «Поменять местами»: the order only — the same <video> elements, no watch messages.
    await pair.locator('video').evaluateAll((els) => els.forEach((el, i) => ((el as HTMLElement).dataset['mark'] = `v${i}`)));
    await win.getByTestId('compare-swap').click();
    await expect(tileA).toHaveCSS('order', '1');
    await expect(tileB).toHaveCSS('order', '0');
    await expect(pair.locator('video[data-mark]')).toHaveCount(2);
    expect((await tileB.boundingBox())?.x ?? 0).toBeLessThan((await tileA.boundingBox())?.x ?? 0);
    await win.waitForTimeout(500);
    expect(await watchesOf(vera)).toHaveLength(1);
    expect(await watchesOf(boris)).toHaveLength(1);

    // A tall window: one under the other shows larger pictures (ResizeObserver, no polling).
    await resize(shot.viewport.width, 840);
    await expect(pair).toHaveAttribute('data-layout', 'column');
    await expect(pair.locator('video[data-mark]')).toHaveCount(2);
    await checkpoint(shot, 'stream-compare-stacked');
    await resize(shot.viewport.width, shot.viewport.height);
    await expect(pair).toHaveAttribute('data-layout', 'row');

    // The audio menu: these two shares carry no audio — both named with the reason, «Без звука показов» chosen.
    await win.getByTestId('compare-audio').click();
    const audio = win.getByTestId('compare-audio-menu');
    await expect(audio).toBeVisible();
    await expect(audio.getByRole('menuitemradio')).toHaveCount(3);
    await expect(audio.getByRole('menuitemradio', { name: /Борис Петров/ })).toHaveAttribute('aria-disabled', 'true');
    await expect(audio.getByRole('menuitemradio', { name: 'Без звука показов' })).toHaveAttribute('aria-checked', 'true');
    await checkpoint(shot, 'stream-compare-audio-menu');
    await win.keyboard.press('Escape');
    await expect(audio).toHaveCount(0);
    await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

    // «Увеличить» Бориса: he alone, with drawing and the pop-out; Вера is paused and not counted.
    await tileB.getByRole('button', { name: 'Увеличить: Борис Петров' }).click();
    await expect(win.getByTestId('compare-back')).toBeVisible();
    await expect(pair).toHaveCount(0);
    await expect(stage.getByTestId('stream-controls').getByRole('button', { name: 'В отдельное окно' })).toHaveCount(1);
    await expect.poll(() => watchesOf(vera), { timeout: 15_000 }).toEqual([
      { sid: veraSid, on: true },
      { sid: veraSid, on: false },
    ]);
    expect(await watchesOf(boris)).toHaveLength(1);
    await checkpoint(shot, 'stream-compare-enlarged');

    // «К паре»: both again, in the same (swapped) order; Вера counts me again.
    await win.getByTestId('compare-back').click();
    await expect(pair).toBeVisible();
    await expect(tileA).toHaveCSS('order', '1');
    await expect.poll(async () => (await watchesOf(vera)).at(-1), { timeout: 15_000 }).toEqual({ sid: veraSid, on: true });
    expect(await watchesOf(vera)).toHaveLength(3);
    expect(await watchesOf(boris)).toHaveLength(1);

    // «Вернуться к одному экрану»: the last enlarged one (Борис) stays large.
    await expect(win.getByTestId('compare-finish')).toHaveText('Вернуться к одному экрану');
    await win.getByTestId('compare-finish').click();
    await expect(pair).toHaveCount(0);
    await expect(stage).toHaveAttribute('aria-label', 'Стрим: Борис Петров');
    await expect(strip.getByTestId('stream-preview')).toHaveCount(2);

    // The switch: with two shares one press opens both, the large one (Борис) first; «one screen»
    // leaves the pair — nothing was enlarged, so Борис, the one open before it, is large again.
    await sideBySide.click();
    await expect(pair).toBeVisible();
    await expect(tileA).toHaveAttribute('data-sid', borisSid);
    await expect(tileB).toHaveAttribute('data-status', 'ok');
    await expect(sideBySide).toHaveAttribute('aria-checked', 'true');
    expect(await cornerGap()).toBeCloseTo(12, 0);
    // The switch was replaced under the pointer: leave and come back for its tooltip.
    await win.mouse.move(10, 10);
    await sideBySide.hover();
    await expect(win.getByRole('tooltip')).toContainText('Показать все экраны рядом');
    await checkpoint(shot, 'stream-view-switch-pair');
    await oneScreen.click();
    await expect(pair).toHaveCount(0);
    await expect(stage).toHaveAttribute('aria-label', 'Стрим: Борис Петров');
    await expect(oneScreen).toHaveAttribute('aria-checked', 'true');

    // The second video does not load: the first stays, «Повторить» is offered (the right click opens the same menu).
    await setFault(true);
    await strip.getByTestId('stream-preview').filter({ has: win.getByRole('button', { name: 'Стрим: Вера Ким' }) }).click({ button: 'right' });
    await win.getByRole('menuitem', { name: 'Показать два экрана рядом' }).click();
    await expect(tileB).toHaveAttribute('data-status', 'failed');
    await expect(tileA).toHaveAttribute('data-status', 'ok');
    const failed = win.getByTestId('compare-failed');
    await expect(failed).toContainText('Показ не загрузился');
    await checkpoint(shot, 'stream-compare-failed');
    await setFault(false);
    await failed.getByRole('button', { name: 'Повторить' }).click();
    await expect(tileB).toHaveAttribute('data-status', 'ok', { timeout: 15_000 });
    await expect(failed).toHaveCount(0);

    // CBF-344: the pair is Борис + Вера, Григорий shares too. Вера (the second) stops: two shares
    // are still there, so the notice names the open one; its thumbnails and the switch stay.
    grigory = await startPublisher({ userId: IDS.users.grigory, name: 'Григорий', roomId: IDS.rooms.meeting, data: true });
    const third = await grigory.trackSid();
    await expect(strip.getByTestId('stream-preview')).toHaveCount(1, { timeout: 30_000 });
    const notice = win.getByText(/: показ завершён\. /);
    await vera.stop();
    await expect(notice).toHaveText('Вера Ким: показ завершён. Открыт экран: Борис Петров', { timeout: 15_000 });
    await expect(pair).toHaveCount(0);
    await expect(stage).toHaveAttribute('aria-label', 'Стрим: Борис Петров');
    await expect(strip.getByTestId('stream-preview')).toHaveCount(2);
    await expect(oneScreen).toHaveAttribute('aria-checked', 'true');
    await checkpoint(shot, 'stream-compare-ended-others');
    await win.evaluate(() => (document.documentElement.dataset['theme'] = 'light'));
    await checkpoint({ ...shot, theme: 'light' }, 'stream-compare-ended-others');
    await win.evaluate(() => (document.documentElement.dataset['theme'] = 'dark'));
    // Борис (the first of the next pair) stops: one share is left, no switch.
    await sideBySide.click();
    await expect(tileB).toHaveAttribute('data-sid', third);
    await expect(tileB).toHaveAttribute('data-status', 'ok', { timeout: 15_000 });
    await boris.stop();
    await expect(win.getByText(/^Борис Петров: показ завершён/)).toHaveText('Борис Петров: показ завершён. Остался один экран', { timeout: 15_000 });
    await expect(stage.locator('video').first()).toBeAttached();
    await expect(win.getByTestId('share-view')).toHaveCount(0);
    await checkpoint(shot, 'stream-compare-ended-last');
    // The last one stops: the ordinary room.
    await grigory.stop();
    await expect(stage).toHaveCount(0, { timeout: 15_000 });
    await expect(pip).toHaveCount(0);
  } finally {
    await setFault(false).catch(() => undefined);
    await resize(shot.viewport.width, shot.viewport.height).catch(() => undefined);
    await grigory?.stop();
    await boris?.stop();
    await vera.stop();
  }
});

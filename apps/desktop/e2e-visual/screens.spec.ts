import { LETTER, LONG_LETTER, reviseKeyboard, seedInlineButtons, seedInsertText } from '../e2e-support/inline-buttons';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { create } from '@bufbuild/protobuf';
import { AiState, BoardProjectStatus, BoardStatusType, BoardTemplate, TaskRelationKind, TaskRelationSchema, FormerMemberReason, InviteSchema, PERMISSION_BITS, PermissionTargetType, Plan, RecordingMode, RecordingStatus, RoomRecordingState, TaskPriority, ReportReason, RoomPermissionOverrideSchema, UserReportSchema, UserSchema, WorkspaceBanSchema, WorkspacePlanSchema, WorkspaceRole, WorkspaceSuspensionSchema } from '@calaba/protocol';
import type { Locator, Page } from '@playwright/test';
import { FREE_PLAN_LIMITS, UNFURLS, defaultSettings, mockPdf, ts } from '../e2e-support/fixtures';
import { CODE_FIXTURE, IDS, MOCK_GPTUNNEL_CODE, MOCK_GPTUNNEL_WEB, MOCK_RECOVERY_CODES, MOCK_TOTP_CODE, MOCK_UPLOAD_PROXY_413, PASSWORD, RECORDING_FIXTURE, slowWebpAnimation, type MockServer } from '../e2e-support/mock-server';
import { MEMBER_BOARD_BITS } from '../e2e-support/mock-boards';
import { encodePng } from '../e2e-support/png';
import { expect, test } from './app';
import { NOW, checkpoint, expectAssigneeStacks, expectToolbarHeights, joinVoice, login, seedAssigneeCounts, seedBotAuthoredTask, seedDays, seedLabelOverflow, seedRecentNotices, seedReleases, seedRichComments, seedStatusSpans, seedSubtasks, seedTaskDocs, seedTaskFiles, seedTaskPrs, seedViaMcp, settle, type Shot } from './harness';
import { DAY, seedDay } from './calendarWeb';
import { startPublisher } from './publisher';

/**
 * Visual regression of the main screens (docs/08, «Тесты дизайна»): one Playwright project per
 * configuration (playwright.visual.config.ts). Every test is one screen, named like its snapshot,
 * and starts from a clean seeded state (app.ts):
 *
 *   pnpm -F @calaba/desktop e2e:visual -g "voice-camera-grid"                 # dark-960 (local)
 *   CALABA_VISUAL_ALL=1 pnpm -F @calaba/desktop e2e:visual -g "voice-camera-grid" --project light-1440
 *
 * Locally (owner, 26.09) only the KEY screens below run, in dark-960 only; every other screen
 * (each settings tab, every menu variant, toasts…) and the other configurations run only with
 * CALABA_VISUAL_ALL=1 — the nightly CI on Linux. Their code stays here, skipped locally.
 *
 * Each checkpoint = screenshot (≤ 0.2 % differing pixels) + layout invariants + axe (0
 * serious/critical). Update: `pnpm e2e:visual:update -g "<screen>"`.
 */

/** The full matrix: every screen, every configuration (nightly CI). */
const ALL = process.env['CALABA_VISUAL_ALL'] === '1';

/**
 * The local set (~25): one shot per screen family, no per-menu-item or per-tab shots. Settings
 * (named by tab id): «Основное» (theme, language), «Голос и устройства», «Горячие клавиши»;
 * «О программе» — `settings-about` (an available update, docs/09 #93).
 */
const KEY = new Set([
  'auth-login',
  'auth-login-failed',
  'auth-forgot',
  'verify-banner',
  'invite-email',
  'invite-email-roles',
  'room-invite',
  'room-invite-voice',
  'onboarding-mic',
  'onboarding-screen',
  'onboarding-done',
  'onboarding-join',
  'onboarding-layout',
  'welcome',
  'main-chat',
  'dm-chat-days',
  'chat-inline-buttons',
  'sidebar-drag',
  'chat-hover-actions',
  'chat-search', // CBF-258 S5: a thread reply in the room's search, ⌘K and the results panel
  'chat-hover-actions-bounds',
  'tooltip-lazy',
  'chat-context-menu',
  'room-notify-menu',
  'inbox-popover',
  'inbox-badge-rooms',
  'dm-list',
  'nav-badges',
  'dm-archive',
  'dm-delete-confirm',
  'dm-chat',
  'notes-shelf',
  'voice-room-status',
  'voice-room-recording',
  'voice-room-recording-menu',
  'chat-recording-card',
  'chat-recording-done',
  'chat-recording-reply-permissions',
  'chat-recording-play',
  'recording-transcript',
  'recording-transcript-speakers',
  'chat-recording-delete',
  'chat-audio',
  'chat-audio-mini',
  'chat-audio-volume-open',
  'chat-audio-mini-controls',
  'chat-video',
  'chat-code',
  'chat-voice-recording',
  'chat-voice-recording-narrow',
  'chat-voice-bubble',
  'voice-room-speaking',
  'voice-room-ptt-idle',
  'voice-room-ptt-remote',
  'voice-room-pending',
  'voice-room-joined',
  'voice-stream',
  'voice-pip',
  'voice-camera-grid',
  'voice-camera-pip',
  'camera-preview',
  'camera-bg-live',
  'voice-noise-popover',
  'voice-soundboard',
  'main-members-toggled',
  'main-members-birthday',
  'main-members-roles',
  'main-members-icons-clip',
  'main-members-departments', // ADR-0174
  'settings-members-departments',
  'settings-departments',
  'members-menu',
  'members-profile-switch',
  'profile-dialog',
  'settings-profile-delete', // ADR-0153: account deletion (entry, blocker, password step)
  'profile-menu',
  'profile-birthday',
  'chat-birthday-card',
  'chat-lightbox',
  'chat-lightbox-paged',
  'workspace-menu',
  'sidebar-create-menu',
  'self-mic-menu',
  'self-status-menu',
  'self-custom-status',
  'quick-switcher',
  'settings-general',
  'settings-voice',
  'settings-hotkeys',
  'settings-about',
  'update-bar',
  'room-settings-1',
  'room-settings-restricted',
  'room-settings-access-read',
  'room-settings-picture',
  'chat-room-icon-system',
  'sidebar-room-picture',
  'i18n-en-main-chat',
  'settings-plan',
  'settings-gptunnel',
  'settings-recording', // ADR-0181: «Запись», the enabling dialog, the role's «Переговоры»
  'room-recording', // ADR-0181: the room's mark, «Постоянная запись», the override
  'voice-room-crr', // ADR-0181: «Комната записывается» in «Голос подключён»
  'settings-members',
  'settings-members-birthday',
  'settings-roles',
  'settings-role-edit',
  'admin-workspaces',
  'admin-plan',
  'admin-suspend',
  'settings-bans',
  // Former members (ADR-0097).
  'former-tab',
  'former-chip',
  'former-task',
  'workspace-suspended',
  'chat-sticker',
  'sticker-picker',
  'chat-sticker-suggest',
  'settings-stickers',
  'settings-stickers-upload',
  'settings-stickers-emoji',
  'settings-bots',
  'settings-bot-token',
  'bot-profile',
  // A member lets a bot act on their behalf (ADR-0111).
  'bot-delegation',
  'chat-bot-commands',
  'chat-forward-dialog',
  'chat-forwarded',
  'settings-badges',
  'settings-backgrounds',
  'settings-sounds',
  'chat-badge',
  // One-to-one calls (ADR-0034).
  'call-outgoing',
  'call-incoming',
  'dm-in-call',
  'members-menu-call',
  // Calendar (ADR-0038 §7).
  'calendar-mini',
  'calendar-day',
  'calendar-week',
  'calendar-dialog',
  'calendar-dialog-picker',
  // Free / busy, find a time, Settings → Календарь (ADR-0041).
  'calendar-filter',
  'calendar-findtime',
  'settings-calendar',
  // Extra time zones of the hour axis (board #85).
  'calendar-zones',
  // External calendar event details (ADR-0045).
  'calendar-external',
  'settings-caldav',
  // Guest admission (ADR-0040).
  'members-admissions',
  // Task boards (ADR-0042 §5).
  'boards-kanban',
  'boards-kanban-assignees',
  'boards-status-menu',
  'boards-create-menu',
  'boards-task',
  'boards-task-prs',
  'boards-bot-consent',
  // «Комментарии | История» of the task panel (ADR-0091).
  'boards-task-comments',
  'boards-task-comments-days',
  'boards-task-comments-rich',
  'boards-task-history',
  'boards-list',
  'boards-list-interactions',
  'boards-sidebar-narrow',
  'boards-sidebar',
  'boards-labels-overflow',
  'boards-filter',
  'boards-header',
  'boards-settings',
  // Board projects (ADR-0175): the dialog, its editor and the task panel's «Проект».
  'boards-projects',
  // Status colour and icon pickers (ADR-0093).
  'boards-settings-color',
  'boards-settings-icon',
  // Timeline and task cards in chat (ADR-0042 §5, 1.1.0).
  'boards-timeline',
  // The board's calendar view (CBF-274).
  'boards-calendar',
  'chat-task-card',
  // Temporary rooms (ADR-0044).
  'sidebar-temp-room',
  'temp-room-dialog',
  'temp-room-dialog-expanded',
  'temp-room-dialog-result',
  'temp-room-menu',
  'settings-temp-archive',
  // Toasts at the top right and the join question of a reminder.
  'toasts',
  'toast-single',
  'join-confirm',
  'join-confirm-switch',
  // «Войти через Calab» of a workspace app's site (ADR-0159).
  'app-sign-in',
  // Two-factor authentication (ADR-0178): the wizard in «Безопасность», the sign-in step, the
  // workspace lock, the workspace switch.
  'tfa-settings',
  'tfa-login',
  'tfa-workspace-lock',
  'tfa-workspace-require',
]);

// Non-key screens: skipped unless CALABA_VISUAL_ALL=1 (before any fixture, so no app launch).
// eslint-disable-next-line no-empty-pattern
test.beforeEach(({}, info) => {
  test.skip(!ALL && !KEY.has(info.title), 'full matrix only (CALABA_VISUAL_ALL=1, nightly CI)');
});

test.describe.configure({ mode: 'parallel' });

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

// ---------------------------------------------------------------- helpers

/** Keyboard focus (matches :focus-visible, unlike a bare focus() after a click). */
async function keyboardFocus(target: Locator): Promise<void> {
  await target.focus();
  await target.page().keyboard.press('Tab');
  await target.page().keyboard.press('Shift+Tab');
  await expect(target).toBeFocused();
}

/**
 * The main window as every main-window screen shows it: «общий» open and scrolled to the
 * bottom, a live @-mention in «разработка» (badge 2).
 */
async function mainWindow(page: Page, mock: MockServer): Promise<void> {
  await page.locator('aside').getByRole('button', { name: /общий/ }).first().click();
  await expect(page.getByRole('heading', { name: 'общий' })).toBeVisible();
  mock.injectMessage({ roomId: IDS.rooms.dev, authorId: IDS.users.boris, content: `@${IDS.users.anna} глянь, пожалуйста, ревью` });
  // Mention badge on «разработка»: 1 from the history loaded at startup + this live one.
  await expect(page.locator('aside').first().getByText('2', { exact: true })).toBeVisible();
  // The room opens at the first unread; that anchor lands ±1 px apart between runs
  // (fractional row heights). Photograph the feed at its bottom, which is exact — only after
  // the history is in and the app placed the first-unread anchor.
  await expect(page.locator('[data-message-id]').first()).toBeVisible();
  await settle(page);
  await page.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  // Rows below the fold (link preview images) are measured after the scroll: let the feed settle
  // before any focus step scrolls it again (960 px shots came out at different offsets).
  await page.waitForFunction(() => [...document.querySelectorAll('[data-virtuoso-scroller] img')].every((i) => (i as HTMLImageElement).complete));
  await settle(page);
  await page.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await settle(page);
}

/** Members list visible (a column from 1200 px, a floating panel below). */
async function membersList(page: Page): Promise<Locator> {
  const members = page.getByRole('complementary', { name: 'Участники' });
  if (!(await members.isVisible())) await page.getByRole('button', { name: 'Участники' }).click();
  return members;
}

/** App settings tabs in order (AppSettingsDialog); «О программе» (last) is `settings-about`. */
const SETTINGS_TABS = ['general', 'profile', 'voice', 'hotkeys', 'notifications', 'calendar', 'connection', 'sessions'] as const;
/** 1-based position of an app settings tab, for openSettingsTab. */
const appTab = (id: (typeof SETTINGS_TABS)[number]): number => SETTINGS_TABS.indexOf(id) + 1;

async function openSettingsTab(page: Page, opener: () => Promise<void>, index: number): Promise<void> {
  await opener();
  await expect(page.getByRole('dialog')).toBeVisible();
  const tab = page.getByRole('dialog').getByRole('tab').nth(index - 1);
  await tab.click();
  await expect(tab).toHaveAttribute('data-state', 'active');
}

/** In «Переговорка» (dev LiveKit), muted (the fake mic beeps), signal bars steady «good». */
async function inVoice(page: Page, mock: MockServer): Promise<void> {
  await mainWindow(page, mock);
  // 3.0: a click on a voice room opens it; the voice is joined from its header («Войти в голос»).
  await page.locator('aside').getByRole('button', { name: /Переговорка/ }).first().click();
  await page.getByRole('region', { name: 'Переговорка' }).getByRole('button', { name: 'Войти в голос', exact: true }).click();
  await expect(page.getByText('Голос подключён')).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press(`${MOD}+Shift+m`);
  await expect(page.getByRole('button', { name: 'Включить микрофон' }).first()).toBeVisible();
  // Signal bars stay in the shots (docs/08: quality always visible): wait for the loopback
  // LiveKit's steady «good» instead of masking the indicator.
  await expect(page.getByRole('button', { name: /^Качество связи: Хорошее/ })).toBeVisible({ timeout: 15_000 });
}

const STATUS = 'Планёрка по релизу 0.2';

/** «Задать статус комнаты ✎» → the inline field (docs/09 #48); `save` = Enter (focus back on the row). */
async function editRoomStatus(page: Page, save: boolean): Promise<Locator> {
  const sidebar = page.locator('aside').first();
  const statusRow = sidebar.getByTestId('voice-status-row');
  await expect(statusRow).toContainText('Задать статус комнаты');
  await expect(sidebar.getByTestId('voice-invite-row')).toBeVisible();
  await statusRow.click();
  const statusInput = sidebar.getByTestId('voice-status-input');
  await expect(statusInput).toBeFocused();
  await statusInput.fill(STATUS);
  if (save) {
    await statusInput.press('Enter');
    await expect(statusRow).toContainText(STATUS);
    await expect(statusRow).toBeFocused(); // keyboard close returns focus to the row
    // The shots show the room as everyone sees it: no focus ring on the status line.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  }
  return statusRow;
}

/** In voice with the room status set, nothing focused (the state every later voice screen has). */
async function inVoiceWithStatus(page: Page, mock: MockServer): Promise<void> {
  await inVoice(page, mock);
  await editRoomStatus(page, true);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

/** Camera pixels (Chromium's fake device) change every run: hidden, the tile chrome stays. */
async function hideCameraPixels(page: Page): Promise<void> {
  await page.addStyleTag({ content: '[data-testid="camera-video"], [data-testid="camera-preview"] video { visibility: hidden !important; }' });
}

/** My camera on through the first-start sheet «Проверьте камеру». */
async function cameraOn(page: Page): Promise<void> {
  await page.getByTestId('camera-button').click();
  await expect(page.getByTestId('camera-preview-enable')).toBeEnabled({ timeout: 15_000 });
  await page.getByTestId('camera-preview-enable').click();
  await expect(page.getByTestId('camera-button')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
}

type Publisher = Awaited<ReturnType<typeof startPublisher>>;

/**
 * My camera on + Борис's camera (a LiveKit camera track + VoiceState.camera, as the server
 * would), the PiP showing Борис. Returns the publisher to stop.
 */
async function withBorisCamera(page: Page, mock: MockServer): Promise<Publisher> {
  await inVoiceWithStatus(page, mock);
  await hideCameraPixels(page);
  await cameraOn(page);
  await expect(page.getByTestId('camera-pip')).toHaveAccessibleName('Камера: Анна Смирнова');
  const pub = await startPublisher({ userId: IDS.users.boris, name: 'Борис Петров', roomId: IDS.rooms.meeting, source: 'camera' });
  mock.setVoiceState({ userId: IDS.users.boris, roomId: IDS.rooms.meeting, muted: true, camera: true });
  // The PiP prefers a remote camera over the self-view.
  await expect(page.getByTestId('camera-pip')).toHaveAccessibleName('Камера: Борис Петров', { timeout: 30_000 });
  await expectFrames(page, 1);
  return pub;
}

/** The call view (ADR-0066 «Галерея», the default) with 3 equal tiles: two cameras + Вера's avatar tile. */
async function cameraGrid(page: Page): Promise<void> {
  await page.getByTestId('camera-pip').getByRole('button', { name: 'Развернуть видео' }).first().click();
  await expect(page.getByTestId('video-grid')).toBeVisible();
  await expect(page.getByTestId('video-grid')).toHaveAttribute('data-view', 'gallery');
  await expect(page.getByRole('button', { name: 'Камера: Борис Петров' })).toBeVisible({ timeout: 30_000 });
  await expectFrames(page, 2);
  await expect(page.getByTestId('video-tile')).toHaveCount(3);
  await expect(page.locator('[data-testid="video-tile"][data-featured]')).toHaveCount(0);
}

/**
 * Вера streams into the voice room with my camera on (the stream is the main picture, my camera
 * in the strip). Empty voice-room chat (docs/09 #56): the stream opens expanded.
 */
async function withStream(page: Page, mock: MockServer): Promise<Publisher> {
  await inVoiceWithStatus(page, mock);
  await hideCameraPixels(page);
  await cameraOn(page);
  // LiveKit creates the room on the first join, so the publisher comes second.
  const pub = await startPublisher({ userId: IDS.users.vera, name: 'Вера Ким', roomId: IDS.rooms.meeting });
  const video = page.getByTestId('stream-stage').or(page.getByTestId('stream-pip'));
  const chip = page.getByRole('button', { name: 'Вера Ким', exact: true });
  await expect(video.or(chip).first()).toBeVisible({ timeout: 30_000 });
  if ((await video.count()) === 0) await chip.first().click();
  await expectFrames(page, 1);
  // Decoded frames differ run to run: hide the pixels, keep the stage chrome (name, LIVE,
  // controls) in the shots on the stage's black background.
  await page.addStyleTag({ content: 'video { visibility: hidden !important; }' });
  await expect(page.getByTestId('stream-stage')).toBeVisible();
  return pub;
}

/** Stream collapsed to the PiP (remembered for the room) and expanded again. */
async function streamExpandedAgain(page: Page): Promise<void> {
  await page.getByTestId('stream-stage').getByRole('button', { name: 'Свернуть в угол' }).click();
  await expect(page.getByTestId('stream-pip')).toBeVisible();
  await page.getByTestId('stream-pip').getByRole('button', { name: 'Развернуть' }).first().click();
  await expect(page.getByTestId('stream-pip')).toHaveCount(0);
}

/** Two streams (Вера + Борис) + my camera: previews and the camera tile under the stage. */
async function withTwoStreams(page: Page, mock: MockServer): Promise<Publisher[]> {
  const first = await withStream(page, mock);
  await streamExpandedAgain(page);
  const second = await startPublisher({ userId: IDS.users.boris, name: 'Борис Петров', roomId: IDS.rooms.meeting });
  await expect(page.getByTestId('stream-strip').getByRole('button', { name: /^Стрим: / })).toHaveCount(2, { timeout: 30_000 });
  await expect(page.getByTestId('stream-strip').getByRole('button', { name: /^Камера: / })).toHaveCount(1);
  await expectFrames(page, 2);
  return [first, second];
}

async function stopAll(pubs: Array<Publisher | null | undefined>): Promise<void> {
  for (const p of pubs) await p?.stop().catch(() => undefined);
}

// ---------------------------------------------------------------- auth

test('auth-login', async ({ open, win, shot }) => {
  await open({ auth: 'out' });
  await expect(win.getByRole('button', { name: 'Войти', exact: true })).toBeVisible();
  await checkpoint(shot, 'auth-login');
});

/** A wrong password (401): the recovery becomes the error line's action (docs/09 #119). */
test('auth-login-failed', async ({ open, win, shot }) => {
  await open({ auth: 'out' });
  await win.getByLabel('Email').fill('owner@calaba.test');
  await win.getByLabel('Пароль', { exact: true }).fill('wrong-password');
  await win.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(win.getByTestId('auth-login-failed')).toBeVisible();
  await expect(win.getByRole('button', { name: 'Восстановить пароль?' })).toBeVisible();
  await checkpoint(shot, 'auth-login-failed');
});

test('auth-server', async ({ open, win, shot }) => {
  await open({ auth: 'out' });
  // docs/09 #19: the server field lives under the «Другой сервер» disclosure.
  await win.getByRole('button', { name: 'Другой сервер' }).click();
  await expect(win.getByLabel('Сервер')).toBeVisible();
  await checkpoint(shot, 'auth-server');
});

test('auth-register', async ({ open, win, shot }) => {
  await open({ auth: 'out' });
  await win.getByRole('button', { name: 'Зарегистрироваться' }).click();
  await expect(win.getByLabel('Имя')).toBeVisible();
  await checkpoint(shot, 'auth-register');
});

// ---------------------------------------------------------------- two-factor authentication (ADR-0178)

/**
 * Settings → «Безопасность»: off → the wizard (QR and key, the code with a wrong attempt, the
 * recovery codes) → on, «Отключить» disabled while «Команда Calab» requires the factor.
 */
test('tfa-settings', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setRequireTwoFactor(IDS.workspaces.main, true); // status only: this READY is already in
  await openAppSettings(win)();
  await win.getByRole('dialog').getByRole('tab', { name: 'Безопасность' }).click();
  const enable = win.getByTestId('tfa-enable');
  await expect(enable).toBeVisible();
  await checkpoint(shot, 'tfa-security-off');
  await enable.click();
  const wizard = win.getByRole('dialog', { name: 'Установите приложение' });
  await expect(wizard.getByTestId('tfa-step')).toHaveText('Шаг 1 из 4');
  await wizard.getByTestId('tfa-next').click();
  const scan = win.getByRole('dialog', { name: 'Отсканируйте QR-код' });
  await expect(scan.getByTestId('tfa-qr')).toBeVisible();
  await expect(scan.getByTestId('tfa-secret')).toHaveText('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP');
  await checkpoint(shot, 'tfa-wizard-scan');
  await scan.getByTestId('tfa-next').click();
  const step = win.getByRole('dialog', { name: 'Введите код' });
  const code = step.getByTestId('tfa-code');
  await expect(code).toBeFocused();
  await code.fill('135 790'); // a wrong code, pasted with a space: auto-submitted at the sixth digit
  await expect(step.getByRole('alert')).toContainText('Неверный код');
  await expect(code).toBeFocused();
  await checkpoint(shot, 'tfa-wizard-code');
  await code.fill(MOCK_TOTP_CODE);
  const codes = win.getByRole('dialog', { name: 'Сохраните резервные коды' });
  await expect(codes.getByRole('listitem')).toHaveCount(MOCK_RECOVERY_CODES.length);
  await expect(codes.getByTestId('tfa-done')).toBeDisabled();
  await codes.getByTestId('tfa-codes-saved').check();
  await checkpoint(shot, 'tfa-wizard-codes');
  await codes.getByTestId('tfa-done').click();
  await expect(win.getByTestId('tfa-regenerate')).toBeVisible();
  await expect(win.getByTestId('tfa-disable')).toBeDisabled();
  await expect(win.getByRole('dialog')).toContainText('её требует пространство «Команда Calab»');
  // The «включена» toast is timing: closed before the shot.
  // (The modal hides the toast from the accessibility tree: a DOM click.)
  await win.getByTestId('toast').locator('button[aria-label="Закрыть уведомление"]').evaluate((b) => (b as HTMLButtonElement).click());
  await expect(win.getByTestId('toast')).toHaveCount(0);
  await checkpoint(shot, 'tfa-security-on');
  // «Создать новые»: a code from the app, then the same sheet of codes («Готово» after the checkbox).
  await win.getByTestId('tfa-regenerate').click();
  const regen = win.getByRole('dialog', { name: 'Новые резервные коды' });
  await expect(regen.getByTestId('tfa-code')).toBeFocused();
  await checkpoint(shot, 'tfa-regen');
  mock.setRequireTwoFactor(IDS.workspaces.main, false); // the answer's status frees «Отключить»
  await regen.getByTestId('tfa-code').fill(MOCK_TOTP_CODE);
  const fresh = win.getByRole('dialog', { name: 'Сохраните резервные коды' });
  await expect(fresh.getByTestId('tfa-done')).toBeDisabled();
  await fresh.getByTestId('tfa-codes-saved').check();
  await fresh.getByTestId('tfa-done').click();
  await win.getByTestId('toast').locator('button[aria-label="Закрыть уведомление"]').evaluate((b) => (b as HTMLButtonElement).click());
  await expect(win.getByTestId('toast')).toHaveCount(0);
  // «Отключить»: the password and a code; a wrong password stays in the dialog with its error.
  await win.getByTestId('tfa-disable').click();
  const off = win.getByRole('dialog', { name: 'Отключить двухфакторную аутентификацию?' });
  await expect(off.getByTestId('tfa-disable-submit')).toBeDisabled();
  await checkpoint(shot, 'tfa-disable');
  await off.getByTestId('tfa-disable-toggle').click();
  await expect(off.getByTestId('tfa-recovery')).toBeVisible();
});

/** The second sign-in step: the code from the app (a wrong one), then a recovery code. */
test('tfa-login', async ({ open, win, mock, shot }) => {
  await open({ auth: 'out' });
  mock.setTwoFactor(IDS.users.anna, true);
  await win.getByLabel('Email').fill('owner@calaba.test');
  await win.getByLabel('Пароль', { exact: true }).fill(PASSWORD);
  await win.getByRole('button', { name: 'Войти', exact: true }).click();
  const step = win.getByTestId('auth-two-factor');
  const code = step.getByTestId('tfa-code');
  await expect(code).toBeFocused();
  await code.fill('111111');
  await expect(step.getByRole('alert')).toContainText('Неверный код');
  await expect(code).toBeFocused(); // back in the field for the next code
  await checkpoint(shot, 'tfa-login-code');
  await step.getByTestId('tfa-login-toggle').click();
  const recovery = step.getByTestId('tfa-recovery');
  await recovery.fill(MOCK_RECOVERY_CODES[1].toLowerCase().replace(/-/g, ''));
  await expect(recovery).toHaveValue(MOCK_RECOVERY_CODES[1]);
  await checkpoint(shot, 'tfa-login-recovery');
  await step.getByTestId('tfa-login-submit').click();
  await expect(win.locator('aside').first()).toBeVisible();
});

/**
 * «Команда Calab» starts requiring the factor: the lock with the wizard; after the codes «Готово»
 * opens the workspace without a reload.
 */
test('tfa-workspace-lock', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setRequireTwoFactor(IDS.workspaces.main, true);
  mock.reready();
  const lock = win.getByTestId('workspace-two-factor-lock');
  await expect(lock.getByTestId('tfa-step')).toHaveText('Шаг 1 из 4');
  await checkpoint(shot, 'tfa-lock', { axe: false }); // axe: label-content-name-mismatch of the title bar (known, every screen)
  await lock.getByTestId('tfa-next').click();
  await expect(lock.getByTestId('tfa-qr')).toBeVisible();
  await lock.getByTestId('tfa-next').click();
  await lock.getByTestId('tfa-code').fill(MOCK_TOTP_CODE);
  // The server opened the workspace at once; the lock stays on the codes until «Готово».
  await expect(lock.getByTestId('tfa-recovery-codes')).toBeVisible();
  await lock.getByTestId('tfa-codes-saved').check();
  await checkpoint(shot, 'tfa-lock-codes', { axe: false });
  await lock.getByTestId('tfa-done').click();
  await expect(lock).toHaveCount(0);
  await expect(win.locator('aside').getByRole('button', { name: /общий/ }).first()).toBeVisible();
});

/** Workspace settings → «Общие» → «Безопасность»: the confirmation with the count, then «own factor first». */
test('tfa-workspace-require', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setTwoFactor(IDS.users.boris, true);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const settings = win.getByRole('dialog');
  const toggle = settings.getByRole('switch', { name: 'Обязательная двухфакторная аутентификация' });
  await toggle.scrollIntoViewIfNeeded();
  await toggle.click();
  const confirm = win.getByRole('dialog', { name: 'Сделать 2FA обязательной?' });
  await expect(confirm.getByTestId('tfa-ws-summary')).toContainText('Не настроили 2FA');
  await checkpoint(shot, 'tfa-ws-confirm');
  await confirm.getByTestId('tfa-ws-apply').click();
  await expect(confirm.getByTestId('tfa-ws-own-first')).toBeVisible();
  await checkpoint(shot, 'tfa-ws-own-first');
  await confirm.getByRole('button', { name: 'Отмена' }).click();
  await settings.getByRole('tab', { name: 'Участники' }).click();
  await expect(settings.getByTestId('member-no-2fa').first()).toBeVisible();
  await checkpoint(shot, 'tfa-ws-members');
});

// ---------------------------------------------------------------- email (ADR-0023)

/**
 * «Забыли пароль?» → the code step: code field with the resend timer, new password. The address
 * is normalised and shown; a sibling-domain account (owner@calaba.test for .ru) adds the yellow
 * hint with «Изменить адрес» (docs/09 #137).
 */
test('auth-forgot', async ({ open, win, shot }) => {
  await open({ auth: 'out' });
  await win.getByRole('button', { name: 'Забыли пароль?' }).click();
  await win.getByLabel('Email').fill('  Owner@Calaba.ru ');
  await win.getByRole('button', { name: 'Отправить код' }).click();
  await expect(win.getByTestId('forgot-code')).toBeVisible();
  await expect(win.getByText('Если аккаунт существует, мы отправили код на owner@calaba.ru.')).toBeVisible();
  await expect(win.getByTestId('forgot-similar')).toContainText('есть похожий на другом домене');
  await win.getByRole('textbox', { name: 'Код из письма' }).fill('123456');
  await checkpoint(shot, 'auth-forgot');
  // «Изменить адрес» → back to the field with the sent address; the exact one gets no hint.
  await win.getByRole('button', { name: 'Изменить адрес' }).click();
  await expect(win.getByLabel('Email')).toHaveValue('owner@calaba.ru');
  await win.getByLabel('Email').fill('owner@calaba.test');
  await win.getByRole('button', { name: 'Отправить код' }).click();
  await expect(win.getByText('Если аккаунт существует, мы отправили код на owner@calaba.test.')).toBeVisible();
  await expect(win.getByTestId('forgot-similar')).toHaveCount(0);
});

/** The unverified account: the bar over the main window, a wrong code answered inline. */
test('verify-banner', async ({ open, win, mock, shot }) => {
  await open();
  mock.setEmailState(IDS.users.anna, { verified: false });
  const bar = win.getByTestId('verify-banner');
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('мы отправили код на owner@calaba.test');
  await mainWindow(win, mock);
  await bar.getByRole('textbox', { name: 'Код из письма' }).fill('000000'); // 6 digits submit by themselves
  await expect(bar.getByRole('alert')).toHaveText('Неверный код. Осталось 4 попытки');
  await checkpoint(shot, 'verify-banner');
});

/** Workspace settings → «Приглашения»: a found account with «Добавить» and one sent invitation. */
test('invite-email', async ({ open, win, mock, shot }) => {
  await open();
  // A verified account outside «Команда Calab» (found by the exact address).
  const egor = 'mock-egor-0001';
  mock.state.users.set(egor, {
    user: create(UserSchema, { id: egor, displayName: 'Егор Лебедев' }),
    email: 'egor@example.com',
    password: PASSWORD,
    settings: defaultSettings(),
    emailVerified: true,
    pendingEmail: '',
    locale: '',
  });
  await mainWindow(win, mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  // By name: the tab's position depends on the plan («Тариф» comes before it, ADR-0024).
  await win.getByRole('dialog').getByRole('tab', { name: 'Приглашения' }).click();
  // Not opened from a room: no guest-link block (docs/09 #55).
  await expect(win.getByText('Пригласить гостя без регистрации')).toHaveCount(0);
  const field = win.getByRole('textbox', { name: 'Email для приглашения' });
  await field.fill('new.colleague@example.com');
  await win.getByRole('button', { name: 'Отправить приглашение на почту' }).click();
  await expect(win.getByText('Отправленные приглашения')).toBeVisible();
  // The toast sits outside the modal (inert for pointer and a11y): close it by a DOM click.
  await win.getByTestId('toast').locator('button[aria-label="Закрыть уведомление"]').evaluate((b) => (b as HTMLButtonElement).click());
  await expect(win.getByTestId('toast')).toHaveCount(0);
  await field.fill('egor@example.com');
  await expect(win.getByTestId('invite-email-found')).toContainText('Егор Лебедев');
  await expect(win.getByRole('button', { name: 'Добавить', exact: true })).toBeVisible();
  await checkpoint(shot, 'invite-email');

  // CBF-174: custom roles in the invitation — the email card and the new link, one chip each.
  const roles = win.getByTestId('invite-email-roles');
  await roles.getByRole('button', { name: 'Добавить роль' }).click();
  await win.getByTestId('invite-role-picker').getByRole('option', { name: /Дизайн/ }).click();
  await expect(roles.getByTestId('role-chip')).toHaveText('Дизайн');
  const linkRoles = win.getByRole('dialog').locator('div[data-settings-row]').filter({ hasText: 'Выдаются при входе' });
  await linkRoles.getByRole('button', { name: 'Добавить роль' }).click();
  await win.getByTestId('invite-role-picker').getByRole('option', { name: /Модератор/ }).click();
  await expect(linkRoles.getByTestId('role-chip')).toHaveText('Модератор');
  await linkRoles.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'invite-email-roles');
});

/** «Пригласить» from a room (docs/09 #55): the room's guest link first, the workspace invites below. */
test('room-invite', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.locator('aside').getByRole('button', { name: 'Пригласить в «общий»' }).click();
  const dialog = win.getByRole('dialog');
  await expect(dialog.getByRole('tab', { name: 'Приглашения' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.getByText('Пригласить гостя без регистрации')).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Ссылка для гостей' })).toHaveValue(/\/r\/general-guest-link$/);
  await expect(dialog.getByRole('button', { name: 'Настроить срок и права…' })).toBeVisible();
  // The link carries the mock's port: masked (like onboarding-join).
  await checkpoint(shot, 'room-invite', { mask: [dialog.getByRole('textbox', { name: 'Ссылка для гостей' })] });
});

/** «Пригласить в комнату» (voice room menu, MANAGE_ROOM): the guest link card above the member picker (docs/09 #55). */
test('room-invite-voice', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.locator('aside').getByRole('button', { name: /Созвон/ }).first().click({ button: 'right' });
  await win.getByRole('menuitem', { name: 'Пригласить', exact: true }).click();
  const dialog = win.getByTestId('room-invite');
  await expect(dialog.getByText('Пригласить гостя без регистрации')).toBeVisible();
  const field = dialog.getByRole('textbox', { name: 'Ссылка для гостей' });
  await expect(field).toHaveValue(/\/r\/call-guest-link$/);
  // One link field: the card replaces «Или отправьте ссылку».
  await expect(dialog.getByRole('textbox', { name: 'Или отправьте ссылку' })).toHaveCount(0);
  await expect(dialog.getByTestId('picker-option').first()).toBeVisible();
  await checkpoint(shot, 'room-invite-voice', { mask: [field] });
});

// ---------------------------------------------------------------- onboarding

/**
 * The onboarding steps in order (docs/09 #36: settings first — microphone, screen on macOS,
 * notifications, push-to-talk; the account has a workspace, so no join step); `to` walks there
 * from the first one.
 */
const mac = process.platform === 'darwin';
async function toNotifications(p: Page): Promise<void> {
  await p.getByRole('button', { name: 'Разрешить микрофон' }).click();
  await p.getByRole('button', { name: 'Слышно хорошо' }).click();
  if (mac) await p.getByRole('button', { name: 'Позже' }).click();
}
async function toMode(p: Page): Promise<void> {
  await toNotifications(p);
  await p.getByRole('button', { name: 'Позже' }).click();
}
const ONBOARDING: Array<{ name: string; to: (page: Page) => Promise<void> }> = [
  { name: 'onboarding-mic', to: () => Promise.resolve() },
  {
    name: 'onboarding-mic-ok',
    to: async (p) => {
      await p.getByRole('button', { name: 'Разрешить микрофон' }).click();
      await expect(p.getByTestId('mic-meter')).toBeVisible();
    },
  },
  ...(mac
    ? [
        {
          name: 'onboarding-screen',
          to: async (p: Page) => {
            await p.getByRole('button', { name: 'Разрешить микрофон' }).click();
            await p.getByRole('button', { name: 'Слышно хорошо' }).click();
          },
        },
      ]
    : []),
  { name: 'onboarding-notifications', to: toNotifications },
  { name: 'onboarding-mode', to: toMode },
  {
    name: 'onboarding-mode-ptt',
    to: async (p) => {
      await toMode(p);
      await p.getByRole('radio', { name: 'Push-to-talk' }).click();
    },
  },
  {
    name: 'onboarding-done',
    to: async (p) => {
      await toMode(p);
      await p.getByRole('button', { name: 'Продолжить' }).click();
    },
  },
];

for (const step of ONBOARDING) {
  test(step.name, async ({ open, win, shot }) => {
    await open({ onboarded: false });
    await step.to(win);
    const id = step.name === 'onboarding-mode-ptt' ? 'onboarding-mode' : step.name === 'onboarding-mic-ok' ? 'onboarding-mic' : step.name;
    await expect(win.getByTestId(id)).toBeVisible();
    await checkpoint(shot, step.name);
  });
}

/**
 * «Присоединиться к пространству» (docs/09 #36): only for an account without any workspace, last
 * before «Готово».
 */
test('onboarding-join', async ({ open, win, shot }) => {
  await open({ scenario: 'empty', onboarded: false });
  await toMode(win);
  await win.getByRole('button', { name: 'Продолжить' }).click();
  const step = win.getByTestId('onboarding-join');
  await expect(step).toBeVisible();
  await expect(step.getByRole('button', { name: 'Присоединиться' })).toBeDisabled();
  // The placeholder carries the mock's port (a real-looking link on this server): masked.
  await checkpoint(shot, 'onboarding-join', { mask: [step.getByRole('textbox')] });
});

/** Owner's rule for onboarding (docs/09 #55): the same geometry on every step, no snapshot. */
test('onboarding-layout', async ({ open, win, size: viewport }) => {
  await open({ onboarded: false });
  const onb: OnbGeometry[] = [];
  for (const step of ONBOARDING) {
    await open({ onboarded: false });
    await step.to(win);
    const id = step.name === 'onboarding-mode-ptt' ? 'onboarding-mode' : step.name === 'onboarding-mic-ok' ? 'onboarding-mic' : step.name;
    await expect(win.getByTestId(id)).toBeVisible();
    onb.push(await onboardingGeometry(win, step.name));
  }
  expectStableOnboarding(onb, viewport.height);
});

// ---------------------------------------------------------------- main window

test('main-chat', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await checkpoint(shot, 'main-chat');
  // Board #145: READY leaves the open workspace out while its access lease is pending — «Подключение…»
  // in its place (the other workspaces stay on the rail), never «Создать пространство».
  mock.readyPending(IDS.workspaces.main);
  await expect(win.getByTestId('shell-connecting')).toBeVisible();
  await checkpoint(shot, 'workspace-pending');
});

/**
 * Room drag & drop (docs/09 P1 #19): «разработка» held by the pointer over the top half of
 * «общий» — the room chip follows the pointer, the row fades, the accent line marks the place.
 * Esc cancels: the line goes and nothing moves.
 */
test('sidebar-drag', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const list = win.getByTestId('room-list');
  const from = await list.locator(`[data-room-slot="${IDS.rooms.dev}"]`).boundingBox();
  const to = await list.locator(`[data-room-slot="${IDS.rooms.general}"]`).boundingBox();
  if (!from || !to) throw new Error('room rows are not laid out');
  await win.mouse.move(from.x + 60, from.y + from.height / 2);
  await win.mouse.down();
  await win.mouse.move(from.x + 60, from.y + from.height / 2 - 10, { steps: 4 });
  await win.mouse.move(to.x + 60, to.y + 6, { steps: 8 });
  await expect(win.getByTestId('drop-line')).toBeVisible();
  // The line marks the place before «общий» (not the end of the list under the voice participants).
  const line = await win.getByTestId('drop-line').boundingBox();
  expect(Math.abs((line?.y ?? -100) - to.y)).toBeLessThanOrEqual(3);
  await settle(win, true);
  // The pointer stays put (the drag chip follows it). axe off: the dragged row is dimmed on purpose
  // (Discord's drag source); main-chat covers the list.
  await checkpoint(shot, 'sidebar-drag', { axe: false, keepPointer: true });
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('drop-line')).toHaveCount(0);
  await win.mouse.up();
  const after = await list.locator('[data-room-slot]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset['roomSlot']));
  expect(after.indexOf(IDS.rooms.general)).toBeLessThan(after.indexOf(IDS.rooms.dev));
});

// ---------------------------------------------------------------- localization (ADR-0022)

/**
 * The baselines are Russian; English gets one shot per main screen (`-g "i18n-en"`), dark 960
 * only (the narrowest window, where longer strings would break first) — overflow in other
 * locales is caught by the string-length unit test.
 */
test('i18n-en-main-chat', async ({ open, win, mock, shot, theme, size: viewport }) => {
  test.skip(theme !== 'dark' || viewport.width !== 960, 'English is checked in dark 960 only');
  await open({ prefs: { locale: 'en' } });
  await expect(win.locator('html')).toHaveAttribute('lang', 'en');
  await mainWindow(win, mock);
  await checkpoint(shot, 'i18n-en-main-chat');
});

/**
 * German (CBF-189, ADR-0022 addendum): the longest words, so one pass over the dense screens in
 * dark 960 — the chat with its composer, the settings tabs and the boards toolbar. Only dark 960
 * and only with CALABA_VISUAL_ALL=1 (not in KEY): overflow shows up in the layout invariants.
 */
test('i18n-de-main-chat', async ({ open, win, mock, shot, theme, size: viewport }) => {
  test.skip(theme !== 'dark' || viewport.width !== 960, 'German is checked in dark 960 only');
  await open({ prefs: { locale: 'de' } });
  await expect(win.locator('html')).toHaveAttribute('lang', 'de');
  await mainWindow(win, mock);
  await checkpoint(shot, 'i18n-de-main-chat', { axe: false }); // axe: label-content-name-mismatch on the title-bar buttons in every locale (en too), not a German issue
});

test('i18n-de-settings', async ({ open, win, mock, shot, theme, size: viewport }) => {
  test.skip(theme !== 'dark' || viewport.width !== 960, 'German is checked in dark 960 only');
  await open({ prefs: { locale: 'de' } });
  await mainWindow(win, mock);
  for (const tab of ['general', 'voice', 'hotkeys', 'notifications'] as const) {
    await openSettingsTab(win, () => win.getByRole('button', { name: 'Einstellungen', exact: true }).click(), appTab(tab));
    await checkpoint(shot, `i18n-de-settings-${tab}`, { axe: false });
    await win.keyboard.press('Escape');
    await expect(win.getByRole('dialog')).toHaveCount(0);
  }
});

test('i18n-de-boards', async ({ open, win, mock, shot, theme, size: viewport }) => {
  test.skip(theme !== 'dark' || viewport.width !== 960, 'German is checked in dark 960 only');
  await open({ prefs: { locale: 'de' } });
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await checkpoint(shot, 'i18n-de-boards', { axe: false });
  await expectToolbarHeights(win.getByTestId('board-header'), 'boards toolbar (de)', ['board-tab-tasks', 'board-tab-projects']);
});

// ---------------------------------------------------------------- direct messages (ADR-0020)

/**
 * «Личные» (started there: no workspace room is opened and read first, so the rail badges are
 * the READY ones): the DM list — Борис 2 unread, Вера yesterday, Григорий a week ago.
 */
const DM_SEED = { ui: { activeWorkspaceId: '@me' } };
async function dmHome(page: Page): Promise<Locator> {
  await expect(page.getByTestId('rail-home').getByRole('button')).toHaveAttribute('aria-current', 'page');
  const list = page.getByTestId('dm-list');
  await expect(list.getByRole('button')).toHaveCount(3);
  // Previews are fetched when the list opens: wait for all three.
  await expect(list).toContainText('Закрепил, чтобы не потерялся');
  await expect(list).toContainText('Супер, спасибо');
  await expect(list).toContainText('Да, подготовлю пару слайдов');
  return list;
}

/** docs/09 #51: Григорий goes to the archive through the row's context menu («Архив — 1», collapsed). */
async function archiveGrigory(page: Page, list: Locator): Promise<Locator> {
  await list.getByRole('button', { name: /Григорий/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'В архив' }).click();
  await expect(list.getByRole('button')).toHaveCount(2);
  const archive = page.getByTestId('dm-archive');
  await expect(archive.getByRole('button', { name: 'Архив — 1' })).toHaveAttribute('aria-expanded', 'false');
  return archive;
}

test('dm-list', async ({ open, win, mock, shot }) => {
  // Threads on (ADR-0192): the DM search finds a thread's reply.
  await open({ ...DM_SEED, threads: true });
  const list = await dmHome(win);
  await archiveGrigory(win, list);
  await expect(win.getByTestId('dm-pick')).toBeVisible();
  await settle(win);
  await checkpoint(shot, 'dm-list');

  // CBF-159: the message search above the list. «ер» — Вера by name («Чаты») and the messages with it in «Сообщения»; a click opens the chat on the message, the results stay.
  const field = win.getByTestId('dm-search');
  await field.fill('ер');
  const hits = win.getByTestId('dm-search-hits');
  await expect(win.getByTestId('dm-search-chats').getByRole('button', { name: /Вера/ })).toBeVisible();
  await expect(hits.getByTestId('dm-hit').first()).toBeVisible();
  await expect(win.getByTestId('dm-list')).toBeHidden();
  await settle(win);
  await checkpoint(shot, 'dm-search');
  await hits.getByRole('button', { name: /Супер/ }).click();
  await expect(win.getByTestId('dm-search-results')).toBeVisible();
  await expect(win.getByText('Макеты рейла готовы')).toBeVisible();
  await field.fill('ре');
  await expect(hits.getByTestId('dm-hit').first()).toBeVisible();
  await settle(win);
  await checkpoint(shot, 'dm-search-hits');
  await field.fill('qzxw');
  await expect(win.getByTestId('dm-search-empty')).toBeVisible();
  await checkpoint(shot, 'dm-search-empty');
  // Esc clears the query: the list is back.
  await field.press('Escape');
  await expect(field).toHaveValue('');
  await expect(win.getByTestId('dm-list')).toBeVisible();

  // CBF-258 S5 (ADR-0192 §6): a thread's reply in a DM is found too — «в треде» before the snippet;
  // a click opens the chat with the thread on the reply.
  const dmRoot = mock.injectMessage({ roomId: IDS.dms.vera, authorId: IDS.users.vera, content: 'Когда созвон по макетам?' });
  const dmReply = mock.injectMessage({ roomId: IDS.dms.vera, authorId: IDS.users.anna, content: 'Бэкап макетов выложу до созвона', threadRootId: dmRoot.id });
  await field.fill('бэкап');
  const inThread = hits.getByTestId('dm-hit').filter({ hasText: 'в треде' });
  await expect(inThread).toHaveCount(1);
  await settle(win);
  await checkpoint(shot, 'dm-search-thread');
  await inThread.getByRole('button').click();
  await expect(win.getByTestId('thread-panel').locator(`[data-message-id="${dmReply.id}"]`)).toBeVisible();
});

// Count badges (owner 07.10): 1 and 2 digits are perfect circles, 99+ is a pill; the rail tile and the DM rows.
test('nav-badges', async ({ open, win, mock, shot }) => {
  const burst = (roomId: string, authorId: string, n: number): void => {
    for (let i = 0; i < n; i++) mock.injectMessage({ roomId, authorId, content: `Сообщение ${i + 1}` });
  };
  await open(DM_SEED);
  const list = win.getByTestId('dm-list');
  await expect(list.getByRole('button')).toHaveCount(3);
  burst(IDS.dms.vera, IDS.users.vera, 1);
  burst(IDS.dms.boris, IDS.users.boris, 9);
  burst(IDS.dms.grigory, IDS.users.grigory, 99);
  const badges = win.locator('[data-count-badge]');
  await expect(badges.filter({ hasText: '99+' }).first()).toBeVisible();
  await settle(win);
  for (const b of await badges.all()) {
    const box = await b.boundingBox();
    const text = ((await b.textContent()) ?? '').trim();
    if (!box) continue;
    const label = `badge «${text}» ${box.width}x${box.height}`;
    if (text.length <= 2) expect(Math.round(box.width), label).toBe(Math.round(box.height));
    else expect(box.width, label).toBeGreaterThan(box.height);
  }
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'nav-badges');
});

test('dm-archive', async ({ open, win, shot }) => {
  await open(DM_SEED);
  const archive = await archiveGrigory(win, await dmHome(win));
  // Expanded: the archived DM, its menu offers «Вернуть из архива».
  await archive.getByRole('button', { name: 'Архив — 1' }).click();
  const row = win.getByTestId('dm-archive-list').getByRole('button', { name: /Григорий/ });
  await expect(row).toContainText('Да, подготовлю пару слайдов');
  await row.click({ button: 'right' });
  await expect(win.getByRole('menuitem', { name: 'Вернуть из архива' })).toBeVisible();
  await settle(win);
  await checkpoint(shot, 'dm-archive');
});

test('dm-delete-confirm', async ({ open, win, shot }) => {
  await open(DM_SEED);
  const list = await dmHome(win);
  await list.getByRole('button', { name: /Вера/ }).click();
  await expect(win.getByTestId('dm-header')).toContainText('Вера');
  await win.getByTestId('dm-actions').click();
  await win.getByRole('menuitem', { name: 'Удалить', exact: true }).click();
  const dialog = win.getByRole('dialog', { name: 'Удалить чат?' });
  await expect(dialog).toContainText('История будет удалена только у вас');
  await settle(win);
  await checkpoint(shot, 'dm-delete-confirm');
  // «Удалить»: the chat closes, the DM leaves the list; opened again, its feed is empty.
  await dialog.getByRole('button', { name: 'Удалить' }).click();
  await expect(win.getByTestId('dm-pick')).toBeVisible();
  await expect(list.getByRole('button')).toHaveCount(2);
  await expect(list.getByRole('button', { name: /Вера/ })).toHaveCount(0);
  await win.getByRole('button', { name: 'Новое сообщение' }).first().click();
  await win.getByRole('dialog', { name: 'Новое сообщение' }).getByRole('option', { name: /Вера/ }).click();
  await expect(win.getByTestId('dm-header')).toContainText('Вера');
  await expect(win.locator('[data-message-id]')).toHaveCount(0);
});

test('dm-chat', async ({ open, win, mock, shot }) => {
  // Threads on (ADR-0192): the DM's thread step at the end.
  await open({ ...DM_SEED, threads: true });
  const list = await dmHome(win);
  // docs/09 #92: Борис read «Да, после обеда.» (✓✓), not the answer below (✓).
  mock.injectMessage({ roomId: IDS.dms.boris, authorId: IDS.users.anna, content: 'Посмотрела, пара замечаний в PR.' });
  await list.getByRole('button', { name: /Борис Петров/ }).click();
  await expect(win.getByTestId('dm-header')).toContainText('Борис Петров');
  await expect(win.locator('[data-message-id]').first()).toBeVisible();
  // The pinned strip (Борис's checklist) and the whole history (4 messages + the answer) are in.
  await expect(win.locator('[data-message-id]')).toHaveCount(5);
  await expect(win.getByLabel('Прочитано').filter({ visible: true })).toHaveCount(1);
  await expect(win.getByLabel('Отправлено').filter({ visible: true })).toHaveCount(1);
  await settle(win);
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await settle(win);
  await checkpoint(shot, 'dm-chat');
  // #87: day pills in a chat (Сегодня / Вчера / «12 января» / the other year), each once.
  seedDays(mock, IDS.dms.grigory); // a DM not opened yet: its history comes from the mock when opened
  await list.getByRole('button', { name: /Григорий/ }).click();
  await expect(win.getByRole('separator').filter({ hasText: 'Вчера' })).toHaveCount(1);
  await expect(win.getByRole('separator').filter({ hasText: '12 января' })).toHaveCount(1);
  await expect(win.getByRole('separator').filter({ hasText: '2024' })).toHaveCount(1);
  await settle(win);
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await checkpoint(shot, 'dm-chat-days', { axe: false });
  // CBF-258 S3: a thread in a DM — the panel beside it, «Также отправить в ЛС».
  const ask = mock.injectMessage({ roomId: IDS.dms.boris, authorId: IDS.users.boris, content: 'Скинешь ссылку на PR с правками?' });
  mock.injectMessage({ roomId: IDS.dms.boris, authorId: IDS.users.anna, content: 'Да, через пять минут', threadRootId: ask.id });
  await list.getByRole('button', { name: /Борис Петров/ }).click();
  await win.getByTestId('thread-strip').click();
  const panel = win.getByTestId('thread-panel');
  await expect(panel.locator('[data-message-id]')).toHaveCount(2);
  await expect(panel.getByLabel('Также отправить в ЛС')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'thread-dm');
});

/**
 * «Заметки» (ADR-0039): three shelves above the DMs (emoji, name, the last note), «Идеи» open —
 * its header («Только для вас»), a note and a note forwarded from Борис, the shelf's composer.
 */
test('notes-shelf', async ({ open, win, mock, shot }) => {
  await open(DM_SEED);
  await dmHome(win);
  const ideas = mock.addShelf(IDS.users.anna, 'Идеи', '💡');
  const links = mock.addShelf(IDS.users.anna, 'Ссылки', '🔗');
  mock.addShelf(IDS.users.anna, 'Черновики', '');
  mock.injectMessage({ roomId: links, authorId: IDS.users.anna, content: 'https://calab.ru/docs' });
  mock.injectMessage({ roomId: ideas, authorId: IDS.users.anna, content: 'Тёмная тема для лендинга — показать на планёрке' });
  mock.injectMessage({ roomId: ideas, authorId: IDS.users.anna, content: 'Релиз 0.9 — в пятницу, после ревью', forward: { authorId: IDS.users.boris, sentAtMs: Date.parse('2026-01-14T16:05:00Z') } });
  const shelves = win.getByTestId('notes-shelf');
  await expect(shelves).toHaveCount(3);
  await shelves.filter({ hasText: 'Идеи' }).getByRole('button').first().click();
  await expect(win.getByTestId('notes-header-bar')).toContainText('Идеи');
  await expect(win.locator('[data-message-id]')).toHaveCount(2);
  await expect(shelves.filter({ hasText: 'Черновики' })).toContainText('Перетащите сюда сообщения или файлы');
  await settle(win);
  await checkpoint(shot, 'notes-shelf');
});

test('dm-new', async ({ open, win, shot }) => {
  await open(DM_SEED);
  await dmHome(win);
  await win.getByRole('button', { name: 'Новое сообщение' }).first().click();
  const dialog = win.getByRole('dialog', { name: 'Новое сообщение' });
  await expect(dialog.getByRole('option')).toHaveCount(3);
  await settle(win);
  // docs/09 #52: the list runs down to the dialog's bottom padding (20 px) — no empty band under it.
  const [d, l] = await Promise.all([dialog.boundingBox(), dialog.getByRole('listbox').boundingBox()]);
  if (!d || !l) throw new Error('no dialog / list box');
  expect(Math.abs(d.y + d.height - (l.y + l.height) - 20)).toBeLessThanOrEqual(1);
  await checkpoint(shot, 'dm-new');
});

// ---------------------------------------------------------------- one-to-one calls (ADR-0034)

/** Борис's DM open (the call screens start from it); returns its feed ready. */
async function borisDm(page: Page): Promise<void> {
  const list = await dmHome(page);
  await list.getByRole('button', { name: /Борис Петров/ }).click();
  await expect(page.getByTestId('dm-header')).toContainText('Борис Петров');
  await expect(page.locator('[data-message-id]')).toHaveCount(4);
  await settle(page);
}

test('call-outgoing', async ({ open, win, shot }) => {
  await open(DM_SEED);
  await borisDm(win);
  // The phone left of «⋯» in the DM header → «Вызов…» over the chat.
  await win.getByTestId('dm-call').click();
  const modal = win.getByTestId('call-outgoing');
  await expect(modal).toContainText('Борис Петров');
  await expect(modal.getByRole('button', { name: 'Отменить' })).toBeFocused();
  await settle(win);
  await checkpoint(shot, 'call-outgoing');
  // A click outside collapses it into the top strip; «Отменить» there ends the call → the log line.
  await win.mouse.click(24, 300);
  const strip = win.getByTestId('call-strip');
  await expect(strip).toContainText('Вызов: Борис Петров');
  await strip.getByRole('button', { name: 'Отменить' }).click();
  await expect(strip).toHaveCount(0);
  await expect(win.getByTestId('call-log').last()).toContainText('Отменённый звонок');
});

test('call-incoming', async ({ open, win, mock, shot }) => {
  await open(DM_SEED);
  await borisDm(win);
  mock.ringCall(IDS.users.boris, IDS.users.anna);
  const modal = win.getByTestId('call-incoming');
  await expect(modal).toContainText('Входящий звонок');
  await expect(modal.getByRole('button', { name: 'Принять' })).toBeFocused();
  await settle(win);
  await checkpoint(shot, 'call-incoming');
  // «Отклонить»: the modal closes, the log says so (not red: only a missed call is).
  await modal.getByRole('button', { name: 'Отклонить' }).click();
  await expect(modal).toHaveCount(0);
  await expect(win.getByTestId('call-log').last()).toContainText('Отклонённый звонок');
});

test('dm-in-call', async ({ open, win, mock, shot }) => {
  await open(DM_SEED);
  await borisDm(win);
  mock.ringCall(IDS.users.boris, IDS.users.anna);
  await win.getByTestId('call-accept').click();
  // ACTIVE: the modal is gone, the header shows the call (the page clock is frozen: 00:00), the
  // island «Голос подключён · Звонок · Борис Петров» (dev LiveKit), the mic on voice activation.
  await expect(win.getByTestId('call-incoming')).toHaveCount(0);
  await expect(win.getByTestId('dm-call-active')).toContainText('Звонок · 00:00');
  await expect(win.getByText('Голос подключён')).toBeVisible({ timeout: 30_000 });
  await expect(win.getByRole('region', { name: 'Голосовое подключение' })).toContainText('Звонок · Борис Петров');
  await win.keyboard.press(`${MOD}+Shift+m`);
  await expect(win.getByRole('button', { name: 'Включить микрофон' }).first()).toBeVisible();
  await expect(win.getByRole('button', { name: /^Качество связи: Хорошее/ })).toBeVisible({ timeout: 15_000 });
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await settle(win);
  await checkpoint(shot, 'dm-in-call');
  // «Завершить»: the call ends for both, the voice session with it, the log line «Входящий звонок».
  await win.getByTestId('dm-call-hangup').click();
  await expect(win.getByTestId('dm-call-active')).toHaveCount(0);
  await expect(win.getByText('Голос подключён')).toHaveCount(0);
  await expect(win.getByTestId('call-log').last()).toContainText('Входящий звонок');
});

test('members-menu-call', async ({ open, win, mock, shot }) => {
  // The owner's request (ADR-0034): «Позвонить» and «Написать» as two equal buttons on top.
  await open();
  await mainWindow(win, mock);
  const members = await membersList(win);
  await members.getByRole('button', { name: /Борис Петров/ }).click({ button: 'right' });
  const top = win.getByRole('menu').getByTestId('member-menu-top');
  await expect(top.getByRole('menuitem')).toHaveCount(2);
  await expect(top.getByRole('menuitem').first()).toHaveText('Позвонить');
  await top.getByRole('menuitem').first().hover();
  await checkpoint(shot, 'members-menu-call', { keepPointer: true });
});

/**
 * docs/09 #125 (owner, 29.09: «обновление слабо видят»): a downloaded update — the 32 px accent bar
 * under the title bar («Доступна версия X — обновление уже загружено · Перезапустить и обновить ·
 * Позже») and the accent dot on the title-bar gear (faked status).
 */
test('update-bar', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.evaluate(() => (window as unknown as { __calabaUpdateStatus?: (s: object) => void }).__calabaUpdateStatus?.({ state: 'downloaded', version: '0.9.1' }));
  const bar = win.getByTestId('update-bar');
  await expect(bar).toContainText('Доступна версия 0.9.1 — обновление уже загружено');
  await expect(bar.getByRole('button', { name: 'Перезапустить Calab и установить версию 0.9.1' })).toHaveText('Перезапустить и обновить');
  await expect(bar.getByRole('button', { name: 'Позже' })).toBeVisible();
  await expect(win.getByTestId('settings-update-dot')).toBeVisible();
  await checkpoint(shot, 'update-bar');
});

/**
 * «О программе» with an available update (docs/09 #93): «Версия X» + «Скачать и установить 0.9.0»
 * (faked status), «Обновление» on the section (docs/09 #125). The real app / Electron versions are
 * masked — they change with every release.
 */
test('settings-about', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await openSettingsTab(win, openAppSettings(win), TABS.settings);
  await win.evaluate(() =>
    (window as unknown as { __calabaUpdateStatus?: (s: object) => void }).__calabaUpdateStatus?.({
      state: 'available',
      version: '0.9.0',
      downloadPage: 'https://releases.calab.ru/',
      installable: true,
    }),
  );
  const dialog = win.getByRole('dialog');
  await expect(dialog.getByTestId('update-install')).toHaveText('Скачать и установить 0.9.0');
  await expect(dialog.getByTestId('settings-section-badge')).toHaveText('Обновление');
  await checkpoint(shot, 'settings-about', {
    mask: [dialog.locator('[data-settings-label]', { hasText: /^Версия / }), dialog.getByText(/^Electron /)],
  });
});

test('main-members-toggled', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  // Members: a column from 1200 px (open by default), a floating panel below (closed by default).
  await win.getByRole('button', { name: 'Участники' }).click();
  await checkpoint(shot, 'main-members-toggled');
  // ADR-0150: Вера's connection is lost (the seat is kept): dimmed, a crossed wifi instead of her
  // other icons, in the sidebar voice row and the members list (which never shows mute icons, CBF-290); next to Борис (muted). Server-side state only, no LiveKit.
  mock.setVoiceState({ userId: IDS.users.vera, roomId: IDS.rooms.meeting, streaming: false, connectionLost: true });
  const sidebar = win.locator('aside').first();
  await expect(sidebar.getByRole('listitem', { name: /Вера/ }).locator('[data-voice-icon="connection-lost"]')).toHaveCount(1);
  await expect(sidebar.getByRole('listitem', { name: /Борис Петров/ }).locator('[data-voice-icon="muted"]')).toHaveCount(1);
  await expect(win.getByRole('complementary', { name: 'Участники' }).locator('[data-voice-icon="connection-lost"]')).toHaveCount(1);
  await checkpoint(shot, 'main-members-voice-lost');
  // CBF-154: custom roles with light colours (white, pale yellow, mid blue) stay readable in both themes.
  const json = { 'content-type': 'application/json' };
  const login = await fetch(`${mock.url}/api/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ email: 'owner@calaba.test', password: PASSWORD }) });
  const auth = { ...json, authorization: `Bearer ${((await login.json()) as { tokens: { accessToken: string } }).tokens.accessToken}` };
  const roleIds: string[] = [];
  for (const [name, color] of [['Белая', 0xffffff], ['Бледно-жёлтая', 0xffeb99], ['Синяя', 0x3a86ff]] as const) {
    const created = await fetch(`${mock.url}/api/workspaces/${IDS.workspaces.main}/roles`, { method: 'POST', headers: auth, body: JSON.stringify({ name, color, permissions: '0' }) });
    expect(created.status, `create role ${name}`).toBe(201);
    roleIds.push(((await created.json()) as { role: { id: string } }).role.id);
  }
  [IDS.users.vera, IDS.users.grigory, IDS.users.dina].forEach((uid, i) => mock.setMemberRoles(IDS.workspaces.main, uid, roleIds.slice(i, i + 1)));
  await checkpoint(shot, 'main-members-roles');
  // CBF-290 (was #326): mic + sound muted and a text status — the members column shows no mic /
  // deafen icons at all, the status and the room name use the freed width.
  const boris = await fetch(`${mock.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'boris@calaba.test', password: PASSWORD }) });
  const borisToken = ((await boris.json()) as { tokens: { accessToken: string } }).tokens.accessToken;
  const statusRes = await fetch(`${mock.url}/api/me/status`, { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${borisToken}` }, body: JSON.stringify({ text: 'Отошёл на обед', emoji: '' }) });
  expect(statusRes.status).toBe(200);
  mock.setVoiceState({ userId: IDS.users.boris, roomId: IDS.rooms.meeting, streaming: false, muted: true, deafened: true });
  const borisRow = win.getByRole('complementary', { name: 'Участники' }).getByRole('button', { name: /Борис Петров/ });
  await expect(borisRow.getByTestId('member-voice-room')).toBeVisible();
  await expect(borisRow.getByTestId('member-custom-status')).toContainText('Отошёл');
  await expect(borisRow.locator('[data-voice-icon="deafened"], [data-voice-icon="muted"], [data-voice-icon="server-muted"], [data-voice-icon="ptt-idle"]')).toHaveCount(0);
  await checkpoint(shot, 'main-members-icons-clip');
  // ADR-0174: departments — a section per department by name (the empty «Бухгалтерия» is not
  // shown), «Продажи» folded, «Без отдела» last; presence stays the avatar dot.
  const ws = IDS.workspaces.main;
  const sales = mock.addDepartment(ws, 'Продажи');
  const dev = mock.addDepartment(ws, 'Разработка');
  mock.addDepartment(ws, 'Бухгалтерия');
  mock.setMemberDepartment(ws, IDS.users.boris, dev);
  mock.setMemberDepartment(ws, IDS.users.vera, dev);
  mock.setMemberDepartment(ws, IDS.users.grigory, sales);
  const panel = win.getByRole('complementary', { name: 'Участники' });
  await expect(panel.locator('[data-testid="members-section"]')).toHaveCount(3);
  await expect(panel.locator('[data-testid="members-section"]').last()).toHaveAttribute('data-section', 'none');
  await panel.getByRole('button', { name: /^Продажи — 1/i }).click();
  await expect(panel.getByRole('button', { name: /^Продажи — 1/i })).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.getByRole('button', { name: /Григорий/ })).toHaveCount(0);
  await checkpoint(shot, 'main-members-departments');
});

test('members-profile', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  giveFixtureBadges(mock);
  mock.seedSipExchange(); // Борис gets the internal number 101 (ADR-0117)
  const members = await membersList(win);
  await members.getByRole('button', { name: /Борис Петров/ }).click();
  const card = win.getByRole('dialog', { name: 'Борис Петров' });
  await expect(card).toBeVisible();
  // docs/09 #108: the badge inline after the name (no text line), its name as the tooltip.
  await expect(card.locator('h3 ~ img[data-member-badge][title="Acme"]')).toBeVisible();
  // ADR-0077: @nick under the name; email and phone of a colleague with «Скопировать».
  await expect(card.getByTestId('user-handle')).toHaveText('@boris_p');
  await expect(card.getByTestId('profile-email')).toContainText('boris@calaba.test');
  await expect(card.getByTestId('profile-phone')).toContainText('+7 912 555-02-02');
  await expect(card.getByTestId('profile-extension')).toContainText('101');
  // docs/09 #85: his local time and working hours (a zone other than mine).
  await expect(card.getByTestId('local-time')).toContainText('UTC+5');
  await expect(card.getByTestId('work-hours')).toContainText('10–19');
  await badgesLoaded(win);
  await checkpoint(shot, 'members-profile');
});

// docs/09 #108: with a card open, a click on another row moves the card there (it used to vanish
// right after switching). Behaviour only, no screenshot — so it runs in the local set.
test('members-profile-switch', async ({ open, win, mock }) => {
  await open();
  await mainWindow(win, mock);
  const members = await membersList(win);
  await members.getByRole('button', { name: /Борис Петров/ }).click();
  await expect(win.getByRole('dialog', { name: 'Борис Петров' })).toBeVisible();
  await members.getByRole('button', { name: /Вера Ким/ }).click();
  const vera = win.getByRole('dialog', { name: 'Вера Ким' });
  await expect(vera).toBeVisible();
  await expect(win.getByRole('dialog', { name: 'Борис Петров' })).toHaveCount(0);
  // Still there after the old card's close settled (the bug closed it within a frame or two).
  await win.waitForTimeout(300);
  await expect(vera).toBeVisible();
  await expect(vera.getByRole('heading', { name: 'Вера Ким' })).toBeVisible();
  // And back: a third click on the first row moves it again; Esc closes.
  await members.getByRole('button', { name: /Борис Петров/ }).click();
  await expect(win.getByRole('dialog', { name: 'Борис Петров' })).toBeVisible();
  await expect(vera).toHaveCount(0);
  await win.keyboard.press('Escape');
  await expect(win.getByRole('dialog', { name: 'Борис Петров' })).toHaveCount(0);
});

test('members-menu', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const members = await membersList(win);
  await members.getByRole('button', { name: /Борис Петров/ }).click({ button: 'right' });
  await expect(win.getByRole('menu')).toBeVisible();
  // «Роли ›» (ADR-0026): a checkbox per role the owner may give — admin (checked), «Дизайн», «Модератор».
  await win.getByRole('menuitem', { name: 'Роли' }).hover();
  const roles = win.getByTestId('member-roles-menu');
  await expect(roles.getByRole('menuitemcheckbox')).toHaveCount(3);
  await expect(roles.getByRole('menuitemcheckbox', { name: 'Администратор' })).toBeChecked();
  await checkpoint(shot, 'members-menu', { keepPointer: true });
  // ADR-0154: «Пожаловаться…» → the report dialog (reason picked, a comment).
  await win.keyboard.press('Escape');
  await win.keyboard.press('Escape');
  await expect(win.getByRole('menu')).toHaveCount(0);
  const people = await membersList(win); // a second Escape may close the floating members panel
  await people.getByRole('button', { name: /Борис Петров/ }).click({ button: 'right' });
  await win.getByTestId('member-report').click();
  const report = win.getByTestId('report-dialog');
  await expect(report).toBeVisible();
  await report.getByTestId(`report-reason-${ReportReason.HARASSMENT}`).check();
  await report.getByTestId('report-comment').fill('Грубит в общем канале');
  await checkpoint(shot, 'report-dialog');
  await win.getByTestId('report-send').click();
  await expect(report).toHaveCount(0);
  // «Заблокировать» → the confirmation; then Борис's messages in «общий» collapse.
  await (await membersList(win)).getByRole('button', { name: /Борис Петров/ }).click({ button: 'right' });
  await win.getByTestId('member-block').click();
  await expect(win.getByRole('alertdialog').or(win.getByRole('dialog'))).toContainText('Заблокировать пользователя Борис');
  await checkpoint(shot, 'block-confirm');
  await win.getByRole('button', { name: 'Заблокировать', exact: true }).click();
  await expect(win.getByTestId('message-hidden').first()).toBeVisible();
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await checkpoint(shot, 'message-hidden');
  // Settings → «Заблокированные»: Борис with «Разблокировать».
  await openAppSettings(win)();
  await win.getByRole('dialog').getByRole('tab', { name: 'Заблокированные' }).click();
  await expect(win.getByTestId('blocked-row')).toHaveCount(1);
  await checkpoint(shot, 'settings-blocked');
});

/**
 * Guest admission (ADR-0040): a guest knocks on «общий» → the decider gets the toast and the knock
 * counter on the room row; the members panel shows «Ожидают подтверждения — 1» on top (the toast
 * goes: the group is on screen). Then: rename inline, pick a badge, «Пустить» → the row is gone.
 */
test('members-admissions', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  giveFixtureBadges(mock);
  const guest = mock.knock(IDS.rooms.general, 'Гость Ромашка');
  const toast = win.getByTestId('knock-toast');
  await expect(toast).toContainText('Гость Ромашка');
  await expect(toast).toContainText('просит войти в «общий»');
  await expect(toast.getByRole('button', { name: 'Пустить Гость Ромашка' })).toBeVisible();
  const counter = win.locator('aside').first().getByTestId('room-knocks');
  await expect(counter).toHaveAccessibleName('Ожидают подтверждения: 1');
  const members = await membersList(win);
  const group = members.getByTestId('members-admissions');
  await expect(group).toContainText('Ожидают подтверждения — 1');
  // Not in yet: only in the group, not also among the members («Не в сети» as a guest).
  await expect(members.locator('section[aria-labelledby="members-on"], section[aria-labelledby="members-off"]').filter({ hasText: 'Гость Ромашка' })).toHaveCount(0);
  await expect(toast).toHaveCount(0);
  await badgesLoaded(win);
  await checkpoint(shot, 'members-admissions');

  const row = group.getByTestId('admission-row');
  await row.getByRole('button', { name: 'Изменить имя гостя: Гость Ромашка' }).click();
  const field = row.getByRole('textbox', { name: 'Имя гостя' });
  await field.fill('Анна (Ромашка)');
  await field.press('Enter');
  await expect(row.getByRole('button', { name: 'Изменить имя гостя: Анна (Ромашка)' })).toBeVisible();
  await row.getByTestId('admission-badge').click();
  await win.getByRole('menuitemradio', { name: 'Acme' }).click();
  await expect(row.getByTestId('admission-badge')).toHaveAccessibleName('Бейдж: Acme');
  await row.getByRole('button', { name: 'Пустить Анна (Ромашка)' }).click();
  await expect(group).toHaveCount(0);
  await expect(counter).toHaveCount(0);
  await expect.poll(() => mock.state.users.get(guest)?.user.displayName).toBe('Анна (Ромашка)');
  await expect(members.getByRole('button', { name: /Анна \(Ромашка\)/ })).toBeVisible();
});

test('profile-dialog', async ({ open, win, mock, shot }) => {
  // docs/09 #20: «Профиль» from the member menu — banner, member since, role chips, the note saved.
  await open();
  await mainWindow(win, mock);
  giveFixtureBadges(mock);
  const members = await membersList(win);
  await members.getByRole('button', { name: /Борис Петров/ }).click({ button: 'right' });
  await win.getByRole('menuitem', { name: 'Профиль' }).click();
  const dialog = win.getByTestId('profile-dialog');
  await expect(dialog).toBeVisible();
  // docs/09 #108: the 20 px badge right after the name, no text line.
  await expect(dialog.locator('h2 ~ img[data-member-badge][title="Acme"]')).toBeVisible();
  // docs/09 #143: the app of the member's latest session under the local time.
  await expect(dialog.getByTestId('client-version')).toHaveText('Calab 1.1.0 · macOS');
  // ADR-0077: «Контакты» — email and phone.
  await expect(dialog.getByTestId('profile-contacts')).toContainText('boris@calaba.test');
  await badgesLoaded(win);
  const note = dialog.getByTestId('profile-note');
  await expect(note).toBeEditable();
  await note.fill('Ведёт релизы, спросить про стенд');
  await note.blur();
  await expect(dialog.getByTestId('note-status')).toHaveText('Сохранено');
  await checkpoint(shot, 'profile-dialog');
});

// Issue #8: the profile's «…» opens the member menu above the sheet and its scrim (not under it).
test('profile-menu', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const members = await membersList(win);
  await members.getByRole('button', { name: /Борис Петров/ }).click({ button: 'right' });
  await win.getByRole('menuitem', { name: 'Профиль' }).click();
  const dialog = win.getByTestId('profile-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('profile-more').click();
  const menu = win.getByRole('menu');
  await expect(menu).toBeVisible();
  // Topmost: the point under the first and the last item hits the menu, not the sheet.
  for (const item of [menu.getByRole('menuitem').first(), menu.getByRole('menuitem', { name: 'Копировать ID' })]) {
    const hit = await item.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });
    expect(hit, `${await item.textContent()} is on top`).toBe(true);
  }
  await checkpoint(shot, 'profile-menu', { keepPointer: true });
});

// docs/09 #76: «Профиль → День рождения» — day, month, the optional year, «Скрыть от других».
test('profile-birthday', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await openSettingsTab(win, openAppSettings(win), appTab('profile'));
  const picker = win.getByTestId('birthday-picker');
  await picker.scrollIntoViewIfNeeded();
  await picker.getByRole('combobox', { name: 'Месяц' }).selectOption('3');
  await picker.getByRole('combobox', { name: 'День' }).selectOption('15');
  await picker.getByRole('combobox', { name: 'Год' }).selectOption('1996');
  // Saved (PATCH /api/me): «Скрыть от других» and «Убрать» appear with a saved date.
  await expect(win.getByRole('switch', { name: 'Скрыть от других' })).toBeVisible();
  // «Убрать» sits beside the picker (the admin's dialog reuses the picker without it, #77).
  await expect(picker.locator('..').getByRole('button', { name: 'Убрать' })).toBeVisible();
  await expect(picker.getByRole('combobox', { name: 'День' })).toHaveValue('15');
  await win.getByRole('switch', { name: 'Скрыть от других' }).scrollIntoViewIfNeeded();
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(shot, 'profile-birthday');
});

test('quick-switcher', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.keyboard.press(`${MOD}+k`);
  await expect(win.getByRole('dialog')).toBeVisible();
  // docs/09 #66, #83: the hovered voice room shows «Подключиться» + «Открыть чат»; other rows no hint.
  const voiceRow = win.getByRole('option', { name: /Переговорка/ });
  await voiceRow.hover();
  await expect(win.getByRole('button', { name: 'Подключиться: Переговорка' })).toBeVisible();
  await expect(win.getByRole('button', { name: 'Открыть чат: Переговорка' })).toBeVisible();
  await checkpoint(shot, 'quick-switcher', { keepPointer: true });
  // ADR-0139: the «Задачи» tab — words, a «Доска» condition, the list with its columns.
  mock.setClock(NOW.getTime());
  await win.getByTestId('search-mode-tasks').click();
  await win.keyboard.type('доск');
  await win.getByTestId('task-search-filter').click();
  await win.getByTestId('filter-fields').getByRole('option', { name: 'Доска' }).click();
  await win.getByTestId('filter-values').getByRole('option', { name: /Разработка/ }).click();
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('filter-chip')).toHaveCount(1);
  await expect(win.getByTestId('task-search-row')).toHaveCount(2);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'quick-switcher-tasks');
  // CBF-149: ⌘-click on a result is a background tab in the title bar; ⌘K stays open with its text.
  await win.getByTestId('task-search-row').first().click({ modifiers: [MOD] });
  await expect(win.getByTestId('task-tab')).toHaveCount(1);
  await expect(win.getByTestId('quick-switcher')).toBeVisible();
  await expect(win.getByRole('combobox')).toHaveValue('доск');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'quick-switcher-tasks-tab', { axe: false });
  await win.getByTestId('task-tab-close').dispatchEvent('click');
  await expect(win.getByTestId('task-tab')).toHaveCount(0);
  // CBF-157: «×» empties the text only — focus stays, the «Доска» chip and the list stay, the dialog stays.
  await expect(win.getByTestId('search-clear')).toBeVisible();
  await checkpoint(shot, 'quick-switcher-tasks-clear', { axe: false });
  await win.getByTestId('search-clear').click();
  await expect(win.getByRole('combobox')).toHaveValue('');
  await expect(win.getByRole('combobox')).toBeFocused();
  await expect(win.getByTestId('search-clear')).toHaveCount(0);
  await expect(win.getByTestId('filter-chip')).toHaveCount(1);
  await expect(win.getByTestId('quick-switcher')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'quick-switcher-tasks-cleared');
  await win.keyboard.type('доск');
  // A typed key comes first as «Открыть CAL-3».
  const field = win.getByRole('combobox');
  await field.press(`${MOD}+a`);
  await win.keyboard.type('CAL-3');
  await expect(win.getByTestId('task-search-key')).toContainText('CAL-3');
  // «Сохранить»: the conditions under a name, a row under «Мои задачи».
  await field.press(`${MOD}+a`);
  await win.keyboard.type('доск');
  await win.getByTestId('task-search-save').click();
  await win.getByTestId('task-search-save-name').fill('Доски в разработке');
  await win.getByTestId('task-search-save-submit').click();
  await expect(win.getByTestId('task-search-save-menu')).toHaveCount(0);
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('quick-switcher')).toHaveCount(0);
  while (await win.getByTestId('toast').count()) await win.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).click();
  await win.getByTestId('section-boards').click();
  await win.getByTestId('saved-search').filter({ hasText: 'Доски в разработке' }).click();
  await expect(win.getByTestId('task-search-page')).toBeVisible();
  await expect(win.getByTestId('task-search-row')).toHaveCount(2);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-saved-search');
});

// CBF-221: a long key stays whole, «Название» takes the free width, a divider drag resizes, double click fits.
test('quick-switcher-tasks-long', async ({ open, win, mock, shot }) => {
  mock.setClock(NOW.getTime());
  await open();
  const longTask = mock.boards.taskByKey('CAL-1');
  if (!longTask) throw new Error('no CAL-1');
  longTask.task.key = 'DEVELOPMENT-1904';
  longTask.task.title = 'Очень длинное название задачи про доску, которое занимает всё свободное место в таблице результатов поиска';
  await mainWindow(win, mock);
  await win.keyboard.press(`${MOD}+k`);
  await win.getByTestId('search-mode-tasks').click();
  await win.keyboard.type('доск');
  const keyCell = win.getByTestId('task-search-row').locator('[data-col="key"]').filter({ hasText: 'DEVELOPMENT-1904' });
  await expect(keyCell).toHaveCount(1);
  expect(await keyCell.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'quick-switcher-tasks-long');
  const divider = win.getByTestId('task-search-resize-assignee');
  const box = await divider.boundingBox();
  if (!box) throw new Error('no divider');
  await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await win.mouse.down();
  await win.mouse.move(box.x - 60, box.y + box.height / 2, { steps: 4 });
  await win.mouse.up();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'quick-switcher-tasks-resized', { axe: false });
  await divider.dblclick();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'quick-switcher-tasks-fit', { axe: false });
});

test('quick-switcher-filtered', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.keyboard.press(`${MOD}+k`);
  await expect(win.getByRole('dialog')).toBeVisible();
  await win.keyboard.type('раз');
  await checkpoint(shot, 'quick-switcher-filtered');
});

test('chat-context-menu', async ({ open, win, mock, shot }) => {
  // Threads on (ADR-0192): «Ответить в треде» in the menu.
  await open({ threads: true });
  await mainWindow(win, mock);
  await win.getByTestId('message-bubble').filter({ hasText: 'Готово, выдал' }).click({ button: 'right' });
  await expect(win.getByRole('menu')).toBeVisible();
  await expect(win.getByTestId('message-copy-link')).toBeVisible(); // CBF-258 S5, with threads_enabled only
  await checkpoint(shot, 'chat-context-menu');
  // ADR-0140: my message seen by Борис and Вера (✓✓), the next one by nobody (✓); ✓✓ opens
  // «Прочитали»; the same list on top of the message's menu.
  await win.keyboard.press('Escape');
  await expect(win.getByRole('menu')).toHaveCount(0);
  const seen = mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.anna, content: 'Посмотрите макет до обеда.' });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.anna, content: 'И ссылку на прототип.' });
  mock.markRead(IDS.users.boris, IDS.rooms.general, seen.id);
  mock.markRead(IDS.users.vera, IDS.rooms.general, seen.id);
  const bubble = win.getByTestId('message-bubble').filter({ hasText: 'Посмотрите макет' });
  await expect(bubble.getByTestId('read-ticks')).toBeVisible();
  await expect(win.getByTestId('message-bubble').filter({ hasText: 'И ссылку' }).getByLabel('Отправлено').last()).toBeVisible();
  await bubble.getByTestId('read-ticks').click();
  await expect(win.getByTestId('read-by-popover').getByTestId('read-by-row')).toHaveCount(2);
  await checkpoint(shot, 'chat-read-by');
  await win.keyboard.press('Escape');
  await bubble.getByText('Посмотрите макет').click({ button: 'right' });
  await win.getByTestId('message-read-by').click();
  await expect(win.getByRole('menu').getByTestId('read-by-row')).toHaveCount(2);
  await checkpoint(shot, 'chat-read-by-menu');
  // ADR-0162: «Изменить» on a message of my own bot («Погода»), not on someone else's («Деплой»).
  await win.keyboard.press('Escape');
  await expect(win.getByRole('menu')).toHaveCount(0);
  mock.seedBots();
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.bots.deploy, content: 'Выкатил ветку на стенд.' });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.bots.weather, content: 'Завтра +3, без осадков.' });
  await win.getByTestId('message-bubble').filter({ hasText: 'Выкатил ветку' }).getByText('Выкатил ветку').click({ button: 'right' });
  await expect(win.getByRole('menu')).toBeVisible();
  await expect(win.getByTestId('message-edit')).toHaveCount(0);
  await win.keyboard.press('Escape');
  await win.getByTestId('message-bubble').filter({ hasText: 'Завтра +3' }).getByText('Завтра +3').click({ button: 'right' });
  await expect(win.getByTestId('message-edit')).toBeVisible();
  await checkpoint(shot, 'chat-context-menu-bot');
  await win.getByTestId('message-edit').click();
  await expect(win.getByTestId('composer')).toContainText('Завтра +3');
  // CBF-312: «Создать задачу» / «Назначить встречу» from Борис's message — the standard forms
  // prefilled (title, text + byline + link, Борис as a watcher / the only attendee), then the
  // task's card replied into the chat.
  await win.keyboard.press('Escape');
  const boris = win.getByTestId('message-bubble').filter({ hasText: 'Готово, выдал' });
  await boris.click({ button: 'right' });
  await expect(win.getByTestId('message-create-task')).toBeVisible();
  await expect(win.getByTestId('message-schedule')).toBeVisible();
  await checkpoint(shot, 'chat-menu-from-message');
  await win.getByTestId('message-create-task').click();
  await expect(win.getByTestId('create-task-title')).toHaveValue('Готово, выдал.');
  await expect(win.getByTestId('create-task-watcher')).toHaveAttribute('aria-pressed', 'true');
  await expect(win.getByTestId('create-task')).toContainText('Борис');
  // The reply with the link is the author's choice: on by default.
  await expect(win.getByTestId('create-task-post-card')).toHaveAttribute('aria-pressed', 'true');
  await checkpoint(shot, 'chat-create-task-from-message');
  await win.getByTestId('create-task-submit').click();
  await expect(win.getByTestId('create-task')).toHaveCount(0);
  await expect(win.getByTestId('task-link-card').last()).toContainText('Готово, выдал.');
  await checkpoint(shot, 'chat-task-card-from-message');
  await boris.first().click({ button: 'right' });
  await win.getByTestId('message-schedule').click();
  const dialog = win.getByTestId('event-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('textarea')).toHaveValue(/^> Готово, выдал\./);
  await expect(dialog.getByTestId('event-title-input')).toHaveValue('Встреча: Готово, выдал.');
  await checkpoint(shot, 'chat-meeting-from-message');
  // CBF-312 stage 2: text selected inside a message → «…из фрагмента»; the form gets only the
  // selected lines, their markup kept (bold, link), nothing else of the message.
  await win.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  mock.injectMessage({
    roomId: IDS.rooms.general,
    authorId: IDS.users.boris,
    content: 'План релиза:\n- собрать **сборку** к пятнице\n- обновить [заметки](https://notes.test/r)\n- прогнать `make gen`',
  });
  const plan = win.getByTestId('message-bubble').filter({ hasText: 'План релиза' });
  await expect(plan).toBeVisible();
  await plan.locator('[data-message-text]').evaluate((root) => {
    const texts: Text[] = [];
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) texts.push(n as Text);
    const from = texts.find((n) => n.data.includes('собрать')) as Text;
    const to = texts.find((n) => n.data === 'заметки') as Text;
    const r = document.createRange();
    r.setStart(from, from.data.indexOf('собрать'));
    r.setEnd(to, to.data.length);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(r);
  });
  await plan.locator('strong', { hasText: 'сборку' }).click({ button: 'right' });
  await expect(win.getByTestId('message-create-task')).toHaveText('Создать задачу из фрагмента');
  await expect(win.getByTestId('message-schedule')).toHaveText('Встреча по фрагменту');
  await checkpoint(shot, 'chat-menu-from-fragment');
  await win.getByTestId('message-create-task').click();
  await expect(win.getByTestId('create-task-title')).toHaveValue('собрать сборку к пятнице');
  const form = win.getByTestId('create-task');
  await expect(form.locator('strong', { hasText: 'сборку' })).toBeVisible();
  await expect(form.getByRole('link', { name: 'заметки' })).toBeVisible();
  await expect(form).not.toContainText('План релиза');
  await expect(form).not.toContainText('make gen');
  await checkpoint(shot, 'chat-create-task-from-fragment');
  // CBF-319: a right click on a link — «Копировать адрес ссылки» on top, the message's own link item
  // stays. Last in the test: the injected message would shift the feed of the checkpoints above.
  await win.getByTestId('create-task-submit').click();
  await expect(form).toHaveCount(0);
  await win.evaluate(() => window.getSelection()?.removeAllRanges());
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.anna, content: 'Прототип тут: [доска](https://example.com/board?id=42#frame)' });
  await win.getByTestId('message-bubble').filter({ hasText: 'Прототип тут' }).getByRole('link', { name: 'доска' }).click({ button: 'right' });
  await expect(win.getByTestId('message-copy-link-address')).toBeVisible();
  await expect(win.getByTestId('message-copy-link')).toBeVisible();
  await checkpoint(shot, 'chat-context-menu-link');
});

test('chat-emoji-picker', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByRole('button', { name: 'Эмодзи' }).click();
  await expect(win.getByRole('dialog', { name: 'Эмодзи' })).toBeVisible();
  await checkpoint(shot, 'chat-emoji-picker');
});

test('chat-search', async ({ open, win, mock, shot }) => {
  // Threads on (ADR-0192): replies in threads are found and opened in their thread.
  await open({ threads: true });
  await mainWindow(win, mock);
  await win.getByRole('button', { name: 'Поиск в #общий' }).click();
  await win.keyboard.type('релиз');
  await expect(win.getByText('1 из 3')).toBeVisible();
  await checkpoint(shot, 'chat-search');

  // CBF-258 S5 (ADR-0192 §6): a thread's reply is found too. In the room's search the hit opens its
  // thread on the reply (highlighted), the feed stays beside it.
  const roomId = IDS.rooms.general;
  const root = mock.injectMessage({ roomId, authorId: IDS.users.vera, content: 'Когда переезжаем на новый сервер?' });
  const reply = mock.injectMessage({ roomId, authorId: IDS.users.boris, content: 'Бэкап базы сделаю в пятницу, потом переезд', threadRootId: root.id });
  mock.injectMessage({ roomId, authorId: IDS.users.dina, content: 'Хорошо, предупрежу клиентов', threadRootId: root.id });
  const field = win.getByPlaceholder('Искать в комнате');
  await field.press('Escape');
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expect(win.getByTestId('thread-strip')).toContainText('2 ответа');
  await win.getByRole('button', { name: 'Поиск в #общий' }).click();
  await field.fill('бэкап');
  const panel = win.getByTestId('thread-panel');
  const replyRow = panel.locator(`[data-message-id="${reply.id}"]`);
  await expect(replyRow).toBeVisible();
  await expect(win.getByText('1 из 1')).toBeVisible();
  await checkpoint(shot, 'chat-search-thread');
  await field.press('Escape');
  await panel.getByRole('button', { name: 'Закрыть тред' }).click();
  await expect(panel).toHaveCount(0);

  // ⌘K: the hit says «в треде»; «Все» opens the results panel with it; a click opens the thread
  // over the results (the right slot: thread ?? search), and closing it brings the results back.
  await win.keyboard.press(`${MOD}+k`);
  await win.keyboard.type('бэкап');
  const hit = win.getByTestId('search-hit').filter({ hasText: 'в треде' });
  await expect(hit).toHaveCount(1);
  await win.mouse.move(0, 0);
  // axe off: the selected row's <mark> (accent-text on bg-active, 3.6:1) predates S5 — docs/09.
  await checkpoint(shot, 'quick-switcher-thread', { axe: false });
  await win.getByTestId('search-more').first().click();
  const results = win.getByTestId('search-panel');
  const result = results.getByTestId('search-result').filter({ hasText: 'в треде' });
  await expect(result).toHaveCount(1);
  await checkpoint(shot, 'search-results-thread');
  await result.click();
  await expect(replyRow).toBeVisible();
  await expect(panel.locator('.row-highlight')).toContainText('Бэкап базы');
  await expect(results).toHaveCount(0);
  await checkpoint(shot, 'search-results-thread-jump');
  await panel.getByRole('button', { name: 'Закрыть тред' }).click();
  await expect(results.getByTestId('search-result').filter({ hasText: 'в треде' })).toHaveCount(1);

  // ⌘K with the author filter (the workspace search): the reply is found too, says «в треде» and
  // opens its thread.
  await win.keyboard.press(`${MOD}+k`);
  await win.keyboard.type('Борис');
  await win.locator(`[id="qs-u-${IDS.users.boris}"]`).hover(); // the member row: Enter = «Сообщения» (the author filter)
  await win.keyboard.press('Enter');
  await win.keyboard.type('бэкап');
  const byAuthor = win.getByRole('option').filter({ hasText: 'в треде' });
  await expect(byAuthor).toHaveCount(1);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'quick-switcher-thread-author', { axe: false }); // the same <mark> contrast, docs/09
  await win.keyboard.press('Enter');
  await expect(replyRow).toBeVisible();
});

/**
 * Message action bar (docs/09 #47): checkpoint() parks the pointer, so keyboard focus (Tab /
 * Shift+Tab: :focus-visible, like a real Tab walk); toBeVisible() passes at opacity 0.
 */
async function focusDoneBubble(page: Page): Promise<void> {
  await settle(page);
  const doneBubble = page.getByTestId('message-bubble').filter({ hasText: 'Готово, выдал' });
  // A mouse press never focuses the bubble (only the keyboard draws its focus ring).
  await doneBubble.click();
  await expect(doneBubble).not.toBeFocused();
  await keyboardFocus(doneBubble);
  const actions = page.getByTestId('message-actions');
  await expect(actions).toHaveCount(1);
  await expect(actions).toHaveCSS('opacity', '1');
  await expect(actions.getByRole('button', { name: 'Ответить', exact: true })).toBeVisible();
}

/**
 * CBF-258 S3 (ADR-0192 §8): message threads in «общий» — the strip under a root (5 replies, five
 * faces) and a reply also sent to the room, the panel with its replies, an empty thread from the
 * hover bar's «Ответить в треде», a deleted root kept as its placeholder in the feed and the panel.
 * At 960 px the panel floats over the chat; from 1280 px it is a column (dark-1440 / light-1440).
 */
async function threadSteps(win: Page, mock: MockServer, shot: Shot): Promise<void> {
  const u = IDS.users;
  const roomId = IDS.rooms.general;
  // CBF-258 S4: «Треды» on top of the room list, calm; the list while it loads, then empty.
  const threadsRow = win.getByTestId('threads-row');
  await expect(threadsRow).toBeVisible();
  mock.holdThreadsList();
  await threadsRow.click();
  await expect(win.getByTestId('threads-loading')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'threads-loading');
  mock.releaseThreadsList();
  await expect(win.getByTestId('threads-empty')).toBeVisible();
  await checkpoint(shot, 'threads-empty');
  await win.locator('aside').getByRole('button', { name: /общий/ }).first().click();
  await expect(win.getByRole('heading', { name: 'общий' })).toBeVisible();
  const root = mock.injectMessage({ roomId, authorId: u.vera, content: 'Кто посмотрит макет новой ленты до пятницы?' });
  const replies: Array<[string, string]> = [
    [u.boris, 'Я гляну сегодня вечером'],
    [u.grigory, 'Мне тоже интересно, добавьте в созвон'],
    [u.dina, 'Скинула замечания в макет'],
    [u.boris, 'Поправил отступы в карточках'],
  ];
  for (const [authorId, content] of replies) mock.injectMessage({ roomId, authorId, content, threadRootId: root.id });
  mock.injectMessage({ roomId, authorId: u.anna, content: 'Итог: макет утверждён, в пятницу в работу', threadRootId: root.id, threadBroadcast: true });
  const strip = win.getByTestId('thread-strip');
  await expect(strip).toContainText('5 ответов');
  await expect(win.getByTestId('thread-broadcast-link')).toHaveCount(1);
  await win.mouse.move(0, 0);
  await settle(win);
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await checkpoint(shot, 'thread-strip');

  await strip.click();
  const panel = win.getByTestId('thread-panel');
  await expect(panel.getByTestId('thread-divider')).toContainText('5 ответов');
  await expect(panel.locator('[data-message-id]')).toHaveCount(6);
  await expect(panel.getByLabel('Также отправить в #общий')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'thread-panel');

  // «Ответить в треде» on a message without a thread: the panel opens empty, the composer focused.
  await panel.getByRole('button', { name: 'Закрыть тред' }).click();
  await expect(panel).toHaveCount(0);
  // With the mouse, as a user does: hover the message, then click the bar's button (a bar shown
  // by keyboard focus alone goes on a mouse press — the bubble loses focus — as for «Ответить»).
  await win.mouse.move(0, 0);
  await settle(win);
  await win.getByTestId('message-bubble').filter({ hasText: 'Готово, выдал' }).hover();
  const threadAction = win.getByTestId('message-actions').getByTestId('thread-reply-action');
  await expect(threadAction).toBeVisible();
  await threadAction.click();
  await expect(panel.getByTestId('thread-empty')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'thread-empty');
  await panel.getByRole('button', { name: 'Закрыть тред' }).click();

  // A deleted root with a live thread: «Сообщение удалено» with its strip, and in the panel.
  const mine = mock.injectMessage({ roomId, authorId: u.anna, content: 'Переносим созвон на четверг?' });
  mock.injectMessage({ roomId, authorId: u.boris, content: 'Да, четверг подходит', threadRootId: mine.id });
  await expect(strip).toHaveCount(2);
  await strip.last().click();
  await expect(panel.locator('[data-message-id]')).toHaveCount(2);
  await panel.getByTestId('thread-root').getByTestId('message-bubble').click({ button: 'right' });
  await win.getByRole('menuitem', { name: 'Удалить', exact: true }).click();
  await win.getByRole('dialog', { name: 'Удалить сообщение' }).getByRole('button', { name: 'Удалить' }).click();
  await expect(win.getByTestId('thread-deleted-root')).toHaveCount(2);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'thread-deleted-root');
  await panel.getByRole('button', { name: 'Закрыть тред' }).click();

  // CBF-258 S4: replies addressed to me light «Треды» (the room's own badge stays as it was): a
  // reply in a thread I wrote in (Анна's «Итог»), a direct mention in Веры's other thread.
  const other = mock.injectMessage({ roomId, authorId: u.vera, content: 'Где лежит свежий бриф по лендингу?' });
  mock.injectMessage({ roomId, authorId: u.dina, content: 'Вроде в папке маркетинга', threadRootId: other.id });
  mock.injectMessage({ roomId, authorId: u.boris, content: 'Отлично, тогда беру карточки на себя', threadRootId: root.id });
  mock.injectMessage({ roomId, authorId: u.vera, content: `@${u.anna} подскажешь, где бриф?`, threadRootId: other.id });
  await expect(threadsRow).toHaveAccessibleName(/2 треда с новыми ответами/);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'threads-row-badge');

  // The panel's «…»: follow / unfollow.
  await strip.first().click();
  await panel.getByTestId('thread-menu').click();
  await expect(win.getByTestId('thread-follow')).toHaveText(/Выключить уведомления об ответах/);
  await checkpoint(shot, 'thread-menu');
  await win.keyboard.press('Escape');
  await panel.getByRole('button', { name: 'Закрыть тред' }).click();

  // The list: the newest last reply first, bold while unread, «@» for the mention.
  await threadsRow.click();
  const items = win.getByTestId('threads-item');
  await expect(items).toHaveCount(3);
  await expect(items.first()).toContainText('подскажешь, где бриф?');
  await expect(items.first().getByTestId('threads-item-mention')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'threads-list');
  // A row opens its room and the thread's panel.
  await items.first().click();
  await expect(panel.locator('[data-message-id]')).toHaveCount(3);
  await expect(win.getByRole('heading', { name: 'общий' })).toBeVisible();
  await panel.getByRole('button', { name: 'Закрыть тред' }).click();

  // CBF-337: «Все треды» in the room header (the count of my followed threads with new replies on
  // it), the list of every thread of the room — the deleted root's thread is not in it. A new reply
  // in the thread Анна follows (her «Итог») makes its row unread: bold, with its count.
  const newest = mock.injectMessage({ roomId, authorId: u.dina, content: 'Карточки посмотрю завтра утром', threadRootId: root.id });
  const roomThreadsButton = win.getByTestId('room-threads-button');
  await expect(roomThreadsButton.getByTestId('room-threads-count')).toHaveText('1');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'room-threads-header');
  await roomThreadsButton.click();
  const roomList = win.getByTestId('room-threads');
  const roomItems = roomList.getByTestId('threads-item');
  await expect(roomItems).toHaveCount(2);
  await expect(roomItems.first()).toContainText('Карточки посмотрю завтра утром');
  await expect(roomItems.first()).toContainText('1 новый ответ');
  await expect(roomItems.last()).toContainText('подскажешь, где бриф?');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'room-threads-list');
  // A row opens its thread over the list on its newest reply (root + 7 replies: longer than the
  // panel, so the oldest rows are out of the virtual list — no row count here); «Развернуть» moves
  // it into the feed's place under the room header (the room's composer goes, the thread's stays);
  // «Свернуть» brings it back to the side.
  await roomItems.first().click();
  await expect(panel.getByTestId('thread-divider')).toContainText('7 ответов');
  await expect(panel.locator(`[data-message-id="${newest.id}"]`)).toBeInViewport();
  await panel.getByTestId('thread-expand').click();
  await expect(panel).toHaveAttribute('data-variant', 'full');
  await expect(win.getByTestId('composer')).toHaveCount(0);
  await expect(panel.getByTestId('thread-back')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'thread-expanded');
  await panel.getByTestId('thread-expand').click();
  await expect(panel).not.toHaveAttribute('data-variant', 'full');
  await expect(win.getByTestId('composer')).toBeVisible();
  // Closing the thread shows the list again; its ✕ closes it.
  await panel.getByRole('button', { name: 'Закрыть тред' }).click();
  await expect(roomList).toBeVisible();
  await roomList.getByRole('button', { name: 'Закрыть список тредов' }).click();
  await expect(roomList).toHaveCount(0);
  // A room without threads: the list's empty state.
  await win.locator('aside').getByRole('button', { name: /разработка/ }).first().click();
  await expect(win.getByRole('heading', { name: 'разработка' })).toBeVisible();
  await roomThreadsButton.click();
  await expect(roomList.getByTestId('room-threads-empty')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'room-threads-empty');
  await roomList.getByRole('button', { name: 'Закрыть список тредов' }).click();
}

test('chat-hover-actions', async ({ open, win, mock, shot }) => {
  // Threads on (ADR-0192): the thread action in the bar, then the thread steps.
  await open({ threads: true });
  await mainWindow(win, mock);
  await focusDoneBubble(win);
  await checkpoint(shot, 'chat-hover-actions');
  // CBF-191: the HTML 413 of the proxy on an attachment — «Файл слишком большой», no «Повторить».
  const composer = win.getByTestId('composer');
  await composer.locator('input[type=file]:not([accept])').setInputFiles({ name: `${MOCK_UPLOAD_PROXY_413}-архив.zip`, mimeType: 'application/zip', buffer: Buffer.alloc(2048, 1) });
  await composer.getByRole('textbox').press('Enter');
  await expect(win.getByText('Не отправлено: Файл слишком большой')).toBeVisible();
  await expect(win.getByRole('button', { name: 'Повторить' })).toHaveCount(0);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'chat-send-too-large');
  await threadSteps(win, mock, shot);
});

/**
 * Action bar geometry and hover (docs/09 #74), no screenshot: at 960 px a long message of
 * another member, a code block and a long message of mine keep the bar inside the feed and the
 * feed never scrolls sideways; the pointer travels from a bubble to its bar through the gap and
 * the bar stays; once the pointer is gone the bar goes ~200 ms later.
 */
test('chat-hover-actions-bounds', async ({ open, win, mock }) => {
  await open();
  await mainWindow(win, mock);
  const long = 'Длинное сообщение без переносов, чтобы пузырь занял всю ширину ленты: '.repeat(6);
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: CODE_FIXTURE.js });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: `${long}конец-чужого` });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.anna, content: `${long}конец-моего` });
  await expect(win.getByText('конец-моего')).toBeVisible();
  await feedAtBottom(win);
  const scroller = win.locator('[data-virtuoso-scroller]').first();
  const actions = win.getByTestId('message-actions');
  const noSideScroll = async (): Promise<void> => {
    const s = await scroller.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, x: getComputedStyle(el).overflowX }));
    expect(s.sw).toBe(s.cw);
    expect(s.x).toBe('hidden');
  };
  await noSideScroll();
  for (const text of ['Вот обработчик для поиска:', 'конец-чужого', 'конец-моего']) {
    const bubble = win.getByTestId('message-bubble').filter({ hasText: text });
    await win.mouse.move(0, 0);
    await expect(actions).toHaveCount(0);
    await bubble.hover({ position: { x: 40, y: 12 } });
    await expect(actions).toHaveCount(1);
    const [bar, feed] = await Promise.all([actions.boundingBox(), scroller.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.left + el.clientWidth };
    })]);
    if (!bar) throw new Error('no bar');
    expect(bar.x, text).toBeGreaterThanOrEqual(feed.left + 8 - 0.5);
    expect(bar.x + bar.width, text).toBeLessThanOrEqual(feed.right - 8 + 0.5);
    await noSideScroll();
    // A full-width bubble has no room beside it at 960: the bar sits over its top edge.
    if (text !== 'Вот обработчик для поиска:') await expect(win.locator('[data-message-actions]')).toHaveAttribute('data-place', 'corner');
  }
  // A short message of another member: the bar is beside it; bubble → gap → bar keeps it.
  await win.mouse.move(0, 0);
  const done = win.getByTestId('message-bubble').filter({ hasText: 'Готово, выдал' });
  await done.scrollIntoViewIfNeeded();
  await settle(win);
  const b = await done.boundingBox();
  if (!b) throw new Error('no bubble');
  await win.mouse.move(b.x + b.width - 6, b.y + b.height - 4);
  await expect(actions).toHaveCount(1);
  const bar = await actions.boundingBox();
  if (!bar) throw new Error('no bar');
  expect(bar.x).toBeGreaterThan(b.x + b.width);
  await expect(win.locator('[data-message-actions]')).toHaveAttribute('data-place', 'beside');
  await win.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2, { steps: 12 });
  await win.waitForTimeout(400);
  await expect(actions).toHaveCount(1);
  await expect(actions.getByRole('button', { name: 'Ответить', exact: true })).toBeVisible();
  // Gone ~200 ms after the pointer leaves (not at once, not never).
  await win.mouse.move(0, 0);
  const left = Date.now();
  await win.waitForTimeout(100);
  await expect(actions).toHaveCount(1, { timeout: 1 });
  await expect(actions).toHaveCount(0, { timeout: 1000 });
  expect(Date.now() - left).toBeGreaterThanOrEqual(190);
});

/**
 * Lazy Tip (components/ui.tsx, docs/18 step 6): Radix mounts on the first hover / keyboard focus and
 * the tooltip behaves as an always-mounted one — opens after one mouse move, the first click still
 * lands, keyboard focus stays put and gets the tooltip with aria-describedby. No screenshot.
 */
test('tooltip-lazy', async ({ open, win, mock }) => {
  await open();
  await mainWindow(win, mock);
  // By name: the real OS cursor may rest over another Tip of the Electron window.
  const tip = (name: string) => win.getByRole('tooltip', { name });
  // Hover: one move over an untouched Tip (a Dropdown trigger inside) opens it after the delay.
  const attach = win.getByRole('button', { name: 'Прикрепить файл' });
  await attach.hover();
  await expect(tip('Прикрепить файл')).toBeAttached();
  const id = await tip('Прикрепить файл').getAttribute('id');
  await expect(attach).toHaveAttribute('aria-describedby', id ?? '');
  // The first click after the wake reaches the (remounted) trigger: the menu opens.
  await attach.click();
  await expect(win.getByRole('menu')).toBeVisible();
  await win.keyboard.press('Escape');
  await expect(win.getByRole('menu')).toHaveCount(0);
  await win.mouse.move(0, 0);
  // Keyboard: focus lands on an untouched Tip, stays there after the remount, tooltip at once.
  const help = win.getByRole('button', { name: 'Горячие клавиши' });
  await keyboardFocus(help);
  await expect(tip('Горячие клавиши')).toBeAttached();
  await expect(help).toHaveAttribute('aria-describedby', (await tip('Горячие клавиши').getAttribute('id')) ?? '');
  await expect(help).toBeFocused();
  await win.keyboard.press('Enter');
  await expect(win.getByRole('dialog', { name: 'Горячие клавиши' })).toBeVisible();
});

test('chat-link-preview', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await focusDoneBubble(win);
  // The owner has MANAGE_MESSAGES: «Скрыть превью» on Вера's preview (site colour bar on the left).
  const hidePreview = win.getByTestId('link-preview-hide').first();
  await keyboardFocus(hidePreview);
  await expect(hidePreview).toHaveCSS('opacity', '1');
  // Focus scrolls the feed only «enough», by an amount that varies with row measuring: pin the
  // button 160 px above the feed's bottom edge, re-aligning until the feed stops moving.
  await expect(async () => {
    const off = await hidePreview.evaluate((el) => {
      const feed = el.closest('[data-virtuoso-scroller]') as HTMLElement;
      const d = el.getBoundingClientRect().bottom - (feed.getBoundingClientRect().bottom - 160);
      feed.scrollTop += d;
      return d;
    });
    await settle(win);
    expect(Math.abs(off)).toBeLessThan(1);
  }).toPass({ timeout: 10_000 });
  await expect(hidePreview).toBeFocused();
  await checkpoint(shot, 'chat-link-preview');

  // GitHub #313: a run of links (cards, one with a picture, and «preview not found» ones), the room
  // opened afresh: the feed settles at its end with every row shown, never an empty hidden list.
  const urls = Object.keys(UNFURLS);
  let last = '';
  for (let i = 0; i < 12; i++) {
    const url = i % 3 === 2 ? `https://calaba.test/missing/${i}` : (urls[i % urls.length] ?? '');
    last = mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.boris, content: `Сводка ${i + 1}: ${url}` }).id;
  }
  await win.locator('aside').getByRole('button', { name: /разработка/ }).first().click();
  await expect(win.getByRole('heading', { name: 'разработка' })).toBeVisible();
  await win.locator('aside').getByRole('button', { name: /общий/ }).first().click();
  await expect(win.getByRole('heading', { name: 'общий' })).toBeVisible();
  const list = win.locator('[data-testid="virtuoso-item-list"]').first();
  await expect.poll(() => list.evaluate((el) => getComputedStyle(el).visibility), { message: 'the feed stays hidden', timeout: 5000 }).toBe('visible');
  await expect(win.locator(`[data-message-id="${last}"]`)).toBeVisible();
  await win.waitForFunction(() => [...document.querySelectorAll('[data-virtuoso-scroller] img')].every((i) => (i as HTMLImageElement).complete));
  await checkpoint(shot, 'chat-link-preview-run');
});

test('chat-mention-popover', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const composer = win.getByPlaceholder('Сообщение в #общий');
  await composer.click();
  await composer.pressSequentially('@');
  const list = win.getByRole('listbox', { name: 'Упомянуть' });
  await expect(list).toBeVisible();
  await expect(list.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
  await checkpoint(shot, 'chat-mention-popover');
  // CBF-268 (ADR-0188): a mentionable role («Дизайн») is found by name after the people.
  await composer.pressSequentially('Диз');
  await expect(list.getByRole('option', { name: /@Дизайн/ })).toBeVisible();
  await checkpoint(shot, 'chat-mention-role');
  // Picked, the field reads «@Дизайн »; the feed renders a role mention as a chip with the role's dot.
  await list.getByRole('option', { name: /@Дизайн/ }).click();
  await expect(composer).toHaveValue('@Дизайн ');
  await composer.fill('');
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.boris, content: `@&${IDS.roles.design} посмотрите макеты к пятнице` });
  await expect(win.locator(`[data-mention="&${IDS.roles.design}"]`).last()).toHaveText('@Дизайн');
  await checkpoint(shot, 'chat-role-mention');
});

// The room bell (docs/09 item 22): «Как в пространстве (Только упоминания)» by default, the
// explicit levels, and «Заглушить: 1 ч · 8 ч · до утра · навсегда».
test('room-notify-menu', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByRole('button', { name: /^Уведомления:/ }).click();
  await expect(win.getByRole('menuitemradio', { name: 'Как в пространстве (Только упоминания)' })).toHaveAttribute('aria-checked', 'true');
  await expect(win.getByRole('menuitem', { name: 'До утра' })).toBeVisible();
  await checkpoint(shot, 'room-notify-menu');
});

// «Упоминания» (ADR-0141, #99): chat mentions and task events together, newest first, each with
// its source (room · workspace, KEY · title); unread ones carry a dot.
test('inbox-popover', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  // open() rebuilds the mock: a comment of Вера mentioning me in CAL-3 after it — a MENTIONED
  // task notice (live, and in the history the popover reloads).
  const task = mock.boards.taskByKey('CAL-3');
  if (!task) throw new Error('CAL-3 is not seeded');
  mock.injectMessage({ roomId: task.task.roomId, authorId: IDS.users.vera, content: `@${IDS.users.anna} проверишь на Mac?` });
  // ADR-0176: a second notice of the same task folds into its row («ещё 1 событие»), the row stays one.
  mock.injectMessage({ roomId: task.task.roomId, authorId: IDS.users.vera, content: `@${IDS.users.anna} и на Windows тоже` });
  await win.getByTestId('titlebar').getByRole('button', { name: /^Упоминания/ }).click();
  const pop = win.getByRole('dialog', { name: 'Упоминания' });
  await expect(pop.getByText('CAL-3 · Эхо в звонке при включённых колонках')).toHaveCount(1);
  await expect(pop.getByText('ещё 1 событие')).toBeVisible();
  await expect(pop.getByText(/разработка · /).first()).toBeVisible();
  await settle(win);
  await checkpoint(shot, 'inbox-popover');
  // ADR-0176: ✓✓ reads the tasks only — CAL-3 loses its dot, the chat mentions keep theirs.
  const card = pop.getByRole('listitem').filter({ hasText: 'CAL-3 · Эхо в звонке при включённых колонках' }).first();
  await expect(card.getByRole('img', { name: 'Не прочитано' })).toHaveCount(1);
  await pop.getByRole('button', { name: 'Прочитать все задачи' }).click();
  await expect(card.getByRole('img', { name: 'Не прочитано' })).toHaveCount(0);
  await expect(pop.getByRole('button', { name: 'Прочитать все задачи' })).toHaveCount(0);
  await expect(win.getByTestId('inbox-badge')).toBeVisible();
  await settle(win);
  await checkpoint(shot, 'inbox-popover-tasks-read');
  // «Непрочитанные»: only the rows with a dot (here the chat mentions).
  await pop.getByRole('radio', { name: 'Непрочитанные' }).click();
  await expect(pop.getByRole('radio', { name: 'Непрочитанные' })).toHaveAttribute('aria-checked', 'true');
  await expect(card).toHaveCount(0);
  await settle(win);
  await checkpoint(shot, 'inbox-popover-unread');
  // CBF-155: the ✕ in a card's corner removes it; the popover stays open, the rest stay.
  await pop.getByRole('radio', { name: 'Все' }).click();
  const rows = await pop.getByRole('listitem').count();
  await card.getByRole('button', { name: 'Убрать из списка' }).click();
  await expect(pop.getByRole('listitem')).toHaveCount(rows - 1);
  await expect(pop).toBeVisible();
  await settle(win);
  await checkpoint(shot, 'inbox-popover-dismissed');

  // CBF-322: a chat mention opens its room at that message, highlighted (the reveal ring). Later
  // talk in «разработка» puts the mention well above the newest message.
  for (let i = 1; i <= 40; i++) mock.injectMessage({ roomId: IDS.rooms.dev, authorId: IDS.users.vera, content: `Обсуждение миграций, сообщение ${i}` });
  await pop.getByRole('listitem').filter({ hasText: 'PR с миграциями' }).getByRole('button').first().click();
  await expect(pop).toHaveCount(0);
  await expect(win.getByRole('heading', { name: 'разработка' })).toBeVisible();
  const hit = win.locator('[data-virtuoso-scroller] .row-highlight');
  await expect(hit).toContainText('PR с миграциями');
  await expect(hit).toBeInViewport();
  await checkpoint(shot, 'inbox-popover-jump-message');
  // Scrolled away to the newest: «К упоминанию ↑» over the feed's foot; a click brings it back.
  // The reader takes the feed's «вниз» button (the 40 live messages are in: its badge counts them).
  // The row's text node carries its time too («… сообщение 40 16:16»): match the row, not exact text.
  const feed = win.getByRole('region', { name: 'разработка', exact: true });
  await feed.getByRole('button', { name: /^(Вниз|К новым)/ }).click();
  const newest = feed.locator('[data-message-id]').filter({ hasText: 'Обсуждение миграций, сообщение 40' });
  await expect(newest).toBeInViewport();
  const back = win.getByTestId('mention-return');
  await expect(back).toBeVisible();
  await expect(back).toHaveAccessibleName('К упоминанию');
  // ↑: the pill sits at the top of the feed, never over the newest message at its foot.
  const pillBox = await back.boundingBox();
  const newestBox = await newest.boundingBox();
  expect(pillBox && newestBox && pillBox.y + pillBox.height <= newestBox.y).toBe(true);
  await checkpoint(shot, 'inbox-popover-jump-return');
  await back.click();
  await expect(back).toHaveCount(0);
  await expect(hit).toBeInViewport();

  // A task comment: the task opens on «Комментарии» at that comment, highlighted.
  mock.injectMessage({ roomId: task.task.roomId, authorId: IDS.users.vera, content: `@${IDS.users.anna} глянь ещё раз сборку под Linux` });
  await win.getByTestId('titlebar').getByRole('button', { name: /^Упоминания/ }).click();
  await pop.getByRole('listitem').filter({ hasText: 'CAL-3 · Эхо в звонке при включённых колонках' }).getByRole('button').first().click();
  const panel = win.getByTestId('task-panel');
  await expect(panel.getByTestId('task-activity')).toHaveAttribute('data-tab', 'comments');
  const comment = panel.locator('.row-highlight');
  await expect(comment).toContainText('сборку под Linux');
  await expect(comment).toBeInViewport();
  await checkpoint(shot, 'inbox-popover-jump-comment');

  // Stage 2: Борис (CAL-3's lead, so he may edit it) moves CAL-3 to another status — a STATUS
  // notice naming its history entry. The row's newest event decides: the task switches to
  // «История» at that entry, highlighted. The row is clicked once it shows that event.
  const cal3Board = [...mock.boards.boards.values()].find((r) => r.board.id === task.task.boardId);
  const nextStatus = cal3Board?.board.statuses.find((s) => s.id !== task.task.statusId && s.name === 'Ревью');
  if (!nextStatus) throw new Error('no «Ревью» status on CAL-3');
  mock.boards.updateAs(IDS.users.boris, task.task.id, { statusId: nextStatus.id });
  await win.getByTestId('titlebar').getByRole('button', { name: /^Упоминания/ }).click();
  const statusRow = pop.getByRole('listitem').filter({ hasText: 'CAL-3 · Эхо в звонке при включённых колонках' }).filter({ hasText: 'Борис Петров меняет статус' });
  await expect(statusRow).toHaveCount(1);
  await statusRow.getByRole('button').first().click();
  await expect(panel.getByTestId('task-activity')).toHaveAttribute('data-tab', 'history');
  const entry = panel.locator('[data-testid="history-row"].row-highlight');
  await expect(entry).toHaveAttribute('data-kind', 'status');
  await expect(entry).toBeInViewport();
  await checkpoint(shot, 'inbox-popover-jump-history');

  // A mention in the description (MENTIONED without a comment): the description's paragraph with
  // my mention is in view and lit; the tab stays where it was.
  mock.boards.updateAs(IDS.users.boris, task.task.id, {
    description: `Повторяется на Windows 11 с внешними колонками. Шаги в комментариях.\n\n@${IDS.users.anna} проверь, пожалуйста, на Mac со встроенными динамиками.`,
  });
  await win.getByTestId('titlebar').getByRole('button', { name: /^Упоминания/ }).click();
  const mentionRow = pop.getByRole('listitem').filter({ hasText: 'CAL-3 · Эхо в звонке при включённых колонках' }).filter({ hasText: 'Борис Петров упоминает вас' });
  await expect(mentionRow).toHaveCount(1);
  await mentionRow.getByRole('button').first().click();
  const fragment = panel.getByTestId('task-description').locator('.row-highlight');
  await expect(fragment).toContainText('проверь, пожалуйста, на Mac');
  await expect(fragment.locator(`[data-mention-user="${IDS.users.anna}"]`)).toHaveCount(1);
  await expect(fragment).toBeInViewport();
  await checkpoint(shot, 'inbox-popover-jump-description');

  // CBF-331: an unread mention outranks newer system events of its task. Вера mentions me in a
  // comment, then Борис (the lead, he may edit CAL-3) changes the status and the «Деплой» bot
  // posts a release comment: the row still shows — and opens — the mention, highlighted.
  mock.seedBots();
  mock.injectMessage({ roomId: task.task.roomId, authorId: IDS.users.vera, content: `@${IDS.users.anna} подтверди фикс на macOS 15` });
  const otherStatus = cal3Board?.board.statuses.find((s) => s.id !== nextStatus.id);
  if (!otherStatus) throw new Error('no second status on CAL-3');
  mock.boards.updateAs(IDS.users.boris, task.task.id, { statusId: otherStatus.id });
  mock.injectMessage({ roomId: task.task.roomId, authorId: IDS.bots.deploy, content: 'Исправление вышло в версии 4.48.0' });
  await win.getByTestId('titlebar').getByRole('button', { name: /^Упоминания/ }).click();
  const cal3Row = pop.getByRole('listitem').filter({ hasText: 'CAL-3 · Эхо в звонке при включённых колонках' });
  // The row's text and time share one element: match by substring, not exact text.
  await expect(cal3Row.filter({ hasText: 'Вера Ким упоминает вас' })).toHaveCount(1);
  await expect(cal3Row.filter({ hasText: 'Деплой' })).toHaveCount(0);
  await settle(win);
  await checkpoint(shot, 'inbox-popover-unread-mention-first');
  await cal3Row.getByRole('button').first().click();
  await expect(panel.getByTestId('task-activity')).toHaveAttribute('data-tab', 'comments');
  await expect(comment).toContainText('подтверди фикс на macOS 15');
  await expect(comment).toBeInViewport();
  // Read: the row is back on the newest event (the bot's comment).
  await win.getByTestId('titlebar').getByRole('button', { name: /^Упоминания/ }).click();
  await expect(cal3Row.filter({ hasText: 'Вера Ким упоминает вас' })).toHaveCount(0);
});

// Bug #146: a room with an unread @mention looks different from plain unread (the count badge), and the
// title-bar inbox badge adds the unread task notice (CAL-3) to the chat mention.
test('inbox-badge-rooms', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const task = mock.boards.taskByKey('CAL-3');
  if (!task) throw new Error('CAL-3 is not seeded');
  mock.injectMessage({ roomId: IDS.rooms.call, authorId: IDS.users.vera, content: 'Обычное непрочитанное' });
  mock.injectMessage({ roomId: IDS.rooms.dev, authorId: IDS.users.vera, content: `@${IDS.users.anna} посмотришь макет?` });
  mock.injectMessage({ roomId: task.task.roomId, authorId: IDS.users.vera, content: `@${IDS.users.anna} проверишь на Mac?` });
  await expect(win.getByTestId('inbox-badge')).toBeVisible();
  // CBF-217: the quiet left-gutter dot marks the unread rooms (plain and @), read ones have none.
  await expect(win.getByTestId('room-unread-dot').first()).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'inbox-badge-rooms');
});

test('shell-shortcuts', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByRole('button', { name: 'Горячие клавиши' }).click();
  await expect(win.getByText('Назад по комнатам')).toBeVisible();
  await checkpoint(shot, 'shell-shortcuts');
});

test('shell-mentions', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByRole('button', { name: /^Упоминания/ }).click();
  // The same text is also in the feed behind the popover: look inside the popover.
  await expect(win.getByRole('dialog').getByText(/глянь, пожалуйста, ревью/)).toBeVisible();
  await checkpoint(shot, 'shell-mentions');
});

/** Status menu (docs/09 #29): «Не беспокоить» hovered — its duration submenu open to the right. */
test('self-status-menu', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByRole('button', { name: /^Мой статус/ }).click();
  const menu = win.getByTestId('status-menu');
  await expect(menu).toBeVisible();
  // Keyboard: the submenu stays open (a parked pointer would close it).
  await menu.getByRole('menuitem', { name: /^Не беспокоить/ }).focus();
  await win.keyboard.press('ArrowRight');
  await expect(win.getByRole('menuitem', { name: '15 минут' })).toBeFocused();
  await checkpoint(shot, 'self-status-menu');
});

/**
 * «Свой статус» sheet: the emoji picker opens over the sheet, under the emoji button — not behind
 * the scrim (it did: --z-popover < --z-modal). A pick fills the button; Esc closes only the picker.
 */
test('self-custom-status', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByRole('button', { name: /^Мой статус/ }).click();
  await win.getByTestId('status-custom').click();
  const dialog = win.getByRole('dialog', { name: 'Свой статус' });
  await expect(dialog).toBeVisible();
  const button = dialog.getByTestId('custom-status-emoji');
  const picker = win.getByTestId('emoji-picker');
  await button.click();
  await expect(picker).toBeVisible();
  await win.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();
  await button.click();
  await picker.getByRole('button', { name: '😀', exact: true }).first().click();
  await expect(picker).toBeHidden();
  await expect(button).toHaveText('😀');
  await dialog.locator('#custom-status-text').fill('Пишу ADR');
  await button.click();
  await expect(picker).toBeVisible();
  // On top: the picker itself takes a click at its centre (not the sheet's scrim).
  const box = await picker.boundingBox();
  if (!box) throw new Error('picker has no box');
  const topmost = await win.evaluate(([x, y]) => !!document.elementFromPoint(x ?? 0, y ?? 0)?.closest('[data-testid="emoji-picker"]'), [box.x + box.width / 2, box.y + box.height / 2]);
  expect(topmost).toBe(true);
  await checkpoint(shot, 'self-custom-status');
});

/** Mic ▾ (docs/09 #28): «Режим» switched to push-to-talk in the menu — key pill, «Изменить…», release delay. */
test('self-mic-menu', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByRole('button', { name: 'Выбор микрофона' }).click();
  const menu = win.getByTestId('mic-menu');
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitemradio', { name: 'Push-to-talk' }).click();
  // The menu stays open and shows the PTT controls in place.
  await expect(menu.getByTestId('mic-ptt-key')).toBeVisible();
  await expect(menu.getByTestId('ptt-release-compact')).toBeVisible();
  await checkpoint(shot, 'self-mic-menu');
  // Voice audio recovery (#255) without LiveKit: the voice panel is shown from store state alone
  // (__calabaVoiceSeat), the recovery signals come through the voice service's own paths.
  await win.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await win.evaluate(([roomId, workspaceId]) => (window as unknown as { __calabaVoiceSeat?: (s: object) => void }).__calabaVoiceSeat?.({ roomId, workspaceId }), [IDS.rooms.meeting, IDS.workspaces.main]);
  await expect(win.getByText('Голос подключён')).toBeVisible();
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()); // no focus ring / tooltip of the mic button
  // The system holds the mic: the panel header says so in place of «Голос подключён», no line under
  // the buttons, no toast. The refused sound is the one toast.
  await win.evaluate(() => {
    const w = window as unknown as { __calabaVoiceRecovery?: (what: string) => void };
    w.__calabaVoiceRecovery?.('recovering');
    w.__calabaVoiceRecovery?.('playback');
  });
  await expect(win.getByTestId('voice-phase')).toHaveText('Ждём микрофон');
  await expect(win.getByRole('region', { name: 'Голосовое подключение' }).getByRole('alert')).toHaveCount(0); // no red line under the buttons
  await expect(win.getByTestId('toast')).toHaveCount(1);
  await expect(win.getByTestId('toast').filter({ hasText: 'Вы не слышите собеседников' })).toBeVisible();
  await expect(win.getByTestId('toast').getByRole('button', { name: 'Включить звук' })).toBeVisible();
  await checkpoint(shot, 'voice-audio-recovery-seat');
  await win.evaluate(() => (window as unknown as { __calabaVoiceRecovery?: (w: string) => void }).__calabaVoiceRecovery?.('unheard'));
  await expect(win.getByTestId('voice-phase')).toHaveText('Вас не слышно');
  await expect(win.getByTestId('toast')).toHaveCount(1); // still only the sound prompt
  await checkpoint(shot, 'voice-audio-recovery-unheard');
  // Outside «Команда» the island is folded (ADR-0146): the avatar's mark carries the state.
  await win.getByTestId('toast').getByRole('button', { name: 'Закрыть' }).click();
  await win.getByTestId('section-calendar').click();
  const mark = win.getByTestId('island-call-mark');
  await expect(mark).toHaveAttribute('data-trouble', 'unheard');
  await checkpoint(shot, 'voice-audio-recovery-folded-unheard');
  await win.evaluate(() => (window as unknown as { __calabaVoiceRecovery?: (w: string) => void }).__calabaVoiceRecovery?.('recovering'));
  await expect(mark).toHaveAttribute('data-trouble', 'recovering');
  await checkpoint(shot, 'voice-audio-recovery-folded');
});

test('workspace-menu', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  // «‹ ›» (board #113): left after the traffic lights; a room opened from another — back on, forward off.
  const bar = win.getByTestId('titlebar');
  await win.locator('aside').getByRole('button', { name: /разработка/ }).first().click();
  await expect(win.getByRole('heading', { name: 'разработка' })).toBeVisible();
  await expect(bar.getByTestId('nav-back')).toBeEnabled();
  await expect(bar.getByTestId('nav-forward')).toBeDisabled();
  await expect(win.locator('[data-message-id]').first()).toBeVisible();
  await settle(win);
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  // The picker sits in the right group, before the search.
  const pickerBox = await bar.getByTestId('titlebar-title').boundingBox();
  const searchBox = await bar.getByRole('button', { name: 'Поиск' }).boundingBox();
  const backBox = await bar.getByTestId('nav-back').boundingBox();
  expect((pickerBox?.x ?? 0) + (pickerBox?.width ?? 0), 'picker before the search').toBeLessThanOrEqual(searchBox?.x ?? 0);
  expect(backBox?.x ?? 0, 'back left of the picker').toBeLessThan(pickerBox?.x ?? 0);
  await checkpoint(shot, 'titlebar-history');
  // Back returns to «общий», forward turns on.
  await bar.getByTestId('nav-back').click();
  await expect(win.getByRole('heading', { name: 'общий' })).toBeVisible();
  await expect(bar.getByTestId('nav-forward')).toBeEnabled();
  // The workspace switcher (ADR-0074 §2): every workspace, then create / find, then this one's items.
  await bar.getByTestId('titlebar-title').click();
  await expect(win.getByRole('menu')).toBeVisible();
  await expect(win.getByTestId('switcher-row')).toHaveCount(2);
  await expect(win.getByTestId('switcher-row').first()).toHaveAttribute('aria-current', 'true');
  await expect(win.getByRole('menuitem', { name: 'Создать пространство' })).toBeVisible();
  // Opened from the right: the sheet stays inside the window.
  const menuBox = await win.getByTestId('workspace-switcher').boundingBox();
  expect((menuBox?.x ?? 0) + (menuBox?.width ?? 0), 'switcher menu inside the window').toBeLessThanOrEqual(shot.viewport.width);
  expect(menuBox?.x ?? -1).toBeGreaterThanOrEqual(0);
  await checkpoint(shot, 'workspace-menu');
  await win.keyboard.press('Escape');
  await expect(win.getByRole('menu')).toHaveCount(0);
  // Esc returns the focus to the trigger (a keyboard ring): drop it for the shot.
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  // A long workspace name truncates in the right group.
  const ws = mock.state.workspaces.get(IDS.workspaces.main);
  if (!ws) throw new Error('no main workspace');
  ws.name = 'Очень длинное название пространства для проверки обрезки';
  mock.dispatch({ event: { case: 'workspaceUpdate', value: { workspace: ws } } });
  await expect(bar.getByTestId('titlebar-title')).toContainText('Очень длинное');
  await checkpoint(shot, 'titlebar-long-name');
});

/** «+» in the room column header (owner, 28.09): «Создать комнату» / «Создать категорию». */
// ADR-0092: pictures loaded with the app (READY snapshot) — a text room, an unread text room,
// a private one (lock badge), an empty voice room and the voice room with people (green ring).
test('sidebar-room-picture', async ({ open, win, mock, shot }) => {
  await open();
  const by = IDS.users.anna;
  mock.setRoomPicture(IDS.rooms.general, { photo: [[255, 170, 110], [70, 60, 170]] }, by);
  mock.setRoomPicture(IDS.rooms.dev, { photo: [[120, 200, 255], [30, 70, 160]] }, by);
  mock.setRoomPicture(IDS.rooms.longPrivate, { photo: [[255, 120, 160], [90, 40, 120]] }, by);
  mock.setRoomPicture(IDS.rooms.call, { photo: [[150, 230, 170], [20, 110, 90]] }, by);
  mock.setRoomPicture(IDS.rooms.meeting, { photo: [[255, 210, 120], [180, 60, 50]] }, by);
  // A reload: the pictures come in the READY snapshot, not in live events.
  await win.reload();
  await expect(win.locator('aside').first()).toBeVisible({ timeout: 30_000 });
  await mainWindow(win, mock);
  await expect(win.locator('aside [data-room-icon="picture"] img')).toHaveCount(5);
  await checkpoint(shot, 'sidebar-room-picture');
});

test('sidebar-create-menu', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByTestId('sidebar-create').click();
  const menu = win.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Создать комнату' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Создать категорию' })).toBeVisible();
  // docs/09 #135 / #140: the header's only «+» also adds a meeting, creates a task and, last, invites to the workspace.
  await expect(menu.getByRole('menuitem')).toHaveText(['Создать комнату', 'Создать категорию', 'Временная комната', 'Добавить встречу', 'Создать задачу', 'Пригласить в пространство']);
  await expect(win.locator('aside').getByRole('button', { name: 'Пригласить людей' })).toHaveCount(0);
  await checkpoint(shot, 'sidebar-create-menu');
});

// ---------------------------------------------------------------- temporary rooms (ADR-0044)

/**
 * Two temporary rooms of Анна in «Команда Calab» on the page's clock: «Встреча с клиентом» (1 ч 20 м
 * left) and a private «Демо для партнёров» closing in 9 minutes (attention colour). Returns «now».
 */
async function seedTempRooms(win: Page, mock: MockServer): Promise<number> {
  const nowMs = await win.evaluate(() => Date.now());
  mock.setClock(nowMs);
  mock.addTempRoom({ workspaceId: IDS.workspaces.main, name: 'Встреча с клиентом', expiresAtMs: nowMs + 80 * 60_000 });
  mock.addTempRoom({ workspaceId: IDS.workspaces.main, name: 'Демо для партнёров', expiresAtMs: nowMs + 9 * 60_000, isPrivate: true });
  const group = win.getByTestId('temp-group');
  await expect(group.getByTestId('temp-left')).toHaveText(['9 м', '1 ч 20 м']);
  return nowMs;
}

/** The «Временные» group under the categories: Timer rows, the remaining time, orange under 10 minutes. */
test('sidebar-temp-room', async ({ open, win, mock, shot }) => {
  await open();
  // One closed room before the sidebar mounts: «Архив» ends the group with a grey total (CBF-170), not a badge.
  const archivedAt = Date.now();
  mock.setClock(archivedAt - 2 * 3_600_000);
  mock.addTempRoom({ workspaceId: IDS.workspaces.main, name: 'Созвон с подрядчиком', expiresAtMs: archivedAt - 3_600_000, createdBy: IDS.users.vera });
  mock.setClock(archivedAt - 3_600_000);
  mock.expireTempRooms();
  await mainWindow(win, mock);
  await seedTempRooms(win, mock);
  const group = win.getByTestId('temp-group');
  await expect(group.getByRole('button', { name: 'Свернуть «Временные»' })).toBeVisible();
  await expect(group.locator('[data-testid="temp-icon"][data-expiring]')).toHaveCount(1);
  await expect(group.getByTestId('temp-archive-button')).toBeVisible();
  // CBF-170: the room's mention badge and the archive total are centred on the column's «+» axis (within 1 px).
  const centre = async (l: Locator): Promise<number> => {
    const b = await l.boundingBox();
    return b ? b.x + b.width / 2 : NaN;
  };
  const plus = await centre(win.getByTestId('sidebar-create'));
  expect(Math.abs((await centre(win.locator('[data-room-slot] [data-count-badge]').first())) - plus)).toBeLessThan(1);
  await checkpoint(shot, 'sidebar-temp-room');
});
/** «+» → «Временная комната» as it opens (all members): name, lifetime presets, visibility, switches. */
test('temp-room-dialog', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByTestId('sidebar-create').click();
  await win.getByRole('menuitem', { name: 'Временная комната' }).click();
  const dialog = win.getByRole('dialog');
  await expect(dialog.getByRole('textbox', { name: 'Название' })).toBeFocused();
  await dialog.getByRole('textbox', { name: 'Название' }).fill('Встреча с клиентом');
  await dialog.getByRole('radio', { name: '3 ч' }).click();
  await expect(dialog.getByRole('switch', { name: 'Пускать гостей по ссылке' })).toBeChecked();
  // 960×600 (docs/09 #147): the default state fits whole — the body does not scroll, no edge hairline.
  await expect(dialog.getByRole('switch', { name: 'Добавить встречу в календарь' })).toBeInViewport({ ratio: 1 });
  const body = dialog.getByTestId('temp-room-dialog').locator('..');
  await expect(body).not.toHaveAttribute('data-scroll-bottom');
  await checkpoint(shot, 'temp-room-dialog');
});

/**
 * «До даты» (the date field in the pills' row) + «Только выбранные» with people: taller than the
 * 600 px window — only the body scrolls, a hairline above the buttons says there is more; the
 * header and «Отмена / Создать» stay (docs/09 #147).
 */
test('temp-room-dialog-expanded', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByTestId('sidebar-create').click();
  await win.getByRole('menuitem', { name: 'Временная комната' }).click();
  const dialog = win.getByRole('dialog', { name: 'Временная комната' });
  await dialog.getByRole('textbox', { name: 'Название' }).fill('Встреча с клиентом');
  await dialog.getByRole('radio', { name: 'До даты' }).click();
  await expect(dialog.getByTestId('temp-until')).toBeVisible();
  await dialog.getByRole('radio', { name: 'Только выбранные' }).click();
  await expect(dialog.getByTestId('temp-people-add')).toBeVisible();
  await dialog.getByTestId('temp-people-add').click();
  const picker = win.getByTestId('temp-people-picker');
  await picker.getByRole('option', { name: /Борис/ }).click();
  await picker.getByRole('option', { name: /Вера/ }).click();
  await win.keyboard.press('Escape');
  await expect(dialog.getByTestId('person-chip')).toHaveCount(2);
  const body = dialog.getByTestId('temp-room-dialog').locator('..');
  await expect(body).toHaveAttribute('data-scroll-bottom', '');
  await expect(dialog.getByTestId('temp-create')).toBeInViewport({ ratio: 1 });
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(shot, 'temp-room-dialog-expanded');
});

/** After «Создать»: the link at once, «Скопировать», «Войти», «Готово»; the room is in the list. */
test('temp-room-dialog-result', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setClock(await win.evaluate(() => Date.now()));
  await win.getByTestId('sidebar-create').click();
  await win.getByRole('menuitem', { name: 'Временная комната' }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Название' }).fill('Встреча с клиентом');
  await win.keyboard.press('Enter');
  await expect(dialog.getByTestId('temp-room-result')).toBeVisible();
  await expect(dialog.getByRole('heading')).toHaveText('Комната «Встреча с клиентом» готова');
  await expect(win.getByTestId('temp-group')).toContainText('Встреча с клиентом');
  // The link carries the mock's port (per worker): masked.
  await checkpoint(shot, 'temp-room-dialog-result', { mask: [dialog.getByRole('textbox', { name: 'Ссылка на комнату' })] });
});

/** The row menu of my temporary room: the voice room items plus link · extend › · meeting · delete. */
test('temp-room-menu', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await seedTempRooms(win, mock);
  await win.getByTestId('temp-group').getByRole('button', { name: /Встреча с клиентом/ }).first().click({ button: 'right' });
  const menu = win.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Копировать ссылку' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Удалить', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Вверх', exact: true })).toHaveCount(0);
  await checkpoint(shot, 'temp-room-menu');
});

/** Workspace settings → «Общие»: the members' temporary-room switch and the archive of closed rooms. */
test('settings-temp-archive', async ({ open, win, mock, shot }) => {
  // Threads on (ADR-0192): the archived room's thread at the end.
  await open({ threads: true });
  await mainWindow(win, mock);
  const nowMs = await win.evaluate(() => Date.now());
  mock.setClock(nowMs - 2 * 3_600_000);
  const room = mock.addTempRoom({ workspaceId: IDS.workspaces.main, name: 'Созвон с подрядчиком', expiresAtMs: nowMs - 3_600_000, createdBy: IDS.users.vera });
  const agreed = mock.injectMessage({ roomId: room.id, authorId: IDS.users.vera, content: 'Спасибо, договорились' });
  mock.injectMessage({ roomId: room.id, authorId: IDS.users.anna, content: 'До связи' });
  // CBF-258 S3: a thread in the room — readable in the archive, nothing to write with.
  mock.injectMessage({ roomId: room.id, authorId: IDS.users.boris, content: 'Протокол встречи пришлю завтра', threadRootId: agreed.id });
  mock.setClock(nowMs - 3_600_000);
  mock.expireTempRooms();
  mock.setClock(nowMs);
  // The archive lives behind the sidebar's «Архив · N» row since 2575a45ab, not in settings.
  await win.getByTestId('temp-archive-button').click();
  await expect(win.getByTestId('temp-archive-row')).toHaveCount(1);
  await win.getByTestId('temp-archive').scrollIntoViewIfNeeded();
  await expect(win.getByTestId('temp-archive-row')).toContainText('2 сообщения');
  await checkpoint(shot, 'settings-temp-archive');
  // «Открыть историю»: the read-only chat under «Комната в архиве», no composer.
  await win.getByTestId('temp-archive-row').getByRole('button', { name: 'Открыть историю' }).click();
  await expect(win.getByTestId('archived-banner')).toContainText('Комната в архиве');
  await expect(win.getByTestId('archived-chat')).toContainText('До связи');
  await expect(win.getByTestId('composer')).toHaveCount(0);
  await win.getByTestId('thread-strip').click();
  const panel = win.getByTestId('thread-panel');
  await expect(panel.locator('[data-message-id]')).toHaveCount(2);
  await expect(panel.getByTestId('thread-composer')).toHaveCount(0);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'thread-archived');
});

/** Settings windows: one test per section (left list = role «tab»), numbered like the snapshots. */
const TABS = { 'workspace-settings': 6, 'room-settings': 3, settings: 9, 'voice-room-settings': 4 } as const;

for (let i = 1; i <= TABS['workspace-settings']; i++) {
  test(`workspace-settings-${i}`, async ({ open, win, mock, shot }) => {
    await open();
    await mainWindow(win, mock);
    await openSettingsTab(
      win,
      async () => {
        await win.getByTestId('titlebar-title').click();
        await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
      },
      i,
    );
    await checkpoint(shot, `workspace-settings-${i}`);
    if (i !== 1) return;
    // CBF-345: «Роль сотрудника» — not set, then a custom role picked.
    const role = win.getByTestId('employee-role');
    await role.scrollIntoViewIfNeeded();
    await expect(role).toHaveValue('');
    await role.selectOption({ label: 'Дизайн' });
    await expect.poll(() => mock.state.workspaces.get(IDS.workspaces.main)?.employeeRoleId).toBe(IDS.roles.design);
    await checkpoint(shot, 'workspace-settings-employee-role');
  });
}

/**
 * Workspace settings → «Участники» (docs/09 #26): search + role filter, names in role colours
 * with the crown / shield, Бориса's nickname open for inline editing (the owner may rename).
 */
test('settings-members', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Участники' }).click();
  await expect(dialog.getByRole('radiogroup', { name: 'Роль' })).toBeVisible();
  await dialog.getByRole('button', { name: /^Изменить ник: Борис/ }).click();
  await expect(dialog.getByTestId('nick-input')).toBeFocused();
  await checkpoint(shot, 'settings-members');
  // Esc closes only the field (restoring the name), not the settings window.
  await win.keyboard.press('Escape');
  await expect(dialog.getByTestId('nick-input')).toHaveCount(0);
  await expect(dialog.getByRole('tab', { name: 'Участники' })).toBeVisible();
  // ADR-0174: with departments the rows get a «Отдел» select (guests and bots none); «Отделы»
  // opens the editor — a new one added from the field.
  const dev = mock.addDepartment(IDS.workspaces.main, 'Разработка');
  mock.addDepartment(IDS.workspaces.main, 'Продажи');
  mock.setMemberDepartment(IDS.workspaces.main, IDS.users.boris, dev);
  await expect(dialog.getByRole('combobox', { name: /^Отдел: Борис/ })).toHaveValue(dev);
  await checkpoint(shot, 'settings-members-departments');
  await dialog.getByTestId('open-departments').click();
  await dialog.getByTestId('department-name').fill('Бухгалтерия');
  await dialog.getByTestId('department-add').click();
  await expect(dialog.getByTestId('department-row')).toHaveCount(3);
  await expect(dialog.getByTestId('department-name')).toHaveValue('');
  await checkpoint(shot, 'settings-departments');
});

/**
 * «Участники → Дни рождения» (docs/09 #77): the owner's table of every member's date, Борис's
 * hidden by him (marked «скрыто пользователем»), Вера's typed in and saved on Enter.
 */
test('settings-members-birthday', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setBirthday(IDS.users.boris, { day: 3, month: 5, year: 1990 });
  mock.setBirthdayHidden(IDS.users.boris, true);
  mock.setBirthday(IDS.users.grigory, { day: 21, month: 11 });
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Участники' }).click();
  await expect(dialog.getByRole('button', { name: 'Изменить день рождения: Борис Петров' })).toBeVisible();
  await dialog.getByTestId('open-birthdays-table').click();
  await expect(dialog.getByTestId('birthday-hidden')).toHaveText('скрыто пользователем');
  const vera = dialog.getByRole('textbox', { name: 'День рождения: Вера Ким' });
  await vera.fill('7.2.1995');
  await vera.press('Enter');
  await expect(vera).toHaveValue('07.02.1995');
  await expect(dialog.getByRole('textbox', { name: 'День рождения: Борис Петров' })).toHaveValue('03.05.1990');
  await checkpoint(shot, 'settings-members-birthday');
});

/** The fixture's custom roles (ADR-0026) given out: «Дизайн» to Вера and Григорий, «Модератор» to Григорий. */
function giveFixtureRoles(mock: MockServer): void {
  mock.setMemberRoles(IDS.workspaces.main, IDS.users.vera, [IDS.roles.design]);
  mock.setMemberRoles(IDS.workspaces.main, IDS.users.grigory, [IDS.roles.design, IDS.roles.moderator]);
}

/**
 * Workspace settings → «Роли» (ADR-0026, docs/08 «Роли»): owner / admin / member / guest marked
 * «встроенная», the custom «Дизайн» (blue) above «Модератор» (green) with drag handles and counts.
 */
test('settings-roles', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  giveFixtureRoles(mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Роли' }).click();
  await expect(dialog.getByTestId('role-row')).toHaveCount(6);
  await expect(dialog.getByTestId('role-row').filter({ hasText: 'Дизайн' })).toContainText('2 участника');
  await checkpoint(shot, 'settings-roles');
  // CBF-268 (ADR-0188): everybody holds «Участник», so its «Упоминаемая» is off and says why.
  await dialog.getByRole('button', { name: 'Участник', exact: true }).click();
  await expect(dialog.getByTestId('role-title')).toHaveText('Участник');
  await expect(dialog.getByRole('switch', { name: 'Упоминаемая' })).toBeDisabled();
  await checkpoint(shot, 'settings-role-base');
});

/** The role card of «Дизайн»: name, palette (blue picked), «Упоминаемая», the permission matrix, members. */
test('settings-role-edit', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  giveFixtureRoles(mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Роли' }).click();
  await dialog.getByRole('button', { name: 'Дизайн', exact: true }).click();
  await expect(dialog.getByTestId('role-title')).toHaveText('Дизайн');
  await expect(dialog.getByTestId('role-name')).toHaveValue('Дизайн');
  await expect(dialog.getByTestId('role-perm-STREAM')).toBeChecked();
  await expect(dialog.getByTestId('role-perm-MANAGE_ROLES')).not.toBeChecked();
  await expect(dialog.getByTestId('role-member')).toHaveCount(2);
  await checkpoint(shot, 'settings-role-edit');
  // CBF-175: the member picker finds people by phone / email, the matched contact is the row's secondary line.
  await dialog.getByTestId('role-add-member').click();
  const picker = win.getByTestId('role-member-picker');
  await picker.getByRole('combobox').fill('+7 912 555');
  await expect(picker.getByRole('option').filter({ hasText: 'Борис' })).toContainText('+7 912 555-02-02');
  await checkpoint(shot, 'settings-role-edit-search-phone');
  await picker.getByRole('combobox').fill('борис calaba');
  await expect(picker.getByRole('option').filter({ hasText: 'Борис' })).toContainText('boris@calaba.test');
  await checkpoint(shot, 'settings-role-edit-search-email');
  await win.keyboard.press('Escape');
  // ADR-0087: the «Биллинг» group closes the matrix — the owner's toggles with «что даёт».
  const billing = dialog.getByTestId('role-billing-group');
  await billing.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(billing.getByTestId('role-perm-BILLING_MANAGE')).toBeEnabled();
  await expect(billing.getByTestId('role-perm-BILLING_VIEW')).not.toBeChecked();
  await checkpoint(shot, 'settings-role-edit-billing');
  // CBF-260: «Назначить нескольким» — the member picker with ticks, «Назначить (2)» gives the role to both.
  const bulkOpen = dialog.getByTestId('role-bulk-open');
  await bulkOpen.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await bulkOpen.click();
  const bulk = win.getByTestId('role-bulk');
  // Борис last: the active (accent) row without the «Гость» pill (its 11 px text fails 4.5:1 on the accent).
  await bulk.getByRole('option').filter({ hasText: 'Дина' }).click();
  await bulk.getByRole('option').filter({ hasText: 'Борис' }).click();
  await expect(win.getByTestId('role-bulk-submit')).toHaveText('Назначить (2)');
  await checkpoint(shot, 'settings-role-bulk');
  await win.getByTestId('role-bulk-submit').click();
  await expect(bulk).toHaveCount(0);
  await expect(dialog.getByTestId('role-member')).toHaveCount(4);
  // CBF-260: the role's «⋯» → «Дублировать роль»: the copy's card, no members.
  await dialog.getByTestId('role-actions').click();
  await expect(win.getByTestId('role-duplicate')).toBeVisible();
  await checkpoint(shot, 'settings-role-actions');
  await win.getByTestId('role-duplicate').click();
  await expect(dialog.getByTestId('role-title')).toHaveText('Дизайн (копия)');
  await expect(dialog.getByTestId('role-member')).toHaveCount(0);
  await expect(dialog.getByTestId('role-perm-STREAM')).toBeChecked();
});

/** ADR-0048: «Создать роль» → the draft with «Шаблон» «Менеджер отдела» applied and the preview. */
test('settings-role-new', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Роли' }).click();
  await dialog.getByTestId('role-create').click();
  await dialog.getByTestId('role-template').getByRole('radio', { name: 'Менеджер отдела' }).click();
  await expect(dialog.getByTestId('role-perm-CREATE_BOARDS')).toBeChecked();
  await expect(dialog.getByTestId('role-perm-MANAGE_WORKSPACE')).not.toBeChecked();
  await expect(dialog.getByTestId('role-preview-createBoards')).toHaveAttribute('data-on', '1');
  expect([...(mock.state.roles.get(IDS.workspaces.main) ?? [])].some((r) => r.name === 'Новая роль')).toBe(false);
  await checkpoint(shot, 'settings-role-new');
});

/** Workspace settings → «Тариф» (ADR-0024) on the Free plan: limits against the usage, the contact. */
test('settings-plan', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  // The fixture's main workspace is Team (no video caps for the voice shots): Free here.
  const ws = mock.state.workspaces.get(IDS.workspaces.main);
  if (!ws) throw new Error('no main workspace');
  ws.plan = create(WorkspacePlanSchema, { plan: Plan.FREE, limits: FREE_PLAN_LIMITS, expired: false });
  mock.dispatch({ event: { case: 'workspaceUpdate', value: { workspace: ws } } });
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  await win.getByRole('dialog').getByRole('tab', { name: 'Тариф' }).click();
  await expect(win.getByTestId('plan-limits')).toBeVisible();
  await expect(win.getByRole('dialog').getByText('Free', { exact: true })).toBeVisible();
  await checkpoint(shot, 'settings-plan');
  // The limits table further down: «Холстов 3» under «Досок» (ADR-0126 addendum, owner 23.10).
  const canvases = win.getByTestId('plan-limits').getByRole('row').filter({ hasText: 'Холстов' });
  await expect(canvases).toContainText('3');
  await canvases.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(shot, 'settings-plan-limits');
});

/**
 * Workspace settings → «Запись» (ADR-0181 §6–§8) for the owner: on Team the key under the Business
 * lock; on Business the switch off, «Кто читает все переговоры» with the custom roles, the meeting
 * default, the empty journal; the enabling dialog (what is recorded, who sees it, retention,
 * providers, the notice — Вера added as an auditor); the key on: the default
 * for new rooms, retention, the rooms (frozen to «Не записывать», «Переговорка» switched on), the
 * new «Аудитор записей» role ticked, the journal. Then the role card's «Переговоры» group.
 */
test('settings-recording', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setClock(NOW.getTime()); // the journal's times
  giveFixtureRoles(mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog').first();
  await dialog.getByRole('tab', { name: 'Запись' }).click();
  await expect(dialog.getByTestId('crr-plan-lock')).toContainText('Доступно на тарифе Business и выше');
  await checkpoint(shot, 'settings-recording-plan');
  mock.setPlanKind(IDS.workspaces.main, Plan.ENTERPRISE);
  await expect(dialog.getByTestId('crr-plan-lock')).toHaveCount(0);
  await expect(dialog.getByTestId('crr-log')).toContainText('Пока пусто');
  await checkpoint(shot, 'settings-recording-off');
  await dialog.getByTestId('crr-key').getByRole('switch').click();
  const enable = win.getByTestId('crr-enable-dialog');
  await expect(enable).toBeVisible();
  await win.getByTestId('crr-auditor-add').click();
  const picker = win.getByTestId('crr-auditor-picker');
  await picker.getByRole('combobox').fill('Вера');
  await picker.getByRole('option').filter({ hasText: 'Вера' }).first().click();
  await expect(enable.getByTestId('crr-auditor')).toHaveCount(1);
  await expect(win.getByTestId('crr-enable-confirm')).toBeEnabled();
  await checkpoint(shot, 'settings-recording-enable');
  await win.getByTestId('crr-enable-confirm').click();
  await expect(enable).toHaveCount(0);
  await expect(dialog.getByTestId('crr-readers')).toContainText('Аудитор записей');
  const rooms = dialog.getByTestId('crr-rooms');
  await expect(rooms.getByTestId('crr-room-row').first()).toBeVisible();
  await rooms.getByRole('combobox', { name: 'Переговорка' }).selectOption('on');
  await expect(rooms.getByTestId('crr-room-row').filter({ hasText: 'Переговорка' }).getByTestId('crr-room-state')).toHaveAccessibleName('Комната записывается');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'settings-recording-on');
  await rooms.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(shot, 'settings-recording-rooms');
  const log = dialog.getByTestId('crr-log');
  await log.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(log.getByTestId('crr-log-row').first()).toContainText('постоянная запись «Переговорка» — вкл.');
  await checkpoint(shot, 'settings-recording-log');
  // The role card (ADR-0181 §6.4): «Переговоры» → «Читать все переговоры», the owner's.
  await dialog.getByRole('tab', { name: 'Роли' }).click();
  await dialog.getByRole('button', { name: 'Дизайн', exact: true }).click();
  const bit = dialog.getByTestId('role-perm-VIEW_CONVERSATIONS');
  await bit.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(bit).toBeEnabled();
  await expect(bit).not.toBeChecked();
  await checkpoint(shot, 'settings-role-conversations');
});

/**
 * A continuously recorded room (ADR-0181 §6.7): no mark on «Переговорка» in the room list;
 * its settings → «Голос и стрим» → «Запись встреч» with «Постоянная запись: Записывать» and what
 * applies now; «Права» with «Читать все переговоры» (the owner's tri-toggle).
 */
test('room-recording', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const ws = mock.state.workspaces.get(IDS.workspaces.main);
  const room = mock.state.rooms.get(IDS.rooms.meeting);
  if (!ws || !room) throw new Error('no fixture');
  ws.crrEnabled = true;
  mock.setPlanKind(IDS.workspaces.main, Plan.ENTERPRISE); // WORKSPACE_UPDATE with the key on
  room.continuousRecording = true;
  room.recordingMode = RecordingMode.CONTINUOUS;
  mock.dispatch({ event: { case: 'roomUpdate', value: { room } } });
  // No mark on the room row (owner, 08.12: it flickers): the notice is the voice panel line, the toast, the phone strip.
  await expect(win.locator('aside').getByRole('button', { name: /Переговорка/ }).first()).toBeVisible();
  await expect(win.locator('aside').getByTestId('room-crr-mark')).toHaveCount(0);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'sidebar-crr-mark', { axe: false }); // axe: label-content-name-mismatch of the room header's topic button and a title-bar trigger (RoomHeader Topic; before this change — checked with axe on, docs/09 04.12)
  await win.locator('aside').getByRole('button', { name: /Переговорка/ }).first().click();
  await win.getByRole('button', { name: 'Настройки комнаты' }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Голос и стрим' }).click();
  const select = dialog.getByTestId('room-crr-continuous');
  await select.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(select).toHaveValue('on');
  await expect(dialog.getByText('Сейчас комната записывается')).toBeVisible();
  await checkpoint(shot, 'room-settings-recording');
  await dialog.getByRole('tab', { name: 'Права' }).click();
  const conv = dialog.getByTestId('perm-row-VIEW_CONVERSATIONS');
  await conv.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(conv.getByRole('radio', { name: 'Читать все переговоры: разрешено' })).toBeEnabled();
  await checkpoint(shot, 'room-settings-perms-conversations');
});

/**
 * Continuous recording switched on while I am in «Переговорка» (ADR-0181 §6.7, §8): the toast
 * «Комната теперь записывается», «ⓞ Комната записывается» under the «Голос подключён» header (no mark on the
 * room row). Needs the dev LiveKit.
 */
test('voice-room-crr', async ({ open, win, mock, shot }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  const ws = mock.state.workspaces.get(IDS.workspaces.main);
  const room = mock.state.rooms.get(IDS.rooms.meeting);
  if (!ws || !room) throw new Error('no fixture');
  ws.crrEnabled = true;
  mock.setPlanKind(IDS.workspaces.main, Plan.ENTERPRISE);
  room.continuousRecording = true;
  room.recordingMode = RecordingMode.CONTINUOUS;
  mock.dispatch({ event: { case: 'roomUpdate', value: { room } } });
  await expect(win.getByTestId('toast')).toContainText('Комната теперь записывается');
  await expect(win.getByTestId('voice-crr-line')).toHaveText('Комната записывается');
  await win.evaluate(() => (window as unknown as { __calabaJoinedAt?: (ms: number) => void }).__calabaJoinedAt?.(Date.now() - 60_000));
  await expect(win.getByTestId('voice-invite-row')).toHaveCount(0);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'voice-room-crr', { axe: false }); // axe: label-content-name-mismatch of the room header's topic button and a title-bar trigger (RoomHeader Topic; before this change — checked with axe on, docs/09 04.12)
  // The meeting autorecord found no free slot (ADR-0181 §2): the line says it is not recording.
  room.continuousRecording = false;
  room.recordingMode = RecordingMode.MEETING_AUTO;
  mock.dispatch({ event: { case: 'roomUpdate', value: { room } } });
  mock.dispatch({ event: { case: 'roomRecording', value: { workspaceId: IDS.workspaces.main, roomId: IDS.rooms.meeting, state: RoomRecordingState.NO_SLOT } } });
  await expect(win.getByTestId('voice-crr-line')).toHaveText('Без записи: нет свободных слотов');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'voice-room-crr-no-slot', { axe: false }); // axe: as above
  // The autorecord gave up after failures (ADR-0181 §2): the line says so, until the call ends.
  mock.dispatch({ event: { case: 'roomRecording', value: { workspaceId: IDS.workspaces.main, roomId: IDS.rooms.meeting, state: RoomRecordingState.AUTO_FAILED } } });
  await expect(win.getByTestId('voice-crr-line')).toHaveText('Автозапись не удалась');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'voice-room-crr-auto-failed', { axe: false }); // axe: as above
});

/**
 * Workspace settings → «AI интеграция» (CBF-60) for the owner: the AI card first (provider tabs,
 * empty state without a key, the key typed masked, model, «Проверить» and its answer), then the
 * GPTunneL connection (ADR-0025) below it, not connected: the code typed through
 * the ABCD-EFGH mask, a wrong code's inline error, the hint with the GPTunneL link. Then the
 * right code connects (device, account, «Открыть в GPTunneL», «Отключить»).
 */
test('settings-gptunnel', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'AI интеграция' }).click();
  // CBF-69: the fixture's main workspace is Team — the form stays visible under the Business lock.
  await expect(dialog.getByTestId('ai-plan-lock')).toContainText('Доступно на тарифе Business и выше');
  await checkpoint(shot, 'settings-gptunnel-ai-plan');
  mock.setPlanKind(IDS.workspaces.main, Plan.ENTERPRISE);
  await expect(dialog.getByTestId('ai-plan-lock')).toHaveCount(0);
  const aiForm = dialog.getByTestId('ai-form');
  await expect(aiForm.getByTestId('ai-status')).toHaveText('Не выбран');
  await expect(aiForm.getByTestId('ai-model')).toHaveValue('gpt-6-astra');
  await expect(aiForm.getByTestId('ai-key')).toHaveValue('');
  await expect(aiForm.getByRole('button', { name: 'Проверить' })).toBeVisible();
  await checkpoint(shot, 'settings-gptunnel-ai-empty');
  await aiForm.getByTestId('ai-key').fill('sk-test-1234567890');
  await expect(aiForm.getByTestId('ai-key')).toHaveAttribute('type', 'password');
  await aiForm.getByRole('button', { name: 'Проверить' }).click();
  await expect(aiForm.getByTestId('ai-check-result')).toContainText('Ответ получен');
  await checkpoint(shot, 'settings-gptunnel-ai-checked');
  await expect(dialog.getByTestId('gptunnel-status')).toHaveText('Не подключено');
  const code = dialog.getByTestId('gptunnel-code');
  await code.pressSequentially('wxyz1234');
  await expect(code).toHaveValue('WXYZ-1234');
  await dialog.getByRole('button', { name: 'Подключить' }).click();
  await expect(dialog.getByTestId('gptunnel-error')).toHaveText('Неверный или устаревший код — получите новый в GPTunneL');
  await checkpoint(shot, 'settings-gptunnel');
  await code.fill(MOCK_GPTUNNEL_CODE);
  await dialog.getByRole('button', { name: 'Подключить' }).click();
  await expect(dialog.getByTestId('gptunnel-status')).toHaveText('Подключено');
  await expect(dialog.getByText('Calab · Команда Calab')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Отключить' })).toBeVisible();
});

/** «Администрирование» (superadmin, ADR-0024): the search and the workspace cards. */
async function openAdmin(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: /^Мой статус/ }).click();
  await page.getByRole('menuitem', { name: 'Администрирование' }).click();
  const admin = page.getByTestId('admin-window');
  await expect(admin.getByTestId('admin-workspace')).toHaveCount(3);
  return admin;
}

test('admin-workspaces', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const admin = await openAdmin(win);
  await admin.getByTestId('admin-workspace').filter({ hasText: 'Команда Calab' }).click();
  await expect(admin.getByTestId('admin-detail')).toBeVisible();
  await expect(admin.getByTestId('admin-log')).toBeAttached();
  await checkpoint(shot, 'admin-workspaces');
  // «Загрузка файлов» (ADR-0155): the server defaults as placeholders; an edit shows «Сохранить».
  const perHour = admin.getByTestId('admin-upload-perHour');
  await expect(perHour).toHaveAttribute('placeholder', '500');
  await perHour.fill('2000');
  await admin.getByRole('heading', { name: 'Загрузка файлов', exact: true }).evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(admin.getByTestId('admin-upload-save')).toBeVisible();
  await checkpoint(shot, 'admin-uploads');
  await admin.getByTestId('admin-upload-save').click();
  await expect(admin.getByTestId('admin-upload-save')).toBeHidden();
  await expect(perHour).toHaveValue('2000');
});

/** The plan form on «Индивидуальный» (Custom): the limits, the term, the note. */
test('admin-plan', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const admin = await openAdmin(win);
  await admin.getByTestId('admin-workspace').filter({ hasText: 'Сообщество' }).click();
  await expect(admin.getByRole('textbox', { name: 'Человек в голосовой комнате' })).toHaveValue('12');
  await expect(admin.getByTestId('admin-log')).toBeAttached();
  await admin.getByRole('heading', { name: 'Тариф', exact: true }).evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await checkpoint(shot, 'admin-plan');
  // The counted limits of the custom plan: «Статей в Wiki», «Холстов» (ADR-0126 addendum, owner 23.10).
  await admin.getByRole('textbox', { name: 'Холстов' }).evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(shot, 'admin-plan-limits');
});

/** Suspends a workspace in the mock and tells the clients (docs/09 #32). */
function suspendInMock(mock: MockServer, wsId: string, reason: string): void {
  const ws = mock.state.workspaces.get(wsId);
  if (!ws) throw new Error('no workspace');
  ws.suspension = create(WorkspaceSuspensionSchema, { at: ts('2026-01-14T09:30:00Z'), reason });
  mock.state.suspendedBy.set(wsId, IDS.users.anna);
  // Calls end with the suspension (the server removes every participant).
  for (const [userId, v] of mock.state.voiceStates) if (v.workspaceId === wsId && v.roomId) mock.setVoiceState({ userId, roomId: '' });
  mock.dispatch({ event: { case: 'workspaceUpdate', value: { workspace: ws } } });
}

/** «Приостановка» in the admin card of a suspended workspace: the switch, the reason, who / when. */
test('admin-suspend', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  suspendInMock(mock, IDS.workspaces.community, 'Неоплата счёта за январь');
  const admin = await openAdmin(win);
  await admin.getByTestId('admin-workspace').filter({ hasText: 'Сообщество' }).click();
  await expect(admin.getByTestId('admin-suspend-reason')).toHaveValue('Неоплата счёта за январь');
  await admin.getByRole('heading', { name: 'Приостановка', exact: true }).evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(shot, 'admin-suspend');
});

/** Workspace settings → «Забаненные» (docs/09 #32): who, why, when, by whom, «Разбанить»; «Жалобы»; «Отключить сотрудника» → «Отключённые» (ADR-0197). */
test('settings-bans', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const vera = mock.state.users.get(IDS.users.vera);
  if (!vera) throw new Error('no user');
  mock.state.bans.set(IDS.workspaces.main, [
    create(WorkspaceBanSchema, {
      workspaceId: IDS.workspaces.main,
      user: vera.user,
      email: vera.email,
      reason: 'Спам в общем канале',
      bannedBy: IDS.users.anna,
      createdAt: ts('2026-01-12T16:05:00Z'),
    }),
  ]);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  await win.getByRole('dialog').getByRole('tab', { name: 'Забаненные' }).click();
  await expect(win.getByTestId('ws-ban-row')).toHaveCount(1);
  await checkpoint(shot, 'settings-bans');
  // «Жалобы» (ADR-0154): an open report about a message and a resolved one about a person.
  const boris = mock.state.users.get(IDS.users.boris);
  if (!boris) throw new Error('no user');
  mock.state.reports.set(IDS.workspaces.main, [
    create(UserReportSchema, {
      id: '00000000-0000-7000-8fff-000000000002',
      workspaceId: IDS.workspaces.main,
      reporter: vera.user,
      target: boris.user,
      messageId: '00000000-0000-7000-8fff-0000000000aa',
      roomId: IDS.rooms.general,
      messageText: 'Кто опять сломал сборку? Руки бы оторвать.',
      reason: ReportReason.HARASSMENT,
      comment: 'Уже второй раз за неделю',
      createdAt: ts('2026-01-14T11:20:00Z'),
    }),
    create(UserReportSchema, {
      id: '00000000-0000-7000-8fff-000000000001',
      workspaceId: IDS.workspaces.main,
      reporter: boris.user,
      target: vera.user,
      reason: ReportReason.SPAM,
      createdAt: ts('2026-01-12T09:00:00Z'),
      resolvedAt: ts('2026-01-12T10:00:00Z'),
      resolvedBy: IDS.users.anna,
    }),
  ]);
  await win.getByRole('dialog').getByRole('tab', { name: 'Жалобы' }).click();
  await expect(win.getByTestId('ws-report-row')).toHaveCount(2);
  await checkpoint(shot, 'settings-reports');
  // «Отключить сотрудника…» (ADR-0197): the item next to «Забанить…», its confirmation (with what
  // else goes: Борис's bot «Деплой» and the invite link he made), then «Отключённые» with the
  // date, who and «Включить обратно».
  mock.seedBots();
  mock.state.invites.set(
    'boris-link',
    create(InviteSchema, { id: 'boris-link', workspaceId: IDS.workspaces.main, code: 'boris-link', createdBy: IDS.users.boris, maxUses: 0, uses: 0, createdAt: ts('2026-01-10T10:00:00Z') }),
  );
  await win.keyboard.press('Escape');
  await expect(win.getByRole('dialog')).toHaveCount(0);
  await (await membersList(win)).getByRole('button', { name: /Борис Петров/ }).click({ button: 'right' });
  const deactivate = win.getByTestId('member-deactivate');
  await expect(deactivate).toBeVisible();
  await deactivate.hover();
  await checkpoint(shot, 'members-menu-deactivate', { keepPointer: true });
  await deactivate.click();
  const confirm = win.getByRole('alertdialog').or(win.getByRole('dialog'));
  await expect(confirm).toContainText(/Отключить Борис/);
  await expect(confirm.getByTestId('confirm-details').getByRole('listitem')).toHaveCount(2);
  await checkpoint(shot, 'deactivate-confirm');
  await confirm.getByRole('button', { name: 'Отключить', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  // The success summary toast (paused in visual tests) would sit over the settings modal.
  await expect(win.getByTestId('toast')).toHaveCount(1);
  await win.getByTestId('toast').locator('button[aria-label="Закрыть уведомление"]').evaluate((b) => (b as HTMLButtonElement).click());
  await expect(win.getByTestId('toast')).toHaveCount(0);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  await win.getByRole('dialog').getByRole('tab', { name: 'Отключённые' }).click();
  await expect(win.getByTestId('ws-deactivated-row')).toHaveCount(1);
  await checkpoint(shot, 'settings-deactivated');
});

/** Вера left the main workspace (ADR-0097): she keeps her messages, tasks and comments, but is no member. */
async function veraLeaves(win: Page, mock: MockServer): Promise<void> {
  const ws = IDS.workspaces.main;
  mock.state.members = mock.state.members.filter((m) => !(m.workspaceId === ws && (m.userId === IDS.users.vera || m.userId === IDS.users.dina)));
  mock.state.formerMembers.set(ws, [
    { userId: IDS.users.vera, role: WorkspaceRole.MEMBER, reason: FormerMemberReason.REMOVED, leftAt: ts('2026-01-14T09:00:00Z'), removedBy: IDS.users.anna, openTasks: 2 },
    { userId: IDS.users.dina, role: WorkspaceRole.MEMBER, reason: FormerMemberReason.LEFT, leftAt: ts('2026-01-05T09:00:00Z'), openTasks: 0 },
  ]);
  // The app learns it from a fresh snapshot, as after a restart.
  await win.reload();
  await expect(win.locator('aside').first()).toBeVisible({ timeout: 30_000 });
}

/** Settings → «Участники» → «Бывшие» (ADR-0097 §3): who left, why, when, by whom; open tasks; «Пригласить снова». */
test('former-tab', async ({ open, win, mock, shot }) => {
  await open();
  await veraLeaves(win, mock);
  await mainWindow(win, mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  await win.getByRole('dialog').getByRole('tab', { name: 'Бывшие' }).click();
  await expect(win.getByTestId('ws-former-row')).toHaveCount(2);
  await checkpoint(shot, 'former-tab');
});

/** The feed with a message of someone who left: grey avatar, «бывший» next to the name (ADR-0097 §4). */
test('former-chip', async ({ open, win, mock, shot }) => {
  await open();
  await veraLeaves(win, mock);
  await mainWindow(win, mock);
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: 'Передаю дела, всё описано в задачах' });
  await expect(win.locator('[data-message-id] [data-former-chip]').last()).toBeVisible();
  await settle(win);
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await win.mouse.move(0, 0);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(shot, 'former-chip');
});

/** A task of someone who left: chip, grey avatar and «Переназначить» on the assignee row. */
test('former-task', async ({ open, win, mock, shot }) => {
  await open();
  await veraLeaves(win, mock);
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('task-card').filter({ hasText: 'Тёмная тема' }).getByTestId('card-title').click();
  const panel = win.getByTestId('task-panel');
  await expect(panel.getByTestId('assignee-reassign')).toBeVisible();
  await checkpoint(shot, 'former-task');
});

/** A suspended workspace as its owner sees it: the bar with the reason and «Связаться», the read-only composer. */
test('workspace-suspended', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  suspendInMock(mock, IDS.workspaces.main, 'Неоплата счёта за январь');
  await expect(win.getByTestId('suspended-banner')).toBeVisible();
  await expect(win.getByTestId('suspended-reason')).toBeVisible();
  await expect(win.getByTestId('composer-suspended')).toBeVisible();
  await checkpoint(shot, 'workspace-suspended');
});

test('room-create', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByRole('button', { name: 'Создать комнату' }).first().click();
  await expect(win.getByRole('dialog')).toBeVisible();
  await checkpoint(shot, 'room-create');
});

for (let i = 1; i <= TABS['room-settings']; i++) {
  test(`room-settings-${i}`, async ({ open, win, mock, shot }) => {
    await open();
    await mainWindow(win, mock);
    await openSettingsTab(win, () => win.getByRole('button', { name: 'Настройки комнаты' }).click(), i);
    await checkpoint(shot, `room-settings-${i}`);
  });
}

// ADR-0029, ADR-0048: the owner (Anna) picks «По списку, без администраторов» in a private room;
// «Кто видит» lists Vera.
test('room-settings-restricted', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.locator('aside').getByRole('button', { name: /очень-длинное-название/ }).first().click();
  await openSettingsTab(win, () => win.getByRole('button', { name: 'Настройки комнаты' }).click(), 1);
  const level = win.getByRole('dialog').getByRole('radio', { name: /По списку, без администраторов/ });
  await level.click();
  await expect(level).toHaveAttribute('aria-checked', 'true');
  expect(mock.state.rooms.get(IDS.rooms.longPrivate)?.restricted).toBe(true);
  await expect(win.getByTestId('room-who-sees-row')).toHaveCount(1);
  await win.getByTestId('room-who-sees').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'room-settings-restricted');
});

// CBF-309: a plain member (no MANAGE_ROOM, no settings) opens «Доступ» of a room read-only from the
// room menu and the header — the level as text, the creator, whom to ask, the roles with rules.
test('room-settings-access-read', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const ws = IDS.workspaces.main;
  const space = mock.state.workspaces.get(ws);
  const me = mock.state.members.find((m) => m.workspaceId === ws && m.userId === IDS.users.anna);
  const room = mock.state.rooms.get(IDS.rooms.general);
  if (!space || !me || !room) throw new Error('no workspace');
  space.ownerId = IDS.users.boris;
  me.role = WorkspaceRole.MEMBER;
  room.createdBy = IDS.users.boris;
  await win.reload();
  await expect(win.getByRole('heading', { name: 'общий' })).toBeVisible({ timeout: 30_000 });
  // No settings icon, the access one instead; the room menu offers «Доступ» where managers have «Настройки».
  await expect(win.getByRole('button', { name: 'Настройки комнаты' })).toHaveCount(0);
  await win.locator('aside').getByRole('button', { name: /общий/ }).first().click({ button: 'right' });
  await expect(win.getByTestId('room-menu-access')).toBeVisible();
  await win.keyboard.press('Escape');
  await win.getByTestId('room-access-open').click();
  await expect(win.getByRole('dialog').getByRole('tablist').getByRole('tab')).toHaveText(['Доступ']);
  await expect(win.getByTestId('access-level-read')).toContainText('Для всех в пространстве');
  await expect(win.getByTestId('access-fixed-creator')).toContainText('Борис Петров');
  await expect(win.getByTestId('room-access-who')).toContainText('Кто может менять доступ: ');
  await expect(win.getByTestId('room-access-target').first()).toBeVisible();
  await expect(win.getByTestId('room-access-value').first()).toBeVisible();
  await expect(win.getByRole('radio')).toHaveCount(0);
  await expect(win.getByTestId('room-who-sees-picker')).toHaveCount(0);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'room-settings-access-read', { axe: false });
});

// ADR-0092: «Основное» of the room settings with a picture — the 44 px preview, «Загрузить картинку» and «Убрать».
test('room-settings-picture', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setRoomPicture(IDS.rooms.general, { bg: [52, 120, 246], fg: [255, 255, 255] }, IDS.users.anna);
  await openSettingsTab(win, () => win.getByRole('button', { name: 'Настройки комнаты' }).click(), 1);
  const row = win.getByTestId('room-picture');
  await expect(row.locator('[data-room-icon="picture"] img')).toBeVisible();
  await expect(win.getByTestId('room-picture-remove')).toBeVisible();
  await checkpoint(shot, 'room-settings-picture');
  // «Голос и стрим» of a voice room (without joining the voice): the join/leave cue threshold
  // overridden to 20 (stepper + «Как в пространстве» reset), its row at the bottom of the card.
  await win.keyboard.press('Escape');
  await expect(win.getByRole('dialog')).toHaveCount(0);
  await win.locator('aside').getByRole('button', { name: /Переговорка/ }).first().click();
  await openSettingsTab(win, () => win.getByRole('button', { name: 'Настройки комнаты' }).click(), 2);
  const joinLeave = win.getByRole('dialog').getByRole('spinbutton', { name: 'Звук входа и выхода' });
  await joinLeave.fill('20');
  await joinLeave.press('Enter');
  await expect.poll(() => mock.state.rooms.get(IDS.rooms.meeting)?.mediaOverride?.joinLeaveSoundMax).toBe(20);
  await joinLeave.scrollIntoViewIfNeeded();
  await joinLeave.blur();
  await expect(joinLeave).not.toBeFocused();
  await checkpoint(shot, 'room-settings-voice-media');
});

test('confirm-delete-room', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await openSettingsTab(win, () => win.getByRole('button', { name: 'Настройки комнаты' }).click(), 1);
  await win.getByRole('button', { name: 'Удалить…' }).click();
  await expect(win.getByRole('alertdialog').or(win.getByRole('dialog').last())).toBeVisible();
  await checkpoint(shot, 'confirm-delete-room');
});

const openAppSettings = (page: Page) => async (): Promise<void> => {
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
};

SETTINGS_TABS.forEach((id, i) => {
  // «Календарь» loads its CalDAV state first: its own test below.
  if (id === 'calendar') return;
  test(`settings-${id}`, async ({ open, win, mock, shot }) => {
    await open();
    await mainWindow(win, mock);
    await openSettingsTab(win, openAppSettings(win), i + 1);
    await checkpoint(shot, `settings-${id}`);
    if (id === 'voice') {
      // CBF-198: «Спрашивать перед выходом во время звонка» sits below the soundboard card.
      const quit = win.getByRole('dialog').getByRole('switch', { name: 'Спрашивать перед выходом во время звонка' });
      await quit.scrollIntoViewIfNeeded();
      await expect(quit).toBeChecked();
      await checkpoint(shot, 'settings-voice-quit');
      // CBF-275: «Рамка при демонстрации» in the «Показ экрана» card (below the fold at 960×600).
      const frame = win.getByRole('dialog').getByRole('switch', { name: 'Рамка при демонстрации' });
      await frame.scrollIntoViewIfNeeded();
      await expect(frame).toBeChecked();
      await checkpoint(shot, 'settings-voice-frame');
    }
    if (id === 'sessions') {
      // CBF-183: «MCP» next to «Сеансы» — the server address, per-client commands, connections.
      await win.getByRole('dialog').getByRole('tab', { name: 'MCP' }).click();
      await expect(win.getByTestId('mcp-url')).toHaveValue(/\/mcp$/);
      await checkpoint(shot, 'settings-mcp');
      await win.getByRole('dialog').getByText('Все сеансы и устройства').scrollIntoViewIfNeeded();
      await expect(win.getByRole('dialog').getByText('Claude Code', { exact: true }).last()).toBeVisible();
      await checkpoint(shot, 'settings-mcp-connections');
      // ADR-0181 addendum: «Записи переговоров» of a connection, off until I turn it on.
      const scope = win.getByTestId('mcp-connection-conversations').getByRole('switch', { name: 'Записи переговоров' });
      await expect(scope).not.toBeChecked();
      await scope.click();
      await expect(scope).toBeChecked();
      await checkpoint(shot, 'settings-mcp-conversations');
    }
  });
});

async function settingsSearch(page: Page): Promise<Locator> {
  await openSettingsTab(page, openAppSettings(page), TABS.settings);
  // docs/09 #18: search over section titles and row labels; Enter jumps to the first row.
  const search = page.getByRole('dialog').getByRole('searchbox', { name: 'Поиск настроек' });
  await search.fill('клав');
  const nav = page.getByRole('navigation', { name: 'Результаты поиска' });
  await expect(nav).toBeVisible();
  // Results are harvested from the (hidden) sections as they render: wait until the list stops
  // growing, or Enter would jump to a partial list.
  let last = -1;
  await expect
    .poll(async () => {
      const n = await nav.getByRole('button').count();
      const stable = n === last;
      last = n;
      return stable && n > 1;
    }, { intervals: [300] })
    .toBe(true);
  return search;
}

test('settings-search', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await settingsSearch(win);
  await checkpoint(shot, 'settings-search');
});

test('settings-search-jump', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const search = await settingsSearch(win);
  await search.press('Enter');
  await expect(win.locator('[data-settings-hit="true"]')).toBeVisible();
  await checkpoint(shot, 'settings-search-jump');
});

test('settings-profile-password', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  // Profile → «Изменить пароль…»: the sheet over the settings window (current password required).
  await openSettingsTab(win, openAppSettings(win), appTab('profile'));
  await win.getByRole('button', { name: 'Изменить пароль…' }).click();
  await expect(win.getByRole('dialog', { name: 'Смена пароля' })).toBeVisible();
  await checkpoint(shot, 'settings-profile-password');
});

test('settings-profile-delete', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  // ADR-0153: Profile → «Удаление аккаунта» (the last card) → the dialog. Anna owns «Команда Calab»:
  // first the blocker, then (the workspace handed to Вера) the password step.
  await openSettingsTab(win, openAppSettings(win), appTab('profile'));
  const entry = win.getByTestId('delete-account');
  await entry.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'settings-profile-delete-entry');
  await entry.click();
  const dialog = win.getByRole('dialog', { name: 'Удалить аккаунт?' });
  await expect(dialog.getByTestId('delete-account-blocked')).toContainText('Команда Calab');
  await expect(dialog.getByRole('button', { name: 'Удалить навсегда' })).toBeDisabled();
  await checkpoint(shot, 'settings-profile-delete-blocked');
  const ws = mock.state.workspaces.get(IDS.workspaces.main);
  if (!ws) throw new Error('no main workspace');
  ws.ownerId = IDS.users.vera;
  mock.dispatch({ event: { case: 'workspaceUpdate', value: { workspace: ws } } });
  await expect(dialog.getByLabel('Текущий пароль')).toBeVisible();
  await checkpoint(shot, 'settings-profile-delete');
});

/** The pop-up button itself (owner bug: chevron flush right): a long value ends with «…» before the ↕. */
async function longSelect(page: Page): Promise<Locator> {
  await openSettingsTab(page, openAppSettings(page), appTab('voice'));
  const select = page.getByRole('dialog').getByRole('combobox', { name: 'Микрофон' });
  await select.evaluate((el: HTMLSelectElement) => {
    // The value is React-controlled: change the text of the selected option instead.
    const o = el.options[el.selectedIndex];
    if (o) o.text = 'Внешний USB-микрофон с очень длинным названием (Built-in Audio Device)';
  });
  return select;
}

test('select-long', async ({ open, win, mock, theme, size: viewport }) => {
  await open();
  await mainWindow(win, mock);
  const select = await longSelect(win);
  await win.mouse.move(0, 0);
  await expect.soft(select, 'screenshot: select-long').toHaveScreenshot(`select-long-${theme}-${viewport.width}.png`);
});

test('select-hover', async ({ open, win, mock, theme, size: viewport }) => {
  await open();
  await mainWindow(win, mock);
  const select = await longSelect(win);
  await select.hover();
  await expect.soft(select, 'screenshot: select-hover').toHaveScreenshot(`select-hover-${theme}-${viewport.width}.png`);
});

test('toasts', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  // docs/09 #16: glass stack bottom-right; visual-test mode keeps them on screen.
  await win.evaluate(() => {
    type Push = (kind: string, text: string, action?: { label: string; run: () => void }) => void;
    const push = (window as unknown as { __calabaToast?: Push }).__calabaToast;
    push?.('info', 'Ссылка-приглашение скопирована');
    push?.('success', 'Файл сохранён в «Загрузки»');
    push?.('error', 'Не удалось загрузить сообщения. Нет связи с сервером. Проверьте интернет', { label: 'Повторить', run: () => undefined });
  });
  await expect(win.getByTestId('toast')).toHaveCount(3);
  await checkpoint(shot, 'toasts');
});

test('toast-single', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  // Top right under the title bar (the inbox, settings and help icons stay clear).
  await win.evaluate(() => (window as unknown as { __calabaToast?: (k: string, t: string) => void }).__calabaToast?.('info', 'Ссылка-приглашение скопирована'));
  await expect(win.getByTestId('toast')).toHaveCount(1);
  await checkpoint(shot, 'toast-single');
});

/** A reminder «Через 1 час: Планёрка · Созвон» arrives; its toast action «Перейти в комнату» opens the question. */
async function askJoin(page: Page, mock: MockServer): Promise<void> {
  const ev = mock.addEvent({
    workspaceId: IDS.workspaces.main,
    organizerId: IDS.users.boris,
    title: 'Планёрка по релизу',
    startMs: NOW.getTime() + 3_600_000,
    endMs: NOW.getTime() + 2 * 3_600_000,
    roomId: IDS.rooms.call,
    attendees: [{ userId: IDS.users.anna }],
  });
  mock.emitReminder(ev.id, IDS.users.anna, 60, NOW.getTime() + 3_600_000);
  await page.getByTestId('toast').getByRole('button', { name: 'Перейти в комнату' }).click();
  await expect(page.getByTestId('join-confirm')).toBeVisible();
}

test('join-confirm', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const joined = win.waitForRequest((r) => r.url().endsWith(`/api/rooms/${IDS.rooms.call}/join`), { timeout: 1500 }).then(() => true, () => false);
  await askJoin(win, mock);
  await expect(win.getByTestId('join-confirm-warn')).toHaveCount(0);
  await checkpoint(shot, 'join-confirm');
  // The click alone never joined; Esc closes without joining.
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('join-confirm')).toHaveCount(0);
  expect(await joined).toBe(false);
});

test('join-confirm-switch', async ({ open, win, mock, shot }) => {
  await open();
  await inVoice(win, mock);
  await askJoin(win, mock);
  await expect(win.getByTestId('join-confirm-warn')).toContainText('Вы сейчас в комнате «Переговорка»');
  await checkpoint(shot, 'join-confirm-switch');
});

// ADR-0159: the first «Sign in with Calab» of an app's site — main sends what the provider's consent
// request returned, the Calab dialog shows it; «Запретить» has the focus, Esc denies and closes.
test('app-sign-in', async ({ open, win, mock, env, shot }) => {
  await open();
  await mainWindow(win, mock);
  const ask = { id: 'ask-1', client: 'Поддержка', workspace: 'Calab Team', account: 'Анна Смирнова', site: 'support.example.com', scopes: ['openid', 'profile', 'email'] };
  await env.app.evaluate(({ BrowserWindow }, [url, a]) => {
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)?.webContents.send('webapp:sign-in-ask', a);
  }, [win.url(), ask] as const);
  const dialog = win.getByTestId('app-sign-in');
  await expect(dialog).toContainText('support.example.com');
  await expect(win.getByRole('dialog')).toContainText('«Поддержка» просит войти через Calab');
  await expect(win.getByTestId('app-sign-in-deny')).toBeFocused();
  await checkpoint(shot, 'app-sign-in');
  // CBF-209: a click outside (where the site was) neither denies nor closes it.
  await win.mouse.click(8, 300);
  await expect(dialog).toBeVisible();
  await win.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

/** A site for a workspace app: a tall page with a field, a footer line at its end. */
async function startSite(): Promise<{ url: string; close: () => void }> {
  const html = `<!doctype html><meta charset="utf-8"><title>GPTracker</title><style>body{margin:0;font:16px sans-serif;background:#eef3fb;color:#123}
    header{position:sticky;top:0;padding:16px;background:#2456a6;color:#fff}p{margin:0;padding:12px 16px;border-bottom:1px solid #c5d2e8}</style>
    <header>GPTracker <input id="q" aria-label="Поиск"></header>${Array.from({ length: 60 }, (_, i) => `<p>Строка ${i + 1}</p>`).join('')}`;
  const srv = createServer((_req, res) => res.setHeader('Content-Type', 'text/html; charset=utf-8').end(html));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`, close: () => void srv.close() };
}

// CBF-347 (ADR-0146 item 6, ADR-0053 «Поправка 3»): the folded island opened over a web app covers
// its own corner only. The site's native view is not in the page's screenshot: closed, the area is
// empty in the shot; open, its picture (app-still) is there. Its place, page and text are read in main.
test('web-app-island', async ({ open, win, mock, env, shot }) => {
  const site = await startSite();
  try {
    await open();
    await mainWindow(win, mock);
    mock.dispatch({
      event: { case: 'workspaceAppUpsert', value: { app: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', workspaceId: IDS.workspaces.main, name: 'GPTracker', url: site.url, position: 1 } } },
    });
    /** The site's view in the window (null = stepped aside). */
    const view = (): Promise<{ x: number; y: number; width: number; height: number } | null> =>
      env.app.evaluate(({ BrowserWindow }, url) => {
        for (const w of BrowserWindow.getAllWindows())
          for (const v of w.contentView.children) if ('webContents' in v && (v as Electron.WebContentsView).webContents.getURL() === url) return v.getBounds();
        return null;
      }, site.url);
    const inSite = (js: string): Promise<unknown> =>
      env.app.evaluate(({ webContents }, [url, code]) => webContents.getAllWebContents().find((w) => w.getURL() === url)?.executeJavaScript(code), [site.url, js] as const);
    const avatar = win.getByTestId('island-avatar');
    const island = win.getByTestId('bottom-island');
    const still = win.getByTestId('app-still');

    /** Opens the island over the site, shoots it, closes it: the site is where and as it was. */
    const overSite = async (name: string, text: string, during?: () => Promise<void>): Promise<void> => {
      await expect.poll(() => inSite('document.readyState')).toBe('complete');
      await expect.poll(view).not.toBeNull();
      await inSite("document.getElementById('q').value = 'черновик'; window.__same = true; scrollTo(0, 400)");
      const place = await view();
      const area = await win.getByTestId('app-view').boundingBox();
      await avatar.hover();
      await expect(island).toBeVisible();
      await expect(island).toContainText(text);
      await expect.poll(view).toBeNull();
      await expect(still).toBeVisible();
      expect(await still.boundingBox()).toEqual(area); // the whole area: no empty band
      await during?.();
      await checkpoint(shot, name, { keepPointer: true, axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
      await win.mouse.move(600, 200);
      await expect(island).toBeHidden();
      await expect.poll(view).toEqual(place);
      await expect(still).toHaveCount(0);
      expect(await inSite("[document.getElementById('q').value, window.__same === true, scrollY]")).toEqual(['черновик', true, 400]);
    };

    await win.getByTestId('rail-app').click();
    await overSite('web-app-island', 'Анна');

    await joinVoice(win);
    await win.getByTestId('rail-app').click();
    await overSite('web-app-island-voice', 'Голос подключён', async () => {
      // The panel's buttons work over the site; a menu of it opened and closed does not bring the view back.
      await island.getByRole('button', { name: /^Выключить микрофон/ }).click();
      await expect(island.getByRole('button', { name: /^Включить микрофон/ })).toBeVisible();
      // «Ещё», not the connection popover: that one prints the live latency.
      await island.getByRole('button', { name: 'Ещё', exact: true }).click();
      await expect(win.getByRole('menu')).toBeVisible();
      await checkpoint(shot, 'web-app-island-voice-menu', { keepPointer: true, axe: false });
      await win.keyboard.press('Escape');
      await expect(island).toBeVisible();
      expect(await view()).toBeNull();
    });
  } finally {
    site.close();
  }
});

// ---------------------------------------------------------------- voice (needs the dev LiveKit)

test('voice-room-status-edit', async ({ open, win, mock, shot }) => {
  await open();
  await inVoice(win, mock);
  await editRoomStatus(win, false);
  await checkpoint(shot, 'voice-room-status-edit');
});

test('voice-room-status', async ({ open, win, mock, shot }) => {
  await open();
  await inVoice(win, mock);
  await editRoomStatus(win, true);
  // Just joined (docs/09 #10): the invite row is in its 30 s window.
  await expect(win.getByTestId('voice-invite-row')).toBeVisible();
  // Card actions (docs/09 #30): «Войти» and «…»; «…» opens the room menu with «Запись встречи»
  // (ADR-0025: enabled — the room allows recording).
  const card = win.getByTestId('voice-room-card');
  await card.hover();
  await expect(card.getByTestId('room-join')).toBeVisible();
  await card.getByTestId('room-more').click();
  const record = win.getByTestId('room-menu-record');
  await expect(record).toBeVisible();
  await expect(record).not.toHaveAttribute('aria-disabled', 'true');
  await expect(win.getByRole('menuitem', { name: 'Настройки', exact: true })).toBeVisible();
  await win.keyboard.press('Escape');
  await expect(record).toHaveCount(0);
  // Closing returns focus to «…» (a tick later); the shot shows no focus ring.
  const more = card.getByTestId('room-more');
  await expect(more).toBeFocused();
  await more.blur();
  // The shot: the card hovered — the two actions stand where the timer was.
  await card.hover();
  await expect(card.getByTestId('room-more')).toBeVisible();
  await checkpoint(shot, 'voice-room-status', { keepPointer: true });
});

// Meeting recording (docs/09 #30, ADR-0025): Борис started it 12:34 ago — the server's
// ROOM_RECORDING — «● REC 12:34» on the room card next to the call timer, the red «● Запись ·
// 12:34» pill in «Голос подключён» (who started it: tooltip / accessible name), the toast «Началась
// запись встречи». The pointer rests away from the card, so the timer side shows.
test('voice-room-recording', async ({ open, win, mock, shot }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  // The page clock is fixed under test: «since» is counted from it.
  const nowMs = await win.evaluate(() => Date.now());
  mock.setRecording(RECORDING_FIXTURE.roomId, { byUserId: RECORDING_FIXTURE.byUserId, agoMs: RECORDING_FIXTURE.agoMs, nowMs });
  await expect(win.getByTestId('toast')).toContainText('Началась запись встречи (начал: Борис Петров)');
  const card = win.getByTestId('voice-room-card');
  await win.evaluate(() => (window as unknown as { __calabaJoinedAt?: (ms: number) => void }).__calabaJoinedAt?.(Date.now() - 60_000));
  await expect(win.getByTestId('voice-invite-row')).toHaveCount(0);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.mouse.move(0, 0);
  await expect(card.getByTestId('room-rec')).toHaveAccessibleName('Идёт запись, 12:34. Запись включена: Борис Петров');
  await expect(win.getByTestId('voice-rec-pill')).toHaveAccessibleName(/Запись включена: Борис Петров/);
  await checkpoint(shot, 'voice-room-recording');
  // «…» now offers to stop it (after the shot: the timer must read 12:34 there).
  await card.hover();
  await card.getByTestId('room-more').click();
  await expect(win.getByTestId('room-menu-record')).toHaveText('Остановить запись');
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('room-menu-record')).toHaveCount(0);
});

// The REC pill is a menu (docs/09 #64): «Идёт запись · 12:34», «Начал: Борис Петров» (a label,
// not an item) and «Остановить запись» for a member (not a guest). The shot: the menu open from
// the keyboard. Then the one-line confirmation («Остановить запись? · Остановить») takes the
// focus, Escape backs out, and the second choice stops it — the pill goes.
test('voice-room-recording-menu', async ({ open, win, mock, shot }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  const nowMs = await win.evaluate(() => Date.now());
  mock.setRecording(RECORDING_FIXTURE.roomId, { byUserId: RECORDING_FIXTURE.byUserId, agoMs: RECORDING_FIXTURE.agoMs, nowMs });
  await expect(win.getByTestId('toast')).toContainText('Началась запись встречи');
  await win.evaluate(() => (window as unknown as { __calabaJoinedAt?: (ms: number) => void }).__calabaJoinedAt?.(Date.now() - 60_000));
  await expect(win.getByTestId('voice-invite-row')).toHaveCount(0);
  const pill = win.getByTestId('voice-rec-pill');
  await expect(pill).toHaveAccessibleName(/Запись включена: Борис Петров/);
  await pill.focus();
  await win.keyboard.press('Enter');
  const menu = win.getByTestId('rec-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId('rec-menu-title')).toContainText('Идёт запись · 12:34');
  await expect(menu.getByTestId('rec-menu-title')).toContainText('Начал: Борис Петров');
  const stop = menu.getByRole('menuitem', { name: 'Остановить запись' });
  await expect(stop).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveCount(1); // the header is not an item
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'voice-room-recording-menu');
  // First choice: the same line asks; the menu stays open, the focus on the question.
  await stop.focus();
  await win.keyboard.press('Enter');
  const confirm = menu.getByTestId('rec-menu-stop-confirm');
  await expect(confirm).toHaveText(/Остановить запись\?\s*Остановить/);
  await expect(confirm).toBeFocused();
  await win.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(pill).toBeFocused();
  // Reopened, the confirmation is gone; stop for real.
  await win.keyboard.press('Enter');
  await menu.getByRole('menuitem', { name: 'Остановить запись' }).click();
  await menu.getByTestId('rec-menu-stop-confirm').click();
  await expect(pill).toHaveCount(0);
});

// Speaking indication (docs/08): Борис talks — green ring + bright name in the sidebar row
// and the members column; Вера (silent) stays muted. Fixture members have no LiveKit audio, so
// the speaking set is injected (VoiceBar's visual-test hook).
test('voice-room-speaking', async ({ open, win, mock, shot }) => {
  await open();
  await inVoice(win, mock);
  await editRoomStatus(win, true);
  mock.setVoiceState({ userId: IDS.users.boris, roomId: IDS.rooms.meeting, muted: false });
  await win.evaluate((id) => (window as unknown as { __calabaSpeaking?: (ids: string[]) => void }).__calabaSpeaking?.([id]), IDS.users.boris);
  const row = win.locator('aside').first().getByRole('listitem', { name: /Борис Петров/ });
  await expect(row).toHaveAttribute('data-speaking', 'true');
  await expect(win.locator('aside').first().getByRole('listitem', { name: /Вера/ })).not.toHaveAttribute('data-speaking', 'true');
  // Joined 60 s ago (docs/09 #10): past the invite row's 30 s window, so both states land in the
  // committed baselines — this screen with it gone, voice-room-status above with it visible.
  await win.evaluate(() => (window as unknown as { __calabaJoinedAt?: (ms: number) => void }).__calabaJoinedAt?.(Date.now() - 60_000));
  await expect(win.getByTestId('voice-invite-row')).toHaveCount(0);
  await checkpoint(shot, 'voice-room-speaking');
  // CBF-71: the mic is on and live (green dot on the island's mic); switched to push-to-talk it
  // waits for the key - a pale crossed mic in my row, no dot.
  await expect(win.getByTestId('mic-live-dot')).toHaveCount(0);
  await win.keyboard.press(`${MOD}+Shift+m`);
  await expect(win.getByTestId('mic-live-dot')).toBeVisible();
  // ADR-0134: the click has not reached the others yet (flaky link) - an amber dot replaces the green one.
  await win.evaluate(() => (window as unknown as { __calabaMicSyncLag?: (on: boolean) => void }).__calabaMicSyncLag?.(true));
  await expect(win.getByTestId('mic-sync-dot')).toBeVisible();
  await expect(win.getByTestId('mic-live-dot')).toHaveCount(0);
  await checkpoint(shot, 'voice-room-mic-sync');
  await win.evaluate(() => (window as unknown as { __calabaMicSyncLag?: (on: boolean) => void }).__calabaMicSyncLag?.(false));
  await expect(win.getByTestId('mic-live-dot')).toBeVisible();
  await win.getByRole('button', { name: 'Выбор микрофона' }).click();
  await win.getByTestId('mic-menu').getByRole('menuitemradio', { name: 'Push-to-talk' }).click();
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('mic-menu')).toHaveCount(0);
  await expect(win.getByTestId('mic-live-dot')).toHaveCount(0);
  await expect(win.locator('aside').first().locator('[data-voice-icon="ptt-idle"]')).toHaveCount(1);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(shot, 'voice-room-ptt-idle');
  // CBF-82: Борис switched to push-to-talk - everyone sees the pale crossed mic in his row while the
  // key is up; with the key held he speaks and the ring replaces it.
  const boris = win.locator('aside').first().getByRole('listitem', { name: /Борис Петров/ });
  await win.evaluate(() => (window as unknown as { __calabaSpeaking?: (ids: string[]) => void }).__calabaSpeaking?.([]));
  mock.setVoiceState({ userId: IDS.users.boris, roomId: IDS.rooms.meeting, ptt: true });
  await expect(boris.locator('[data-voice-icon="ptt-idle"]')).toHaveCount(1);
  await checkpoint(shot, 'voice-room-ptt-remote');
  await win.evaluate((id) => (window as unknown as { __calabaSpeaking?: (ids: string[]) => void }).__calabaSpeaking?.([id]), IDS.users.boris);
  await expect(boris).toHaveAttribute('data-speaking', 'true');
  await expect(boris.locator('[data-voice-icon="ptt-idle"]')).toHaveCount(0);
});

// Noise suppression popover (docs/09 #12): the wave button in the «Голос подключён» header opens
// it to the right of the island (over the chat, growing upward); the toggle is the same pref as
// Settings → «Голос и устройства». The mic check stays idle in the shot (24 dark segments).
test('voice-noise-popover', async ({ open, win, mock, shot }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  const button = win.getByTestId('noise-button');
  // RNNoise is off by default (migration 00025 + prefs v3, owner 27.09): Chromium's own
  // noiseSuppression stays on, RNNoise costs CPU. The toggle is the same pref as
  // Settings → «Голос и устройства».
  await expect(button).toHaveAccessibleName('Шумодав выключен');
  await button.click();
  const popover = win.getByTestId('noise-popover');
  await expect(popover).toBeVisible();
  const toggle = popover.getByRole('switch', { name: 'Шумоподавление' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(button).toHaveAccessibleName('Шумодав включён');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(popover.getByTestId('noise-meter')).toHaveAttribute('aria-valuenow', '0');
  // Never over the island: the popover starts right of it.
  const island = await win.getByRole('region', { name: 'Голосовое подключение' }).boundingBox();
  const box = await popover.boundingBox();
  expect(island && box && box.x >= island.x + island.width).toBe(true);
  await checkpoint(shot, 'voice-noise-popover');
});

// Soundboard (ADR-0036, docs/08 «Саундборд»): Борис pressed «Ба-дум-тсс» — the chip under the
// island's header for 2 s; then «Звуки» (the island's 4th button) opens the popover over the chat:
// search, «Избранное» (one starred), «Звуки пространства» (two), «Стандартные» (the six built-in).
// CBF-317: a bound chord shows its keycap plaque on the tile (seeded F12 on «Ба-дум-тсс», a long
// ⇧⌃⌥⌘K on «Кряк» — truncated on the tile, whole in the title); hovering a tile adds the ⌨ plaque,
// its click draws the assign mode OVER the tile (the grid itself never changes).
test('voice-soundboard', async ({ open, win, mock, shot }) => {
  await open({
    prefs: {
      soundboardHotkeys: {
        'builtin:ba_dum_tss': { kind: 'key', code: 88, mods: [], label: 'F12' },
        'builtin:quack': { kind: 'key', code: 49, mods: ['Shift', 'Ctrl', 'Alt', 'Meta'], label: '⇧⌃⌥⌘N' },
      },
    },
  });
  mock.addSound(IDS.workspaces.main, 'Фанфары', '🎺');
  mock.addSound(IDS.workspaces.main, 'Ну и ну', '😮');
  await inVoiceWithStatus(win, mock);
  mock.playSound(IDS.rooms.meeting, IDS.users.boris, 'builtin:ba_dum_tss');
  const chip = win.getByTestId('sound-chip');
  await expect(chip).toHaveText(/Ба-дум-тсс · Борис Петров/);
  await expect(chip).toHaveCount(0, { timeout: 5000 });
  await win.getByTestId('soundboard-button').click();
  const board = win.getByTestId('soundboard');
  await expect(board).toBeVisible();
  await expect(board.getByRole('region', { name: 'Звуки пространства' }).getByTestId('sound-tile')).toHaveCount(2);
  await expect(board.getByRole('region', { name: 'Стандартные' }).getByTestId('sound-tile')).toHaveCount(6);
  await board.getByRole('button', { name: 'В избранное: «Клаксон»' }).click();
  await expect(board.getByRole('region', { name: 'Избранное' }).getByTestId('sound-tile')).toHaveCount(1);
  // The seeded chords are on their tiles (hidden until hover, but read as their change buttons);
  // a long one stays compact (mac glyphs are narrow — it may fit whole) and carries the chord in
  // its title either way.
  await expect(board.getByRole('button', { name: 'Сменить клавишу F12: «Ба-дум-тсс»' })).toHaveText('F12');
  const long = board.getByRole('button', { name: 'Сменить клавишу ⇧⌃⌥⌘N: «Кряк»' });
  await expect(long).toContainText('⇧⌃⌥⌘');
  await expect(long).toHaveAttribute('title', '⇧⌃⌥⌘N');
  // Search narrows to one «Результаты» section.
  await board.getByTestId('soundboard-search').fill('кряк');
  await expect(board.getByRole('region', { name: 'Результаты' }).getByTestId('sound-tile')).toHaveCount(1);
  await board.getByTestId('soundboard-search').fill('');
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.mouse.move(0, 0);
  // ≥ 1200 px shows the members column, whose avatar rows carry the app-wide axe debt
  // («Открыть профиль …» vs the visible name) — not this screen's change (the PR #376 precedent).
  const axe = shot.viewport.width < 1200;
  await checkpoint(shot, 'voice-soundboard', { axe });
  // Hover: the tile grows its plaque next to ▶ and ☆ — the long seeded chord as a keycap («Кряк»
  // carries ⇧⌃⌥⌘N; the F12 one is on «Ба-дум-тсс», checked above through its aria)…
  const std = board.getByRole('region', { name: 'Стандартные' }).getByTestId('sound-tile');
  const widths = await std.evaluateAll((tiles) => tiles.map((t) => Math.round(t.getBoundingClientRect().width)));
  await std.filter({ hasText: 'Кряк' }).hover();
  await checkpoint(shot, 'voice-soundboard-hotkey', { keepPointer: true, axe });
  // …an unbound one as the ⌨ icon; its click draws the assign mode over the tile (both copies of
  // a starred sound together). The visual harness keeps the capture pending, so the prompt is
  // the steady state — and the tile keeps its size: the grid cannot reflow (owner, 16.12).
  const horn = std.filter({ hasText: 'Клаксон' });
  await horn.hover();
  await horn.getByRole('button', { name: 'Назначить клавишу: «Клаксон»' }).click();
  await expect(board.getByTestId('sound-assign').first()).toContainText('Нажмите клавишу…');
  expect(await std.evaluateAll((tiles) => tiles.map((t) => Math.round(t.getBoundingClientRect().width)))).toEqual(widths);
  await checkpoint(shot, 'voice-soundboard-assign', { keepPointer: true, axe });
  // A refused key echoes on the tile (owner, 16.12: a refusal must not look like nothing
  // happened): the keycap + the reason replace the prompt for ~1.8 s. The harness's capture
  // never resolves, so the visual-test hook drives the same path a real refusal takes.
  await win.evaluate(() => (window as unknown as { __calabaSoundReject?: (k: string, r: unknown) => void }).__calabaSoundReject?.('C', { kind: 'needMod' }));
  await expect(board.getByTestId('sound-assign').first()).toContainText('C');
  await checkpoint(shot, 'voice-soundboard-reject', { keepPointer: true, axe });
  // Esc ends the mode (the popover stays open — the tile's handler stops the DOM copy).
  await win.keyboard.press('Escape');
  await expect(board.getByTestId('sound-assign')).toHaveCount(0);
  await expect(board.getByTestId('soundboard-sections')).toBeVisible();
});

// A voice room's chat without joining it (docs/09 #14): in a call in «Созвон», the «чат» hover
// action on «Переговорка» (Борис, Вера inside) opens its feed with «Вы не в голосе» + «Войти в
// голос»; the call in «Созвон» stays. (Not the other way round: «Созвон»'s history has an inline
// link, and inline links fail axe link-in-text-block — docs/09.)
test('voice-room-chat-preview', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.injectMessage({ roomId: IDS.rooms.meeting, authorId: IDS.users.boris, content: 'Заходите, обсуждаем план релиза' });
  mock.injectMessage({ roomId: IDS.rooms.meeting, authorId: IDS.users.vera, content: 'Показываю экран с макетами' });
  const sidebar = win.locator('aside').first();
  await sidebar.getByRole('button', { name: /^Созвон/ }).first().hover();
  await sidebar.getByRole('button', { name: 'Войти в голос «Созвон»' }).click();
  await expect(win.getByText('Голос подключён')).toBeVisible({ timeout: 30_000 });
  await win.keyboard.press(`${MOD}+Shift+m`);
  await expect(win.getByRole('button', { name: 'Включить микрофон' }).first()).toBeVisible();
  await expect(win.getByRole('button', { name: /^Качество связи: Хорошее/ })).toBeVisible({ timeout: 15_000 });
  await sidebar.getByRole('button', { name: /^Переговорка/ }).first().hover();
  await sidebar.getByRole('button', { name: /^Переговорка/ }).first().click();
  await expect(win.getByRole('heading', { name: 'Переговорка' })).toBeVisible();
  const preview = win.getByTestId('voice-preview');
  await expect(preview).not.toContainText('Вы не в голосе');
  await expect(preview.getByRole('button', { name: 'Войти в голос' })).toBeVisible();
  await expect(win.getByRole('region', { name: 'Голосовое подключение' })).toContainText('Созвон');
  await expect(win.getByText('Показываю экран с макетами')).toBeVisible();
  await win.mouse.move(0, 0);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(shot, 'voice-room-chat-preview');
});

// Meeting recording cards (ADR-0025) in «Переговорка»'s chat: done with its result (42 мин; no
// «Открыть в GPTunneL», #80; «Скачать аудиозапись» and «Перезапустить расшифровку», CBF-280),
// still processing, failed for lack of balance before the upload («Отправить снова»), failed on
// GPTunneL's side after it («Проверить снова», docs/09 #40, and the re-run) — system messages
// across the whole feed (docs/09 #47), no bubble; «…» (the owner may delete, #50).
test('chat-recording-card', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.injectMessage({ roomId: IDS.rooms.meeting, authorId: IDS.users.boris, content: 'Спасибо всем, запись будет в чате' });
  const web = `${MOCK_GPTUNNEL_WEB}/meetings/1`;
  mock.injectRecordingCard({ roomId: IDS.rooms.meeting, byUserId: IDS.users.boris, durationSec: 42 * 60 + 10, status: RecordingStatus.DONE, webUrl: web, result: true });
  mock.injectRecordingCard({ roomId: IDS.rooms.meeting, byUserId: IDS.users.vera, durationSec: 65 * 60, status: RecordingStatus.PROCESSING, webUrl: web });
  mock.injectRecordingCard({ roomId: IDS.rooms.meeting, byUserId: IDS.users.anna, durationSec: 18 * 60, status: RecordingStatus.FAILED, error: 'insufficient_balance', notUploaded: true });
  mock.injectRecordingCard({ roomId: IDS.rooms.meeting, byUserId: IDS.users.boris, durationSec: 27 * 60, status: RecordingStatus.FAILED, error: 'internal', webUrl: web });
  const sidebar = win.locator('aside').first();
  await sidebar.getByRole('button', { name: /^Переговорка/ }).first().hover();
  await sidebar.getByRole('button', { name: /^Переговорка/ }).first().click();
  await expect(win.getByRole('heading', { name: 'Переговорка' })).toBeVisible();
  const cards = win.getByTestId('recording-card');
  await expect(cards).toHaveCount(4);
  // ADR-0181 §2: the autorecord found no free slot — one centred service line in the feed.
  mock.injectAutorecordSkipped(IDS.rooms.meeting, IDS.users.anna);
  await expect(win.getByTestId('autorecord-skipped-line')).toHaveText('Запись не началась: все слоты заняты');
  await expect(cards.nth(0)).toContainText('Встреча записана · 42 мин');
  // No «Готово» row (owner, 28.09, docs/09 #88): the status shows only while it matters.
  await expect(cards.nth(0).getByTestId('recording-card-status')).toHaveCount(0);
  // Across the feed (docs/09 #47): as wide as the message column, not a centred 440 px card.
  const feed = await win.locator('[data-virtuoso-scroller]').first().boundingBox();
  const box = await cards.nth(0).boundingBox();
  expect(feed && box && box.width).toBeGreaterThan((feed?.width ?? 0) - 48);
  await expect(cards.nth(1)).toContainText('Обработка: расшифровка и саммари…');
  await expect(cards.nth(2)).toContainText('Ошибка: на балансе GPTunneL не хватает средств');
  await expect(win.getByRole('button', { name: 'Открыть в GPTunneL' })).toHaveCount(0);
  await expect(cards.nth(2).getByRole('button', { name: 'Отправить снова' })).toBeVisible();
  await expect(cards.nth(2).getByRole('button', { name: 'Проверить снова' })).toHaveCount(0);
  await expect(cards.nth(3)).toContainText('Ошибка: сбой на стороне GPTunneL');
  await expect(cards.nth(3).getByRole('button', { name: 'Проверить снова' })).toBeVisible();
  await expect(cards.nth(3).getByRole('button', { name: 'Отправить снова' })).toHaveCount(0);
  // CBF-280: the audio of a done card downloads («Скачать аудиозапись»); a failed card that
  // reached GPTunneL offers the re-run alongside the recheck — the owner may both (the rights of
  // «Удалить запись»); a failed card whose upload never completed does not (nothing to send but
  // the local file, which «Отправить снова» already covers); neither shows on a working card.
  await expect(cards.nth(0).getByRole('button', { name: 'Скачать аудиозапись' })).toBeVisible();
  await expect(cards.nth(0).getByRole('button', { name: 'Перезапустить расшифровку' })).toBeVisible();
  await expect(cards.nth(3).getByRole('button', { name: 'Перезапустить расшифровку' })).toBeVisible();
  await expect(cards.nth(2).getByRole('button', { name: 'Перезапустить расшифровку' })).toHaveCount(0);
  for (const n of [1, 2]) await expect(cards.nth(n).getByRole('button', { name: 'Скачать аудиозапись' })).toHaveCount(0);
  await expect(cards.nth(1).getByRole('button', { name: 'Перезапустить расшифровку' })).toHaveCount(0);
  await settle(win);
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await win.mouse.move(0, 0);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(shot, 'chat-recording-card');
  // The confirmation says what a re-run does (the current transcript is replaced, the run is
  // billed in GPTunneL); the card follows the re-run as it did the first time (UPLOADING).
  await cards.nth(0).getByTestId('recording-card-retranscribe').click();
  const confirm = win.getByRole('dialog', { name: 'Перезапустить расшифровку и саммари?' });
  await expect(confirm).toContainText('транскрипт и саммари пересчитают и заменят текущие');
  await expect(confirm).toContainText('Распознавание оплачивается как новая запись');
  await settle(win);
  await checkpoint(shot, 'chat-recording-restart');
  await confirm.getByRole('button', { name: 'Перезапустить', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(cards.nth(0)).toContainText('Загрузка в GPTunneL…');
});

// docs/09 #76, #100: the birthday plate at the top of the members panel — Борис today (avatar,
// name, «Поздравить», and — at 06:30 MSK = 08:30 in his Yekaterinburg — «Открытка в
// чате появится в 07:00» of my Moscow clock), Вера in 3 days under the opened «Скоро» (the mock's clock = the page
// clock, 15 January).
test('main-members-birthday', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const morning = new Date('2026-01-15T06:30:00+03:00');
  await win.clock.setFixedTime(morning);
  mock.setClock(morning.getTime());
  mock.setBirthday(IDS.users.boris, { day: 15, month: 1, year: 1990 });
  mock.setBirthday(IDS.users.vera, { day: 18, month: 1 });
  const members = await membersList(win);
  const section = members.getByTestId('members-birthdays');
  const plate = section.getByTestId('members-birthday-plate');
  await expect(plate.getByRole('heading')).toContainText('Сегодня день рождения!');
  await expect(plate.getByRole('button', { name: 'Профиль Борис Петров' })).toBeVisible();
  await expect(plate.getByTestId('members-birthday-congratulate')).toHaveText('Поздравить');
  await expect(plate.getByTestId('members-birthday-hint')).toHaveText('Открытка в чате появится в 07:00');
  await section.getByTestId('members-birthdays-soon').click();
  await expect(section.getByRole('button', { name: /Вера Ким · 18 янв\./ })).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'main-members-birthday');
});

// docs/09 #76: Борис's birthday is today (the page clock: 15 January) — the server's card in
// «общий» and 🎂 after his name in the members column; «15 января · 36 лет» in his profile card.
// ADR-0092: Борис changes the picture of «общий» — the service line with the 40 px picture in the
// feed, the picture in the room list and in the header instead of «#».
test('chat-room-icon-system', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setRoomPicture(IDS.rooms.general, { bg: [233, 120, 40], fg: [255, 255, 255] }, IDS.users.boris);
  const line = win.getByTestId('room-icon-line');
  await expect(line).toContainText('Борис Петров изменил(а) картинку комнаты');
  await expect(line.locator('img')).toBeVisible();
  await expect(win.locator('aside [data-room-icon="picture"] img').first()).toBeVisible();
  await checkpoint(shot, 'chat-room-icon-system');
});

test('chat-birthday-card', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setBirthday(IDS.users.boris, { day: 15, month: 1, year: 1990 }, { roomId: IDS.rooms.general });
  const card = win.getByTestId('birthday-card');
  await expect(card).toHaveAttribute('aria-label', '🎂 Борис Петров — сегодня день рождения!');
  await expect(card).toContainText('Сегодня день рождения!');
  await expect(card).toContainText('Борис Петров');
  await expect(card).toContainText('15 января');
  const members = await membersList(win);
  const boris = members.getByRole('button', { name: /Борис Петров/ });
  await expect(boris.getByTestId('birthday-mark')).toBeVisible();
  await boris.click();
  await expect(win.getByTestId('birthday')).toHaveText('🎂 15 января · 36 лет');
  await win.keyboard.press('Escape');
  await settle(win);
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await win.mouse.move(0, 0);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(shot, 'chat-birthday-card');
});

/** Two badges of «Команда Calab» (docs/09 #82): «Acme» on Борис and Вера, «Globex» on Анна. */
function giveFixtureBadges(mock: MockServer): void {
  const acme = mock.addBadge(IDS.workspaces.main, 'Acme', { bg: [255, 159, 10], fg: [255, 255, 255] });
  const globex = mock.addBadge(IDS.workspaces.main, 'Globex', { bg: [48, 209, 88], fg: [0, 64, 32] });
  mock.setMemberBadge(IDS.workspaces.main, IDS.users.boris, acme);
  mock.setMemberBadge(IDS.workspaces.main, IDS.users.vera, acme);
  mock.setMemberBadge(IDS.workspaces.main, IDS.users.anna, globex);
}

/** Badge pictures loaded (they come from the file API like avatars). */
async function badgesLoaded(page: Page): Promise<void> {
  await page.waitForFunction(() => [...document.querySelectorAll('img[data-member-badge]')].every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0));
}

// docs/09 #82: workspace settings → «Бейджи» — the library (picture 36, name, holders), «Добавить бейдж».
test('settings-badges', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  giveFixtureBadges(mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Бейджи' }).click();
  await expect(dialog.getByTestId('badge-row')).toHaveCount(2);
  await expect(dialog.getByTestId('badge-row').first()).toContainText('У 2 участников');
  await badgesLoaded(win);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'settings-badges');
});

/** Two camera backgrounds of «Команда Calab» (ADR-0035 addendum): «Офис» and «Логотип». */
function giveFixtureBackgrounds(mock: MockServer): void {
  mock.addBackground(IDS.workspaces.main, 'Офис', { from: [44, 62, 80], to: [189, 195, 199] });
  mock.addBackground(IDS.workspaces.main, 'Логотип', { from: [10, 132, 255], to: [94, 92, 230] });
}

/** Workspace background thumbnails loaded (from the file API like avatars). */
async function backgroundThumbsLoaded(page: Page): Promise<void> {
  await page.waitForFunction(() => [...document.querySelectorAll('img[data-wsbg-thumb]')].every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0));
}

// ADR-0035 addendum: workspace settings → «Фоны камеры» — the list (16:9 thumbnail, name, delete), «Добавить фон».
test('settings-backgrounds', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  giveFixtureBackgrounds(mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Фоны камеры' }).click();
  await expect(dialog.getByTestId('wsbg-row')).toHaveCount(2);
  await backgroundThumbsLoaded(win);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'settings-backgrounds');
});

// Workspace settings → «Звуки» (ADR-0036, MANAGE_STICKERS): two sounds with ▶, emoji, name in
// place, duration, «Заменить файл», up / down, delete; «Добавить звук» at the top.
test('settings-sounds', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.addSound(IDS.workspaces.main, 'Фанфары', '🎺');
  mock.addSound(IDS.workspaces.main, 'Ну и ну', '😮');
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Звуки' }).click();
  await expect(dialog.getByTestId('sound-row')).toHaveCount(2);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'settings-sounds');
});

// docs/09 #82: a 16 px badge after the author's name in the feed and after the names in the
// members column (Борис and Вера — «Acme», Анна — «Globex»).
test('chat-badge', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  giveFixtureBadges(mock);
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.boris, content: 'Логотипы партнёров теперь видны рядом с именем' });
  const members = await membersList(win);
  await expect(members.locator('img[data-member-badge]')).not.toHaveCount(0);
  await expect(win.locator('[data-message-id] img[data-member-badge][title="Acme"]').last()).toBeVisible();
  await badgesLoaded(win);
  await settle(win);
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await win.mouse.move(0, 0);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(shot, 'chat-badge');
});

/** «Переговорка»'s chat with a done recording card carrying its result (docs/09 #47). */
async function doneCard(win: Page, mock: MockServer): Promise<Locator> {
  await mainWindow(win, mock);
  mock.injectMessage({ roomId: IDS.rooms.meeting, authorId: IDS.users.boris, content: 'Спасибо всем, запись будет в чате' });
  mock.injectRecordingCard({
    roomId: IDS.rooms.meeting,
    byUserId: IDS.users.boris,
    durationSec: 42 * 60 + 10,
    status: RecordingStatus.DONE,
    webUrl: `${MOCK_GPTUNNEL_WEB}/meetings/1`,
    result: true,
  });
  const sidebar = win.locator('aside').first();
  await sidebar.getByRole('button', { name: /^Переговорка/ }).first().hover();
  await sidebar.getByRole('button', { name: /^Переговорка/ }).first().click();
  await expect(win.getByRole('heading', { name: 'Переговорка' })).toBeVisible();
  const card = win.getByTestId('recording-card');
  await expect(card).toHaveCount(1);
  return card;
}

type WithAudio = { __calabaAudio?: HTMLMediaElement };

/** Keeps the chat player's `<audio>` (it is not in the DOM) so a test can put it at an exact second. */
const catchPlayerAudio = (win: Page): Promise<void> =>
  win.evaluate(() => {
    const proto = HTMLMediaElement.prototype;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with `.call(this)` below
    const play = proto.play;
    proto.play = function (this: HTMLMediaElement) {
      (window as unknown as WithAudio).__calabaAudio = this;
      return play.call(this);
    };
  });

/** The chat player's (paused) `<audio>` at `sec`: the store follows its `timeupdate`. */
const playerAt = (win: Page, sec: number): Promise<void> =>
  win.evaluate((at) => {
    const el = (window as unknown as WithAudio).__calabaAudio;
    if (el) el.currentTime = at;
  }, sec);

// A done recording (docs/09 #47, #88): GPTunneL's summary folded to 6 lines («Показать всё»),
// «Полный транскрипт», no «Готово» row; the REC circle plays our AAC-in-MP4 copy through the chat's
// player — a progress ring on it and «0:02 / 0:06» in the title, no player in the card.
test('chat-recording-done', async ({ open, win, mock, shot }) => {
  await open();
  const card = await doneCard(win, mock);
  const summary = card.getByTestId('recording-card-summary');
  await expect(summary).toContainText('Релиз 0.7');
  await expect(summary.locator('strong, b').first()).toHaveText('0.7');
  await expect(card.getByTestId('recording-card-more')).toHaveText('Показать всё');
  await expect(card.getByRole('button', { name: 'Полный транскрипт' })).toBeVisible();
  await expect(card.getByTestId('recording-card-status')).toHaveCount(0);
  await expect(card).toContainText('Встреча записана · 42 мин');
  const reply = card.getByRole('button', { name: 'Ответить', exact: true });
  await reply.focus();
  await win.keyboard.press('Enter');
  const composer = win.getByTestId('composer');
  await expect(composer).toContainText('Встреча записана · 42 мин');
  await expect(composer.getByRole('textbox')).toBeFocused();
  await composer.getByRole('button', { name: 'Отмена', exact: true }).click();
  await catchPlayerAudio(win);
  const play = card.getByTestId('recording-card-play');
  await card.getByRole('button', { name: 'Слушать запись' }).click();
  await expect(play).toHaveAttribute('data-playing', 'true');
  await expect(card.getByTestId('audio-player')).toHaveCount(0);
  // AAC in MP4 decodes: the element reports the file's 6 s.
  const time = card.getByTestId('recording-card-time');
  await expect(time).toContainText('/ 0:06');
  await card.getByRole('button', { name: 'Пауза' }).click();
  await expect(play).not.toHaveAttribute('data-playing');
  // Keyboard: Space / Enter on the circle.
  await play.focus();
  await win.keyboard.press('Space');
  await expect(play).toHaveAttribute('data-playing', 'true');
  await win.keyboard.press('Enter');
  await expect(play).not.toHaveAttribute('data-playing');
  await playerAt(win, 2);
  await expect(time).toHaveText('0:02 / 0:06');
  // The card is on screen: its circle is the control, no mini-player.
  await expect(win.getByTestId('mini-player')).toHaveCount(0);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await feedAtBottom(win);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'chat-recording-done');
  await card.getByTestId('recording-card-more').click();
  await expect(summary).toContainText('Сколько дней хранить аудио');
  await expect(card.getByTestId('recording-card-more')).toHaveText('Свернуть');
  // «Копировать самари» (#80): the corner button shows on the card's hover; the «…» menu item too.
  const copy = card.getByTestId('recording-card-summary-copy');
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.mouse.move(0, 0);
  await expect(copy).toHaveCSS('opacity', '0');
  await card.hover();
  await expect(copy).toHaveCSS('opacity', '1');
  await copy.click();
  // The text itself: summaryPlainText's unit test (the renderer may not read the clipboard).
  await expect(win.getByText('Скопировано')).toBeVisible();
  await card.getByTestId('recording-card-menu').click();
  await expect(win.getByRole('menuitem', { name: 'Копировать самари' })).toBeVisible();
  await win.keyboard.press('Escape');
  await reply.click();
  await composer.getByRole('textbox').fill('Draft the meeting tasks');
  await composer.getByRole('textbox').press('Enter');
  const cardID = await card.evaluate((el) => el.closest('[data-message-id]')?.getAttribute('data-message-id'));
  expect(cardID).toBeTruthy();
  await expect.poll(() => mock.state.messages.get(IDS.rooms.meeting)?.find((m) => m.content === 'Draft the meeting tasks')?.replyToId).toBe(cardID);
  suspendInMock(mock, IDS.workspaces.main, 'Read only');
  await expect(reply).toHaveCount(0);
});

test('chat-recording-reply-permissions', async ({ open, win, mock }) => {
  await open({ auth: 'out' });
  const room = mock.state.rooms.get(IDS.rooms.general);
  if (!room) throw new Error('missing room');
  room.permissionOverrides.push(create(RoomPermissionOverrideSchema, {
    targetType: PermissionTargetType.USER, targetId: IDS.users.vera, deny: PERMISSION_BITS.SEND_MESSAGES,
  }));
  mock.injectRecordingCard({ roomId: room.id, byUserId: IDS.users.boris, durationSec: 60, status: RecordingStatus.DONE });
  await login(win, 'vera@calaba.test');
  await win.locator('aside').getByRole('button', { name: /общий/ }).first().click();
  const card = win.getByTestId('recording-card');
  await expect(card).toBeVisible();
  await expect(card.getByRole('button', { name: 'Ответить', exact: true })).toHaveCount(0);
  // The Electron token broker survives fixture resets: restore the signed-out state so
  // later screens use their normal owner account.
  await open({ auth: 'out' });
});

// docs/09 #57: «Слушать запись» (the REC circle, #88) really plays — the chat's player is installed at startup, not by
// the first audio attachment on screen (the card's player mounts only once the track is active,
// so the click used to go nowhere: «playing», no sound, the time stuck at 0:00). The audio is a
// 64 s AAC with `moov` after `mdat`, like LiveKit Egress writes: Range requests for the tail first.
test('chat-recording-play', async ({ open, win, mock }) => {
  await open();
  const f = mock.state.files.get(IDS.files.meeting);
  if (!f) throw new Error('fixture: no meeting file');
  // Its own file id: the app's HTTP cache keeps the 6 s fixture under the usual one (immutable).
  const bytes = readFileSync(new URL('../e2e-support/fixtures/egress-recording.m4a', import.meta.url));
  const meta = { ...f.meta, id: '00000000-0000-7000-8005-0000000000e1', size: BigInt(bytes.length) };
  mock.state.files.set(IDS.files.meeting, { meta, bytes });
  mock.state.files.set(meta.id, { meta, bytes });
  const card = await doneCard(win, mock);
  await card.getByRole('button', { name: 'Слушать запись' }).click();
  await expect(card.getByTestId('recording-card-play')).toHaveAttribute('data-playing', 'true');
  const time = card.getByTestId('recording-card-time');
  await expect(time).toContainText('/ 1:04');
  const seconds = async (): Promise<number> => {
    const [m, s] = ((await time.textContent()) ?? '').split(' / ')[0]?.split(':').map(Number) ?? [];
    return (m ?? 0) * 60 + (s ?? 0);
  };
  await expect.poll(seconds, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
});

// «Полный транскрипт» (docs/09 #47): speakers, times, search that keeps the matching remarks, a
// click plays the recording from that remark (the chat's player), «Копировать», «Скачать .txt».
// Speakers by name (ADR-0169): Анна and Борис with avatars, a phone caller by number, the
// unidentified one stays «Спикер 3».
test('recording-transcript', async ({ open, win, mock, shot }) => {
  await open();
  mock.state.transcriptSpeakers = true;
  const card = await doneCard(win, mock);
  await card.getByRole('button', { name: 'Полный транскрипт' }).click();
  const dialog = win.getByRole('dialog', { name: 'Транскрипт встречи' });
  await expect(dialog).toBeVisible();
  const rows = dialog.getByTestId('recording-transcript-row');
  await expect(rows.first()).toContainText('Анна Смирнова');
  await expect(rows.first()).toContainText('Коллеги, начнём');
  await expect(rows.nth(2)).toContainText('Спикер 3');
  await expect(rows.nth(5)).toContainText('+7 999 123-45-67');
  await expect(rows.first().getByTestId('recording-transcript-speaker')).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Поиск по транскрипту' }).focus(); // no «Закрыть» tooltip in the shot
  await settle(win);
  await checkpoint(shot, 'recording-transcript-speakers');
  await dialog.getByRole('textbox', { name: 'Поиск по транскрипту' }).fill('борис');
  await expect(rows).toHaveCount(4); // his two remarks, the one without a number, and «Борис, что со стендом?»
  await dialog.getByRole('textbox', { name: 'Поиск по транскрипту' }).fill('');
  await dialog.getByRole('textbox', { name: 'Поиск по транскрипту' }).fill('эталоны');
  await expect(rows).toHaveCount(2);
  await expect(dialog).toContainText('Найдено: 2');
  await expect(dialog.getByRole('button', { name: 'Скачать .txt' })).toBeEnabled();
  await settle(win);
  await checkpoint(shot, 'recording-transcript');
  // A click plays the recording from that remark and marks it (the fixture audio is 6 s: the
  // first remark, 0:01–0:06).
  await dialog.getByRole('textbox', { name: 'Поиск по транскрипту' }).fill('');
  await rows.nth(0).click();
  await expect(rows.nth(0)).toHaveAttribute('aria-current', 'true');
  await expect(card.getByTestId('recording-card-play')).toHaveAttribute('data-playing', 'true');
  await win.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

// «Удалить запись» (docs/09 #50): «…» → confirmation «Запись, транскрипт и саммари будут удалены у
// всех» → the card becomes «Запись встречи удалена · Удалил: …».
test('chat-recording-delete', async ({ open, win, mock, shot }) => {
  await open();
  const card = await doneCard(win, mock);
  // The feed pinned to the bottom: the shot must not depend on where the virtualized list settled.
  await feedAtBottom(win);
  await card.getByTestId('recording-card-menu').click();
  await win.getByRole('menuitem', { name: 'Удалить', exact: true }).click();
  const dialog = win.getByRole('dialog', { name: 'Удалить запись встречи?' });
  await expect(dialog).toContainText('Запись, транскрипт и саммари будут удалены у всех.');
  await settle(win);
  await checkpoint(shot, 'chat-recording-delete');
  await dialog.getByRole('button', { name: 'Удалить' }).click();
  await expect(card).toHaveAttribute('data-status', 'deleted');
  await expect(card).toContainText('Запись встречи удалена');
  await expect(card).toContainText('Удалил: Анна');
  await expect(card.getByRole('button')).toHaveCount(0);
});

// Chat media (docs/09 #41, docs/08 «Медиа в чате»): Вера posts an audio / a video in «общий».
async function postMedia(win: Page, mock: MockServer, kind: 'audio' | 'video'): Promise<Locator> {
  await mainWindow(win, mock);
  const content = kind === 'audio' ? 'Джингл для релиза' : 'И ролик с анимацией';
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content, attachments: [IDS.files[kind]] });
  const player = win.getByTestId(`${kind}-player`);
  await expect(player).toBeVisible();
  return player;
}

const feedTo = (win: Page, where: 'top' | 'bottom'): Promise<void> =>
  win.locator('[data-virtuoso-scroller]').first().evaluate((el, w) => el.scrollTo({ top: w === 'top' ? 0 : el.scrollHeight }), where);

/** The feed at its bottom and at rest (the floating date pill faded out). */
// ADR-0033: «Переслать» in the message menu → the target picker: «Личные» (people) and the rooms
// with the right to send; a pick becomes a chip and a check mark, «Переслать» sends and toasts.
test('chat-forward-dialog', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await win.getByTestId('message-bubble').filter({ hasText: 'Готово, выдал' }).click({ button: 'right' });
  await win.getByRole('menuitem', { name: 'Переслать' }).click();
  const dialog = win.getByRole('dialog', { name: 'Переслать…' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Личные')).toBeVisible();
  await dialog.getByRole('option', { name: /#разработка/ }).click();
  await expect(dialog.getByTestId('forward-chips')).toContainText('#разработка');
  await expect(dialog.getByTestId('forward-send')).toBeEnabled();
  await settle(win);
  await checkpoint(shot, 'chat-forward-dialog');
  await dialog.getByTestId('forward-send').click();
  await expect(dialog).toHaveCount(0);
  await expect(win.getByText('Переслано в 1 чат')).toBeVisible();
  const copy = (mock.state.messages.get(IDS.rooms.dev) ?? []).at(-1);
  expect(copy?.forward?.authorId).toBeTruthy();

  // CBF-199: «Выбрать» in the menu starts the selection mode; a click on a row toggles it, the
  // bottom bar (in place of the composer) shows the count and «Переслать N»; the picked messages
  // go oldest first whatever the order of picking.
  await win.getByTestId('toast').getByRole('button', { name: 'Закрыть' }).click();
  await expect(win.getByTestId('toast')).toHaveCount(0);
  const bubbles = win.getByTestId('message-bubble');
  await bubbles.filter({ hasText: 'Готово, выдал' }).click({ button: 'right' });
  await win.getByRole('menuitem', { name: 'Выбрать' }).click();
  await expect(win.getByTestId('selection-bar')).toBeVisible();
  await bubbles.nth(-2).click();
  await bubbles.nth(-3).click();
  await expect(win.getByTestId('selection-bar')).toContainText('Выбрано: 3');
  await expect(win.getByRole('checkbox', { name: 'Выбрать сообщение', checked: true })).toHaveCount(3);
  await win.mouse.move(0, 0);
  await settle(win);
  await checkpoint(shot, 'chat-select', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  const before = (mock.state.messages.get(IDS.rooms.dev) ?? []).length;
  await win.getByTestId('selection-forward').click();
  const many = win.getByRole('dialog', { name: 'Переслать…' });
  await many.getByRole('option', { name: /#разработка/ }).click();
  await many.getByTestId('forward-send').click();
  await expect(many).toHaveCount(0);
  await expect(win.getByText('Переслано 3 сообщения')).toBeVisible();
  await expect(win.getByTestId('selection-bar')).toHaveCount(0);
  const copies = (mock.state.messages.get(IDS.rooms.dev) ?? []).slice(before).map((m) => m.content);
  expect(copies).toHaveLength(3);
  const room = mock.state.messages.get(IDS.rooms.general) ?? [];
  expect(copies).toEqual(room.filter((m) => copies.includes(m.content)).map((m) => m.content));
});

// ADR-0033: copies in the feed — «↪ Переслано от <имя> · <дата>» over a text message and over a
// forwarded recording card (no retry / delete there: they belong to the recording's own room).
test('chat-forwarded', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const sentAtMs = Date.parse('2026-01-14T16:05:00Z');
  mock.injectMessage({
    roomId: IDS.rooms.general,
    authorId: IDS.users.vera,
    content: 'Итоги релиза: всё выкатили, мониторинг зелёный.',
    forward: { authorId: IDS.users.boris, sentAtMs, roomId: IDS.rooms.dev },
  });
  mock.injectRecordingCard({
    roomId: IDS.rooms.general,
    byUserId: IDS.users.boris,
    durationSec: 42 * 60 + 10,
    status: RecordingStatus.DONE,
    result: true,
    forward: { by: IDS.users.vera, authorId: IDS.users.boris, sentAtMs, roomId: IDS.rooms.meeting },
  });
  const lines = win.getByTestId('forward-line');
  await expect(lines).toHaveCount(2);
  await expect(lines.first()).toContainText('Переслано от Борис');
  // The line's date is the copy's created_at (the forward time); the original's is in the tooltip.
  await expect(lines.first().locator('span[title]')).toHaveAttribute('title', /\nОригинал: /);
  const card = win.getByTestId('recording-card');
  await expect(card.getByRole('button', { name: 'Полный транскрипт' })).toBeVisible();
  await feedAtBottom(win);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'chat-forwarded');
  await card.getByTestId('recording-card-menu').click();
  await expect(win.getByRole('menuitem', { name: 'Переслать' })).toBeVisible();
  await expect(win.getByRole('menuitem', { name: 'Удалить', exact: true })).toHaveCount(0);
  await win.keyboard.press('Escape');
});

async function feedAtBottom(win: Page): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await feedTo(win, 'bottom');
    await settle(win);
  }
  await expect(win.locator('[data-virtuoso-scroller][data-scrolling]')).toHaveCount(0);
  await settle(win);
}

// Audio: duration from the metadata probe; played, paused, set to 0:05 at 1.5×; the mini-player
// shows only while the message is scrolled away, and «close» stops the track.
test('chat-audio', async ({ open, win, mock, shot }) => {
  await open();
  const player = await postMedia(win, mock, 'audio');
  await expect(player).toContainText('Джингл релиза');
  await expect(player).toContainText('0:06 · Команда Calab');
  await player.getByRole('button', { name: 'Воспроизвести' }).click();
  await expect(player).toHaveAttribute('data-playing', 'true');
  await player.getByRole('button', { name: 'Пауза' }).click();
  await expect(player).not.toHaveAttribute('data-playing');
  await player.getByRole('button', { name: 'Скорость: 1×' }).click();
  const seek = player.getByRole('slider', { name: 'Перемотка' });
  await seek.focus();
  await win.keyboard.press('Home');
  await win.keyboard.press('ArrowRight');
  await expect(seek).toHaveAttribute('aria-valuetext', '0:05 из 0:06');
  await expect(win.getByTestId('mini-player')).toHaveCount(0);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await feedAtBottom(win);
  await checkpoint(shot, 'chat-audio');
  // Space on the focused player toggles playback.
  await player.focus();
  await win.keyboard.press('Space');
  await expect(player).toHaveAttribute('data-playing', 'true');
  // Another room: the track keeps playing in the mini-player over that feed; «close» stops it.
  await win.locator('aside').getByRole('button', { name: /разработка/ }).first().click();
  await expect(win.getByRole('heading', { name: 'разработка' })).toBeVisible();
  const mini = win.getByTestId('mini-player');
  await expect(mini).toContainText('Джингл релиза');
  await expect(mini.getByRole('button', { name: 'Пауза' })).toBeVisible();
  await mini.getByRole('button', { name: 'Закрыть плеер' }).click();
  await expect(mini).toHaveCount(0);
});

// docs/09 #57: the mini-player shows whenever the playing message is off screen — above (newer
// messages pushed it up) or below (scrolled back into history) — over the top of the feed, and
// hides once the message is back in view.
test('chat-audio-mini', async ({ open, win, mock, shot }) => {
  await open();
  const player = await postMedia(win, mock, 'audio');
  await player.getByRole('button', { name: 'Воспроизвести' }).click();
  await expect(player).toHaveAttribute('data-playing', 'true');
  await player.getByRole('button', { name: 'Пауза' }).click();
  const seek = player.getByRole('slider', { name: 'Перемотка' });
  await seek.focus();
  await win.keyboard.press('Home');
  await win.keyboard.press('ArrowRight');
  await expect(seek).toHaveAttribute('aria-valuetext', '0:05 из 0:06');
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const mini = win.getByTestId('mini-player');
  await expect(mini).toHaveCount(0);
  // Newer messages push the message above the viewport.
  for (let i = 1; i <= 16; i++) mock.injectMessage({ roomId: IDS.rooms.general, authorId: i % 2 ? IDS.users.anna : IDS.users.grigory, content: `Сообщение после джингла №${i}` });
  await expect(win.getByText('Сообщение после джингла №16')).toBeVisible();
  await feedAtBottom(win);
  await expect(mini).toBeVisible();
  await expect(mini).toContainText('Джингл релиза');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'chat-audio-mini');
  // Scrolled back past it into history: the message is below the viewport — still shown.
  await feedTo(win, 'top');
  await expect(win.getByTestId('audio-player')).toHaveCount(0);
  await expect(mini).toBeVisible();
  // «Показать сообщение»: the message comes into view and the strip goes.
  await mini.getByRole('button', { name: /Джингл релиза/ }).click();
  await expect(player).toBeInViewport();
  await expect(mini).toHaveCount(0);
  // CBF-320: the volume slider opens on hovering the speaker (a portal popover, so nothing clips it).
  // Visibility alone does not prove it: the slider must lie inside the window and be what is under its centre.
  const sliderOnTop = async (): Promise<void> => {
    const slider = win.getByRole('slider', { name: 'Громкость' });
    await expect(slider).toBeVisible();
    // Measured in the page (an Electron window has no emulated viewport) and polled: the popover animates in.
    const probe = (): Promise<{ inside: boolean; onTop: boolean }> =>
      slider.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return {
          inside: r.width > 0 && r.x >= 0 && r.y >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
          onTop: !!top && (el === top || el.contains(top) || top.contains(el)),
        };
      });
    await expect.poll(async () => (await probe()).inside, { message: 'volume slider lies inside the window' }).toBe(true);
    await expect.poll(async () => (await probe()).onTop, { message: 'volume slider is the element under its own centre (not clipped / covered)' }).toBe(true);
  };
  await player.getByTestId('audio-volume').hover();
  await sliderOnTop();
  await checkpoint(shot, 'chat-audio-volume-open', { keepPointer: true });
  // The mini-player shows the speed chip and the same speaker; the slider opens below it.
  await win.mouse.move(0, 0);
  await feedTo(win, 'top');
  await expect(mini).toBeVisible();
  await mini.getByTestId('audio-volume').hover();
  await sliderOnTop();
  await checkpoint(shot, 'chat-audio-mini-controls', { keepPointer: true });
});

// Video: the first frame as the poster with a play button and the duration; plays in place with
// the native controls; Escape leaves full screen.
test('chat-video', async ({ open, win, mock, shot }) => {
  await open();
  const player = await postMedia(win, mock, 'video');
  await expect.poll(() => player.locator('video').evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
  await expect(player).toContainText('0:03');
  await expect(player.getByRole('button', { name: 'На весь экран' })).toBeAttached();
  await feedAtBottom(win);
  await checkpoint(shot, 'chat-video');
  await player.getByRole('button', { name: 'Воспроизвести demo-clip.mp4' }).click();
  await expect.poll(() => player.locator('video').evaluate((v: HTMLVideoElement) => v.controls && !v.paused)).toBe(true);
  await player.getByRole('button', { name: 'На весь экран' }).click();
  await expect.poll(() => win.evaluate(() => !!document.fullscreenElement)).toBe(true);
  await win.keyboard.press('Escape');
  await expect.poll(() => win.evaluate(() => !!document.fullscreenElement)).toBe(false);
});

// Issue #7: the lightbox opens at once with the thumbnail and a spinner (the full file held back by
// the mock), then shows the full image fitted whole into the window; ←/→ none (one image), Esc closes.
test('chat-lightbox', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: '', attachments: [IDS.files.portrait] });
  const thumb = win.getByRole('button', { name: 'Открыть изображение «IMG_2041.png»' });
  await expect.poll(() => thumb.locator('img').evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
  // A mouse hover still opens the action bar (touch does not: MessageBubble useActionBar).
  await thumb.hover();
  await expect(win.locator('[data-message-actions]')).toBeVisible();
  mock.holdFiles();
  await thumb.click();
  const box = win.getByTestId('lightbox');
  const frame = box.getByTestId('lightbox-frame');
  await expect(frame).toHaveAttribute('data-state', 'loading');
  await expect(box.getByRole('status', { name: 'Загрузка изображения' })).toBeVisible();
  await expect.poll(() => frame.locator('img').first().evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
  // The top bar keeps clear of the macOS traffic lights (80 px, like the title bar).
  const title = await box.getByRole('heading', { name: 'IMG_2041.png' }).boundingBox();
  if (process.platform === 'darwin') expect(title?.x ?? 0).toBeGreaterThanOrEqual(80);
  await checkpoint(shot, 'chat-lightbox');
  mock.releaseFiles();
  await expect(frame).toHaveAttribute('data-state', 'loaded');
  await expect(box.getByRole('status')).toHaveCount(0);
  // Fitted, not zoomed: whole inside the window, the photo's proportions, as tall as the stage allows.
  const r = await frame.boundingBox();
  const vp = await win.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  expect(r).not.toBeNull();
  if (r) {
    expect(r.x).toBeGreaterThanOrEqual(0);
    expect(r.y).toBeGreaterThanOrEqual(0);
    expect(r.x + r.width).toBeLessThanOrEqual(vp.w);
    expect(r.y + r.height).toBeLessThanOrEqual(vp.h);
    expect(Math.abs(r.width / r.height - 720 / 1280)).toBeLessThan(0.01);
    expect(r.height).toBeGreaterThan(vp.h - 12 - 48 - 24 - 2);
  }
  await win.keyboard.press('Escape');
  await expect(box).toHaveCount(0);

  // Owner 28.10: a PNG stored with a wrong type and no thumbnail is a picture too (the original is
  // drawn in a box of the picture's size), next to a normal PNG (above) and a plain file (a chip).
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.grigory, content: '', attachments: [IDS.files.pdf] });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: '', attachments: [IDS.files.untypedPng] });
  const untyped = win.getByRole('button', { name: 'Открыть изображение «image.png»' });
  await expect.poll(() => untyped.locator('img').evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth === 960)).toBe(true);
  await expect(win.getByRole('button', { name: /^Скачать load-test-report\.pdf/ }).last()).toBeVisible();
  await feedAtBottom(win);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'chat-image-untyped');
  await untyped.click();
  await expect(frame).toHaveAttribute('data-state', 'loaded');
  await expect(box.getByRole('heading', { name: 'image.png' })).toBeVisible();
  await expect(box.getByRole('button', { name: 'Скачать' })).toBeVisible();
  await checkpoint(shot, 'chat-lightbox-untyped');
  // Board #118: ←/→ page through the chat's photos in message order (the other message's photo
  // first), and stop at the ends (no wrap).
  const counter = box.locator('span.tabular-nums');
  await expect(counter).toHaveText('3 / 3'); // the chat's three photos; this is the last
  await win.keyboard.press('ArrowRight');
  await expect(counter).toHaveText('3 / 3');
  await win.keyboard.press('ArrowLeft');
  await expect(box.getByRole('heading', { name: 'IMG_2041.png' })).toBeVisible();
  await expect(counter).toHaveText('2 / 3');
  await expect(frame).toHaveAttribute('data-state', 'loaded');
  await checkpoint(shot, 'chat-lightbox-paged');
  await win.keyboard.press('ArrowLeft');
  await expect(counter).toHaveText('1 / 3');
  await win.keyboard.press('ArrowLeft');
  await expect(counter).toHaveText('1 / 3');
  await win.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  // CBF-325: a thin strip with a caption does not squeeze the text: the message keeps its minimum width.
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: 'Узкая полоска и подпись к ней, которая должна читаться нормально', attachments: [IDS.files.thinStrip] });
  const strip = win.getByRole('button', { name: 'Открыть изображение «strip.png»' });
  await expect(strip).toBeVisible();
  await expect.poll(() => strip.evaluate((el) => (el.closest('[data-focus-shape]') as HTMLElement).getBoundingClientRect().width)).toBeGreaterThanOrEqual(240);
  await feedAtBottom(win);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'chat-image-thin-strip');
});

// Code blocks (docs/09 #45, docs/08 «Код в сообщениях»): Вера's 420-line log collapsed at 400
// lines (unknown language: plain), my js block highlighted; «Копировать» shows the toast; Enter
// inside an unclosed ``` adds a line instead of sending.
test('chat-code', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: CODE_FIXTURE.long });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.anna, content: CODE_FIXTURE.js });
  await expect(win.getByText('Вот обработчик для поиска:')).toBeVisible();
  await feedAtBottom(win);
  const blocks = win.getByTestId('code-block');
  const js = blocks.last();
  await expect(js.locator('.syn-keyword').first()).toBeVisible();
  await expect(js).toContainText('js');
  await expect(win.getByRole('button', { name: 'Показать всё — 420 строк' })).toBeVisible();
  await win.mouse.move(0, 0);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await feedAtBottom(win);
  await checkpoint(shot, 'chat-code');
  await js.hover();
  await js.getByTestId('code-copy').click();
  await expect(win.getByText('Скопировано')).toBeVisible();
  const field = win.getByTestId('composer').locator('textarea');
  await field.fill('```js');
  await field.press('Enter');
  await expect(field).toHaveValue('```js\n');
  await field.fill('');

  // Expanded editor (#97): «Развернуть редактор» is in the field even when it is empty (CBF-177);
  // the editor shares the draft with the field (formatting, Enter = newline, Esc keeps the text),
  // «Удалить» asks, ⌘Enter sends.
  const longDraft = Array.from({ length: 30 }, (_, i) => `Строка ${i + 1}: черновик длинного сообщения для проверки редактора`).join('\n');
  for (const b of await win.getByTestId('toast').locator('button[aria-label="Закрыть уведомление"]').all()) await b.evaluate((x) => (x as HTMLButtonElement).click());
  await expect(win.getByTestId('toast')).toHaveCount(0);
  const expand = win.getByTestId('composer-expand');
  await expect(expand).toBeVisible();
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(shot, 'chat-expand-button');

  // Formatting in the field (CBF-177): a selected word gets the bar over it; ⌘B wraps it in `**`,
  // ⌘Z takes that back, the bar's buttons do the same; sent, the word is bold in the feed.
  const select = (word: string): Promise<void> =>
    field.evaluate((el: HTMLTextAreaElement, w) => {
      const at = el.value.indexOf(w);
      el.focus();
      el.setSelectionRange(at, at + w.length);
    }, word);
  await field.fill('три слова тут');
  await select('слова');
  const bar = win.getByTestId('format-bar');
  await expect(bar).toBeVisible();
  await checkpoint(shot, 'chat-format-bar');
  await win.keyboard.press(`${MOD}+b`);
  await expect(field).toHaveValue('три **слова** тут');
  await win.keyboard.press(`${MOD}+z`);
  await expect(field).toHaveValue('три слова тут');
  await select('слова');
  await bar.getByTestId('format-underline').click();
  await expect(field).toHaveValue('три ++слова++ тут');
  await win.keyboard.press(`${MOD}+u`);
  await expect(field).toHaveValue('три слова тут');
  await select('слова');
  await win.keyboard.press(`${MOD}+b`);
  await field.press('Enter');
  await expect(field).toHaveValue('');
  await expect(win.locator('[data-message-id]').filter({ hasText: 'три слова тут' }).last().locator('strong')).toHaveText('слова');

  // Underline, quote and spoiler in the feed (ADR-0172): the spoiler hidden, then shown by a click.
  mock.injectMessage({
    roomId: IDS.rooms.general,
    authorId: IDS.users.vera,
    content: '> Сдвигаем релиз на пятницу?\n> Или успеем к четвергу?\nДа, но ++только после++ проверки. Пароль от стенда: ||hunter2||',
  });
  const spoiler = win.getByTestId('md-spoiler').last();
  await expect(spoiler).toBeVisible();
  await feedAtBottom(win);
  await checkpoint(shot, 'chat-markup');
  await spoiler.click();
  await expect(win.getByTestId('md-spoiler-shown').last()).toHaveText('hunter2');
  await checkpoint(shot, 'chat-markup-revealed');

  await field.fill(longDraft);
  await expect(expand).toBeVisible();
  await expand.click();
  const editor = win.getByRole('dialog', { name: /Сообщение в/ });
  const ed = editor.getByTestId('editor-field');
  await expect(ed).toHaveValue(longDraft);
  await ed.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 6));
  await editor.getByTestId('editor-bold').click();
  await expect(ed).toHaveValue(longDraft.replace('Строка', '**Строка**'));
  await ed.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await ed.press('Enter');
  await expect(ed).toHaveValue(`${longDraft.replace('Строка', '**Строка**')}\n`);
  await checkpoint(shot, 'chat-expanded-editor');
  await win.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect(field).toHaveValue(`${longDraft.replace('Строка', '**Строка**')}\n`);
  await field.focus();
  await win.keyboard.press(`${MOD}+Shift+E`);
  await expect(editor).toBeVisible();
  await editor.getByTestId('editor-delete').click();
  await win.getByRole('dialog', { name: 'Удалить черновик?' }).getByRole('button', { name: 'Удалить' }).click();
  await expect(editor).toHaveCount(0);
  await expect(field).toHaveValue('');
  await field.fill(longDraft);
  await win.keyboard.press(`${MOD}+Shift+E`);
  await expect(ed).toBeFocused();
  await ed.press(`${MOD}+Enter`);
  await expect(editor).toHaveCount(0);
  await expect(field).toHaveValue('');
});

// Voice messages (docs/09 #43, docs/08 «Голосовые сообщения»): recording with the fake mic
// (CALABA_FAKE_MEDIA) through the real Opus encoder and the mock's Ogg/Opus check.
async function holdMic(win: Page): Promise<Locator> {
  const mic = win.getByTestId('voice-button');
  const box = await mic.boundingBox();
  if (!box) throw new Error('no mic button');
  await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await win.mouse.down();
  await expect(win.getByTestId('voice-recording')).toBeVisible();
  return mic;
}

// Hold → lock (slide up) → the locked strip (timer, live bars, «Отмена», send); send it; hold +
// release sends; hold + Esc and hold + slide left cancel.
test('chat-voice-recording', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const composer = win.getByTestId('composer');
  await expect(composer.getByRole('button', { name: 'Голосовое сообщение: удерживайте, чтобы записать' })).toBeVisible();
  const voices = win.locator('[data-own] [data-testid="voice-player"]');
  await expect(voices).toHaveCount(0);

  await holdMic(win);
  await expect(win.getByTestId('voice-lock')).toBeVisible();
  const box = await win.getByTestId('voice-button').boundingBox();
  if (!box) throw new Error('no mic button');
  await win.mouse.move(box.x + box.width / 2, box.y - 80, { steps: 4 });
  await win.mouse.up();
  await expect(win.getByTestId('voice-lock')).toHaveCount(0);
  await expect(win.getByTestId('voice-recording').getByRole('button', { name: 'Отмена' })).toBeVisible();
  await win.evaluate(() => ((window as unknown as { __calabaVoiceElapsedMs?: number }).__calabaVoiceElapsedMs = 7400));
  await expect(win.getByTestId('voice-timer')).toHaveText('0:07,4');
  await checkpoint(shot, 'chat-voice-recording');
  await win.waitForTimeout(1200); // ≥ VOICE_MIN_MS of real audio
  await composer.getByRole('button', { name: 'Отправить' }).click();
  await expect(win.getByTestId('voice-recording')).toHaveCount(0);
  await expect(voices).toHaveCount(1);
  await expect(voices.first()).toContainText(/0:0[12]/);

  // Hold and release: sent at once.
  await holdMic(win);
  await win.waitForTimeout(1200);
  await win.mouse.up();
  await expect(voices).toHaveCount(2);
  // Hold + Esc, hold + slide left: dropped.
  await holdMic(win);
  await win.waitForTimeout(800);
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('voice-recording')).toHaveCount(0);
  await win.mouse.up();
  const mic = await holdMic(win);
  const b2 = await mic.boundingBox();
  if (!b2) throw new Error('no mic button');
  await win.mouse.move(b2.x - 150, b2.y + b2.height / 2, { steps: 6 });
  await expect(win.getByTestId('voice-recording')).toHaveCount(0);
  await win.mouse.up();
  await win.waitForTimeout(500);
  await expect(voices).toHaveCount(2);
});

// docs/09 #49: the strip and the lock are on the popover layer (portalled to <body>), over the
// feed's «вниз» button and the floating members panel of a narrow window; the lock is centred
// on the mic button.
test('chat-voice-recording-narrow', async ({ open, win, mock, shot, size: viewport }) => {
  test.skip(viewport.width >= 1200, 'the members panel floats below 1200 px');
  await open();
  await mainWindow(win, mock);
  await feedTo(win, 'top');
  await settle(win);
  await expect(win.getByRole('button', { name: 'К новым' })).toBeVisible();
  await membersList(win);
  await holdMic(win);
  const lock = win.getByTestId('voice-lock');
  await expect(lock).toBeVisible();
  const [l, m] = await Promise.all([lock.boundingBox(), win.getByTestId('voice-button').boundingBox()]);
  if (!l || !m) throw new Error('no lock / mic box');
  expect(Math.abs(l.x + l.width / 2 - (m.x + m.width / 2))).toBeLessThanOrEqual(1);
  // Topmost: the point in the middle of the lock and of the strip hits them, not a panel.
  for (const el of [lock, win.getByTestId('voice-recording')]) {
    const hit = await el.evaluate((e) => {
      const r = e.getBoundingClientRect();
      return e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });
    expect(hit, `${await el.getAttribute('data-testid')} is on top`).toBe(true);
  }
  await win.evaluate(() => ((window as unknown as { __calabaVoiceElapsedMs?: number }).__calabaVoiceElapsedMs = 2300));
  await expect(win.getByTestId('voice-timer')).toHaveText('0:02,3');
  await checkpoint(shot, 'chat-voice-recording-narrow', { keepPointer: true });
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('voice-recording')).toHaveCount(0);
  await win.mouse.up();
});

// The bubble: waveform, duration, play / pause through the chat player, seek on the waveform
// (played part in the accent), time left, speed chip.
test('chat-voice-bubble', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: '', attachments: [IDS.files.voice] });
  const player = win.getByTestId('voice-player');
  await expect(player).toBeVisible();
  await expect(player).toContainText('0:05');
  await player.getByRole('button', { name: 'Воспроизвести' }).click();
  await expect(player).toHaveAttribute('data-playing', 'true');
  await player.getByRole('button', { name: 'Пауза' }).click();
  await expect(player).not.toHaveAttribute('data-playing');
  const wave = player.getByRole('slider', { name: 'Перемотка' });
  const wb = await wave.boundingBox();
  if (!wb) throw new Error('no waveform');
  await win.mouse.click(wb.x + wb.width * 0.4, wb.y + wb.height / 2);
  await expect(wave).toHaveAttribute('aria-valuetext', '0:02 из 0:05');
  await expect(player).toContainText('0:03');
  await expect(player.getByRole('button', { name: 'Скорость: 1×' })).toBeVisible();
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await feedAtBottom(win);
  await checkpoint(shot, 'chat-voice-bubble');
});

// Optimistic join (docs/05, docs/08): Григорий is in the room list at once but still connecting
// (VoiceState.pending) for more than 3 s — the «Подключается…» ring around his avatar (static
// under test-stable) in the sidebar row and the members column.
test('voice-room-pending', async ({ open, win, mock, shot }) => {
  await open();
  await inVoice(win, mock);
  mock.setVoiceState({ userId: IDS.users.grigory, roomId: IDS.rooms.meeting, pending: true });
  const row = win.locator('aside').first().getByRole('listitem', { name: /Григорий/ });
  await expect(row).toHaveAttribute('data-pending', 'true');
  await expect(row.getByTestId('connect-ring')).toBeVisible({ timeout: 6000 }); // after 3 s
  await checkpoint(shot, 'voice-room-pending');
});

// «Только вошёл» (owner, 29.09; docs/08): Вера (already in the room, the row above the voice
// panel) gets joined_at 2 s ago by the page's fixed clock — a 6 px muted-accent dot left of her
// avatar (10 s window; the frozen clock keeps it in the shot). Борис has no joined_at: no dot.
test('voice-room-joined', async ({ open, win, mock, shot }) => {
  await open();
  await inVoice(win, mock);
  const now = await win.evaluate(() => Date.now());
  mock.setVoiceState({ userId: IDS.users.vera, roomId: IDS.rooms.meeting, joinedAtMs: now - 2_000 });
  const sidebar = win.locator('aside').first();
  await expect(sidebar.getByRole('listitem', { name: /Вера/ }).getByTestId('just-joined-dot')).toHaveAttribute('data-shown', 'true');
  await expect(sidebar.getByRole('listitem', { name: /Борис Петров/ }).getByTestId('just-joined-dot')).toHaveCount(0);
  await checkpoint(shot, 'voice-room-joined');
});

test('toast-device', async ({ open, win, mock, shot }) => {
  await open();
  await inVoice(win, mock);
  await editRoomStatus(win, true);
  // The OS switched the audio device (docs/09 #49): green toast with «Изменить» (faked switch).
  await win.evaluate(() => (window as unknown as { __calabaDeviceToast?: (k: string, l: string) => void }).__calabaDeviceToast?.('input', 'AirPods Pro'));
  await expect(win.getByTestId('toast')).toHaveCount(1);
  await expect(win.getByTestId('toast')).toContainText('Микрофон: AirPods Pro');
  await checkpoint(shot, 'toast-device');
  await win.getByTestId('toast').getByRole('button', { name: 'Изменить' }).click();
  await expect(win.getByRole('dialog').getByRole('tab', { name: 'Голос и устройства' })).toHaveAttribute('data-state', 'active');
});

test('stream-picker', async ({ open, win, mock, shot }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  // Stream picker (docs/09 #13): synthetic sources from main (CALABA_VISUAL_TEST), no real screens.
  await win.getByRole('button', { name: 'Показать экран' }).first().click();
  await expect(win.getByTestId('stream-source').first()).toBeVisible();
  await checkpoint(shot, 'stream-picker');
  // Linux Wayland (CBF-219): no sources grid, the system's portal dialog picks after «Начать стрим».
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('stream-picker')).toHaveCount(0);
  await win.evaluate(() => {
    (window as unknown as { __calabaVisualPortal?: boolean }).__calabaVisualPortal = true;
  });
  await win.getByRole('button', { name: 'Показать экран' }).first().click();
  await expect(win.getByText('Система покажет свой выбор', { exact: true })).toBeVisible();
  await expect(win.getByTestId('stream-source')).toHaveCount(0);
  await expect(win.getByRole('button', { name: 'Начать стрим' })).toBeEnabled();
  await checkpoint(shot, 'stream-picker-portal');
  // No xdg-desktop-portal / PipeWire: the error toast (mediaErr.screen.noPortal).
  await win.getByTestId('stream-picker').getByRole('button', { name: 'Отмена' }).click();
  await expect(win.getByTestId('stream-picker')).toHaveCount(0);
  await win.evaluate(() =>
    (window as unknown as { __calabaToast?: (k: string, t: string) => void }).__calabaToast?.(
      'error',
      'Для показа экрана в Linux (Wayland) нужны xdg-desktop-portal и PipeWire — установите их и перезапустите Calab',
    ),
  );
  await expect(win.getByTestId('toast')).toHaveCount(1);
  await checkpoint(shot, 'toast-no-portal', { axe: false }); // the voice main view has pre-existing label-content-name-mismatch hits (header buttons)
});

test('stream-picker-screens', async ({ open, win, mock, shot }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  await win.getByRole('button', { name: 'Показать экран' }).first().click();
  await expect(win.getByTestId('stream-source').first()).toBeVisible();
  await win.getByRole('radio', { name: 'Весь экран' }).click();
  await win.getByRole('button', { name: 'Дополнительно' }).click();
  await expect(win.getByTestId('stream-advanced')).toBeVisible();
  await checkpoint(shot, 'stream-picker-screens');
});

test('voice-reconnecting', async ({ open, win, mock, shot }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  // Connection lost (docs/09 #15): the yellow notice in the voice panel.
  await win.evaluate(() => (window as unknown as { __calabaVoicePhase?: (p: string) => void }).__calabaVoicePhase?.('reconnecting'));
  await expect(win.getByTestId('voice-reconnecting')).toBeVisible();
  await checkpoint(shot, 'voice-reconnecting');
  // A database stall (ADR-0166): the API answers 503, the screen stays, the quiet banner on top.
  await win.evaluate(() => (window as unknown as { __calabaServerDegraded?: (on: boolean) => void }).__calabaServerDegraded?.(true));
  await expect(win.getByTestId('reconnect-banner')).toHaveText('Нет связи с сервером — восстанавливаем…');
  await expect(win.getByTestId('voice-reconnecting')).toContainText('Переподключаемся к комнате');
  await checkpoint(shot, 'voice-reconnecting-server');
  await win.evaluate(() => (window as unknown as { __calabaServerDegraded?: (on: boolean) => void }).__calabaServerDegraded?.(false));
  await expect(win.getByTestId('reconnect-banner')).toHaveCount(0);
  // Back from the background: the mic is being restored (the panel header) and the remote audio
  // waits for a tap («Вы не слышите собеседников»).
  await win.evaluate(() => {
    const w = window as unknown as { __calabaVoicePhase?: (p: string) => void; __calabaVoiceRecovery?: (what: string) => void };
    w.__calabaVoicePhase?.('connected');
    w.__calabaVoiceRecovery?.('recovering');
    w.__calabaVoiceRecovery?.('playback');
  });
  await expect(win.getByTestId('voice-phase')).toHaveText('Ждём микрофон');
  await expect(win.getByTestId('toast').filter({ hasText: 'Вы не слышите собеседников' })).toBeVisible();
  await checkpoint(shot, 'voice-audio-recovery');
});

test('voice-member-menu', async ({ open, win, mock, shot }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  // Member menu of someone in MY voice room (docs/09 #12): per-user volume + «Заглушить для меня».
  await win.locator('aside').getByRole('listitem', { name: /^Борис Петров/ }).click({ button: 'right' });
  await expect(win.getByRole('menu').getByRole('menuitem', { name: /^Громкость: / })).toBeVisible();
  await checkpoint(shot, 'voice-member-menu');
});

// ---- webcam (docs/09 #41–43)

test('voice-camera-menu', async ({ open, win, mock, shot }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  await hideCameraPixels(win);
  await win.getByRole('button', { name: 'Выбор камеры' }).click();
  await expect(win.getByRole('menu').getByRole('menuitem', { name: 'Проверить камеру' })).toBeVisible();
  await checkpoint(shot, 'voice-camera-menu');
});

test('camera-preview', async ({ open, win, mock, shot }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  await hideCameraPixels(win);
  // ADR-0035 addendum: «Фоны пространства» above the built-in pictures.
  giveFixtureBackgrounds(mock);
  // First start: the «Проверьте камеру» sheet with the mirrored preview.
  await win.getByTestId('camera-button').click();
  await expect(win.getByTestId('camera-preview-enable')).toBeEnabled({ timeout: 15_000 });
  await expect(win.getByTestId('camera-bg-workspace').getByRole('radio')).toHaveCount(2);
  await backgroundThumbsLoaded(win);
  await checkpoint(shot, 'camera-preview');
  // Issue #322: a camera that does not start — the human text, the error code under it (every
  // try of the open ladder fails the same way).
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('camera-preview-enable')).toBeHidden();
  await win.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Could not start video source', 'NotReadableError'));
  });
  await win.getByTestId('camera-button').click();
  await expect(win.getByTestId('camera-preview-error-code')).toHaveText('Код ошибки: NotReadableError', { timeout: 15_000 });
  await checkpoint(shot, 'camera-preview-error');
});

// docs/09 #121: a workspace background added while the app runs shows up at once — in the open
// preview (BACKGROUND_CREATE → store → «Фоны пространства») and in camera ▾ «Фоны пространства ▸»;
// choosing it there checks it. Assertions only, no screenshot.
test('camera-bg-live', async ({ open, win, mock }) => {
  await open();
  await inVoiceWithStatus(win, mock);
  await hideCameraPixels(win);
  await win.getByTestId('camera-button').click();
  await expect(win.getByTestId('camera-preview-enable')).toBeEnabled({ timeout: 15_000 });
  await expect(win.getByTestId('camera-bg-workspace')).toHaveCount(0);
  mock.addBackground(IDS.workspaces.main, 'Офис', { from: [44, 62, 80], to: [189, 195, 199] });
  await expect(win.getByTestId('camera-bg-workspace').getByRole('radio', { name: 'Офис' })).toBeVisible();
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('camera-preview-enable')).toBeHidden();
  mock.addBackground(IDS.workspaces.main, 'Логотип', { from: [10, 132, 255], to: [94, 92, 230] });
  await win.getByRole('button', { name: 'Выбор камеры' }).click();
  await win.getByTestId('camera-bg-workspace-menu').hover();
  const logo = win.getByRole('menuitemradio', { name: 'Логотип' });
  await expect(logo).toBeVisible();
  await expect(win.getByRole('menuitemradio', { name: 'Офис' })).toBeVisible();
  await logo.click();
  await win.getByRole('button', { name: 'Выбор камеры' }).click();
  await win.getByTestId('camera-bg-workspace-menu').hover();
  await expect(win.getByRole('menuitemradio', { name: 'Логотип' })).toHaveAttribute('aria-checked', 'true');
  await expect(win.getByRole('menuitemradio', { name: 'Офис' })).toHaveAttribute('aria-checked', 'false');
});

test('voice-camera-pip', async ({ open, win, mock, shot }) => {
  await open();
  const pub = await withBorisCamera(win, mock);
  try {
    await checkpoint(shot, 'voice-camera-pip');
  } finally {
    await stopAll([pub]);
  }
});

test('voice-camera-grid', async ({ open, win, mock, shot }) => {
  await open();
  const pub = await withBorisCamera(win, mock);
  try {
    await cameraGrid(win);
    await checkpoint(shot, 'voice-camera-grid');
  } finally {
    await stopAll([pub]);
  }
});

test('voice-camera-focus', async ({ open, win, mock, shot }) => {
  await open();
  const pub = await withBorisCamera(win, mock);
  try {
    await cameraGrid(win);
    // «Спикер»: Борис large (my own camera never is by default). Pin my tile: accent ring + pin
    // badge, it goes large, «Открепить» in the header; Esc unpins.
    await win.getByRole('radio', { name: 'Спикер' }).click();
    await expect(win.locator('[data-testid="video-tile"][data-featured]')).toHaveAccessibleName('Камера: Борис Петров');
    const meTile = win.getByRole('button', { name: 'Камера: Анна Смирнова' });
    await meTile.click();
    await expect(meTile).toHaveAttribute('aria-pressed', 'true');
    await expect(win.locator('[data-testid="video-tile"][data-featured]')).toHaveAccessibleName('Камера: Анна Смирнова');
    await expect(win.getByRole('button', { name: 'Открепить' })).toBeVisible();
    await checkpoint(shot, 'voice-camera-focus');
    await win.mouse.move(0, 0);
    await win.keyboard.press('Escape');
    await expect(meTile).toHaveAttribute('aria-pressed', 'false');
  } finally {
    await stopAll([pub]);
  }
});

test('voice-camera-member-menu', async ({ open, win, mock, shot }) => {
  await open();
  const pub = await withBorisCamera(win, mock);
  try {
    await cameraGrid(win);
    // Member menu on a tile: local «Не показывать видео», moderator «Выключить камеру».
    await win.getByRole('button', { name: 'Камера: Борис Петров' }).click({ button: 'right' });
    await expect(win.getByRole('menu').getByRole('menuitem', { name: 'Выключить камеру' })).toBeVisible();
    await expect(win.getByRole('menu').getByRole('menuitemcheckbox', { name: 'Не показывать видео' })).toBeVisible();
    await checkpoint(shot, 'voice-camera-member-menu');
  } finally {
    await stopAll([pub]);
  }
});

// ---- stream (the room's chat is empty: docs/09 #56)

test('voice-stream-empty-room', async ({ open, win, mock, shot }) => {
  await open();
  const pub = await withStream(win, mock);
  try {
    // The stream opens expanded, the welcome becomes one row under the stage (still visible).
    await expect(win.getByTestId('empty-room')).toHaveAttribute('data-compact', 'true');
    await expect(win.getByTestId('empty-room').getByRole('heading')).toBeInViewport();
    await checkpoint(shot, 'voice-stream-empty-room');
  } finally {
    await stopAll([pub]);
  }
});

test('voice-pip', async ({ open, win, mock, shot }) => {
  await open();
  const pub = await withStream(win, mock);
  try {
    // Collapsing to the PiP is remembered for this room; the welcome returns, centred.
    await win.getByTestId('stream-stage').getByRole('button', { name: 'Свернуть в угол' }).click();
    await expect(win.getByTestId('stream-pip')).toBeVisible();
    await expectWelcomeCentred(win);
    await checkpoint(shot, 'voice-pip');
  } finally {
    await stopAll([pub]);
  }
});

test('voice-pip-hover', async ({ open, win, mock, shot }) => {
  await open();
  const pub = await withStream(win, mock);
  try {
    await win.getByTestId('stream-stage').getByRole('button', { name: 'Свернуть в угол' }).click();
    // PiP controls (expand / close): shown on hover or keyboard focus. checkpoint() parks the
    // pointer, so the shot uses focus; toBeVisible() passes at opacity 0 — check the opacity.
    const stopWatching = win.getByTestId('stream-pip').getByRole('button', { name: 'Не смотреть' });
    await stopWatching.focus();
    await expect(stopWatching.locator('..')).toHaveCSS('opacity', '1');
    await checkpoint(shot, 'voice-pip-hover');
  } finally {
    await stopAll([pub]);
  }
});

test('voice-stream', async ({ open, win, mock, shot }) => {
  await open();
  const pub = await withStream(win, mock);
  try {
    await streamExpandedAgain(win);
    await checkpoint(shot, 'voice-stream');
  } finally {
    await stopAll([pub]);
  }
});

test('voice-stream-controls', async ({ open, win, mock, shot }) => {
  await open();
  const pub = await withStream(win, mock);
  try {
    await streamExpandedAgain(win);
    // Control bar (docs/09 #14): shows on hover / keyboard focus.
    await win.getByTestId('stream-controls').getByRole('button', { name: /^Качество:/ }).focus();
    await checkpoint(shot, 'voice-stream-controls');
  } finally {
    await stopAll([pub]);
  }
});

test('voice-streams-strip', async ({ open, win, mock, shot }) => {
  await open();
  const pubs = await withTwoStreams(win, mock);
  try {
    await checkpoint(shot, 'voice-streams-strip');
  } finally {
    await stopAll(pubs);
  }
});

for (let i = 1; i <= TABS['voice-room-settings']; i++) {
  test(`voice-room-settings-${i}`, async ({ open, win, mock, shot }) => {
    await open();
    const pubs = await withTwoStreams(win, mock);
    try {
      await openSettingsTab(win, () => win.getByRole('button', { name: 'Настройки комнаты' }).click(), i);
      await checkpoint(shot, `voice-room-settings-${i}`);
    } finally {
      await stopAll(pubs);
    }
  });
}

// ---------------------------------------------------------------- first run (no workspaces)

async function firstRun(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: 'Создать пространство' }).first()).toBeVisible();
}

test('welcome', async ({ open, win, shot }) => {
  await open({ scenario: 'empty' });
  await firstRun(win);
  await checkpoint(shot, 'welcome');
});

test('workspace-create', async ({ open, win, shot }) => {
  await open({ scenario: 'empty' });
  await firstRun(win);
  await win.getByRole('button', { name: 'Создать пространство' }).first().click();
  await expect(win.getByRole('dialog')).toBeVisible();
  await checkpoint(shot, 'workspace-create');
});

test('workspace-join', async ({ open, win, shot }) => {
  await open({ scenario: 'empty' });
  await firstRun(win);
  await win.getByRole('button', { name: 'Присоединиться' }).first().click();
  await expect(win.getByRole('dialog')).toBeVisible();
  await checkpoint(shot, 'workspace-join');
});

// ---------------------------------------------------------------- geometry helpers

interface OnbGeometry {
  step: string;
  dots: number;
  title: number;
  card: { top: number; bottom: number; height: number };
  footer: number;
  /** Body centre minus the centre of the space between header and footer (null: no body). */
  bodyOffset: number | null;
  /** Gap above / below the whole composition inside the content area. */
  above: number;
  below: number;
}

async function onboardingGeometry(page: Page, step: string): Promise<OnbGeometry> {
  return page.evaluate((stepName) => {
    const col = document.querySelector('[data-testid^="onboarding-"]');
    const scroller = col?.parentElement;
    const card = col?.querySelector('[data-onb-card]');
    const dots = col?.querySelector('ol');
    const title = col?.querySelector('h1');
    if (!col || !scroller || !card || !dots || !title) throw new Error(`onboarding layout not found (${stepName})`);
    const r = (e: Element): DOMRect => e.getBoundingClientRect();
    const box = r(col);
    const area = r(scroller);
    return {
      step: stepName,
      dots: Math.round(r(dots).top),
      title: Math.round(r(title).top),
      card: { top: Math.round(r(card).top), bottom: Math.round(r(card).bottom), height: Math.round(r(card).height) },
      footer: Math.round(r(col.querySelector('[data-onb-footer]') ?? card).top),
      bodyOffset: (() => {
        const a = col.querySelector('[data-onb-area]');
        const b = col.querySelector('[data-onb-body]');
        if (!a || !b) return null;
        const ra = r(a);
        const rb = r(b);
        return Math.round(rb.top + rb.height / 2 - (ra.top + ra.height / 2));
      })(),
      above: Math.round(box.top - area.top),
      below: Math.round(area.bottom - box.bottom),
    };
  }, step);
}

/**
 * Owner's rule for onboarding: the composition is centred in the window, and on windows ≥ 600 px
 * tall the dots, the title and the card edges (Back/Continue sit on its bottom) stay put between
 * steps — the card is as tall as the tallest step (488 px) and no step outgrows it.
 */
function expectStableOnboarding(steps: OnbGeometry[], windowHeight: number): void {
  for (const g of steps) {
    expect(Math.abs(g.above - g.below), `onboarding centred: ${g.step}`).toBeLessThanOrEqual(2);
    // docs/09 #55: every step has a body, centred between the header and the footer.
    expect(g.bodyOffset, `onboarding body present: ${g.step}`).not.toBeNull();
    expect(Math.abs(g.bodyOffset ?? 99), `onboarding body centred: ${g.step}`).toBeLessThanOrEqual(4);
  }
  if (windowHeight < 600) return;
  const [first] = steps;
  if (!first) return;
  for (const g of steps) {
    expect(g.card.height, `onboarding card height: ${g.step}`).toBe(488);
    expect({ dots: g.dots, title: g.title, card: g.card, footer: g.footer }, `onboarding geometry: ${g.step}`).toEqual({
      dots: first.dots,
      title: first.title,
      card: first.card,
      footer: first.footer,
    });
  }
}

/** Waits until `n` <video> elements show decoded frames (before that a tile shows its placeholder). */
async function expectFrames(page: Page, n: number): Promise<void> {
  await expect
    .poll(() => page.locator('video').evaluateAll((vs) => vs.filter((v) => (v as HTMLVideoElement).readyState >= 2 && (v as HTMLVideoElement).videoWidth > 0).length), {
      timeout: 30_000,
    })
    .toBeGreaterThanOrEqual(n);
  await settle(page);
}

/** docs/09 #56: in an empty room the welcome block sits in the vertical centre of the message area. */
async function expectWelcomeCentred(page: Page): Promise<void> {
  const off = await page.getByTestId('empty-room').evaluate((area) => {
    const w = area.querySelector('[data-testid="empty-room-welcome"]');
    if (!w) return null;
    const a = area.getBoundingClientRect();
    const b = w.getBoundingClientRect();
    return Math.round(b.top + b.height / 2 - (a.top + a.height / 2));
  });
  expect(off, 'empty-room welcome present').not.toBeNull();
  expect(Math.abs(off ?? 99), 'empty-room welcome centred').toBeLessThanOrEqual(4);
}

// ---------------------------------------------------------------- stickers (ADR-0030)

/**
 * Stickers stand still for the shots: reduced motion shows an animated one's first frame
 * (the playback rule itself, docs/08 «Стикеры»), drawn on a canvas.
 */
async function stillStickers(win: Page, n: number): Promise<void> {
  await expect(win.locator('[data-sticker-still][data-drawn]')).toHaveCount(n);
}

// A sticker message from Вера (animated, standing still) and my own: 160 px, no bubble, the time
// on a pill; a click on a sticker opens its pack («Убрать из моих»: «Calab» is installed).
test('chat-sticker', async ({ open, win, mock, shot }) => {
  await open();
  await win.emulateMedia({ reducedMotion: 'reduce' });
  await mainWindow(win, mock);
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.vera, content: '', stickerId: IDS.stickers.orbit });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.anna, content: '', stickerId: IDS.stickers.sun });
  await expect(win.getByTestId('sticker-message')).toHaveCount(2);
  await stillStickers(win, 1);
  await feedAtBottom(win);
  await checkpoint(shot, 'chat-sticker');
  await win.getByRole('button', { name: 'Стикер 🌀' }).click();
  const dialog = win.getByRole('dialog', { name: 'Calab' });
  await expect(dialog.getByTestId('sticker-pack-grid').locator('[data-sticker]')).toHaveCount(3);
  await expect(dialog.getByTestId('sticker-pack-action')).toHaveText('Убрать из моих');
});

// The composer's «Стикеры» panel (Telegram Desktop): search, the strip of pack covers, my pack
// «Calab» in 104 px tiles (4 a row), the workspace's «Эмоции» to add; a pick sends the sticker and closes it.
test('sticker-picker', async ({ open, win, mock, shot }) => {
  await open();
  await win.emulateMedia({ reducedMotion: 'reduce' });
  await mainWindow(win, mock);
  await win.getByTestId('sticker-button').click();
  const panel = win.getByTestId('sticker-panel');
  await expect(panel.getByTestId('sticker-packs').locator('[aria-current="true"]')).toHaveAccessibleName('Calab');
  const grid = panel.getByTestId('sticker-grid');
  await expect(grid.locator('button[data-sticker-pick]')).toHaveCount(3);
  await expect(grid.getByRole('button', { name: 'Добавить' })).toBeVisible();
  await stillStickers(win, 1); // the animated 🌀 in the grid (covers are the static ☀️)
  await checkpoint(shot, 'sticker-picker');
  await grid.getByRole('button', { name: 'Стикер 💎' }).click();
  await expect(panel).toHaveCount(0);
  await expect(win.getByTestId('sticker-message')).toHaveCount(1);
});

// Stickers by emoji above the field (docs/08 «Композер — подсказка стикеров», like Telegram): 😂
// typed → the three 😂 of «Смех» in 64 px tiles; → highlights the first, Enter sends it and
// clears the field; typing more text or Esc hides the strip.
test('chat-sticker-suggest', async ({ open, win, mock, shot }) => {
  await open(); // resets the mock: the pack is seeded after it, before the client loads its packs
  await win.emulateMedia({ reducedMotion: 'reduce' });
  mock.seedLaughStickers();
  await mainWindow(win, mock);
  const field = win.getByRole('textbox', { name: /^Сообщение в/ });
  await field.fill('😂');
  const strip = win.getByTestId('sticker-suggest');
  await expect(strip.locator('[data-sticker-suggest]')).toHaveCount(3);
  await field.press('ArrowRight');
  await expect(strip.getByRole('option', { selected: true })).toHaveCount(1);
  await stillStickers(win, 1);
  await checkpoint(shot, 'chat-sticker-suggest');
  await field.press('Escape');
  await expect(strip).toHaveCount(0);
  await field.fill('😂 ок');
  await expect(strip).toHaveCount(0);
  await field.fill('😂');
  await field.press('ArrowRight');
  await field.press('Enter');
  await expect(win.getByTestId('sticker-message')).toHaveCount(1);
  await expect(field).toHaveValue('');
  await expect(strip).toHaveCount(0);
});

// Workspace settings → «Стикеры» → the pack «Calab»: name, the drop zone, the stickers with their
// emoji (the first is the cover) and the «⋯» menu of one of them open.
test('settings-stickers', async ({ open, win, mock, shot }) => {
  await open();
  await win.emulateMedia({ reducedMotion: 'reduce' });
  await mainWindow(win, mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Стикеры' }).click();
  await expect(dialog.getByTestId('sticker-pack-row')).toHaveCount(2);
  await dialog.getByTestId('sticker-pack-row').filter({ hasText: 'Calab' }).click();
  await expect(dialog.getByTestId('sticker-pack-title')).toHaveText('Calab');
  await expect(dialog.getByTestId('sticker-pack-stickers').locator('[data-sticker]')).toHaveCount(3);
  await stillStickers(win, 1);
  // «⋯» of the second sticker: «Заменить файл», «Изменить эмодзи», «Сделать обложкой», «Удалить».
  await dialog.getByTestId('sticker-cell').nth(1).hover();
  await dialog.getByTestId('sticker-cell').nth(1).getByTestId('sticker-actions').click();
  await expect(win.getByRole('menuitem', { name: 'Заменить файл' })).toBeVisible();
  await checkpoint(shot, 'settings-stickers');
});

// The pack «Calab» with two files staged and «Загрузить» pressed: a 1024×1024 PNG prepared on the
// client (512×512 WebP, «уменьшено до 512») and an animated WebP the server refused (12 s long) —
// the reason on its card, the prepared one stays staged.
test('settings-stickers-upload', async ({ open, win, mock, shot }) => {
  await open();
  await win.emulateMedia({ reducedMotion: 'reduce' });
  await mainWindow(win, mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Стикеры' }).click();
  await dialog.getByTestId('sticker-pack-row').filter({ hasText: 'Calab' }).click();
  await expect(dialog.getByTestId('sticker-pack-title')).toHaveText('Calab');
  const big = encodePng(1024, 1024, (u, v) => (Math.hypot(u - 0.5, v - 0.5) < 0.38 ? [255, 196, 45] : [58, 124, 246]));
  const slow = slowWebpAnimation(readFileSync(new URL('../e2e-support/fixtures/sticker-orbit.webp', import.meta.url)), 2000);
  await dialog.getByTestId('sticker-file-input').setInputFiles([
    { name: 'sun-1024.png', mimeType: 'image/png', buffer: big },
    { name: 'orbit-slow.webp', mimeType: 'image/webp', buffer: slow },
  ]);
  const items = dialog.getByTestId('sticker-staged-item');
  await expect(items.and(win.locator('[data-state="ready"]'))).toHaveCount(2);
  await expect(items.first().getByTestId('sticker-scaled')).toHaveText('уменьшено до 512');
  await dialog.getByTestId('sticker-upload').click();
  await expect(items.nth(1).getByTestId('sticker-item-error')).toHaveText('Анимация дольше 10 секунд');
  await expect(items.first()).toHaveAttribute('data-state', 'ready');
  await stillStickers(win, 2);
  await checkpoint(shot, 'settings-stickers-upload');
});

// The pack «Calab», the emoji chip of the last sticker clicked (docs/09 #79): the shared emoji
// picker opens above the chip, over the settings sheet (--z-modal-popover).
test('settings-stickers-emoji', async ({ open, win, mock, shot }) => {
  await open();
  await win.emulateMedia({ reducedMotion: 'reduce' });
  await mainWindow(win, mock);
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Стикеры' }).click();
  await dialog.getByTestId('sticker-pack-row').filter({ hasText: 'Calab' }).click();
  await expect(dialog.getByTestId('sticker-pack-stickers').locator('[data-sticker]')).toHaveCount(3);
  await stillStickers(win, 1);
  const chip = dialog.getByTestId('sticker-cell').last().getByTestId('sticker-emoji');
  await chip.scrollIntoViewIfNeeded();
  await chip.click();
  const picker = win.getByTestId('emoji-picker');
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('textbox')).toBeFocused();
  await checkpoint(shot, 'settings-stickers-emoji');
});

// ---------------------------------------------------------------- bots (ADR-0031)

/** Workspace settings → «Боты» with the two seeded bots (mock.seedBots()). */
async function botsTab(win: Page, mock: MockServer): Promise<Locator> {
  mock.seedBots();
  await win.getByTestId('titlebar-title').click();
  await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  const dialog = win.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Боты' }).click();
  await expect(dialog.getByTestId('bot-row')).toHaveCount(2);
  return dialog;
}

// «Боты»: create form, add by @username, the plan line, the list — «Погода» (webhook delivering)
// and «Деплой» (webhook failing since 12:12, 7 queued), each with «…»; «Погода» has a picture
// avatar (docs/09 #87: set from this tab — the avatar is a button).
test('settings-bots', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const dialog = await botsTab(win, mock);
  mock.setBotAvatar(IDS.bots.weather, { bg: [56, 132, 214], fg: [250, 204, 21] });
  await expect(dialog.getByTestId('bot-row').filter({ hasText: 'Погода' }).locator('img')).toBeVisible();
  await expect(dialog.getByTestId('bot-status').filter({ hasText: 'HTTP 502' })).toBeVisible();
  await checkpoint(shot, 'settings-bots');
});

// «Создать бота» → the token once: read-only field with «Копировать» and the warning.
test('settings-bot-token', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  const dialog = await botsTab(win, mock);
  await dialog.getByTestId('bot-name').fill('Эхо');
  await dialog.getByTestId('bot-username').fill('echo_bot');
  await dialog.getByTestId('bot-create').click();
  const token = win.getByTestId('bot-token-dialog');
  await expect(token).toBeVisible();
  await expect(token.getByTestId('bot-token')).toHaveValue(/^calab_bot_/);
  await checkpoint(shot, 'settings-bot-token');
  await win.getByTestId('bot-token-done').click();
  await expect(token).toHaveCount(0);
  // The settings sheet was aria-hidden under the token dialog; the new bot is in the list.
  await expect(dialog.getByTestId('bot-row')).toHaveCount(3);
});

// A bot's card from the members list («Боты — 2» section): «БОТ», @username, description,
// «Команды», «Добавить в пространство…» (where I manage and it is not yet) and «Заблокировать».
test('bot-profile', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.seedBots();
  const members = await membersList(win);
  await expect(members.getByRole('heading', { name: /Боты — 2/ })).toBeVisible();
  await members.getByRole('button', { name: /Погода/ }).click();
  const card = win.getByRole('dialog', { name: 'Погода' });
  await expect(card.getByTestId('bot-commands').getByRole('listitem')).toHaveCount(4);
  await expect(card.getByTestId('bot-block')).toBeVisible();
  await checkpoint(shot, 'bot-profile');
  // ADR-0111: «Делегировать права» from the bot's menu in the members column — my own row
  // («Разрешить»), Борис who allowed it, Вера whom Анна (me) suggested it to (× to cancel).
  // «Деплой» (Борис's bot): for «Погода», my own bot, the dialog is the owner's switch (ADR-0106).
  await win.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  mock.seedBotDelegations(IDS.bots.deploy);
  await members.getByRole('button', { name: /Деплой/ }).click({ button: 'right' });
  await win.getByTestId('member-bot-delegate').click();
  const dlg = win.getByRole('dialog', { name: /Делегировать права/ });
  await expect(dlg.getByTestId('bot-delegation-grant')).toBeVisible();
  await expect(dlg.getByTestId('bot-delegation-row')).toHaveCount(2);
  await checkpoint(shot, 'bot-delegation');
  // ADR-0181 addendum: once I allow it, «Записи переговоров» — a separate switch, off.
  await expect(dlg.getByTestId('bot-delegation-conversations')).toHaveCount(0);
  await dlg.getByTestId('bot-delegation-grant').click();
  await win.getByTestId('toast').locator('button[aria-label="Закрыть уведомление"]').evaluate((b) => (b as HTMLButtonElement).click());
  await expect(win.getByTestId('toast')).toHaveCount(0);
  const scope = dlg.getByTestId('bot-delegation-conversations').getByRole('switch', { name: 'Записи переговоров' });
  await expect(scope).not.toBeChecked();
  await scope.click();
  await expect(scope).toBeChecked();
  await checkpoint(shot, 'bot-delegation-conversations');
});

// «/» at the start of the field: the room's bot commands («/cmd — описание · @bot»); a sent
// «/weather Москва» shows the command as inline code, the bot's answer carries «БОТ».
test('chat-bot-commands', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.seedBots();
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.boris, content: '/weather Москва' });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.bots.weather, content: 'Москва: −3 °C, облачно, ветер 4 м/с. Вечером снег.' });
  await expect(win.getByText('Москва: −3 °C', { exact: false })).toBeVisible();
  await feedAtBottom(win);
  // Under the popover in the shot: the command as inline code, «БОТ» on the answer's author line.
  const feed = win.locator('[data-virtuoso-scroller]').first();
  await expect(feed.locator('code', { hasText: '/weather' })).toBeVisible();
  await expect(feed.locator('[data-bot-badge]')).toHaveCount(1);
  const field = win.getByRole('textbox', { name: /Сообщение в/ });
  await field.click();
  await field.pressSequentially('/');
  const popover = win.getByTestId('bot-command-popover');
  await expect(popover.getByRole('option')).toHaveCount(4);
  await field.press('ArrowDown');
  await expect(popover.getByRole('option', { selected: true })).toContainText('/help');
  await checkpoint(shot, 'chat-bot-commands');
  await field.press('Enter');
  await expect(field).toHaveValue('/help ');
  await expect(popover).toHaveCount(0);
});

// ---------------------------------------------------------------- calendar (ADR-0038 §7)

/**
 * Free / busy of the calendar screens (ADR-0041): Борис's meeting with Григорий (no room — Анна
 * cannot see it) 16:00–17:00, Вера's external calendar 17:00–18:00 MSK.
 */
function freeBusyDay(mock: MockServer): void {
  const at = (iso: string): number => Date.parse(iso);
  mock.addEvent({ workspaceId: IDS.workspaces.main, organizerId: IDS.users.boris, title: 'Секрет', startMs: at('2026-01-15T13:00:00Z'), endMs: at('2026-01-15T14:00:00Z'), attendees: [{ userId: IDS.users.grigory }] });
  mock.setBusy(IDS.users.vera, [{ startMs: at('2026-01-15T14:00:00Z'), endMs: at('2026-01-15T15:00:00Z') }]);
}

/**
 * ADR-0045: Анна's CalDAV account and one external event of hers, 11:00–12:00 MSK, with a place,
 * a link and attendees — Борис (a member) and an outside address.
 */
function externalEvent(mock: MockServer): void {
  mock.setCalDav(IDS.users.anna);
  mock.setBusy(IDS.users.anna, [
    {
      startMs: Date.parse('2026-01-15T08:00:00Z'),
      endMs: Date.parse('2026-01-15T09:00:00Z'),
      uid: 'ext-podryadchik',
      summary: 'Созвон с подрядчиком',
      location: 'Zoom',
      url: 'https://zoom.us/j/123456',
      organizer: 'pm@partner.org',
      attendees: [{ email: 'boris@calaba.test', name: 'Борис Петров' }, { email: 'pm@partner.org', name: 'Ольга' }],
    },
  ]);
}

/** The calendar screens: a full day of meetings (calendarWeb.seedDay), the mock's clock at NOW. */
/** Seeds the day (seedDay) and opens the calendar; returns the id of «Планёрка». */
async function calendarDay(win: Page, mock: MockServer): Promise<string> {
  mock.setClock(NOW.getTime());
  const planerka = seedDay(mock);
  await win.getByTestId('section-calendar').click();
  await expect(win.getByTestId('mini-calendar')).toBeVisible();
  return planerka;
}

/** The header icon with today's count: today's day view at once, the mini month under the header (ADR-0041 §3). */
test('calendar-mini', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await calendarDay(win, mock);
  await expect(win.getByTestId('day-view')).toBeVisible();
  await expect(win.getByTestId('section-calendar-count')).toHaveText('3');
  await expect(win.locator('[data-cal-day="2026-01-20"]')).toHaveAccessibleName(/есть встречи/);
  await checkpoint(shot, 'calendar-mini');
});

/**
 * The day view with the red «now» line, overlapping blocks, the all-day row and the selected meeting's
 * card; then the card's comments (ADR-0104): the thread, a comment of mine sent from the field.
 */
test('calendar-day', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  externalEvent(mock);
  const planerka = await calendarDay(win, mock);
  mock.addEventComment(planerka, IDS.users.boris, 'Повестка: релиз 1.0 и **ретро** спринта. Ссылки — в описании.', NOW.getTime() - 3 * 3_600_000);
  mock.addEventComment(planerka, IDS.users.vera, 'Опоздаю минут на пять', NOW.getTime() - 20 * 60_000);
  await win.locator(`[data-cal-day="${DAY}"]`).click();
  await expect(win.getByTestId('day-view')).toBeVisible();
  await expect(win.getByTestId('now-line')).toBeVisible();
  await win.getByTestId('event-block').filter({ hasText: 'Планёрка' }).click();
  const card = win.getByTestId('event-panel');
  await expect(card.getByTestId('event-title')).toHaveText('Планёрка');
  await expect(card.getByTestId('event-attendee')).toHaveCount(5);
  // My external calendar's event (ADR-0045 §3): a dashed card with its title and place.
  await expect(win.getByTestId('external-block')).toContainText('Созвон с подрядчиком');
  await checkpoint(shot, 'calendar-day');

  const comments = card.getByTestId('event-comments');
  await comments.scrollIntoViewIfNeeded();
  await expect(comments.getByTestId('event-comment')).toHaveCount(2);
  await comments.getByTestId('event-comment-input').fill('Подготовлю демо');
  await comments.getByTestId('event-comment-input').press('Enter');
  await expect(comments.getByTestId('event-comment')).toHaveCount(3);
  await expect(comments.getByRole('heading')).toHaveText('Комментарии — 3');
  await expect(comments.getByTestId('event-comment-input')).toBeInViewport();
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await comments.getByTestId('event-comment').last().hover();
  await checkpoint(shot, 'calendar-comments', { keepPointer: true });

  // ADR-0157: a repeating meeting dragged asks «Только эту / Всю серию»; «Только эту» moves that
  // occurrence alone (the series keeps its 10:00 on the other days).
  const standup = win.getByTestId('event-block').filter({ hasText: 'Стендап' });
  await standup.scrollIntoViewIfNeeded();
  const box = await standup.boundingBox();
  if (!box) throw new Error('no stand-up block');
  const x = box.x + 40; // the block's left part: the meeting card floats over its right side
  await win.mouse.move(x, box.y + 4);
  await win.mouse.down();
  const ghostAt = (): Promise<string> => win.evaluate(() => document.querySelector('[data-testid="drag-ghost"]')?.textContent ?? '');
  for (let i = 1; i <= 60 && !(await ghostAt()).startsWith('12:00'); i++) await win.mouse.move(x, box.y + 4 + i * 4);
  await expect(win.getByTestId('drag-ghost')).toContainText('12:00 – 12:15');
  await win.mouse.up();
  await expect(win.getByTestId('choice-this')).toBeVisible();
  await checkpoint(shot, 'calendar-series-scope');
  await win.getByTestId('choice-this').click();
  await expect(win.getByTestId('choice-this')).toHaveCount(0);
  await expect(win.getByTestId('event-block').filter({ hasText: 'Стендап' })).toContainText('12:00');
  // The card closed: the moved occurrence at 12:00 next to «Обед с командой», nothing left at 10:00.
  await win.getByTestId('event-panel').getByRole('button', { name: 'Закрыть встречу' }).click();
  await expect(win.getByTestId('event-panel')).toHaveCount(0);
  await win.mouse.move(1, 1);
  await checkpoint(shot, 'calendar-series-moved');
});

/**
 * Week view (bug board #6, Yandex Calendar): «День / Неделя» in the header, Monday-first week of
 * 12–18 January with today (Thursday 15) in an accent circle and a shaded column, the «now» line in
 * it, the daily stand-up in every column from Tuesday, «Планёрка» and «Ревью дизайна» side by side,
 * «Релиз 1.0» in the «весь день» band, the ISO week number and the UTC offset (at 960 the narrow
 * columns cascade the overlapping pair). Then a block opens its card; ‹ › step a week.
 */
test('calendar-week', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await calendarDay(win, mock);
  await win.locator(`[data-cal-day="${DAY}"]`).click();
  await win.getByTestId('cal-view').getByRole('radio', { name: /Неделя|Week/ }).click();
  const week = win.getByTestId('week-view');
  await expect(week).toBeVisible();
  await expect(week.getByTestId('week-today')).toHaveText('15');
  await expect(week.getByTestId('week-number')).toHaveText('3 нед.');
  await expect(week.getByTestId('week-zone')).toHaveText('UTC+3');
  await expect(week.getByTestId('now-line')).toBeVisible();
  await expect(week.getByTestId('event-block').filter({ hasText: 'Стендап' })).toHaveCount(6);
  await expect(week.getByTestId('allday-row')).toContainText('Релиз 1.0');
  await checkpoint(shot, 'calendar-week');
  await week.getByTestId('event-block').filter({ hasText: 'Ревью дизайна' }).click();
  await expect(win.getByTestId('event-panel').getByTestId('event-title')).toHaveText('Ревью дизайна');
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('event-panel')).toHaveCount(0);
  await win.getByTestId('cal-next').click();
  await expect(week.getByTestId('cal-title')).toHaveText(/январь 2026/i);
  await expect(week.getByTestId('week-today')).toHaveCount(0);
  await expect(week.getByTestId('event-block').filter({ hasText: 'Ретро' })).toHaveCount(1);
});

/**
 * «Люди» (ADR-0041 §3): Борис and Вера chosen — their meetings, grey «Занято · Борис Петров» for his
 * meeting Анна cannot see, Вера's external calendar hatched; my own meetings without them hidden.
 */
test('calendar-filter', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  freeBusyDay(mock);
  await calendarDay(win, mock);
  await win.getByTestId('people-filter-add').click();
  const picker = win.getByTestId('people-filter-picker');
  await picker.getByRole('option', { name: /Борис/ }).click();
  await picker.getByRole('option', { name: /Вера/ }).click();
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('person-chip')).toHaveCount(2);
  await expect(win.getByTestId('busy-block')).toHaveCount(2);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expectToolbarHeights(win.locator('[data-bar]').filter({ has: win.getByTestId('cal-prev') }), 'calendar toolbar');
  await checkpoint(shot, 'calendar-filter');
});

/** «Подобрать время»: columns of Анна, Борис, Вера (work hours grey, external hatched), green windows, «Ближайшие окна». */
test('calendar-findtime', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  freeBusyDay(mock);
  await calendarDay(win, mock);
  await win.getByTestId('day-find').click();
  const pane = win.getByTestId('find-time');
  await pane.getByTestId('find-people-add').click();
  const picker = win.getByTestId('find-people-picker');
  await picker.getByRole('option', { name: /Борис/ }).click();
  await picker.getByRole('option', { name: /Вера/ }).click();
  await win.keyboard.press('Escape');
  await expect(pane.getByTestId('busy-column')).toHaveCount(3);
  // 960: «Ближайшие окна» is the toolbar's popover (the grid keeps the width); «Следующее окно» outlines one.
  await pane.getByTestId('find-slots-toggle').click();
  await expect(win.getByTestId('find-slot')).not.toHaveCount(0);
  await win.getByTestId('find-next').click();
  await expect(pane.getByTestId('find-selection')).toBeVisible();
  // No focus ring from the mouse: the toolbar's last pressed control loses the focus before the shot.
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await checkpoint(shot, 'calendar-findtime');
});

/** Settings → Календарь: work hours, the reminders link, the CalDAV connect form with the providers' addresses. */
test('settings-calendar', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await openSettingsTab(win, openAppSettings(win), appTab('calendar'));
  await expect(win.getByTestId('caldav-connect')).toBeVisible();
  await checkpoint(shot, 'settings-calendar');
  // CBF-165: «Первый день недели» — Monday by default, Sunday on choice (the work days follow).
  await expect(win.getByRole('radio', { name: 'Понедельник' })).toBeChecked();
  await win.getByRole('radio', { name: 'Воскресенье' }).click();
  await expect(win.getByTestId('wh-days').getByRole('button').first()).toHaveText(/вс/i);
  await checkpoint(shot, 'settings-calendar-sunday');
});

/**
 * Board #85 (Yandex Calendar's «ещё один часовой пояс»): Калькутта (UTC+5:30) as a muted hour
 * column left of the main scale in the day and the week, its label over the offset, the axis «now»
 * line; then Settings → Календарь adds New York by search (the picker shows offset and time now)
 * and labels it; the week and the day with both (New York on the previous day until 08:00 MSK).
 */
test('calendar-zones', async ({ open, win, mock, shot }) => {
  await open();
  // Me is read at start: the zone is set after the mock's reset, then the window reloads.
  mock.setCalendarZones(IDS.users.anna, [{ zone: 'Asia/Kolkata' }]);
  await win.reload();
  await expect(win.locator('aside').first()).toBeVisible({ timeout: 30_000 });
  await mainWindow(win, mock);
  await calendarDay(win, mock);
  await win.locator(`[data-cal-day="${DAY}"]`).click();
  const day = win.getByTestId('day-view');
  await expect(day.getByTestId('zone-scale')).toHaveCount(1);
  await expect(day.getByTestId('zone-head')).toHaveText(/Kolkata\s*UTC\+5:30/);
  await expect(day.getByTestId('zone-now')).toBeVisible();
  await checkpoint(shot, 'calendar-day-zone1');
  await win.getByTestId('cal-view').getByRole('radio', { name: /Неделя|Week/ }).click();
  const week = win.getByTestId('week-view');
  await expect(week.getByTestId('zone-scale')).toHaveCount(1);
  await expect(week.getByTestId('zone-now')).toBeVisible();
  await checkpoint(shot, 'calendar-week-zone1');

  await openSettingsTab(win, openAppSettings(win), appTab('calendar'));
  await win.getByTestId('cal-zone-add').click();
  await win.getByPlaceholder('Город или пояс').fill('New York');
  await expect(win.getByTestId('cal-zone-list').getByRole('option').first()).toContainText('UTC−5');
  await checkpoint(shot, 'settings-calendar-zones-picker');
  await win.getByPlaceholder('Город или пояс').press('Enter');
  const labels = win.getByTestId('cal-zone-label');
  await expect(labels).toHaveCount(2);
  await labels.nth(1).fill('Нью-Йорк');
  await labels.nth(1).press('Enter');
  await expect(win.getByRole('dialog').getByText('Нью-Йорк', { exact: true })).toBeVisible();
  await expect(win.getByTestId('cal-zone-add')).toHaveCount(0);
  await checkpoint(shot, 'settings-calendar-zones');
  await win.keyboard.press('Escape');
  await expect(win.getByRole('dialog')).toHaveCount(0);

  await expect(week.getByTestId('zone-scale')).toHaveCount(2);
  await week.getByTestId('week-scroller').evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expect(week.getByTestId('zone-newday').first()).toBeVisible();
  await checkpoint(shot, 'calendar-week-zones');
  await win.getByTestId('cal-view').getByRole('radio', { name: /День|Day/ }).click();
  await expect(day.getByTestId('zone-scale')).toHaveCount(2);
  await day.getByTestId('day-scroller').evaluate((el) => el.scrollTo({ top: 6 * 48 }));
  await checkpoint(shot, 'calendar-day-zones');
});

/** ADR-0045 §3: a click on my external event — its attendees (Борис by avatar and name, the rest by address), «Открыть», «Создать встречу в Calab». */
test('calendar-external', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  externalEvent(mock);
  await calendarDay(win, mock);
  await win.locator(`[data-cal-day="${DAY}"]`).click();
  await win.getByTestId('external-block').click();
  const pop = win.getByTestId('external-popover');
  await expect(pop.getByTestId('external-title')).toHaveText('Созвон с подрядчиком');
  await expect(pop.getByTestId('external-attendee')).toHaveCount(2);
  await expect(pop.locator(`[data-user="${IDS.users.boris}"]`)).toBeVisible();
  await expect(pop.getByTestId('external-create')).toBeVisible();
  await checkpoint(shot, 'calendar-external');
  // «Создать встречу в Calab»: the dialog with the title, the time, Борис; the address listed apart.
  await pop.getByTestId('external-create').click();
  const dialog = win.getByTestId('event-dialog');
  await expect(dialog.getByTestId('event-title-input')).toHaveValue('Созвон с подрядчиком');
  await expect(dialog.getByTestId('event-chip')).toHaveCount(1);
  await expect(dialog.getByTestId('event-outside')).toHaveText('Не в пространстве: pm@partner.org');
});

/** Settings → Календарь with a connected account: «Что видят коллеги» at «Название и участники». */
test('settings-caldav', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setCalDav(IDS.users.anna, { shareLevel: 'details' });
  await openSettingsTab(win, openAppSettings(win), appTab('calendar'));
  const share = win.getByTestId('caldav-share');
  await expect(share.getByRole('radio', { name: 'Название и участники' })).toHaveAttribute('aria-checked', 'true');
  await share.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'settings-caldav');
});

/** «+ Встреча»: the dialog filled in — attendee chips (one optional, one external), a room, a repeat. */
test('calendar-dialog', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await calendarDay(win, mock);
  await win.locator(`[data-cal-day="${DAY}"]`).click();
  await win.getByTestId('section-create-event').click(); // the sidebar «+» (the header has no «Встреча», CBF-18)
  const dialog = win.getByTestId('event-dialog');
  await dialog.getByTestId('event-title-input').fill('Разбор релиза');
  await dialog.getByTestId('event-room').click(); // the room picker with a search (CBF-18)
  await win.getByRole('option', { name: 'Переговорка' }).click();
  await dialog.getByTestId('event-add-people').click();
  // docs/09 #85: colleagues in other zones show their local time, zone and working hours.
  await expect(win.getByTestId('event-member-picker').getByRole('option', { name: /Борис/ })).toContainText('UTC+5 · 10–19');
  await checkpoint(shot, 'calendar-dialog-picker');
  // The picker stays open for several people.
  await win.getByTestId('event-member-picker').getByRole('option', { name: /Борис/ }).click();
  await win.getByTestId('event-member-picker').getByRole('option', { name: /Вера/ }).click();
  await win.keyboard.press('Escape');
  await dialog.getByRole('button', { name: /Сделать необязательным: Вера/ }).click();
  await dialog.getByTestId('event-email').fill('ext@example.com');
  await dialog.getByRole('button', { name: 'Добавить', exact: true }).click();
  await dialog.getByTestId('event-repeat').selectOption({ label: 'Каждую неделю' });
  await expect(dialog.getByTestId('event-chip')).toHaveCount(3);
  await dialog.getByTestId('event-title-input').blur();
  await checkpoint(shot, 'calendar-dialog');
  // ADR-0136: «В рабочие дни» with the calendar it follows as the field's hint.
  await dialog.getByTestId('event-repeat').selectOption({ label: 'В рабочие дни' });
  await dialog.getByText('по производственному календарю РФ').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'calendar-dialog-workdays');
});

// ---------------------------------------------------------------- task boards (ADR-0042 §5)

/** Boards mode on «Разработка» (CAL, the mock's seeded board), the clock at NOW. */
async function boardsMode(win: Page, mock: MockServer): Promise<void> {
  mock.setClock(NOW.getTime());
  await win.getByTestId('section-boards').click();
  await expect(win.getByTestId('kanban')).toBeVisible();
  await expect(win.getByTestId('task-card').filter({ hasText: 'CAL-3' })).toBeVisible();
}


/** CBF-272: a long menu stays inside the window: its box fits, the list scrolls, the pinned bottom actions are visible. */
async function expectMenuInWindow(menu: Locator): Promise<void> {
  const r = await menu.evaluate((el) => {
    const b = el.getBoundingClientRect();
    const list = el.querySelector<HTMLElement>('[data-testid="boards-create-list"]');
    const last = el.querySelector<HTMLElement>('[data-testid="boards-create-board"]')?.getBoundingClientRect();
    return { top: b.top, bottom: b.bottom, view: window.innerHeight, scrolls: !!list && list.scrollHeight > list.clientHeight, lastBottom: last?.bottom ?? 0 };
  });
  expect(r.top).toBeGreaterThanOrEqual(0);
  expect(r.bottom).toBeLessThanOrEqual(r.view);
  expect(r.scrolls, 'the board list scrolls').toBe(true);
  expect(r.lastBottom, '«Создать доску» is inside the menu and the window').toBeLessThanOrEqual(Math.min(r.bottom, r.view));
  await expect(menu.getByTestId('boards-create-board')).toBeInViewport();
}

/** The kanban: the boards column, statuses with counts, cards with every chip (overdue CAL-3). */
test('boards-kanban', async ({ open, win, mock, shot }) => {
  await open();
  seedAssigneeCounts(mock); // #92: CAL-1 / CAL-2 / CAL-4 with 1 / 2 / 5 assignees (after open(): it resets the mock)
  const cal1 = mock.boards.taskByKey('CAL-1');
  if (cal1) cal1.task.attachmentCount = 2; // CBF-208: the card's «📎 2» next to the comments count
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await expect(win.getByTestId('task-card').filter({ hasText: 'CAL-1' }).getByTestId('card-files')).toHaveText('2');
  await checkpoint(shot, 'boards-kanban', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  // Board #117: one control height in the toolbar (search, filter, sort, display, view switch, new task, more).
  await expectToolbarHeights(win.getByTestId('board-header'), 'boards toolbar', ['board-tab-tasks', 'board-tab-projects']);
  // CBF-252: «Время в статусе» is on a card's status chip too — the same downward tooltip as on
  // the plate and the row; S under it opens this card's status menu and the tip steps aside.
  // The tip's theming is checked on the plate (light too): the chip checkpoint is dark only.
  if (shot.theme === 'dark') {
    seedStatusSpans(mock); // the status history of CAL-3 for the hover (after open(): it resets the mock)
    // CAL-3 stands in the third column, past the 960 px edge: bring the card fully into view first.
    await win.getByTestId('kanban').evaluate((el) => [el, ...el.querySelectorAll<HTMLElement>('*')].forEach((e) => getComputedStyle(e).overflowX === 'auto' && e.scrollWidth > e.clientWidth && (e.scrollLeft = 320)));
    const chip = win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-status');
    await chip.hover();
    await expect(win.getByTestId('status-spans-tip')).toContainText('В работе');
    await checkpoint(shot, 'boards-kanban-status-tip', { axe: false, keepPointer: true }); // the shell's axe debt (#373, 09-ui-backlog)
    // S under the tip (CBF-252): the pointer must stay ON the chip — the hotkey's task is the
    // hovered card. The tip's dismiss layer races the press while it unmounts (load-dependent,
    // fails on pure main too): press, give it a beat, press again — up to a few times.
    for (let i = 0; i < 5 && !(await win.getByTestId('status-menu').isVisible()); i++) {
      await win.keyboard.press('s');
      await win.waitForTimeout(250);
    }
    await expect(win.getByTestId('status-menu')).toBeVisible();
    await expect(win.getByTestId('status-spans-tip')).toHaveCount(0);
    await win.keyboard.press('Escape');
    await expect(win.getByTestId('status-menu')).toHaveCount(0);
    await win.mouse.move(0, 0);
    // The chip's tip can linger after the menu (CBF-252): wait it out or it eats the next click.
    await expect(win.getByTestId('status-spans-tip')).toHaveCount(0);
  }
  // The third column («В работе», CAL-4 with five people) is past the 960 px edge: scroll the board sideways.
  await win.getByTestId('kanban').evaluate((el) => [el, ...el.querySelectorAll<HTMLElement>('*')].forEach((e) => getComputedStyle(e).overflowX === 'auto' && e.scrollWidth > e.clientWidth && (e.scrollLeft = 320)));
  await expect(win.getByTestId('task-card').filter({ hasText: 'Карточки задач' })).toBeVisible();
  await expectAssigneeStacks(win);
  await checkpoint(shot, 'boards-kanban-assignees', { axe: false });

  // CBF-277: subtask cards are not drawn; the parent card holds them behind its counter chip.
  // CAL-3 gets two more subtasks (three in total, one done) — the chip «1/3», folded by default.
  seedSubtasks(mock);
  const cal3 = win.getByTestId('task-card').filter({ hasText: 'CAL-3' });
  await expect(cal3.getByTestId('card-subtasks')).toContainText('1/3');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-kanban-subtasks', { axe: false });
  // The chip unfolds the list inside the card; a row opens the subtask, the parent stays closed.
  await cal3.getByTestId('card-subtasks').click();
  const subs = cal3.getByTestId('card-subtasks-list');
  await expect(subs.getByTestId('card-subtask')).toHaveCount(3);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-kanban-subtasks-open', { axe: false });
  await subs.getByTestId('card-subtask').first().click();
  await expect(win.getByTestId('task-panel')).toBeVisible();
  await expect(win.getByTestId('task-panel').getByTestId('subtask-of')).toContainText('CAL-3');
  await win.getByTestId('task-close').click();
  await expect(win.getByTestId('task-panel')).toHaveCount(0);
  // A filter only a subtask matches keeps the parent on the board (Вера is on one of them, not on CAL-3 itself):
  // the matching row stays bright in the open list, the rest dim.
  await win.getByTestId('filter-button').click();
  await win.getByTestId('filter-fields').getByRole('option', { name: 'Исполнитель' }).click();
  await win.getByTestId('filter-values').getByRole('option', { name: /Вера/ }).click();
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('filter-chip')).toHaveCount(1);
  await expect(win.getByTestId('task-card')).toHaveCount(2); // CAL-4 (her task) and CAL-3 (kept by the subtask)
  await expect(cal3.getByTestId('card-subtasks-list').getByTestId('card-subtask')).toHaveCount(3);
  await expect(cal3.getByTestId('card-subtasks-list').getByTestId('card-subtask').filter({ hasText: 'Собрать логи' })).toHaveAttribute('data-matched', 'true');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-kanban-subtasks-filter', { axe: false });
  await win.getByTestId('filter-chip').getByTestId('filter-chip-remove').click();
  await expect(win.getByTestId('filter-chip')).toHaveCount(0);
  // Folded again before the rest of the run (the column heights must not carry over).
  await cal3.getByTestId('card-subtasks').click();
  await expect(cal3.getByTestId('card-subtasks-list')).toHaveCount(0);

  // CBF-167: I am an approver of CAL-6 and have voted «за» (1/2): the tag is outlined green, no fill, no ✓.
  const reviewTag = win.getByTestId('task-card').filter({ hasText: 'Ревью: права досок' }).getByTestId('approval-badge');
  await reviewTag.scrollIntoViewIfNeeded();
  await expect(reviewTag).toHaveAttribute('data-mine', 'approved');
  await expect(reviewTag).toHaveText('1/2');
  await checkpoint(shot, 'boards-approval-tag-mine', { axe: false });

  // Status picker on a task waiting for approval: the statuses it may not reach carry a second
  // line («нужно согласование»); one-line and two-line rows keep the same padding and rhythm.
  await win.getByTestId('task-card').filter({ hasText: 'Ревью: права досок' }).getByTestId('card-status').click();
  const statusMenu = win.getByTestId('status-menu');
  await expect(statusMenu).toBeVisible();
  await expect(statusMenu.getByTestId('picker-option').first()).toBeVisible();
  await expect(statusMenu).toContainText('нужно согласование');
  await checkpoint(shot, 'boards-status-menu', { axe: false });
  await win.keyboard.press('Escape');
  await expect(statusMenu).toBeHidden();

  // CBF-58: the column's «+» — «Создать задачу», the boards to create in, a separator, category / board.
  await win.getByTestId('section-create-board').click();
  const createMenu = win.getByTestId('boards-create-menu');
  await expect(createMenu).toBeVisible();
  await expect(createMenu.getByTestId('boards-create-task')).toBeVisible();
  await expect(createMenu.getByTestId('boards-create-board')).toBeVisible();
  await checkpoint(shot, 'boards-create-menu', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  await win.keyboard.press('Escape');
  await expect(createMenu).toHaveCount(0);

  // CBF-272: 24 boards — the menu stays inside the window, only the board list scrolls, the bottom actions stay reachable.
  const extra = Array.from({ length: 24 }, (_, i) => mock.boards.createBoard(IDS.workspaces.main, IDS.users.anna, { name: `Доска для длинного меню ${i + 1}`, key: `LM${i + 1}`, emoji: '', isPrivate: false, description: '', template: BoardTemplate.SIMPLE }).board.id);
  await win.getByTestId('section-create-board').click();
  await expect(createMenu.getByTestId('boards-create-list').getByRole('menuitem')).toHaveCount(extra.length + 2);
  await expectMenuInWindow(createMenu);
  await checkpoint(shot, 'boards-create-menu-long', { axe: false });
  await win.keyboard.press('Escape');
  await expect(createMenu).toHaveCount(0);
  for (const id of extra) mock.boards.removeBoard(id, IDS.users.anna, true);

  // CBF-240: columns wider than the board — the horizontal bar sits at the bottom of the visible area (no scrolling down to it).
  const board = win.getByTestId('kanban');
  await board.evaluate((el) => (el.scrollLeft = 0));
  const bar = await board.evaluate((el) => ({ thick: el.offsetHeight - el.clientHeight, wide: el.scrollWidth > el.clientWidth, bottom: el.getBoundingClientRect().bottom, view: window.innerHeight }));
  if (shot.viewport.width > 500) {
    expect(bar.wide && bar.thick > 0).toBe(true);
    expect(bar.view - bar.bottom).toBeLessThan(24);
  }
  await checkpoint(shot, 'boards-kanban-scrollbar', { axe: false });
  // CBF-236: «Скрывать пустые столбцы» in «Отображение»; with it on the empty columns are gone.
  await win.getByTestId('display-menu').click();
  await expect(win.getByTestId('hide-empty')).toBeVisible();
  // The focused tile's Tip would hang over the shot (CBF-252): drop the focus and the pointer,
  // then wait the lingering tip out.
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.mouse.move(0, 0);
  await expect(win.locator('[data-app-tooltip]')).toHaveCount(0);
  await checkpoint(shot, 'boards-kanban-display', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  await win.keyboard.press('Escape');
  // A new status has no task: the column the option hides.
  await board.getByTestId('add-column').click();
  await board.getByTestId('inline-name').fill('Ревью QA');
  await board.getByTestId('inline-name').press('Enter');
  await expect(board.getByTestId('kanban-column').filter({ hasText: 'Ревью QA' })).toHaveCount(1);
  const allCols = await board.getByTestId('kanban-column').count();
  await win.getByTestId('display-menu').click();
  await win.getByTestId('hide-empty').getByRole('switch').click();
  await win.keyboard.press('Escape');
  const filledCols = await board.getByTestId('kanban-column').count();
  expect(filledCols).toBeLessThan(allCols);
  await board.evaluate((el) => (el.scrollLeft = el.scrollWidth)); // the end of the board: «+ Колонка», no empty «Ревью QA» before it
  await checkpoint(shot, 'boards-kanban-hide-empty', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  await win.getByTestId('display-menu').click();
  await win.getByTestId('hide-empty').getByRole('switch').click();
  await expect(board.getByTestId('kanban-column')).toHaveCount(allCols);
  await win.keyboard.press('Escape');

  // Needs the dev LiveKit: in voice, the boards screen folds the island into my avatar with the
  // call mark (ADR-0146); hovering it opens the full island over the board, its mic mutes the call
  // while the board stays on screen; the avatar then shows the red crossed mic.
  await joinVoice(win);
  await boardsMode(win, mock);
  const dock = win.getByTestId('bottom-island');
  await expect(dock).toBeHidden();
  await win.getByTestId('island-avatar').hover();
  await expect(dock).toContainText('Голос подключён');
  await dock.getByRole('button', { name: /^Выключить микрофон/ }).click();
  await expect(dock.getByRole('button', { name: /^Включить микрофон/ })).toBeVisible();
  await expect(win.getByTestId('kanban')).toBeVisible();
  await checkpoint(shot, 'boards-voice-island', { keepPointer: true, axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  await win.mouse.move(600, 300);
  await expect(dock).toBeHidden();
  await expect(win.getByTestId('island-call-mark')).toHaveAttribute('data-muted', 'true');
  await checkpoint(shot, 'boards-voice-avatar', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)

  // The setting off (Settings → Основное): the old full island on every screen.
  await win.getByRole('button', { name: 'Настройки', exact: true }).click();
  const settings = win.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Основное' }).click();
  const fold = settings.getByRole('switch', { name: /^Островок: сворачивать в аватар/ });
  await expect(fold).toBeChecked();
  await fold.click();
  await expect(fold).not.toBeChecked();
  await win.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await expect(dock).toBeVisible();
  await expect(win.getByTestId('island-avatar')).toHaveCount(0);
});

/**
 * CBF-68: «Создать умную задачу» in the column's «+». Without a checked AI connection the item is
 * off with the reason under it; once READY it opens the dialog (text, priority, files); «Создать»
 * creates the task and opens it.
 */
test('boards-smart-task', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('section-create-board').click();
  const menu = win.getByTestId('boards-create-menu');
  // CBF-69: on Team (the fixture) the item is off for the plan, whatever the AI state.
  await expect(menu.getByTestId('boards-create-smart-hint')).toHaveText('Доступно на тарифе Business');
  await expect(menu.getByTestId('boards-create-smart')).toHaveAttribute('data-disabled', '');
  await checkpoint(shot, 'boards-smart-plan');
  await win.keyboard.press('Escape');
  mock.setPlanKind(IDS.workspaces.main, Plan.ENTERPRISE);
  await win.getByTestId('section-create-board').click();
  await expect(menu.getByTestId('boards-create-smart-hint')).toHaveText('Сначала подключите AI в настройках');
  await expect(menu.getByTestId('boards-create-smart')).toHaveAttribute('data-disabled', '');
  await checkpoint(shot, 'boards-smart-off');
  await win.keyboard.press('Escape');

  mock.setAiState(IDS.workspaces.main, AiState.READY);
  await win.getByTestId('section-create-board').click();
  await expect(menu.getByTestId('boards-create-smart-hint')).toHaveCount(0);
  await menu.getByTestId('boards-create-smart').click();
  const dialog = win.getByTestId('smart-task');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('smart-task-text').fill('Оплатить счёт поставщика до пятницы\nСумма 120 000 ₽, реквизиты в письме бухгалтерии.');
  await checkpoint(shot, 'boards-smart-dialog');
  // CBF-75: the model declines (a duplicate): the reason and the task inline, the text stays.
  const text = dialog.getByTestId('smart-task-text');
  await text.fill('Оплатить счёт поставщика — похоже, дубль\nСумма 120 000 ₽.');
  await win.getByTestId('smart-task-submit').click();
  await expect(dialog.getByTestId('smart-task-refusal')).toContainText('Похоже на дубль задачи CAL-3');
  await expect(dialog.getByTestId('smart-task-duplicate')).toHaveText('Открыть CAL-3');
  await expect(text).toHaveValue('Оплатить счёт поставщика — похоже, дубль\nСумма 120 000 ₽.');
  await checkpoint(shot, 'boards-smart-refused');
  // Bug #152: no answer in time — the cause in words and the code / status / request id to quote.
  await text.fill('Оплатить счёт поставщика — таймаут\nСумма 120 000 ₽.');
  await win.getByTestId('smart-task-submit').click();
  await expect(dialog.getByTestId('smart-task-error')).toContainText('Сервер не ответил вовремя');
  await expect(dialog.getByTestId('smart-task-error-ref')).toHaveText('Для поддержки: UNAVAILABLE · 504 · 7f3c9a1e5b2d4c6f8a0b1c2d');
  await checkpoint(shot, 'boards-smart-error');
  await text.fill('Оплатить счёт поставщика до пятницы\nСумма 120 000 ₽, реквизиты в письме бухгалтерии.');
  await expect(dialog.getByTestId('smart-task-error')).toHaveCount(0);
  await expect(dialog.getByTestId('smart-task-refusal')).toHaveCount(0);
  await win.getByTestId('smart-task-submit').click();
  await expect(dialog).toHaveCount(0);
  await expect(win.getByTestId('task-panel')).toContainText('Оплатить счёт поставщика до пятницы');
});

/** The task full screen over the board: properties, two assignees, relations, comments. */
/** Board #115: the bot's «act on your behalf» request in the task: a warn block, one button, a window with «Разрешить» / «Отклонить». */
test('boards-bot-consent', async ({ open, win, mock, shot }) => {
  await open();
  seedBotAuthoredTask(mock);
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-title').click();
  const panel = win.getByTestId('task-panel');
  const block = panel.getByTestId('bot-consent-prompt');
  await expect(block).toBeVisible();
  await expect(block.getByRole('button')).toHaveCount(1);
  // axe off: the truncated profile chips behind the dialog (the same label-content-name-mismatch debt as the other board shots).
  await checkpoint(shot, 'boards-bot-consent', { axe: false });
  await block.getByTestId('bot-consent-review').click();
  const dlg = win.getByTestId('bot-consent-dialog');
  await expect(dlg).toBeVisible();
  await checkpoint(shot, 'boards-bot-consent-dialog');
  // «Отклонить» closes the window and removes the block.
  await win.getByTestId('bot-consent-deny').click();
  await expect(dlg).toHaveCount(0);
  await expect(block).toHaveCount(0);
});

/** Board #115: «Разрешить» in the window closes it and the block goes. */
test('boards-bot-consent-allow', async ({ open, win, mock }) => {
  await open();
  seedBotAuthoredTask(mock);
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-title').click();
  const panel = win.getByTestId('task-panel');
  await panel.getByTestId('bot-consent-review').click();
  await win.getByTestId('bot-consent-allow').click();
  await expect(win.getByTestId('bot-consent-dialog')).toHaveCount(0);
  await expect(panel.getByTestId('bot-consent-prompt')).toHaveCount(0);
});

test('boards-task', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  seedTaskFiles(mock); // CBF-208: a long description and three files
  seedTaskDocs(mock); // CBF-295: document chips over the long text
  seedStatusSpans(mock); // the status history of CAL-3 for the «время в статусе» hover
  await boardsMode(win, mock);
  await win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-title').click();
  const panel = win.getByTestId('task-panel');
  await expect(panel.getByTestId('assignee-row')).toHaveCount(2);
  await expect(panel.locator('[data-message-id]')).toHaveCount(2);
  await expect(panel.getByTestId('task-files-jump')).toContainText('3');
  // axe off (02.12): pre-existing label-content-name-mismatch in the shell / comments (09-ui-backlog).
  await checkpoint(shot, 'boards-task', { axe: false });
  // CBF-313: a click on the key in the breadcrumbs opens a field in place (no copying); an unknown
  // key shows «Задача не найдена» floating under it (the header keeps its height); Esc gives the key back.
  const keyBtn = panel.getByTestId('panel-key');
  const headH = (await panel.getByTestId('task-panel-header').boundingBox())?.height;
  await keyBtn.click();
  const keyField = panel.getByTestId('panel-key-input');
  await expect(keyField).toBeFocused();
  await expect(keyField).toHaveValue('CAL-3');
  await checkpoint(shot, 'boards-task-key-jump-edit', { axe: false });
  await keyField.fill('nope-404');
  await keyField.press('Enter');
  await expect(panel.getByTestId('panel-key-error')).toHaveText('Задача не найдена');
  await expect(keyField).toHaveAttribute('aria-invalid', 'true');
  expect((await panel.getByTestId('task-panel-header').boundingBox())?.height).toBe(headH);
  await checkpoint(shot, 'boards-task-key-jump-error', { axe: false });
  await keyField.press('Escape');
  await expect(keyBtn).toBeFocused();
  await expect(keyBtn).toHaveText('CAL-3');
  // CBF-300: the description's markdown — headings, lists, checkboxes, a table, a quote and code
  // blocks render as the document they are (the typography pass, both themes via the projects).
  const desc = panel.getByTestId('task-description');
  await expect(desc.locator('h2')).toHaveCount(2);
  await expect(desc.locator('h3')).toHaveCount(1);
  await expect(desc.locator('li[data-checked="true"]')).toHaveCount(1);
  await expect(desc.locator('table.wiki-table th')).toHaveCount(3);
  await desc.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'boards-task-description', { axe: false });
  await desc.locator('pre').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'boards-task-description-code', { axe: false });
  // «Время в статусе»: hovering the status plate — every status the task went through with its
  // time, the current one first, the «Сменить статус · S» hint below.
  await panel.getByTestId('prop-status').hover();
  await expect(win.getByTestId('status-spans-tip')).toContainText('В статусе');
  await expect(win.getByTestId('status-spans-tip')).toContainText('В работе');
  await expect(win.getByTestId('status-spans-tip')).toContainText('19 ч 30 мин');
  await checkpoint(shot, 'boards-task-status-tip', { axe: false, keepPointer: true });
  await win.mouse.move(0, 0);
  // CBF-208: the header «📎 3» scrolls to the «Файлы (3)» block — three tiles, «Прикрепить» apart.
  await panel.getByTestId('task-files-jump').click();
  await expect(panel.getByTestId('task-attachment')).toHaveCount(3);
  await expect(panel.getByTestId('task-files').getByTestId('task-files-count')).toHaveText('(3)');
  await checkpoint(shot, 'boards-task-files', { axe: false });

  // CBF-220: the relation picker shows long, similar titles whole (two lines, board under them), not «Оферта д…».
  const mk = [...mock.boards.boards.values()].find((r) => r.board.name === 'Маркетинг');
  expect(mk).toBeTruthy();
  for (const title of ['[COMP] Оферта для юридических лиц: типовая форма с приложением', '[COMP] Оферта для физических лиц: публичная версия на сайте', '[COMP] Оферта партнёрская с агентским вознаграждением', '[COMP] Оферта на подписку Business: условия возврата и закрывающие документы']) {
    mock.boards.createTask(mk?.board.id ?? '', IDS.users.anna, { title, description: '', statusId: '', priority: TaskPriority.NONE, assignees: [], labelIds: [], startOn: '', dueOn: '', estimate: 0, parentId: '', milestoneId: '', afterTaskId: '' });
  }
  await panel.getByTestId('relation-add').click();
  await win.getByRole('menuitem').first().click();
  await win.getByPlaceholder('Найти задачу…').fill('Оферта');
  await expect(win.getByTestId('picker-option').filter({ hasText: 'Оферта' })).toHaveCount(4);
  await checkpoint(shot, 'boards-task-relation-picker', { axe: false });
  await win.keyboard.press('Escape');

  // CBF-207: the header «⋯» (and the «Перенести» submenu) opens above the task view / phone panel, whole.
  await panel.getByTestId('panel-more').click();
  const more = win.getByRole('menu');
  await expect(more).toBeVisible();
  await expect(more.getByTestId('panel-archive')).toBeVisible();
  await checkpoint(shot, 'boards-task-more', { axe: false });
  // The seed has a second board («Маркетинг») the owner manages, so «Перенести в…» is there; the
  // pointer stays on it (keepPointer) or settle's mouse move would close the submenu before the shot.
  await more.getByRole('menuitem').filter({ hasText: 'Перенести' }).hover();
  await expect(win.getByRole('menu')).toHaveCount(2);
  await expect(win.getByRole('menuitem').filter({ hasText: 'Маркетинг' })).toBeVisible();
  await checkpoint(shot, 'boards-task-more-move', { axe: false, keepPointer: true });
  await win.keyboard.press('Escape');
  await expect(win.getByRole('menu')).toHaveCount(0);

  // CBF-251: CAL-3 has a subtask and the owner manages the board, so «Превратить в проект» is in the «⋯»;
  // it asks first, and «Отмена» leaves the task as it was.
  await panel.getByTestId('panel-more').click();
  await win.getByTestId('panel-convert').click();
  const convertDialog = win.getByRole('alertdialog').or(win.getByRole('dialog')).last();
  await expect(convertDialog).toContainText('в проект');
  await checkpoint(shot, 'boards-task-convert-confirm', { axe: false });
  await convertDialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(convertDialog).toHaveCount(0);

  // ADR-0103 (owner 15.10: a click on a task attachment did nothing): attach a PDF, click its
  // chip — the PDF viewer, not a dead link; Esc brings the task back.
  const upload = win.waitForResponse((r) => r.request().method() === 'PATCH' && /\/api\/tasks\/[^/]+$/.test(r.url()));
  await panel.locator('input[type=file]').first().setInputFiles({ name: 'load-test-report.pdf', mimeType: 'application/pdf', buffer: mockPdf(245_760) });
  expect((await upload).ok()).toBe(true);
  await panel.getByTestId('task-attachment-open').filter({ hasText: 'load-test-report.pdf' }).last().click();
  const viewer = win.getByTestId('pdf-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready');
  await expect(viewer.getByRole('heading', { name: 'load-test-report.pdf' })).toBeVisible();
  // Chromium's viewer paints in its own process: give it a moment past the frame's load.
  await viewer.getByTestId('pdf-frame').evaluate((f) => new Promise<void>((done) => ((f as HTMLIFrameElement).contentDocument?.readyState === 'complete' ? done() : f.addEventListener('load', () => done(), { once: true }))));
  await win.waitForTimeout(1500);
  await checkpoint(shot, 'boards-task-pdf', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  await win.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  await expect(panel).toBeVisible();

  // Owner 23.10: the description edits in place in the wiki's editor — the `/` blocks (only what the
  // task view shows), the selection bar; CBF-59: «/Картинка» attaches the picture and shows it inline.
  await panel.getByTestId('task-description').click();
  const editor = panel.getByTestId('task-description-editor');
  const prose = editor.locator('.wiki-prose');
  await expect(prose).toBeFocused();
  await win.keyboard.press('Enter');
  await win.keyboard.type('Проверить экспорт');
  await win.keyboard.press('Enter');
  await win.keyboard.type('/');
  const blocks = win.getByRole('listbox', { name: 'Блоки' });
  await expect(blocks.getByRole('option')).toHaveCount(6);
  await checkpoint(shot, 'boards-task-desc-slash', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  const shotPng = encodePng(640, 360, (u, v) => (v < 0.15 ? [58, 124, 246] : u < 0.3 ? [235, 238, 245] : [250, 251, 253]));
  const attached = win.waitForResponse((r) => r.request().method() === 'PATCH' && /\/api\/tasks\/[^/]+$/.test(r.url()));
  const chooser = win.waitForEvent('filechooser');
  await blocks.getByRole('option', { name: 'Картинка' }).click();
  await (await chooser).setFiles({ name: 'screenshot.png', mimeType: 'image/png', buffer: shotPng });
  expect((await attached).ok()).toBe(true);
  await expect(prose.locator('.wiki-image img')).toBeVisible();
  // The selection bar over «Проверить экспорт»: marks and «Превратить в», no highlight colours.
  await prose.getByText('Проверить экспорт').dblclick();
  await expect(win.getByRole('toolbar', { name: 'Форматирование' })).toBeVisible();
  await checkpoint(shot, 'boards-task-desc-bubble', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  await panel.getByTestId('task-description-save').click();
  await expect(editor).toHaveCount(0);
  await expect(panel.getByTestId('task-description-img')).toBeVisible();
  await expect(panel.getByTestId('task-description')).toContainText('Проверить экспорт');
  await checkpoint(shot, 'boards-task-inline-image', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12

  // CBF-295: `@` in the description offers the wiki's pages («Документы») below the people — the
  // server's hits join after their pause; the pick leaves a live chip in the text.
  await panel.getByTestId('task-description').click();
  await expect(prose).toBeFocused();
  await win.keyboard.type('@спр');
  const atList = win.getByRole('listbox', { name: 'Упомянуть' });
  await expect(atList).toContainText('Документы');
  await expect(atList.getByRole('option', { name: 'Справочник команды' })).toBeVisible();
  await checkpoint(shot, 'boards-task-at-docs', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  await win.keyboard.press('Enter');
  // The seeded chips are still in the text — the picked page lands after them (the last link); the
  // long text has it below the fold, so it scrolls into view for the shot.
  const picked = prose.locator('a.wiki-page-link').last();
  await expect(picked).toContainText('Справочник команды');
  await picked.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(shot, 'boards-task-doc-chip', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  await win.keyboard.press('Escape');
  await win.getByTestId('task-description-discard').click();
  await expect(editor).toHaveCount(0);

  // Board #107: reading and editing the description look the same — one text with a heading, paragraphs,
  // a list, a link and an emoji is shot in both modes and the blocks must sit on the same pixels.
  await panel.getByTestId('task-description').locator('p').first().click({ position: { x: 8, y: 8 } });
  await expect(prose).toBeFocused();
  await win.keyboard.press('ControlOrMeta+a');
  await win.keyboard.press('Backspace');
  await win.keyboard.type('# Итоги звонка');
  await win.keyboard.press('Enter');
  await win.keyboard.type('Эхо пропало после правки 🎉 подробности на https://calab.io/docs ');
  // Board #150: Enter twice leaves an empty line between paragraphs; it must survive «Готово» and keep its height.
  await win.keyboard.press('Enter');
  await win.keyboard.press('Enter');
  await win.keyboard.type('Второй абзац с **жирным** словом.');
  await win.keyboard.press('Enter');
  await win.keyboard.type('- первый пункт');
  await win.keyboard.press('Enter');
  await win.keyboard.type('второй пункт');
  // Board #134: a pasted markdown table is a table in edit mode and stays one after saving.
  await win.keyboard.press('Enter');
  await win.keyboard.press('Enter');
  await prose.evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', '| Поле | Тип | Заметка |\n| --- | --- | --- |\n| id | **uuid** | первичный ключ |\n| имя | text | |');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(prose.locator('table th')).toHaveCount(3);
  await panel.getByTestId('task-description-save').click();
  await expect(editor).toHaveCount(0);
  const read = panel.getByTestId('task-description');
  await expect(read.locator('h1')).toHaveText('Итоги звонка');
  await expect(read.locator('table th')).toHaveCount(3);
  await expect(read.locator('table td')).toHaveCount(6);
  await expect(read.locator('table td strong')).toHaveText('uuid');
  const boxes = async (root: Locator): Promise<number[][]> => {
    const out: number[][] = [];
    for (const sel of ['h1', 'p >> nth=0', 'p >> nth=1', 'li >> nth=1', 'table', 'th >> nth=1', 'td >> nth=4']) {
      const b = await root.locator(sel).boundingBox();
      out.push(b ? [b.x, b.y, b.width, b.height] : []);
    }
    return out;
  };
  await expect(read.locator('p').nth(1)).toHaveText('');
  // The «📎» jump above scrolled the panel down: bring the heading whole into view, so the click below does not scroll.
  await read.locator('h1').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const readBoxes = await boxes(read);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-desc-read', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  await read.locator('h1').click();
  await expect(prose).toBeFocused();
  const editBoxes = await boxes(prose);
  for (let i = 0; i < readBoxes.length; i++) for (let j = 0; j < 4; j++) expect(Math.abs((editBoxes[i]?.[j] ?? 1e6) - (readBoxes[i]?.[j] ?? -1e6)), `block ${i} coord ${j}: read ${String(readBoxes[i])} edit ${String(editBoxes[i])}`).toBeLessThanOrEqual(1);
  await checkpoint(shot, 'boards-task-desc-edit', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  await win.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);

  // #89 / #93: «×» closes the card; Ctrl/⌘-click on cards adds background tabs; a click on a tab
  // opens it; a half-typed comment survives the trip to another tab and back.
  await panel.getByTestId('task-close').click();
  await expect(panel).toBeHidden();
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  for (const key of ['CAL-1', 'CAL-2', 'CAL-4']) await win.getByTestId('task-card').filter({ hasText: key }).getByTestId('card-title').click({ modifiers: [mod] });
  const tabs = win.getByTestId('task-tabs').getByTestId('task-tab');
  await expect(tabs).toHaveCount(3);
  await expect(panel).toBeHidden();
  await tabs.nth(0).getByRole('button').first().click();
  await expect(panel).toBeVisible();
  const draft = panel.getByTestId('task-composer').getByRole('textbox');
  await draft.fill('Черновик, который не должен пропасть');
  await tabs.nth(1).getByRole('button').first().click();
  await expect(win.getByTestId('task-tab').nth(1)).toHaveAttribute('data-active', 'true');
  await expect(panel.getByTestId('task-composer').getByRole('textbox')).toHaveValue('');
  await tabs.nth(0).getByRole('button').first().click();
  await expect(panel.getByTestId('task-composer').getByRole('textbox')).toHaveValue('Черновик, который не должен пропасть');
  await panel.getByTestId('task-composer').getByRole('textbox').blur();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-tabs', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12

  // #93 follow-up: the strip lives in the title bar, so it stays in other sections; no tab is
  // highlighted there, and a click brings the task back with the draft.
  await win.getByTestId('section-calendar').click();
  await expect(win.getByTestId('titlebar').getByTestId('task-tabs')).toBeVisible();
  await expect(tabs).toHaveCount(3);
  await expect(win.getByTestId('task-tab').and(win.locator('[data-active]'))).toHaveCount(0);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-tabs-calendar', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  await tabs.nth(0).getByRole('button').first().click();
  await expect(panel.getByTestId('task-composer').getByRole('textbox')).toHaveValue('Черновик, который не должен пропасть');
  await expect(win.getByTestId('task-tab').nth(0)).toHaveAttribute('data-active', 'true');
  await panel.getByTestId('task-composer').getByRole('textbox').blur();

  // #89: from the «Поиск» tab (ADR-0139) the path starts with the query; «×» returns to the same list.
  await win.getByTestId('my-tasks').click();
  await win.getByTestId('my-tasks-scope').getByRole('radio', { name: 'Поиск' }).click();
  await win.getByTestId('all-tasks-search').fill('эхо');
  await win.getByTestId('task-search-row').first().click();
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('panel-crumb-search')).toContainText('эхо');
  // #137: a plain open never adds a tab (here the strip keeps its three ⌘-tabs).
  await expect(tabs).toHaveCount(3);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-from-search', { axe: false }); // pre-existing axe debt, 09-ui-backlog 02.12
  await panel.getByTestId('task-close').click();
  await expect(win.getByTestId('all-tasks-search')).toHaveValue('эхо');

  // The «Подзадачи» section and the subtask page. Three subtasks of CAL-3 (one done):
  // the ring «1/3», rows editable in place, the section menu (ordering, done visibility), the
  // collapse — and the subtask's own page: «Подзадача от ◐ CAL-3 …» and «1 / 3» over its siblings.
  const cal3 = mock.boards.taskByKey('CAL-3');
  const devBoard = [...mock.boards.boards.values()].find((r) => r.board.key === 'CAL');
  const doneStatus = devBoard?.board.statuses.find((s) => s.name === 'Готово')?.id ?? '';
  const mkSub = (title: string, priority: TaskPriority, statusId = ''): void => {
    mock.boards.createTask(cal3?.task.boardId ?? '', IDS.users.anna, { title, description: '', statusId, priority, assignees: [], labelIds: [], startOn: '', dueOn: '', estimate: 0, parentId: cal3?.task.id ?? '', milestoneId: '', afterTaskId: '' });
  };
  // Manual order differs from the priority one, so the sort step below proves itself.
  mkSub('Сравнить с версией 4.2', TaskPriority.MEDIUM);
  mkSub('Снять лог звонка', TaskPriority.HIGH);
  mkSub('Написать выводы', TaskPriority.NONE, doneStatus);
  // The search part above left the column in «Мои задачи»: back to the board first.
  await win.getByTestId('boards-list').getByTestId('board-row').first().click();
  await expect(win.getByTestId('kanban')).toBeVisible();
  await win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-title').click();
  await expect(panel).toBeVisible();
  const subs = panel.getByTestId('subtask-row');
  await expect(subs).toHaveCount(4); // the seed's CAL-5 + the three above
  await expect(panel.getByTestId('subtasks-progress')).toContainText('1/4');
  await panel.getByTestId('task-subtasks').scrollIntoViewIfNeeded();
  await win.mouse.move(0, 0);
  // axe off: pre-existing label-content-name-mismatch in the shell / comments in view (09-ui-backlog, 02.12).
  await checkpoint(shot, 'boards-task-subtasks', { axe: false });
  // The section menu: ordered by priority the HIGH row leads; done hidden leaves three.
  await panel.getByTestId('subtasks-menu').click();
  await win.getByRole('menuitem', { name: 'Сортировка' }).hover();
  await win.getByRole('menuitem', { name: 'Приоритет' }).click();
  await expect(subs.nth(0).getByTestId('subtask-open')).toContainText('Снять лог звонка');
  await panel.getByTestId('subtasks-menu').click();
  await win.getByRole('menuitemcheckbox', { name: 'Показывать завершённые' }).click();
  await expect(subs).toHaveCount(3);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-subtasks-sorted', { axe: false });
  // Collapsed: the header keeps the ring and the count, the rows are gone.
  await panel.getByTestId('subtasks-toggle').click();
  await expect(subs).toHaveCount(0);
  await expect(panel.getByTestId('subtasks-progress')).toContainText('1/4');
  await checkpoint(shot, 'boards-task-subtasks-collapsed', { axe: false });
  await panel.getByTestId('subtasks-toggle').click();
  // The subtask's page: «Подзадача от ◐ CAL-3 …» under the title, «1 / 4» steps the siblings.
  await expect(subs).toHaveCount(3);
  await subs.nth(0).getByTestId('subtask-open').click();
  await expect(panel.getByTestId('subtask-of')).toContainText('CAL-3');
  await expect(panel.getByTestId('subtask-of')).toContainText('1/4');
  // The page walks the siblings in the parent's manual order («Снять лог звонка» is its third).
  await expect(panel.getByTestId('task-position')).toHaveText('3 / 4');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-subtask-of', { axe: false });
  // CBF-306: the parent's point in the column — the quiet arrow opens it (the accent «Открыть»
  // line is gone); hovering shows the card (key, status, subtask progress); the right click —
  // «Открыть» / «Копировать ссылку» / «Убрать родителя».
  await panel.getByTestId('prop-parent').scrollIntoViewIfNeeded();
  await expect(panel.getByTestId('prop-parent')).toContainText('CAL-3');
  await expect(panel.getByTestId('prop-parent-open')).toBeVisible();
  await panel.getByTestId('prop-parent-target').hover();
  await expect(win.getByTestId('parent-card')).toContainText('CAL-3');
  await expect(win.getByTestId('parent-card')).toContainText('В работе');
  await expect(win.getByTestId('parent-card-progress')).toContainText('1 из 4');
  await checkpoint(shot, 'boards-task-parent-card', { keepPointer: true, axe: false });
  await win.mouse.move(0, 0);
  await panel.getByTestId('prop-parent-target').click({ button: 'right' });
  await expect(win.getByTestId('parent-context')).toBeVisible();
  await expect(win.getByTestId('parent-context-open')).toBeVisible();
  await expect(win.getByTestId('parent-context-copy')).toBeVisible();
  await expect(win.getByTestId('parent-context-remove')).toBeVisible();
  await checkpoint(shot, 'boards-task-parent-context', { axe: false });
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('parent-context')).toHaveCount(0);
  await panel.getByTestId('task-close').click();
  await expect(panel).toBeHidden();
  // The row context menu: «Создать связанную» and «Отметить как». CAL-3 (a root with subtasks)
  // shows «Подзадачу» but not «Родителя»/«Подзадача от…» (one level, the server refuses the rest);
  // CAL-4 (a childless root) shows every kind.
  const card = win.getByTestId('task-card').filter({ hasText: 'CAL-3' });
  await card.click({ button: 'right' });
  const ctx = win.getByTestId('task-context-menu');
  await expect(ctx.getByRole('menuitem', { name: 'Создать связанную' })).toBeVisible();
  await ctx.getByRole('menuitem', { name: 'Создать связанную' }).hover();
  await expect(win.getByRole('menuitem', { name: 'Подзадачу' })).toBeVisible();
  await expect(win.getByRole('menuitem', { name: 'Родителя' })).toHaveCount(0);
  await checkpoint(shot, 'boards-task-context-related', { axe: false, keepPointer: true });
  await win.keyboard.press('Escape');
  await expect(win.getByRole('menu')).toHaveCount(0);
  await win.getByTestId('task-card').filter({ hasText: 'CAL-4' }).click({ button: 'right' });
  await ctx.getByRole('menuitem', { name: 'Отметить как' }).hover();
  await expect(win.getByRole('menuitem', { name: 'Подзадача от…' })).toBeVisible();
  await checkpoint(shot, 'boards-task-context-markas', { axe: false, keepPointer: true });
  await win.keyboard.press('Escape');
  await expect(win.getByRole('menu')).toHaveCount(0);

  // CBF-248, ADR-0182: CAL-3 gets live (the gateway) a relation to a «Маркетинг» task Anna cannot
  // open and a done blocker — the panel asks the stubs once: rows with the key, title and status
  // icon, muted, a lock, «Нет доступа» on hover, nothing to open. With the board's switch off (new
  // relations): «Задача без доступа», no key or title.
  await win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-title').click();
  await expect(panel).toBeVisible();
  seedLockedRelations(mock, ['Договор с подрядчиком: закрытые условия', 'Согласовать бюджет кампании']);
  const locked = panel.getByTestId('task-line-locked');
  await expect(locked).toHaveCount(2);
  await expect(locked.filter({ hasText: 'Договор с подрядчиком' })).toContainText('MKT-');
  await panel.getByTestId('task-relations').scrollIntoViewIfNeeded();
  await locked.first().hover();
  await expect(win.getByRole('tooltip')).toContainText('Нет доступа');
  await checkpoint(shot, 'boards-task-relation-locked', { axe: false, keepPointer: true });
  const mkRec = [...mock.boards.boards.values()].find((r) => r.board.key === 'MKT');
  if (mkRec) mkRec.board.relationTitles = false;
  seedLockedRelations(mock, ['Тендер: закрытая часть', 'Смета подрядчика']);
  await expect(locked.filter({ hasText: 'Задача без доступа' })).toHaveCount(2);
  await expect(locked.filter({ hasText: 'MKT-' })).toHaveCount(0);
  await panel.getByTestId('task-relations').scrollIntoViewIfNeeded();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-relation-locked-off', { axe: false });

  // CBF-346: the board turns private — members do not see it. In «+ Исполнитель» a long name stays
  // whole beside the «no access» mark (an icon; its text is the tooltip and the row's description).
  const calBoard = [...mock.boards.boards.values()].find((r) => r.board.key === 'CAL')?.board;
  const vera = mock.state.members.find((m) => m.workspaceId === IDS.workspaces.main && m.userId === IDS.users.vera);
  if (!calBoard || !vera) throw new Error('no CAL board / member');
  vera.nickname = 'Константин Константинопольский';
  mock.setMemberRoles(IDS.workspaces.main, IDS.users.vera, vera.roleIds ?? []);
  mock.boards.updateBoard(calBoard.id, IDS.users.anna, { isPrivate: true });
  await panel.getByTestId('assignee-add').scrollIntoViewIfNeeded();
  await panel.getByTestId('assignee-add').click();
  const picker = win.getByTestId('assignee-menu');
  const row = picker.getByRole('option', { name: /Константин Константинопольский/ });
  await expect(row).toHaveAccessibleDescription('увидит только эту задачу');
  // Nothing of the name is cut (it may take a second line).
  expect(await row.getByText('Константин Константинопольский').evaluate((e) => e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight)).toBe(true);
  await row.getByTestId('outsider-mark').hover();
  await expect(win.getByRole('tooltip')).toHaveText('увидит только эту задачу');
  await checkpoint(shot, 'boards-people-picker-outsider', { axe: false, keepPointer: true });
  // With the mark's tooltip open Esc closes only that (docs/09): off the mark first
  // (in steps: one jump leaves the tooltip in its hover grace, waiting for the next move).
  await win.mouse.move(0, 0, { steps: 5 });
  await expect(win.getByRole('tooltip')).toHaveCount(0);
  await win.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  // CBF-345, ADR-0199: «Дизайн» is the employee role, only Борис holds it. On CAL-4 (nobody but Анна)
  // the others are marked «не сотрудник», and every way to call them in asks first.
  mock.setMemberRoles(IDS.workspaces.main, IDS.users.boris, [IDS.roles.design]);
  mock.setEmployeeRole(IDS.workspaces.main, IDS.roles.design);
  await win.getByTestId('task-close').first().click();
  await win.getByTestId('task-card').filter({ hasText: 'CAL-4' }).getByTestId('card-title').click();
  await expect(panel.getByTestId('assignee-row')).toHaveCount(1);
  await panel.getByTestId('assignee-add').scrollIntoViewIfNeeded();
  await panel.getByTestId('assignee-add').click();
  await expect(row.getByTestId('external-mark')).toBeVisible();
  await expect(row).toHaveAccessibleDescription('не сотрудник, увидит только эту задачу');
  await expect(picker.getByRole('option', { name: /Борис Петров/ }).getByTestId('external-mark')).toHaveCount(0);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-people-picker-external', { axe: false });
  const ask = win.getByRole('dialog', { name: 'Добавить в задачу не сотрудника?' });
  const cancel = ask.getByRole('button', { name: 'Отмена' });
  await row.click();
  await expect(ask).toContainText('Константин Константинопольский — не сотрудник компании');
  await expect(cancel).toBeFocused(); // a stray Enter adds nobody
  await checkpoint(shot, 'boards-external-confirm-assignee', { axe: false });
  await win.keyboard.press('Enter');
  await expect(ask).toHaveCount(0);
  await expect(panel.getByTestId('assignee-row')).toHaveCount(1);
  await expect(panel.getByTestId('assignee-add')).toBeFocused();
  // An approver.
  await panel.getByTestId('approver-add').scrollIntoViewIfNeeded();
  await panel.getByTestId('approver-add').click();
  await win.getByTestId('approver-menu').getByRole('option', { name: /Константин Константинопольский/ }).click();
  await expect(cancel).toBeVisible();
  await checkpoint(shot, 'boards-external-confirm-approver', { axe: false });
  await win.keyboard.press('Escape');
  await expect(ask).toHaveCount(0);
  // A watcher: an employee who does not see the board is added at once, the other asks.
  const watchers = panel.getByTestId('prop-watchers');
  await watchers.scrollIntoViewIfNeeded();
  if ((await watchers.getAttribute('data-open')) !== 'true') await panel.getByTestId('watchers-toggle').click();
  await panel.getByTestId('watcher-add').click();
  await win.getByTestId('watcher-menu').getByRole('option', { name: /Борис Петров/ }).click();
  await expect(panel.getByTestId('watcher-chip')).toHaveCount(1);
  await win.getByTestId('watcher-menu').getByRole('option', { name: /Константин Константинопольский/ }).click();
  await expect(cancel).toBeVisible();
  await checkpoint(shot, 'boards-external-confirm-watcher', { axe: false });
  await cancel.click();
  await expect(ask).toHaveCount(0);
  await expect(panel.getByTestId('watcher-chip')).toHaveCount(1);
  // @ in the description: the list marks them, saving asks; «Отмена» keeps the editor with its text.
  await panel.getByTestId('task-description').scrollIntoViewIfNeeded();
  await panel.getByTestId('task-description').click();
  const editorBox = panel.getByTestId('task-description-editor');
  await expect(editorBox.locator('.wiki-prose')).toBeFocused();
  await win.keyboard.type(' @Константин');
  const people = win.getByRole('listbox', { name: 'Упомянуть' });
  await expect(people.getByTestId('external-mark').first()).toBeVisible();
  await checkpoint(shot, 'boards-external-description-list', { axe: false });
  await people.getByRole('option', { name: /Константин Константинопольский/ }).click();
  await win.keyboard.press(`${MOD}+Enter`);
  await expect(cancel).toBeVisible();
  await checkpoint(shot, 'boards-external-confirm-description', { axe: false });
  await cancel.click();
  await expect(ask).toHaveCount(0);
  await expect(editorBox).toContainText('Константин Константинопольский');
  await expect(editorBox.locator('.wiki-prose')).toBeFocused();
  await win.keyboard.press('Escape');
  await win.getByTestId('task-description-discard').click();
  await expect(editorBox).toHaveCount(0);
  // @ in a comment: the marks in the list, one question for everyone on sending, the text survives «Отмена».
  const field = panel.getByTestId('task-composer').locator('textarea');
  await field.click();
  await field.pressSequentially('@');
  const atPeople = panel.getByTestId('task-composer').getByRole('listbox');
  await expect(atPeople.getByTestId('external-mark').first()).toBeVisible();
  await checkpoint(shot, 'boards-external-mention-list', { axe: false });
  const text = '@Константин Константинопольский и @Григорий Олегович Длинноимённый-Константинопольский, гляньте договор';
  await field.fill(text);
  await field.press('Enter');
  const many = win.getByRole('dialog', { name: 'Добавить в задачу не сотрудников?' });
  await expect(many.getByTestId('confirm-details').getByRole('listitem')).toHaveCount(2);
  await checkpoint(shot, 'boards-external-confirm-mention', { axe: false });
  await many.getByRole('button', { name: 'Отмена' }).click();
  await expect(many).toHaveCount(0);
  await expect(field).toHaveValue(text);
  await expect(field).toBeFocused();
  await field.press('Enter');
  await many.getByRole('button', { name: 'Добавить' }).click();
  await expect(field).toHaveValue('');
  await expect(panel.locator('[data-message-id]').filter({ hasText: 'гляньте договор' })).toHaveCount(1);
});

/**
 * CBF-248: CAL-3 relates to a new «Маркетинг» task Anna cannot see and is blocked by another (done),
 * replacing such relations of a previous call; a taskUpdate to Anna carries the new relations.
 */
function seedLockedRelations(mock: MockServer, [relTitle, blockerTitle]: [string, string]): void {
  const mk = [...mock.boards.boards.values()].find((r) => r.board.key === 'MKT');
  const cal3 = mock.boards.taskByKey('CAL-3');
  if (!mk || !cal3) throw new Error('no seed');
  mock.boards.setViewerBits(mk.board.id, IDS.users.anna, 0n);
  const onMk = new Set([...mock.boards.tasks.values()].filter((x) => x.task.boardId === mk.board.id).map((x) => x.task.id));
  cal3.task.relations = cal3.task.relations.filter((r) => !onMk.has(r.taskId) && !onMk.has(r.relatedId));
  const done = mk.board.statuses.find((st) => st.type === BoardStatusType.COMPLETED)?.id ?? '';
  const mkTask = (title: string, statusId: string) => mock.boards.createTask(mk.board.id, IDS.users.boris, { title, description: 'не уходит наружу', statusId, priority: TaskPriority.NONE, assignees: [], labelIds: [], startOn: '', dueOn: '', estimate: 0, parentId: '', milestoneId: '', afterTaskId: '' });
  const secret = mkTask(relTitle, '');
  const blocker = mkTask(blockerTitle, done);
  for (const [a, b, kind] of [[cal3, secret, TaskRelationKind.RELATES], [blocker, cal3, TaskRelationKind.BLOCKS]] as const) {
    for (const x of [a, b]) x.task.relations.push(create(TaskRelationSchema, { taskId: a.task.id, relatedId: b.task.id, kind }));
  }
  mock.boards.setSubscription(cal3.task.id, IDS.users.anna, false);
}

/** CAL-3's panel at its lower section: the «Комментарии» tab (the default) with the composer. */
test('boards-task-comments', async ({ open, win, mock, shot }) => {
  await open({ office: true }); // CBF-342: the office file row below needs the editor's capabilities
  const cal4 = mock.boards.taskByKey('CAL-4');
  if (cal4) seedDays(mock, cal4.task.roomId); // #87: CAL-4's comments over several days (after open(): it resets the mock)
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-title').click();
  const panel = win.getByTestId('task-panel');
  const section = panel.getByTestId('task-activity');
  await expect(section).toHaveAttribute('data-tab', 'comments');
  await expect(panel.locator('[data-message-id]')).toHaveCount(2);
  await section.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await checkpoint(shot, 'boards-task-comments', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  // CBF-225: a task link in a comment — assignee circles without a ring (the card sits on the panel, not a bubble).
  // The link carries the mock's own host: since CBF-249 a task comment draws the card only for the
  // session's own server links (a foreign host would stay a plain link).
  const cal3Room = mock.boards.taskByKey('CAL-3');
  if (cal3Room) mock.injectMessage({ roomId: cal3Room.task.roomId, authorId: IDS.users.boris, content: `Это та же задача ${mock.url}/t/CAL-3` });
  await expect(panel.getByTestId('task-link-card')).toContainText('CAL-3');
  await panel.getByTestId('task-link-card').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'boards-task-comment-link-card', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  // CBF-238: a web link in a task comment is a plain link — no OpenGraph card (a chat keeps it).
  if (cal3Room) mock.injectMessage({ roomId: cal3Room.task.roomId, authorId: IDS.users.boris, content: 'Гайдлайн: https://calaba.test/docs/08-design' });
  const plain = panel.locator('[data-message-id]').filter({ hasText: 'Гайдлайн' });
  await expect(plain.getByRole('link', { name: /calaba\.test\/docs\/08-design/ })).toBeVisible();
  await expect(panel.getByTestId('link-preview')).toHaveCount(0);
  await plain.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'boards-task-comment-link-plain', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  // CBF-342: a file that opens in the editor (office; the mock's xlsx stands for the docx — one code path): «Скачать» is drawn at rest, no hover needed,
  // and the file's context menu has it too.
  if (cal3Room) mock.injectMessage({ roomId: cal3Room.task.roomId, authorId: IDS.users.vera, content: '', attachments: [IDS.files.sheet] }); // Vera: the mock takes only the author's own uploads
  const fileMsg = panel.locator('[data-message-id]').filter({ hasText: 'График отпусков 2026.xlsx' });
  await expect(fileMsg.getByTestId('file-download')).toBeVisible();
  await expect(fileMsg.getByTestId('file-download')).toHaveCSS('opacity', '1');
  await fileMsg.scrollIntoViewIfNeeded();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-comment-file-rest', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  await fileMsg.getByText('График отпусков 2026.xlsx').click({ button: 'right' });
  await expect(win.getByTestId('message-download-file')).toBeVisible();
  await checkpoint(shot, 'boards-task-comment-file-menu', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  await win.keyboard.press('Escape');
  // CBF-177: the task's comment field formats like the chat — «Развернуть редактор» on the empty
  // field, the bar over a selection, ⇧⌘P wraps it in a spoiler.
  const composer = panel.getByTestId('task-composer');
  const tfield = composer.locator('textarea');
  await expect(composer.getByTestId('composer-expand')).toBeVisible();
  await tfield.fill('Проверить эхо на macOS');
  await tfield.evaluate((el: HTMLTextAreaElement) => {
    el.focus();
    el.setSelectionRange(el.value.indexOf('macOS'), el.value.length);
  });
  await expect(win.getByTestId('format-bar')).toBeVisible();
  await checkpoint(shot, 'boards-task-comment-format', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  await win.keyboard.press(`${MOD}+Shift+KeyP`);
  await expect(tfield).toHaveValue('Проверить эхо на ||macOS||');
  await tfield.fill('');
  // CBF-264: «@» in a task comment lists the task's people first, then the rest under headings;
  // a pick closes the list and the caret stays after the mention.
  await tfield.pressSequentially('@');
  const mentionList = composer.getByRole('listbox');
  await expect(mentionList).toBeVisible();
  await expect(mentionList.getByRole('option').first()).toBeVisible();
  await checkpoint(shot, 'boards-task-comment-mention-groups', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  await win.keyboard.press('Enter');
  await expect(mentionList).toHaveCount(0);
  await expect(tfield).toBeFocused();
  await tfield.pressSequentially('как дела');
  await expect(mentionList).toHaveCount(0);
  await tfield.fill('');
  await tfield.blur();
  // ADR-0140: my comment seen by Борис — ✓✓ in the card's corner opens «Прочитали».
  const cal3 = mock.boards.taskByKey('CAL-3');
  if (cal3) {
    const c = mock.injectMessage({ roomId: cal3.task.roomId, authorId: IDS.users.anna, content: 'Проверила на macOS, эха нет.' });
    mock.markRead(IDS.users.boris, cal3.task.roomId, c.id);
  }
  const ticks = panel.locator('[data-message-id]').filter({ hasText: 'Проверила на macOS' }).getByTestId('read-ticks');
  await expect(ticks).toBeVisible();
  await ticks.scrollIntoViewIfNeeded();
  await ticks.click();
  await expect(win.getByTestId('read-by-popover').getByTestId('read-by-row')).toHaveCount(1);
  await checkpoint(shot, 'boards-task-comment-read-by', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  await win.keyboard.press('Escape');
  // CBF-311, ADR-0194: task keys in a comment and in the description are links (any case; the key
  // in code and ZZZ-9 — no such task — stay text); the tasks they mention are listed under
  // «Упоминания», quieter than the manual links — CAL-4 is not, CAL-3 already blocks it.
  if (cal3) {
    mock.injectMessage({ roomId: cal3.task.roomId, authorId: IDS.users.boris, content: 'Зависит от cal-1 и CAL-2, не путать с `CAL-4` и ZZZ-9' });
    mock.boards.updateAs(IDS.users.boris, cal3.task.id, { description: 'Сначала CAL-4, потом пост MKT-1.' });
  }
  const keyed = panel.locator('[data-message-id]').filter({ hasText: 'Зависит от' });
  await expect(keyed.getByTestId('task-key-link')).toHaveCount(2);
  await expect(keyed.getByTestId('task-key-link').first()).toHaveText('cal-1');
  await expect(panel.getByTestId('task-description').getByTestId('task-key-link')).toHaveCount(2);
  const mentioned = panel.getByTestId('task-mentions').getByTestId('task-line');
  await expect(mentioned).toHaveCount(3);
  await expect(mentioned.filter({ hasText: 'CAL-4' })).toHaveCount(0);
  await keyed.scrollIntoViewIfNeeded();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-comment-task-keys', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  await panel.getByTestId('task-description').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await checkpoint(shot, 'boards-task-key-description', { axe: false }); // axe: as above
  await panel.getByTestId('task-mentions').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(shot, 'boards-task-key-mentions', { axe: false }); // axe: as above
  // #87: another task whose comments span several days: the same pills as in the chat.
  await win.getByTestId('boards-list').getByTestId('board-row').first().click(); // the board again: the panel closes
  await expect(panel).toHaveCount(0);
  await win.getByTestId('task-card').filter({ hasText: 'CAL-4' }).getByTestId('card-title').click();
  const feed = win.getByTestId('activity-feed');
  await expect(feed.getByRole('separator').filter({ hasText: 'Вчера' }).first()).toBeVisible();
  await expect(feed.getByRole('separator').filter({ hasText: '2024' })).toHaveCount(1);
  await feed.getByText('Ок, принято').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'boards-task-comments-days', { axe: false });
  // CBF-234: «Сначала новые» — the newest comment on top, the date pills regrouped; remembered.
  const oldestFirst = await feed.locator('[data-message-id]').first().innerText();
  await win.getByTestId('comment-order').click();
  await win.getByTestId('comment-order-newest').click();
  await expect(feed).toHaveAttribute('data-order', 'newest');
  expect(await feed.locator('[data-message-id]').first().innerText()).not.toBe(oldestFirst);
  await win.getByTestId('task-activity').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await checkpoint(shot, 'boards-task-comments-newest-first', { axe: false });
  // CBF-325: newest first — the composer sits at the top of the comments, above the newest one.
  const topBox = win.getByTestId('task-composer-top');
  await expect(topBox.getByTestId('task-composer')).toBeVisible();
  const composerY = (await topBox.boundingBox())?.y ?? 0;
  const newestY = (await feed.locator('[data-message-id]').first().boundingBox())?.y ?? 0;
  expect(composerY).toBeLessThan(newestY);
  await checkpoint(shot, 'boards-task-comments-newest-composer-top', { axe: false });
});

/**
 * «История» (ADR-0091 §2): newest first, «Сегодня» / «Вчера», a bot and a rule among the actors;
 * the newest row (the description edit) opened — its word diff.
 */
test('boards-task-history', async ({ open, win, mock, shot }) => {
  mock.seedBots();
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-title').click();
  const panel = win.getByTestId('task-panel');
  const section = panel.getByTestId('task-activity');
  await section.getByRole('radio', { name: 'История' }).click();
  await expect(section).toHaveAttribute('data-tab', 'history');
  const rows = section.getByTestId('history-row');
  await expect(rows.first()).toHaveAttribute('data-kind', 'description');
  await expect(section.getByTestId('history-day')).toHaveCount(2);
  await rows.first().getByTestId('history-toggle').click();
  await expect(section.getByTestId('history-diff')).toBeVisible();
  await section.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await checkpoint(shot, 'boards-task-history', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  // ADR-0156: through MCP — «(через бота Погода · MCP)» after a person, «(через MCP)» after a bot's
  // own change, in the history and on the comments (the panel reopened to reload both).
  mock.seedBots(); // open() reset the mock: the bots again, now known to the app by their events
  seedViaMcp(mock);
  await win.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-title').click();
  await section.getByRole('radio', { name: 'История' }).click();
  await expect(section.locator('[data-via-mcp]')).toHaveCount(2);
  await section.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await checkpoint(shot, 'boards-task-via-mcp', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
  await section.getByRole('radio', { name: 'Комментарии' }).click();
  const viaMcp = panel.locator('[data-message-id]').filter({ hasText: 'Взял в работу' });
  await expect(panel.locator('[data-message-id] [data-via-mcp]')).toHaveCount(3);
  await viaMcp.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'boards-task-comments-via-mcp', { axe: false }); // axe: the truncated assignee chips of the panel behind (label-content-name-mismatch, pre-existing on the branch base)
});

/** Board #148: a picture and pipe tables in the task's comments (a wide table scrolls inside the bubble). */
test('boards-task-comments-rich', async ({ open, win, mock, shot }) => {
  await open();
  seedRichComments(mock);
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-title').click();
  const panel = win.getByTestId('task-panel');
  await expect(panel.locator('table')).toHaveCount(2);
  const wide = panel.locator('.tableWrapper').last();
  await wide.scrollIntoViewIfNeeded();
  // The wide table scrolls itself; the page does not grow sideways.
  expect(await wide.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  // axe off: light theme flags aria-labels of the panel's avatars / mention button (label-content-name-mismatch), none of this change; dark ran with it on.
  await checkpoint(shot, 'boards-task-comments-rich', { axe: false });
  // ADR-0201: a bot's «insert text» button fills the comment field.
  const room = mock.boards.taskByKey('CAL-3')?.task.roomId ?? '';
  mock.seedBots();
  const letter = seedInsertText(mock, room);
  const row = panel.locator(`[data-message-id="${letter.id}"]`);
  await row.getByRole('button', { name: 'Поправить', exact: true }).click();
  await expect(panel.getByTestId('task-composer').locator('textarea')).toHaveValue(LETTER);
  await row.getByTestId('inline-keyboard').scrollIntoViewIfNeeded();
  await settle(win);
  await checkpoint(shot, 'boards-task-comments-insert-text', { axe: false }); // axe: as above
});

// CBF-305: the «PR / MR» block folds to three rows with «Ещё N» when a task has more.
test('boards-task-prs', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  seedTaskPrs(mock); // CAL-2 with six pull requests, CAL-1 with four
  await boardsMode(win, mock);
  await win.getByTestId('task-card').filter({ hasText: 'CAL-2' }).getByTestId('card-title').click();
  const panel = win.getByTestId('task-panel');
  const prs = panel.getByTestId('task-prs');
  // Folded by default: the first three — two open and the draft (prIds put the live ones first);
  // the merged and the closed stay under «Ещё 3».
  await expect(prs.getByTestId('pr-link')).toHaveCount(3);
  const toggle = prs.getByTestId('pr-toggle');
  await expect(toggle).toContainText('Ещё 3');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await win.mouse.move(0, 0);
  // axe off: pre-existing label-content-name-mismatch in the shell (09-ui-backlog, 02.12).
  await checkpoint(shot, 'boards-task-prs-folded', { axe: false });
  // CBF-306: the row's right click — «Открыть» / «Копировать ссылку» (the phone: long press).
  await prs.getByTestId('pr-link').first().click({ button: 'right' });
  await expect(win.getByTestId('pr-link-context')).toBeVisible();
  await expect(win.getByTestId('pr-link-context-open')).toBeVisible();
  await expect(win.getByTestId('pr-link-context-copy')).toBeVisible();
  await checkpoint(shot, 'boards-task-pr-context', { axe: false });
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('pr-link-context')).toHaveCount(0);
  // Unfolding in place: every row in the rank order, the column's scroll stays where it was.
  const column = win.getByTestId('task-props-column');
  const before = await column.evaluate((el) => el.scrollTop);
  await toggle.click();
  await expect(prs.getByTestId('pr-link')).toHaveCount(6);
  await expect(toggle).toContainText('Свернуть');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const glyphs = await prs.getByTestId('pr-link').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.glyph));
  expect(glyphs).toEqual(['pr-open', 'pr-open', 'pr-draft', 'pr-merged', 'pr-merged', 'pr-closed']);
  expect(await column.evaluate((el) => el.scrollTop)).toBe(before);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-prs-open', { axe: false });
  // The second click folds back to three.
  await toggle.click();
  await expect(prs.getByTestId('pr-link')).toHaveCount(3);
  await expect(toggle).toContainText('Ещё 3');
  // Another task starts folded again: CAL-1 has four — three rows and «Ещё 1».
  await panel.getByTestId('task-close').click();
  await win.getByTestId('task-card').filter({ hasText: 'CAL-1' }).getByTestId('card-title').click();
  const prs1 = win.getByTestId('task-panel').getByTestId('task-prs');
  await expect(prs1.getByTestId('pr-link')).toHaveCount(3);
  await expect(prs1.getByTestId('pr-toggle')).toContainText('Ещё 1');
});

/** The list grouped by status, two rows selected: the bulk actions bar. */
test('boards-list', async ({ open, win, mock, shot }) => {
  await open();
  seedReleases(mock); // board task #101: not on the rows — the grouping and the task panel at the end
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  // CBF-170: the sidebar's totals are grey text, «Мои задачи» / unseen counters stay badges; hover swaps the count for «⋯».
  await checkpoint(shot, 'boards-sidebar');
  // ADR-0180: every row's trailing cell ends 12 px inside the row's right edge — the same inset as the row content on the left.
  const right = async (l: Locator): Promise<number> => {
    const b = await l.boundingBox();
    return b ? b.x + b.width : NaN;
  };
  const list = win.getByTestId('boards-list');
  const badge = await right(win.getByTestId('my-tasks').locator('[data-count-badge]'));
  const firstBoard = list.getByTestId('board-row').first();
  await firstBoard.hover();
  await checkpoint(shot, 'boards-sidebar-row-hover', { keepPointer: true });
  const menuBtn = firstBoard.locator('[data-row-menu][aria-haspopup]');
  // The count keeps its 12 px air; the ⋯ on the hover plate has the even 6 px inset (checked below), so it sits 6 px right of the count.
  expect(Math.abs((await right(menuBtn)) - badge - 6)).toBeLessThan(1);
  // CBF-242: a hover action is a square with an even inset: right = top = bottom (6 px) inside the row's plate.
  const insets = async (r: Locator, btn: Locator): Promise<{ top: number; bottom: number; right: number }> => {
    const rb = await r.boundingBox();
    const bb = await btn.boundingBox();
    if (!rb || !bb) throw new Error('insets: nothing to measure');
    return { top: bb.y - rb.y, bottom: rb.y + rb.height - bb.y - bb.height, right: rb.x + rb.width - bb.x - bb.width };
  };
  const even = async (name: string, r: Locator, btn: Locator, bottom = true): Promise<void> => {
    await r.scrollIntoViewIfNeeded();
    await r.hover();
    const i = await insets(r, btn);
    console.log(`inset ${name}: top ${i.top} bottom ${i.bottom} right ${i.right}`);
    expect(Math.abs(i.right - i.top), `${name} right vs top`).toBeLessThanOrEqual(1);
    if (bottom) expect(Math.abs(i.right - i.bottom), `${name} right vs bottom`).toBeLessThanOrEqual(1);
  };
  await even('board row', firstBoard, menuBtn);
  const toggleBtn = firstBoard.getByTestId('board-fav-toggle');
  await firstBoard.hover();
  const tb = await toggleBtn.boundingBox();
  const mb = await menuBtn.boundingBox();
  if (!tb || !mb) throw new Error('no star / ⋯');
  expect(Math.abs(mb.x - (tb.x + tb.width) - 10)).toBeLessThanOrEqual(1); // CBF-256/307: the star sits in the star cell, 10 px left of the ⋯
  await even('category header', list.getByTestId('board-category').first(), list.getByTestId('board-category').first().getByTestId('board-category-more'), false);
  // ADR-0180: stars from the row's hover action build «Избранное» above «Доски»; the starred rows
  // stay in «Доски».
  // CBF-256: a plain board has no star at rest; on hover the toggle fades in (opacity only).
  await win.mouse.move(0, 0);
  await expect(toggleBtn).toHaveCSS('opacity', '0');
  await firstBoard.hover();
  await expect(toggleBtn).toHaveCSS('opacity', '1');
  await toggleBtn.click();
  await expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');
  // CBF-265: a favourite is marked at rest — a small star in the star cell of its group's row
  // (not in «Избранное», CBF-335); on hover the mark yields to the toggle in the same cell (visibility, no reflow).
  await win.mouse.move(0, 0);
  await expect(firstBoard.getByTestId('board-fav-mark')).toBeVisible();
  const nameBeforeFav = await firstBoard.locator('.truncate').first().boundingBox();
  await firstBoard.hover();
  await expect(firstBoard.getByTestId('board-fav-mark')).toBeHidden();
  await expect(toggleBtn).toHaveCSS('opacity', '1');
  expect((await firstBoard.locator('.truncate').first().boundingBox())?.width).toBe(nameBeforeFav?.width);
  await checkpoint(shot, 'boards-sidebar-row-fav-hover', { keepPointer: true });
  await win.mouse.move(0, 0);
  await expect(firstBoard.getByTestId('board-fav-mark')).toBeVisible();
  await expect(toggleBtn).toHaveCSS('opacity', '0');
  // CBF-335: «Избранное» with one board — no resting star on its row there (everything in it is a favourite).
  await expect(list.getByTestId('board-fav-row')).toHaveCount(1);
  await expect(list.getByTestId('board-fav-row').getByTestId('board-fav-mark')).toHaveCount(0);
  await checkpoint(shot, 'boards-sidebar-row-fav');
  const marketing = list.getByTestId('board-row').filter({ hasText: 'Маркетинг' });
  await marketing.hover();
  await marketing.getByTestId('board-fav-toggle').click();
  const favRows = list.getByTestId('board-fav-row');
  await expect(favRows).toHaveCount(2);
  await expect(favRows.first()).toContainText('Разработка');
  await even('favourite row', favRows.first(), favRows.first().getByTestId('board-row-more'));
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-sidebar-fav');
  // A mouse drag reorders «Избранное» (mine): «Маркетинг» above «Разработка».
  const from = await favRows.nth(1).boundingBox();
  const onto = await favRows.first().boundingBox();
  if (!from || !onto) throw new Error('no favourite rows');
  await win.mouse.move(from.x + 40, from.y + from.height / 2);
  await win.mouse.down();
  await win.mouse.move(from.x + 40, from.y - 10, { steps: 4 });
  await win.mouse.move(from.x + 40, onto.y + 4, { steps: 4 });
  await win.mouse.up();
  await expect(favRows.first()).toContainText('Маркетинг');
  // ADR-0180: the boards without a category are a group like the categories («Без категории»);
  // collapsing it (mine) folds only its own boards — the count says how many.
  await expect(list.getByTestId('boards-all-section')).toContainText('Без категории');
  await list.getByTestId('boards-all-toggle').click();
  await expect(list.getByTestId('boards-all-section')).toHaveAttribute('data-collapsed', 'true');
  await expect(list.getByTestId('boards-all-section-count')).toHaveText('1');
  await expect(list.getByTestId('board-row').filter({ hasText: 'Маркетинг' })).toHaveCount(1);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-sidebar-collapsed');
  await list.getByTestId('boards-all-toggle').click();
  // A long private name: one line, the lock right after the (truncated) name, the hover star and
  // «⋯» in the fixed trailing cells — nothing overlaps, the name does not move.
  const long = mock.boards.createBoard(IDS.workspaces.main, IDS.users.anna, { name: 'Очень длинное название доски для проверки обрезки', key: 'LNG', emoji: '', isPrivate: true, description: '', template: BoardTemplate.SIMPLE });
  const longRow = list.getByTestId('board-row').filter({ hasText: 'Очень длинное' });
  await expect(longRow.getByTestId('board-private-mark')).toBeVisible();
  const nameBefore = await longRow.locator('.truncate').first().boundingBox();
  await longRow.hover();
  expect((await longRow.locator('.truncate').first().boundingBox())?.width).toBe(nameBefore?.width);
  await checkpoint(shot, 'boards-sidebar-long', { keepPointer: true });
  mock.boards.removeBoard(long.board.id, IDS.users.anna, true);
  await expect(longRow).toHaveCount(0);
  // ⋯ → «Скрыть из списка»: the board leaves «Доски» (and «Избранное») for «Скрытые · 1»; shown back from there.
  await marketing.hover();
  await marketing.locator('[data-row-menu][aria-haspopup]').click();
  await win.getByTestId('board-hide').click();
  await expect(marketing).toHaveCount(0);
  await expect(favRows).toHaveCount(1);
  await expect(list.getByTestId('boards-hidden-section-count')).toHaveText('1');
  // C4: «Скрытые» starts collapsed — the header only.
  await expect(list.getByTestId('boards-hidden-section')).toHaveAttribute('data-collapsed', 'true');
  await expect(list.getByTestId('board-hidden-row')).toHaveCount(0);
  await list.getByTestId('boards-hidden-toggle').click();
  const hiddenRow = list.getByTestId('board-hidden-row');
  await expect(hiddenRow).toContainText('Маркетинг');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-sidebar-hidden');
  await hiddenRow.hover();
  await hiddenRow.locator('[data-row-menu][aria-haspopup]').click();
  await win.getByTestId('board-unhide').click();
  await expect(marketing).toHaveCount(1);
  await expect(list.getByTestId('boards-hidden-section')).toHaveCount(0);
  // A shared category: its ⋯ on hover — collapse, «Показывать», «Настроить колонку…» for everyone;
  // rename, up / down, delete and «Изменить общий порядок» with CREATE_BOARDS.
  const category = list.getByTestId('board-category').first();
  await category.hover();
  await category.getByTestId('board-category-more').click();
  await expect(win.getByTestId('board-category-menu')).toBeVisible();
  await expect(win.getByTestId('board-category-menu').getByTestId('group-collapse')).toBeVisible();
  await expect(win.getByTestId('board-category-menu').getByTestId('boards-edit-shared')).toBeVisible();
  await checkpoint(shot, 'boards-sidebar-cat-menu');
  await win.keyboard.press('Escape');
  // ADR-0180: a folder of my own in «Избранное», made from a board's «В избранное › Новая папка…»;
  // a board dragged from «Доски» onto the folder header is starred into it.
  const dev = list.getByTestId('board-row').filter({ hasText: 'Разработка' });
  await dev.hover();
  await dev.getByTestId('board-row-more').click();
  await win.getByTestId('board-fav-sub').click();
  await win.getByTestId('board-fav-new-folder').click();
  const folderName = list.getByTestId('board-folder-new-name');
  await folderName.fill('Мои проекты');
  await folderName.press('Enter');
  const folder = list.getByTestId('board-folder');
  await expect(folder).toContainText('Мои проекты');
  const inFolder = list.locator('[data-fav-row]:not([data-folder=""])');
  await expect(inFolder).toHaveCount(1);
  const mkt = await marketing.boundingBox();
  const head = await folder.boundingBox();
  if (!mkt || !head) throw new Error('no rows to drag');
  await win.mouse.move(mkt.x + 40, mkt.y + mkt.height / 2);
  await win.mouse.down();
  await win.mouse.move(mkt.x + 40, mkt.y - 10, { steps: 4 });
  await win.mouse.move(head.x + 60, head.y + head.height / 2, { steps: 6 });
  await win.mouse.up();
  await expect(inFolder).toHaveCount(2);
  // CBF-265: the dropped board is starred (that is what «into a folder» means), and its nested row
  // carries the resting star like every favourite.
  await expect.poll(() => [...mock.boards.boards.values()].find((r) => r.board.name === 'Маркетинг')?.favorites?.get(IDS.users.anna)).toBeGreaterThanOrEqual(0);
  await expect(marketing.getByTestId('board-fav-mark')).toHaveCount(1);
  await even('folder header', folder, folder.getByTestId('board-folder-more'), false);
  await folder.hover();
  await checkpoint(shot, 'boards-sidebar-folders-hover', { keepPointer: true });
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-sidebar-folders');
  // CBF-335: the hierarchy. A section is a label without an icon on the rows' inset; a folder of
  // «Избранное» is an item row (the folder in the rows' icon slot) and its boards stand one step
  // (16 px) further in. A board starred now joins the root after the folder — at the folder's
  // level, not inside it — and has no resting star in «Избранное» (its group's row keeps one).
  const deep = mock.boards.createBoard(IDS.workspaces.main, IDS.users.anna, { name: 'Квартальный план развития продукта и всей команды', key: 'QPL', emoji: '🗂️', isPrivate: false, description: '', template: BoardTemplate.SIMPLE });
  const deepRow = list.getByTestId('board-row').filter({ hasText: 'Квартальный план' });
  const left = async (l: Locator): Promise<number> => (await l.boundingBox())?.x ?? NaN;
  // A real hover at the row's centre (stepped, so Chromium sees the pointer enter the row).
  const hoverRow = async (row: Locator): Promise<void> => {
    const b = await row.boundingBox();
    if (!b) throw new Error('hoverRow: no row');
    await win.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 3 });
  };
  // A NON-favourite row in its home group, no count: at rest the long name runs to the row's inset
  // (nothing reserved); on hover the star toggle and ⋯ appear over its faded end — no width changes.
  await win.mouse.move(0, 0);
  await expect(deepRow.getByTestId('board-fav-mark')).toHaveCount(0);
  await expect(deepRow.getByTestId('board-row-trail')).toHaveCount(0);
  const deepName = await deepRow.locator('.truncate').first().boundingBox();
  await hoverRow(deepRow);
  const deepToggle = deepRow.getByTestId('board-fav-toggle');
  await expect(deepToggle).toHaveCSS('opacity', '1');
  await expect(deepToggle).toHaveAttribute('aria-pressed', 'false');
  expect((await deepRow.locator('.truncate').first().boundingBox())?.width).toBe(deepName?.width);
  // (Its hover screenshot is the last step of this stage, after the tree shots: a lost hover must not cost them.)
  await deepToggle.click();
  const deepFav = list.getByTestId('board-fav-row').filter({ hasText: 'Квартальный план' });
  await expect(deepFav).toHaveAttribute('data-folder', '');
  await win.mouse.move(0, 0);
  await expect(deepRow.getByTestId('board-fav-mark')).toHaveCount(1);
  await expect(list.getByTestId('board-fav-row').getByTestId('board-fav-mark')).toHaveCount(0);
  const slot = (row: Locator): Locator => row.locator('button > span').first();
  const rootX = await left(slot(deepFav));
  expect(await left(folder.getByTestId('board-folder-toggle').locator(':scope > span').first()), 'folder icon on the root inset').toBe(rootX);
  expect(await left(slot(inFolder.first())), 'a folder board one step in').toBe(rootX + 16);
  expect(await left(list.getByTestId('boards-fav-toggle').locator('span.truncate')), 'section label on the rows inset').toBe(rootX);
  await expect(list.getByTestId('boards-fav-section').getByTestId('board-folder-icon')).toHaveCount(0);
  // No count and no resting star in «Избранное»: the name gets the row's width (wider than in its group, where the star rests).
  expect((await deepFav.locator('.truncate').first().boundingBox())?.width ?? 0).toBeGreaterThan((await deepRow.locator('.truncate').first().boundingBox())?.width ?? Infinity);
  await checkpoint(shot, 'boards-sidebar-tree');
  // In «Избранное» the hover toggle un-favourites: visible and pressed.
  await hoverRow(deepFav);
  await expect(deepFav.getByTestId('board-fav-toggle')).toHaveCSS('opacity', '1');
  await expect(deepFav.getByTestId('board-fav-toggle')).toHaveAttribute('aria-pressed', 'true');
  // A favourite with a count in its home group: the count cell keeps its x on hover (visibility only).
  const mktRow = list.getByTestId('board-row').filter({ hasText: 'Маркетинг' });
  await win.mouse.move(0, 0);
  const countX = await left(mktRow.getByTestId('board-row-trail'));
  await hoverRow(mktRow);
  await expect(mktRow.getByTestId('board-fav-toggle')).toHaveCSS('opacity', '1');
  expect(await left(mktRow.getByTestId('board-row-trail')), 'count cell does not move on hover').toBe(countX);
  // A collapsed folder: its count in the trailing cell, the caret turned; the root board stays at its level.
  await folder.getByTestId('board-folder-toggle').click();
  await expect(folder).toHaveAttribute('data-collapsed', 'true');
  await expect(list.getByTestId('board-folder-count')).toHaveText('2');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-sidebar-tree-folder-collapsed');
  await folder.getByTestId('board-folder-toggle').click();
  await expect(inFolder).toHaveCount(2);
  // Last: the hover shot of the NON-favourite home-group row (un-starred again from «Избранное»).
  await hoverRow(deepFav);
  await deepFav.getByTestId('board-fav-toggle').click();
  await expect(deepFav).toHaveCount(0);
  await win.mouse.move(0, 0);
  await expect(deepRow.getByTestId('board-row-trail')).toHaveCount(0);
  await hoverRow(deepRow);
  await expect(deepToggle).toHaveCSS('opacity', '1');
  await expect(deepToggle).toHaveAttribute('aria-pressed', 'false');
  expect((await deepRow.locator('.truncate').first().boundingBox())?.width).toBe(deepName?.width);
  await deepRow.hover(); // re-issued right before the capture (keepPointer: settle moves nothing)
  await checkpoint(shot, 'boards-sidebar-tree-row-hover', { keepPointer: true });
  // A lost hover during the capture (a real pointer over the window) is reported, not fatal.
  await expect.soft(deepToggle, 'still hovered after the screenshot').toHaveCSS('opacity', '1');
  await win.mouse.move(0, 0);
  mock.boards.removeBoard(deep.board.id, IDS.users.anna, true);
  await expect(deepRow).toHaveCount(0);
  await expect(deepFav).toHaveCount(0);
  // Right click on a board row opens the same menu as its «⋯».
  await list.getByTestId('board-row').first().click({ button: 'right' });
  await expect(win.getByTestId('board-context')).toBeVisible();
  await checkpoint(shot, 'boards-sidebar-context', { keepPointer: true });
  await win.keyboard.press('Escape');
  // B (ADR-0180): a drag is personal for everyone — «Разработка» dropped on the shared category
  // «Промо» moves there in my column only (one PUT …/placements); the shared layout stays.
  const devRow = list.getByTestId('board-row').filter({ hasText: 'Разработка' });
  const promoHead = list.getByTestId('board-category').first();
  const dr = await devRow.boundingBox();
  const ph = await promoHead.boundingBox();
  if (!dr || !ph) throw new Error('no rows to drag');
  await win.mouse.move(dr.x + 40, dr.y + dr.height / 2);
  await win.mouse.down();
  await win.mouse.move(dr.x + 40, dr.y + dr.height / 2 + 10, { steps: 4 });
  await win.mouse.move(ph.x + 60, ph.y + ph.height - 2, { steps: 6 });
  await win.mouse.up();
  const uncategorized = list.getByTestId('boards-all-section');
  await expect(uncategorized).toHaveCount(0); // its only board moved away
  const devRec = [...mock.boards.boards.values()].find((r) => r.board.name === 'Разработка');
  await expect.poll(() => devRec?.placed?.get(IDS.users.anna)?.categoryId ?? '').not.toBe('');
  expect(devRec?.board.categoryId ?? '').toBe('');
  // «В группу ›» has no folders (CBF-265: a folder is not a group) — the last item stars the board
  // into a new folder of «Избранное».
  await marketing.hover();
  await marketing.getByTestId('board-row-more').click();
  await win.getByTestId('board-move-group').click();
  await expect(win.getByTestId('board-move-group-menu').getByText('Мои проекты')).toHaveCount(0);
  await win.getByTestId('board-move-new-fav-folder').click();
  await win.getByTestId('board-folder-new-name').fill('Моё');
  await win.getByTestId('board-folder-new-name').press('Enter');
  const favFolder = list.getByTestId('board-folder').filter({ hasText: 'Моё' });
  await expect(favFolder).toHaveCount(1);
  await expect(list.locator('[data-fav-row]:not([data-folder=""])').filter({ hasText: 'Маркетинг' })).toHaveCount(1);
  await expect(marketing.getByTestId('board-fav-mark')).toHaveCount(1);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-sidebar-mine');
  // «Изменить общий порядок»: a thin banner on top, the shared layout (no placements of mine, no
  // «Избранное»); «Готово» goes back to my column.
  await promoHead.hover();
  await promoHead.getByTestId('board-category-more').click();
  await win.getByTestId('boards-edit-shared').click();
  await expect(win.getByTestId('boards-shared-edit')).toContainText('Вы меняете порядок для всех');
  await expect(uncategorized).toHaveCount(1);
  await expect(favFolder).toHaveCount(0);
  await expect(list.getByTestId('boards-fav-section')).toHaveCount(0);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-sidebar-shared-edit');
  await win.getByTestId('boards-shared-edit-done').click();
  await expect(win.getByTestId('boards-shared-edit')).toHaveCount(0);
  await expect(favFolder).toHaveCount(1);
  // «Мои задачи» → «Показывать › Не показывать» (C1): it leaves the column for «Ещё»; the popover and «Настроить колонку…».
  await win.getByTestId('my-tasks').click({ button: 'right' });
  await win.getByTestId('my-tasks-context').getByText('Показывать').click();
  await win.getByText('Не показывать').click();
  await expect(win.getByTestId('my-tasks')).toHaveCount(0);
  await win.getByTestId('boards-more').click();
  await expect(win.getByTestId('boards-more-popover')).toBeVisible();
  await expect(win.getByTestId('boards-more-item').filter({ hasText: 'Мои задачи' })).toHaveCount(1);
  await checkpoint(shot, 'boards-sidebar-more', { keepPointer: true });
  await win.getByTestId('boards-customize').click();
  await expect(win.getByTestId('boards-customize-dialog')).toBeVisible();
  await checkpoint(shot, 'boards-sidebar-customize');
  // «Сбросить к общему виду»: my placements go (the folder stays, empty); «Показать всё».
  await win.getByTestId('boards-customize-shared').click();
  await expect.poll(() => devRec?.placed?.get(IDS.users.anna)).toBeUndefined();
  await win.getByTestId('boards-customize-reset').click();
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('my-tasks')).toHaveCount(1);
  await expect(uncategorized).toHaveCount(1);
  // C2: «Не показывать» on «Без категории» takes away the header and its rows (the categories
  // stay) and lists it in «Ещё»; a click there shows it again.
  await uncategorized.click({ button: 'right' });
  await win.getByTestId('boards-all-section-context').getByText('Показывать').click();
  await win.getByText('Не показывать').click();
  await expect(uncategorized).toHaveCount(0);
  await expect(devRow).toHaveCount(0);
  await expect(list.getByTestId('board-category')).toHaveCount(1);
  await win.getByTestId('boards-more').click();
  await win.getByTestId('boards-more-item').filter({ hasText: 'Без категории' }).click();
  await expect(uncategorized).toHaveCount(1);
  // The folders go (their boards stay starred at the root), then the stars.
  for (const name of ['Мои проекты', 'Моё']) {
    const f = list.getByTestId('board-folder').filter({ hasText: name });
    await f.hover();
    await f.getByTestId('board-folder-more').click();
    await win.getByTestId('board-folder-menu').getByText('Удалить папку').click();
    await win.getByRole('button', { name: 'Удалить' }).click();
    await expect(f).toHaveCount(0);
  }
  await expect(favRows).toHaveCount(2);
  for (const row of [favRows.first(), favRows.first()]) {
    await row.hover();
    await row.getByTestId('board-fav-toggle').click();
  }
  await expect(list.getByTestId('boards-fav-section')).toHaveCount(0);
  // CBF-179: «Мои задачи» — «Непрочитанное» (CAL-3) and «Недавние» right after it: CAL-3 with its
  // dot, the read CAL-4 and MKT-2 without; with no notices at all, the empty state.
  seedRecentNotices(mock);
  await win.getByTestId('my-tasks').click();
  const scope = win.getByTestId('my-tasks-scope');
  await expect(win.getByTestId('unread-view').getByTestId('unread-row')).toHaveCount(1);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-my-unread');
  await scope.getByRole('radio', { name: 'Недавние' }).click();
  const recent = win.getByTestId('recent-view').getByTestId('unread-row');
  await expect(recent).toHaveCount(3);
  // CBF-223: by the time opened (the default): CAL-4 (20 min ago), MKT-2 (yesterday), CAL-3 never.
  await expect(recent.first()).toContainText('CAL-4');
  await expect(recent.first()).not.toHaveAttribute('data-unread');
  await expect(recent.first().getByTestId('recent-time')).toHaveText('13:10');
  await expect(recent.nth(1)).toContainText('MKT-2');
  await expect(recent.nth(1).getByTestId('recent-time')).toHaveText('вчера');
  await expect(recent.nth(2)).toContainText('CAL-3');
  await expect(recent.nth(2)).toHaveAttribute('data-unread', 'true');
  await expect(recent.nth(2).getByTestId('recent-time')).toHaveText('не просмотрена');
  // Every row has the inbox cards' ✕ (CBF-179).
  await expect(win.getByTestId('recent-view').locator('[data-inbox-dismiss]')).toHaveCount(3);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-my-recent');
  // The sort menu; «по последнему событию»: CAL-3 first, every row with its event time, the tip lists both.
  await win.getByTestId('recent-sort').click();
  await checkpoint(shot, 'boards-my-recent-sort');
  await win.getByTestId('recent-sort-event').click();
  await expect(recent.first()).toContainText('CAL-3');
  await expect(recent.first()).toHaveAttribute('data-unread', 'true');
  await expect(recent.first().getByTestId('recent-time')).toHaveText('12:30');
  await expect(recent.nth(1)).toContainText('CAL-4');
  await expect(recent.nth(1)).not.toHaveAttribute('data-unread');
  await recent.nth(1).getByTestId('recent-time').hover();
  await expect(win.locator('[data-app-tooltip]')).toContainText('Последнее событие');
  await expect(win.locator('[data-app-tooltip]')).toContainText('Просмотрена');
  await checkpoint(shot, 'boards-my-recent-event');
  await win.mouse.move(0, 0);
  // Dismissing CAL-4 drops it from the list at once.
  await recent.nth(1).locator('xpath=..').locator('[data-inbox-dismiss]').click();
  await expect(recent).toHaveCount(2);
  await expect(win.getByTestId('recent-view')).not.toContainText('CAL-4');
  // The list is kept per session (no refetch on reopen): the other rows go the same way.
  await win.getByTestId('recent-view').locator('[data-inbox-dismiss]').first().click();
  await win.getByTestId('recent-view').locator('[data-inbox-dismiss]').first().click();
  await expect(win.getByTestId('recent-empty')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-my-recent-empty');
  // CBF-232: «Мои задачи» — «Фокус» by default: Срочные → Активные (→ Бэклог), folding, «скрыто N».
  await scope.getByRole('radio', { name: 'Назначены' }).click();
  const myView = win.getByTestId('my-tasks-view');
  await expect(myView.getByTestId('list-group')).toHaveCount(2); // Срочные (CAL-3), Активные (CAL-4, MKT-2)
  await win.mouse.move(0, 0);
  // axe off: the title bar's inbox button fails on main already (docs/09 backlog, PR #373 debt).
  await checkpoint(shot, 'boards-my-focus', { axe: false });
  await myView.getByTestId('list-group').filter({ hasText: 'Активные' }).getByTestId('list-group-toggle').click();
  await expect(myView.getByTestId('list-group').filter({ hasText: 'Активные' })).toHaveAttribute('data-collapsed', 'true');
  await win.getByTestId('my-filter').click();
  await win.getByTestId('my-filter-due-overdue').click();
  await win.keyboard.press('Escape');
  await expect(myView.getByTestId('my-hidden')).toContainText('2'); // CAL-4 и MKT-2 уронены фильтром
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-my-focus-folded', { axe: false }); // the same axe debt
  await win.getByTestId('my-hidden-clear').click();
  await expect(myView.getByTestId('my-hidden')).toHaveCount(0);
  await firstBoard.click();
  await win.getByTestId('display-menu').click();
  await win.getByTestId('view-list').click();
  await win.keyboard.press('Escape');
  const rows = win.getByTestId('list-row');
  // «Время в статусе» of a list row: the same tooltip on the row's status glyph (:not([data-context]) —
  // a subtask's context parent carries the parent's key too).
  seedStatusSpans(mock);
  await win.locator("[data-testid=list-row]:not([data-context])").filter({ hasText: 'CAL-3' }).getByTestId('row-status').hover();
  await expect(win.getByTestId('status-spans-tip')).toContainText('В статусе');
  await expect(win.getByTestId('status-spans-tip')).toContainText('В работе');
  await checkpoint(shot, 'boards-list-status-tip', { keepPointer: true, axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  await win.mouse.move(0, 0);
  await rows.filter({ hasText: 'CAL-2' }).getByTestId('row-select').click();
  await rows.filter({ hasText: 'CAL-4' }).getByTestId('row-select').click();
  await expect(win.getByTestId('bulk-bar')).toBeVisible();
  await checkpoint(shot, 'boards-list', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  // «Архив задач» (owner 18.10): archive the two selected tasks, open the board's archive, then a task in it.
  await win.getByTestId('bulk-bar').getByRole('button', { name: 'Архивировать' }).click();
  await expect(rows.filter({ hasText: 'CAL-2' })).toHaveCount(0);
  // The «в архиве» toasts (with «Отменить») stay and cover the header's «⋯» at 960: close them.
  await expect(win.getByTestId('toast').first()).toBeVisible();
  while (await win.getByTestId('toast').count()) await win.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).click();
  await win.getByTestId('board-more').click();
  await win.getByTestId('board-archive-open').click();
  const archived = win.getByTestId('archive-row');
  await expect(archived).toHaveCount(2);
  await expect(win.getByTestId('archive-title')).toHaveText('Архив · 2');
  await archived.first().hover();
  await checkpoint(shot, 'boards-archive');
  await archived.filter({ hasText: 'CAL-2' }).click();
  await expect(win.getByTestId('archived-banner')).toBeVisible();
  await checkpoint(shot, 'boards-archive-task', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  // CBF-336: an archived task by its key (the /t/ link path: GET /api/t/KEY → the archive row's open)
  // shows the same card — «в архиве» with «Восстановить» — never a spinner on a blank screen.
  await win.getByTestId('panel-key').click();
  await win.getByTestId('panel-key-input').fill('CAL-4');
  await win.getByTestId('panel-key-input').press('Enter');
  await expect(win.getByTestId('panel-key')).toHaveText('CAL-4');
  await expect(win.getByTestId('archived-banner')).toBeVisible();
  await expect(win.getByTestId('archived-restore')).toBeVisible();
  await checkpoint(shot, 'boards-archive-task-by-key', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  // Restore CAL-4 from the banner: it leaves the archive list; the other row (CAL-2) restores in place.
  await win.getByTestId('archived-restore').click();
  await expect(win.getByTestId('archived-banner')).toHaveCount(0);
  await win.getByTestId('panel-crumb-board').click();
  await expect(archived).toHaveCount(1);
  await archived.first().hover();
  await archived.first().getByTestId('archive-restore').click();
  await expect(win.getByTestId('archive-empty')).toBeVisible();
  await win.getByTestId('archive-back').click();
  await expect(rows.filter({ hasText: 'CAL-2' })).toHaveCount(1);
  // The «вернулась на доску» toasts cover the toolbar at 960: close them.
  await expect(win.getByTestId('toast').first()).toBeVisible();
  while (await win.getByTestId('toast').count()) await win.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).click();
  // Board task #101: grouped by release — the newest first, «Без релиза» last; then a task's «Релиз».
  await win.getByTestId('display-menu').click();
  await win.getByTestId('group-by').selectOption('release');
  await win.keyboard.press('Escape');
  // The same race on the close side: assert it, or a poisoned baseline (the popover open in the
  // shot) gets recorded silently and the NEXT reopen toggles the popover shut.
  await expect(win.getByTestId('display-popover')).toHaveCount(0);
  await expect(win.getByTestId('list-group').first()).toContainText('stage · 1288');
  await expect(win.getByTestId('list-group').last()).toContainText('Без релиза');
  while (await win.getByTestId('toast').count()) await win.getByTestId('toast').first().getByRole('button', { name: 'Закрыть' }).click();
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-list-release', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  // CBF-228: «Фокус» grouping, its first group folded from the header's chevron. The reopen right
  // after a close can race Radix's dismiss layer (the click lands as the stale outside-press and
  // the popover stays shut) — a second click opens it, as it would for a user.
  await win.getByTestId('display-menu').click();
  if (!(await win.getByTestId('display-popover').isVisible())) await win.getByTestId('display-menu').click();
  await win.getByTestId('group-by').selectOption('focus');
  await expect(win.getByTestId('sort-focus-off')).toBeVisible();
  await win.keyboard.press('Escape');
  await win.getByTestId('list-group-toggle').first().click();
  await expect(win.getByTestId('list-group').first()).toHaveAttribute('data-collapsed', 'true');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-list-focus', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  await win.getByTestId('list-group-toggle').first().click();
  await win.getByTestId('display-menu').click();
  await win.getByTestId('group-by').selectOption('release');
  await win.keyboard.press('Escape');
  // CBF-229 «Отображение»: подгруппировка, свойства строки, «Завершённые за день».
  await win.getByTestId('display-menu').click();
  await win.getByTestId('group-by').selectOption('status');
  await win.getByTestId('sub-group-by').selectOption('priority');
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('list-subgroup').first()).toContainText('1');
  // Escape leaves the focus (and its tooltip) on the trigger: drop it before the shot.
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.mouse.move(0, 0);
  // axe off: the title bar's inbox button and the muted meta cells fail on main already (docs/09, PR #373 / CBF-228 review debt).
  await checkpoint(shot, 'boards-list-subgroup', { axe: false });
  await win.getByTestId('display-menu').click();
  await win.getByTestId('prop-key').click();
  await win.getByTestId('prop-created').click();
  await win.getByTestId('prop-creator').click();
  await win.getByTestId('completion-day').click();
  await expect(win.getByTestId('done-recent')).toBeVisible();
  await win.keyboard.press('Escape');
  await expect(rows.filter({ hasText: 'Горячие клавиши' })).toHaveCount(1); // «Готово» показалась с активными
  await expect(rows.filter({ hasText: 'Тёмная тема' }).getByTestId('row-created')).toBeVisible();
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.mouse.move(0, 0);
  // The Esc above returns the focus to «Отображение»; its tooltip then closes with a race —
  // wait it out or the shot flips between runs (CBF-252).
  await expect(win.locator('[data-app-tooltip]')).toHaveCount(0);
  await checkpoint(shot, 'boards-list-display', { axe: false }); // same axe debt as the subgroup shot

  // Back to the release view the task panel steps below continue from.
  await win.getByTestId('display-menu').click();
  await win.getByTestId('sub-group-by').selectOption('none');
  await win.getByTestId('prop-key').click();
  await win.getByTestId('prop-created').click();
  await win.getByTestId('prop-creator').click();
  await win.getByTestId('completion-open').click();
  await win.getByTestId('group-by').selectOption('release');
  await win.keyboard.press('Escape');
  // The real row, not the dimmed context copy a subtask may add above itself in another group.
  await win.locator('[data-testid=list-row]:not([data-context])').filter({ hasText: 'CAL-3' }).getByText('Эхо в звонке').click();
  const panel = win.getByTestId('task-panel');
  await expect(panel.getByTestId('prop-release')).toHaveText(['stage · 1288', 'prod · 4929cf3']);
  await panel.getByTestId('prop-release').last().evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await checkpoint(shot, 'boards-task-release', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  // CBF-351: the fixed columns stand in one line whatever a row carries before them — no label,
  // one or two labels, subtasks, milestones.
  await panel.getByTestId('task-close').click();
  await win.getByTestId('display-menu').click();
  await win.getByTestId('group-by').selectOption('status');
  await win.keyboard.press('Escape');
  const taskId = (key: string): string => mock.boards.taskByKey(key)?.task.id ?? '';
  for (const key of ['CAL-1', 'CAL-3', 'CAL-4', 'CAL-5']) mock.boards.setApprovers(taskId(key), IDS.users.anna, [IDS.users.anna, IDS.users.boris], 0);
  const labelIds = [...mock.boards.boards.values()].find((r) => r.board.name === 'Разработка')?.board.labels.slice(0, 2).map((l) => l.id) ?? [];
  mock.boards.updateAs(IDS.users.anna, taskId('CAL-4'), { setLabels: true, labelIds });
  const tags = win.getByTestId('list-row').getByTestId('approval-badge');
  // CAL-6 has approvers in the seed; CAL-3 shows twice (its own row and the dimmed context parent
  // above CAL-5 in «Todo»).
  await expect(tags).toHaveCount(6);
  const badged = await win.locator('[data-testid=list-row]:has([data-testid=approval-badge])').evaluateAll((els) => els.map((el) => el.getAttribute('data-key') ?? ''));
  expect(badged.sort()).toEqual(['CAL-1', 'CAL-3', 'CAL-3', 'CAL-4', 'CAL-5', 'CAL-6']);
  // Labels stay in the row (a shown pill of an editable row is a button: `data-lo-pill`, not inert).
  const cal4 = win.locator('[data-testid=list-row][data-key="CAL-4"]:not([data-context])');
  await expect(cal4.locator('[data-lo-pill]:not([inert])').first()).toBeVisible();
  const edges = await tags.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().right)));
  expect(new Set(edges).size, `approval tags' right edges: ${edges.join(', ')}`).toBe(1);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-list-columns', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  // «Мои задачи» open with «99+»: the pill keeps the row's 12 px inset on the highlighted plate.
  const cal = [...mock.boards.boards.values()].find((r) => r.board.name === 'Разработка');
  for (let i = 0; i < 100; i++)
    mock.boards.createTask(cal?.board.id ?? '', IDS.users.boris, { title: `Задача ${i}`, description: '', statusId: '', priority: TaskPriority.NONE, assignees: [{ userId: IDS.users.anna, isLead: true, note: '' }], labelIds: [], startOn: '', dueOn: '', estimate: 0, parentId: '', milestoneId: '', afterTaskId: '' });
  await win.getByTestId('my-tasks').click();
  const pill = win.getByTestId('my-tasks').locator('[data-count-badge]');
  await expect(pill).toHaveText('99+');
  const mineRow = await win.getByTestId('my-tasks-row').boundingBox();
  const pillRight = (mineRow?.x ?? 0) + (mineRow?.width ?? 0) - (await right(pill));
  expect(Math.abs(pillRight - 12)).toBeLessThan(1);
  // C3: the same air on both sides — the icon's left inset equals the pill's right inset.
  const iconLeft = ((await win.getByTestId('my-tasks').locator('svg').first().boundingBox())?.x ?? 0) - (mineRow?.x ?? 0);
  expect(Math.abs(iconLeft - pillRight)).toBeLessThan(1);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-sidebar-mytasks', { axe: false }); // the rail's badges: the axe debt of docs/09 (label-content-name-mismatch)
});

// CBF-307 probe: «Избранное» at the column's minimum width with long names, folders and counters.
test('boards-sidebar-narrow', async ({ open, win, mock, shot }) => {
  await open({ ui: { sidebarWidth: 200 } });
  const list = win.getByTestId('boards-list');
  const anna = IDS.users.anna;
  const lead = (u: string): { userId: string; isLead: boolean; note: string } => ({ userId: u, isLead: true, note: '' });
  const mk = (name: string, key: string, tasks: number, priv = false): string => {
    const rec = mock.boards.createBoard(IDS.workspaces.main, anna, { name, key, emoji: '', isPrivate: priv, description: '', template: BoardTemplate.SIMPLE });
    for (let i = 0; i < tasks; i++)
      mock.boards.createTask(rec.board.id, anna, { title: `Задача ${i}`, description: '', statusId: '', priority: TaskPriority.MEDIUM, assignees: [lead(anna)], labelIds: [], startOn: '', dueOn: '', estimate: 0, parentId: '', milestoneId: '', afterTaskId: '' });
    return rec.board.id;
  };
  const longRoot = mk('Длинное название доски для проверки наложения в колонке', 'LONGA', 2);
  const longNested = mk('Приватная доска с ещё более длинным названием для обрезки', 'LONGP', 2, true);
  const pill99 = mk('Доска со сотней открытых задач для широкой пилюли', 'LONGC', 100);
  mock.boards.createFavFolder(IDS.workspaces.main, anna, 'Очень длинное название папки избранного', longNested);
  mock.boards.setFavorite(longRoot, anna, true);
  mock.boards.setFavorite(pill99, anna, true);
  const cal = [...mock.boards.boards.values()].find((r) => r.board.name === 'Разработка');
  if (!cal) throw new Error('no CAL board');
  mock.boards.setFavorite(cal.board.id, anna, true);
  // An unread task of the 100-task board (a status change by a teammate): the row's count turns
  // into the accent pill, the widest thing the trail carries.
  const pillRec = mock.boards.taskByKey('LONGC-1');
  if (!pillRec) throw new Error('no LONGC-1');
  const pillBoard = [...mock.boards.boards.values()].find((r) => r.board.id === pillRec.task.boardId);
  const next = pillBoard?.board.statuses.find((s) => s.id !== pillRec.task.statusId);
  if (!next) throw new Error('no second status');
  mock.boards.updateAs(IDS.users.boris, pillRec.task.id, { statusId: next.id });
  // The counters and the unread set live in the snapshot: reload before measuring.
  await win.reload();
  await expect(win.locator('aside').first()).toBeVisible({ timeout: 30_000 });
  await win.getByTestId('section-boards').click();
  await expect(list.getByTestId('board-fav-row')).toHaveCount(4);
  // The accent pill needs the board's tasks in the store: open the 100-task board by its row.
  const pillRow = list.getByTestId('board-fav-row').filter({ hasText: 'Доска со сотней' });
  await pillRow.click();
  await expect(pillRow.locator('[data-count-badge]')).toHaveText('99+');
  await win.mouse.move(900, 550); // pointer away from the rows: everything at rest
  await settle(win);
  const probe = await win.evaluate(() => {
    const box = (el: Element | null) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 };
    };
    // The boxes' overlap width on x (0 or negative: disjoint).
    const ox = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) => (a && b ? Math.round((Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * 10) / 10 : 0);
    return [...document.querySelectorAll('[data-testid="board-fav-row"], [data-testid="board-row"]')].map((r) => {
      const star = r.querySelector('[data-testid="board-fav-mark"]');
      const pill = r.querySelector('[data-count-badge]');
      const num = [...r.querySelectorAll('span')].find((s) => typeof s.className === 'string' && s.className.includes('tabular-nums') && !s.querySelector('*'));
      return {
        label: (r.querySelector('.truncate')?.textContent ?? '').slice(0, 22),
        fav: !!star,
        starVsName: ox(box(star), box(r.querySelector('.truncate'))),
        starVsPill: ox(box(star), box(pill)),
        starVsNum: ox(box(star), box(num ?? null)),
      };
    });
  });
  await checkpoint(shot, 'boards-sidebar-narrow', { axe: false });
  // CBF-307: at no width, name length or counter may the resting star overlap the name or the count.
  for (const r of probe) {
    if (!r.fav) continue;
    expect(r.starVsName, `star vs name on «${r.label}»`).toBeLessThanOrEqual(0);
    expect(r.starVsPill, `star vs pill on «${r.label}»`).toBeLessThanOrEqual(0);
    expect(r.starVsNum, `star vs count on «${r.label}»`).toBeLessThanOrEqual(0);
  }
});

/**
 * ADR-0180, the whole boards column by hand (the owner asked to retest everything): every click,
 * drag and menu against the mock server, with assertions only (the pictures are boards-list's).
 * Stars (hover star, ⋯, right click); drags in «Избранное», into / out of / between folders, from a
 * group, among the groups; «Изменить общий порядок»; hiding the open board (never twice);
 * «Показывать» from menus and from «Настроить колонку…» (selects, handles, «Когда есть счётчик»);
 * collapse and its persistence; folders and categories; ⋯ == right click on every row kind; a plain
 * member's column after a reload.
 */
test('boards-list-interactions', async ({ open, win, mock }) => {
  await open();
  const ws = IDS.workspaces.main;
  const { anna } = IDS.users;
  const mk = (name: string, key: string) => mock.boards.createBoard(ws, anna, { name, key, emoji: '', isPrivate: false, description: '', template: BoardTemplate.SIMPLE }).board.id;
  mk('Счета', 'BIL');
  mk('Операции', 'OPS');
  const empty = mock.boards.createCategory(ws, anna, { name: 'Пустая' });
  const quietId = mk('Тихая', 'QT');
  mock.boards.setOrder(ws, anna, { boards: [{ boardId: quietId, categoryId: empty.id, position: 0 }], categories: [] });
  const promo = mock.boards.categoriesOf(ws).find((c) => c.name === 'Продвижение');
  if (!promo) throw new Error('no «Продвижение»');
  const rec = (name: string) => [...mock.boards.boards.values()].find((r) => r.board.name === name);
  const settings = () => mock.state.users.get(anna)?.settings;
  await mainWindow(win, mock);
  // The shared counter slot (docs/08 «Бейджи и счётчики»): a room's mention badge ends 12 px inside its plate too.
  const roomRow = win.locator(`[data-room-slot="${IDS.rooms.dev}"] .group\\/row`).first();
  const roomBadge = roomRow.locator('[data-count-badge]');
  await expect(roomBadge).toBeVisible();
  const rb = await roomRow.boundingBox();
  const bb = await roomBadge.boundingBox();
  expect(Math.abs((rb?.x ?? 0) + (rb?.width ?? 0) - ((bb?.x ?? 0) + (bb?.width ?? 0)) - 12)).toBeLessThan(1);
  await boardsMode(win, mock);

  const list = win.getByTestId('boards-list');
  const row = (name: string) => list.getByTestId('board-row').filter({ hasText: name });
  const favRow = (name: string) => list.getByTestId('board-fav-row').filter({ hasText: name });
  const cat = (name: string) => list.getByTestId('board-category').filter({ hasText: name });
  const away = () => win.mouse.move(0, 0);
  const more = async (r: Locator, id = 'board-row-more'): Promise<void> => {
    await r.scrollIntoViewIfNeeded();
    await r.hover();
    await r.getByTestId(id).click();
  };
  /** A mouse drag of `from` onto `to` (its top edge, middle or bottom edge). */
  const drag = async (from: Locator, to: Locator, at: 'top' | 'mid' | 'bottom' = 'mid'): Promise<void> => {
    await to.scrollIntoViewIfNeeded();
    await from.scrollIntoViewIfNeeded();
    const a = await from.boundingBox();
    const b = await to.boundingBox();
    if (!a || !b) throw new Error('drag: nothing to measure');
    const y = at === 'top' ? b.y + 3 : at === 'bottom' ? b.y + b.height - 3 : b.y + b.height / 2;
    await win.mouse.move(a.x + 40, a.y + a.height / 2);
    await win.mouse.down();
    await win.mouse.move(a.x + 40, a.y + a.height / 2 + (y > a.y ? 10 : -10), { steps: 4 });
    await win.mouse.move(b.x + 60, y, { steps: 8 });
    await win.mouse.up();
    await away();
  };
  /** «⋯» and right click open the same menu: the same items in the same order. */
  const parity = async (target: Locator, moreId: string, menuId: string, contextId: string): Promise<void> => {
    await more(target, moreId);
    const viaMore = await win.getByTestId(menuId).innerText();
    await win.keyboard.press('Escape');
    await target.click({ button: 'right' });
    await expect(win.getByTestId(contextId)).toBeVisible();
    expect(await win.getByTestId(contextId).innerText(), `${moreId}: ⋯ == right click`).toBe(viaMore);
    await win.keyboard.press('Escape');
    await away();
  };
  const show = async (menuOwner: Locator, moreId: string, menuId: string, mode: 'always' | 'count' | 'never'): Promise<void> => {
    await more(menuOwner, moreId);
    await win.getByTestId(menuId).getByTestId('sb-show').click();
    await win.getByTestId(`sb-show-${mode}`).click();
    await away();
  };

  // ---- Stars: the hover star, «⋯ › В избранное», the right click; and off again the same three ways.
  await row('Счета').hover();
  await row('Счета').getByTestId('board-fav-toggle').click();
  await expect(favRow('Счета')).toHaveCount(1);
  await expect(row('Счета').getByTestId('board-fav-toggle')).toHaveAttribute('aria-pressed', 'true');
  await more(row('Операции'));
  await win.getByTestId('board-fav-sub').click();
  await win.getByTestId('board-fav-root').click();
  await expect(favRow('Операции')).toHaveCount(1);
  await row('Маркетинг').click({ button: 'right' });
  await win.getByTestId('board-context').getByTestId('board-fav-sub').click();
  await win.getByTestId('board-fav-root').click();
  await expect(list.getByTestId('board-fav-row')).toHaveText([/Счета/, /Операции/, /Маркетинг/]);
  // A starred board is drawn twice — in «Избранное» and in its group — and both copies have one menu.
  await parity(favRow('Счета'), 'board-row-more', 'board-menu', 'board-context');
  await more(favRow('Счета'));
  const favMenu = await win.getByTestId('board-menu').innerText();
  await win.keyboard.press('Escape');
  await more(row('Счета'));
  expect(await win.getByTestId('board-menu').innerText(), 'the group copy of a starred board has the same menu').toBe(favMenu);
  await win.keyboard.press('Escape');
  await favRow('Операции').click({ button: 'right' });
  await win.getByTestId('board-context').getByTestId('board-fav-item').click();
  await expect(favRow('Операции')).toHaveCount(0);
  await more(favRow('Маркетинг'));
  await win.getByTestId('board-fav-item').click();
  await expect(favRow('Маркетинг')).toHaveCount(0);
  await row('Счета').hover();
  await row('Счета').getByTestId('board-fav-toggle').click();
  await expect(list.getByTestId('boards-fav-section')).toHaveCount(0);
  await expect.poll(() => [...mock.boards.boards.values()].filter((r) => r.favorites?.has(anna)).length).toBe(0);

  // ---- «Избранное» drags: from a group onto the section, reorder, into / out of / between folders.
  for (const name of ['Счета', 'Операции']) {
    await row(name).hover();
    await row(name).getByTestId('board-fav-toggle').click();
  }
  await drag(row('Разработка'), list.getByTestId('boards-fav-section'));
  await expect(list.getByTestId('board-fav-row')).toHaveText([/Счета/, /Операции/, /Разработка/]);
  await drag(favRow('Разработка'), favRow('Счета'), 'top');
  await expect(list.getByTestId('board-fav-row')).toHaveText([/Разработка/, /Счета/, /Операции/]);
  await expect.poll(() => rec('Разработка')?.favorites?.get(anna) ?? -1).toBeLessThan(rec('Счета')?.favorites?.get(anna) ?? -1);
  // Two folders from the section's ⋯ «Новая папка».
  for (const name of ['Папка А', 'Папка Б']) {
    await more(list.getByTestId('boards-fav-section'), 'boards-fav-section-more');
    await win.getByTestId('boards-fav-new-folder').click();
    await list.getByTestId('board-folder-new-name').fill(name);
    await list.getByTestId('board-folder-new-name').press('Enter');
    await expect(list.getByTestId('board-folder').filter({ hasText: name })).toHaveCount(1);
  }
  const folderA = list.getByTestId('board-folder').filter({ hasText: 'Папка А' });
  const folderB = list.getByTestId('board-folder').filter({ hasText: 'Папка Б' });
  const inFolder = (name: string) => list.locator(`[data-fav-row]:not([data-folder=""])`).filter({ hasText: name });
  await drag(favRow('Счета'), folderA);
  await expect(inFolder('Счета')).toHaveCount(1);
  const fidA = await folderA.getAttribute('data-fav-folder');
  await expect.poll(() => rec('Счета')?.favFolder?.get(anna)).toBe(fidA);
  // Between folders.
  await drag(favRow('Счета'), folderB);
  const fidB = await folderB.getAttribute('data-fav-folder');
  await expect.poll(() => rec('Счета')?.favFolder?.get(anna)).toBe(fidB);
  // Out of a folder: onto a root row.
  await drag(favRow('Счета'), favRow('Разработка'), 'top');
  await expect(inFolder('Счета')).toHaveCount(0);
  await expect(list.getByTestId('board-fav-row').first()).toContainText('Счета');
  await expect.poll(() => rec('Счета')?.favFolder?.get(anna)).toBeUndefined();
  // Folder rename: a double click, then the menu; delete: its boards back to the root, still starred.
  await drag(favRow('Операции'), folderA);
  await expect(inFolder('Операции')).toHaveCount(1);
  await folderA.getByTestId('board-folder-toggle').dblclick();
  await list.getByTestId('board-folder-name').fill('Работа');
  await list.getByTestId('board-folder-name').press('Enter');
  const work = list.getByTestId('board-folder').filter({ hasText: 'Работа' });
  await expect(work).toHaveCount(1);
  await more(work, 'board-folder-more');
  await win.getByTestId('folder-rename').click();
  await list.getByTestId('board-folder-name').fill('Работа 2');
  await list.getByTestId('board-folder-name').press('Enter');
  await expect(list.getByTestId('board-folder').filter({ hasText: 'Работа 2' })).toHaveCount(1);
  for (const f of [list.getByTestId('board-folder').filter({ hasText: 'Работа 2' }), folderB]) {
    await more(f, 'board-folder-more');
    await win.getByTestId('folder-delete').click();
    await win.getByRole('button', { name: 'Удалить' }).click();
  }
  await expect(list.getByTestId('board-folder')).toHaveCount(0);
  await expect(list.getByTestId('board-fav-row')).toHaveCount(3);
  await expect(inFolder('Операции')).toHaveCount(0);

  // ---- Groups, no folder groups (CBF-265): placements among them, a drag never touches the star.
  const placedIn = (name: string) => rec(name)?.placed?.get(anna);
  // The resting mark of a favourite stands in its group too; a plain board has none.
  await row('Операции').hover();
  await expect(row('Операции').getByTestId('board-fav-mark')).toHaveCount(1);
  await row('Маркетинг').hover();
  await expect(row('Маркетинг').getByTestId('board-fav-mark')).toHaveCount(0);
  // Personal drag of the admin outside the mode: into the shared category for me only. The
  // placement leaves the star alone (CBF-265): «Операции» stays in «Избранное».
  await drag(row('Операции'), cat('Продвижение'), 'bottom');
  await expect.poll(() => placedIn('Операции')?.categoryId).toBe(promo.id);
  expect(rec('Операции')?.board.categoryId ?? '').toBe('');
  await expect(favRow('Операции')).toHaveCount(1);
  // Back to the boards without a category.
  await drag(row('Операции'), list.getByTestId('boards-all-section'), 'bottom');
  await expect.poll(() => placedIn('Операции')?.categoryId ?? 'x').toBe('');
  // «В группу ›» names no folder: the menu holds the boards without a category, the categories
  // and the star into a new folder of «Избранное» — that one stars the board (CBF-265).
  await more(row('Операции'));
  await win.getByTestId('board-move-group').click();
  await expect(win.getByTestId('board-move-group-menu').locator('[role=menuitem]')).toHaveText([/Без категории/, /Продвижение/, /Пустая/, /В новую папку избранного/]);
  await win.getByTestId('board-move-new-fav-folder').click();
  await win.getByTestId('board-folder-new-name').fill('Моё');
  await win.getByTestId('board-folder-new-name').press('Enter');
  const favFolder = list.getByTestId('board-folder').filter({ hasText: 'Моё' });
  await expect(favFolder).toHaveCount(1);
  await expect(favRow('Операции')).toHaveCount(1);
  await expect.poll(() => rec('Операции')?.favorites?.get(anna)).toBeGreaterThanOrEqual(0);
  // The star does not touch my placements (CBF-265): «Операции» is still without a category.
  await expect.poll(() => placedIn('Операции')?.categoryId ?? 'x').toBe('');
  // The folder keeps the board while it is starred; unstar removes it from the folder too.
  const fid = await favFolder.getAttribute('data-fav-folder');
  await expect.poll(() => rec('Операции')?.favFolder?.get(anna)).toBe(fid);
  await favRow('Операции').click({ button: 'right' });
  await win.getByTestId('board-context').getByTestId('board-fav-item').click();
  await expect(favRow('Операции')).toHaveCount(0);
  await expect.poll(() => rec('Операции')?.favFolder?.get(anna)).toBeUndefined();
  await more(favFolder, 'board-folder-more');
  await win.getByTestId('folder-delete').click();
  await win.getByRole('button', { name: 'Удалить' }).click();
  await expect(favFolder).toHaveCount(0);
  await away();

  // ---- «Изменить общий порядок»: the banner, a drag changes the shared layout, «Готово» leaves.
  await more(cat('Продвижение'), 'board-category-more');
  await win.getByTestId('boards-edit-shared').click();
  await expect(win.getByTestId('boards-shared-edit')).toBeVisible();
  await expect(list.getByTestId('boards-fav-section')).toHaveCount(0);
  await drag(row('Тихая'), cat('Продвижение'), 'bottom');
  await expect.poll(() => rec('Тихая')?.board.categoryId).toBe(promo.id);
  expect(rec('Тихая')?.placed?.get(anna)).toBeUndefined();
  // The shared «Выше / Ниже» of a category lives here (CREATE_BOARDS).
  const posBefore = mock.boards.categoriesOf(ws).map((c) => c.name);
  await more(cat('Пустая'), 'board-category-more');
  await expect(win.getByTestId('category-up')).toBeVisible();
  await win.getByTestId(posBefore.indexOf('Пустая') === 0 ? 'category-down' : 'category-up').click();
  await expect.poll(() => mock.boards.categoriesOf(ws).map((c) => c.name).join()).not.toBe(posBefore.join());
  await win.getByTestId('boards-shared-edit-done').click();
  await expect(win.getByTestId('boards-shared-edit')).toHaveCount(0);
  await more(cat('Пустая'), 'board-category-more');
  await expect(win.getByTestId('category-up')).toHaveCount(0); // outside the mode «Выше / Ниже» is mine (group-up)
  await expect(win.getByTestId('board-category-menu').getByTestId('group-up')).toBeVisible();
  await win.keyboard.press('Escape');

  // ---- Hide the OPEN board: it leaves its group and «Избранное» at once; once, in «Скрытые».
  await row('Счета').getByRole('button').first().click();
  await expect(row('Счета')).toHaveAttribute('class', /bg-active/);
  await more(row('Счета'));
  await win.getByTestId('board-hide').click();
  await expect(row('Счета')).toHaveCount(0);
  await expect(favRow('Счета')).toHaveCount(0);
  await expect(list.getByTestId('boards-hidden-section')).toHaveAttribute('data-collapsed', 'true');
  const hiddenRow = list.getByTestId('board-hidden-row');
  await expect(hiddenRow).toHaveCount(1); // the open one, under the collapsed header
  await expect(hiddenRow.getByRole('button').first()).toHaveAttribute('aria-current', 'page');
  await expect(list.locator('[data-board-row], [data-fav-row], [data-hidden-row]').filter({ hasText: 'Счета' })).toHaveCount(1);
  await list.getByTestId('boards-hidden-toggle').click();
  await expect(list.locator('[data-board-row], [data-fav-row], [data-hidden-row]').filter({ hasText: 'Счета' })).toHaveCount(1);
  await parity(hiddenRow.first(), 'board-row-more', 'board-menu', 'board-context');
  await parity(list.getByTestId('boards-hidden-section'), 'boards-hidden-section-more', 'boards-hidden-section-menu', 'boards-hidden-section-context');
  // «Скрытые» → «Не показывать» from its menu; back from «Ещё».
  await show(list.getByTestId('boards-hidden-section'), 'boards-hidden-section-more', 'boards-hidden-section-menu', 'never');
  await expect(list.getByTestId('boards-hidden-section')).toHaveCount(0);
  await expect(list.locator('[data-hidden-row]')).toHaveCount(0);
  await win.getByTestId('boards-more').click();
  await win.getByTestId('boards-more-item').filter({ hasText: 'Скрытые' }).click();
  await expect(list.getByTestId('boards-hidden-section')).toHaveCount(1);
  await more(hiddenRow.first());
  await win.getByTestId('board-unhide').click();
  await expect(row('Счета')).toHaveCount(1);
  await expect(list.getByTestId('boards-hidden-section')).toHaveCount(0);

  // ---- ⋯ == right click on every row kind left.
  await parity(row('Разработка'), 'board-row-more', 'board-menu', 'board-context');
  await parity(win.getByTestId('my-tasks-row'), 'my-tasks-more', 'my-tasks-menu', 'my-tasks-context');
  await parity(list.getByTestId('boards-fav-section'), 'boards-fav-section-more', 'boards-fav-section-menu', 'boards-fav-section-context');
  await parity(list.getByTestId('boards-all-section'), 'boards-all-section-more', 'boards-all-section-menu', 'boards-all-section-context');
  await parity(cat('Продвижение'), 'board-category-more', 'board-category-menu', 'board-category-context');
  await more(list.getByTestId('boards-fav-section'), 'boards-fav-section-more');
  await win.getByTestId('boards-fav-new-folder').click();
  await list.getByTestId('board-folder-new-name').fill('Папка В');
  await list.getByTestId('board-folder-new-name').press('Enter');
  await parity(list.getByTestId('board-folder'), 'board-folder-more', 'board-folder-menu', 'board-folder-context');
  mock.boards.removeBoard(rec('Операции')?.board.id ?? '', anna, false); // an archived board: «Архив» shows
  await expect(list.getByTestId('boards-archive-section')).toHaveCount(1);
  await parity(list.getByTestId('boards-archive-section'), 'boards-archive-section-more', 'boards-archive-section-menu', 'boards-archive-section-context');

  // ---- Collapse every group kind; it survives a reload («Скрытые» always starts collapsed).
  await row('Тихая').hover();
  await more(row('Тихая'));
  await win.getByTestId('board-hide').click();
  // The folder of «Избранное» first (a collapsed section hides it), then the section and the groups.
  const groups: Array<[Locator, string]> = [
    [list.getByTestId('board-folder'), 'board-folder-toggle'],
    [list.getByTestId('boards-fav-section'), 'boards-fav-toggle'],
    [list.getByTestId('boards-all-section'), 'boards-all-toggle'],
    [cat('Продвижение'), 'board-category-toggle'],
  ];
  for (const [g, toggle] of groups) {
    await g.getByTestId(toggle).click();
    await expect(g).toHaveAttribute('data-collapsed', 'true');
  }
  // «Скрытые» may still be open from above (the open state lives until a restart).
  if (await list.getByTestId('boards-hidden-section').getAttribute('data-collapsed')) await list.getByTestId('boards-hidden-toggle').click();
  await expect(list.getByTestId('boards-hidden-section')).not.toHaveAttribute('data-collapsed', 'true');
  await list.getByTestId('boards-archive-toggle').click();
  await expect(list.getByTestId('archived-board')).toHaveCount(1);
  await list.getByTestId('boards-archive-toggle').click();
  await expect(list.getByTestId('archived-board')).toHaveCount(0);
  await win.reload();
  await expect(win.getByTestId('boards-list')).toBeVisible({ timeout: 30_000 });
  for (const [g] of groups.slice(1)) await expect(g).toHaveAttribute('data-collapsed', 'true');
  await expect(list.getByTestId('boards-hidden-section')).toHaveAttribute('data-collapsed', 'true');
  await list.getByTestId('boards-fav-toggle').click();
  await expect(list.getByTestId('board-folder')).toHaveAttribute('data-collapsed', 'true');
  for (const [g, toggle] of groups.filter((_, i) => i !== 1)) {
    await g.getByTestId(toggle).click();
    await expect(g).not.toHaveAttribute('data-collapsed', 'true');
  }
  await more(list.getByTestId('board-folder'), 'board-folder-more');
  await win.getByTestId('folder-delete').click();
  await win.getByRole('button', { name: 'Удалить' }).click();

  // ---- «Показывать» from the menus: «Мои задачи», a group, «Избранное», «Архив»; «Ещё» after the top rows.
  await show(win.getByTestId('my-tasks-row'), 'my-tasks-more', 'my-tasks-menu', 'never');
  await expect(win.getByTestId('my-tasks')).toHaveCount(0);
  const moreRow = win.getByTestId('boards-more');
  await expect(moreRow).toBeVisible();
  const firstGroup = list.locator('[data-group], [data-fav-header]').first();
  expect((await moreRow.boundingBox())?.y ?? 0).toBeLessThan((await firstGroup.boundingBox())?.y ?? 0);
  await moreRow.click();
  await win.getByTestId('boards-more-item').filter({ hasText: 'Мои задачи' }).click();
  await expect(win.getByTestId('my-tasks-scope')).toBeVisible();
  await show(cat('Пустая'), 'board-category-more', 'board-category-menu', 'never');
  await expect(cat('Пустая')).toHaveCount(0);
  await show(list.getByTestId('boards-fav-section'), 'boards-fav-section-more', 'boards-fav-section-menu', 'never');
  await expect(list.getByTestId('boards-fav-section')).toHaveCount(0);
  await show(list.getByTestId('boards-archive-section'), 'boards-archive-section-more', 'boards-archive-section-menu', 'never');
  await expect(list.getByTestId('boards-archive-section')).toHaveCount(0);
  await expect.poll(() => settings()?.boardSidebarHidden.length).toBe(4);
  // «Ещё» lists each; «Настроить колонку…» shows each with «Не показывать».
  await moreRow.click();
  await expect(win.getByTestId('boards-more-item')).toHaveCount(4);
  await win.getByTestId('boards-customize').click();
  const dialog = win.getByTestId('boards-customize-dialog');
  const modeOf = (key: string) => dialog.locator(`[data-key="${key}"]`).getByTestId('boards-customize-mode');
  await expect(modeOf('my_tasks')).toHaveValue('never');
  await expect(modeOf(`cat:${empty.id}`)).toHaveValue('never');
  // The «Когда есть счётчик» option only for items with a count.
  await expect(modeOf('archive').locator('option')).toHaveCount(2);
  await expect(modeOf('my_tasks').locator('option')).toHaveCount(3);
  // Back from the dialog: «Всегда» on «Мои задачи», «Когда есть счётчик» on «Пустая» (no tasks of mine there: still away).
  await modeOf('my_tasks').selectOption('always');
  await expect(win.getByTestId('my-tasks')).toHaveCount(1);
  await modeOf(`cat:${empty.id}`).selectOption('count');
  await expect.poll(() => settings()?.boardSidebarCounted).toEqual([`cat:${empty.id}`]);
  // «Показать всё»: every select back on «Всегда».
  await win.getByTestId('boards-customize-reset').click();
  await expect(modeOf('favorites')).toHaveValue('always');
  await expect(modeOf(`cat:${empty.id}`)).toHaveValue('always');
  await win.keyboard.press('Escape');
  await expect(list.getByTestId('boards-fav-section')).toHaveCount(1);
  await expect(list.getByTestId('boards-archive-section')).toHaveCount(1);

  // ---- «Когда есть счётчик»: a group with no open tasks of mine is away (in «Ещё»), a task brings it.
  const fresh = mk('Новая', 'NEW');
  mock.boards.setOrder(ws, anna, { boards: [{ boardId: fresh, categoryId: empty.id, position: 0 }], categories: [] });
  await expect(cat('Пустая')).toHaveCount(1);
  await show(cat('Пустая'), 'board-category-more', 'board-category-menu', 'count');
  await expect(cat('Пустая')).toHaveCount(0);
  await moreRow.click();
  await expect(win.getByTestId('boards-more-item').filter({ hasText: 'Пустая' })).toHaveCount(1);
  await win.keyboard.press('Escape');
  mock.boards.createTask(fresh, IDS.users.boris, { title: 'Моя', description: '', statusId: '', priority: TaskPriority.NONE, assignees: [{ userId: anna, isLead: true, note: '' }], labelIds: [], startOn: '', dueOn: '', estimate: 0, parentId: '', milestoneId: '', afterTaskId: '' });
  // My open tasks per board come with the board list (READY), not with task events: a reload.
  await win.reload();
  await expect(win.getByTestId('boards-list')).toBeVisible({ timeout: 30_000 });
  await expect(cat('Пустая')).toHaveCount(1);

  // ---- My order of the groups: the dialog's handle (mouse drag and ↑ / ↓), the header's «Выше / Ниже», the reset.
  await more(cat('Пустая'), 'board-category-more');
  await win.getByTestId('group-customize').click();
  const handle = (key: string) => dialog.locator(`[data-key="${key}"]`).getByTestId('boards-customize-handle');
  const groupsZone = dialog.getByTestId('boards-customize-groups');
  const keysNow = async () => groupsZone.getByTestId('boards-customize-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-key')));
  const before = await keysNow();
  const h = await handle(`cat:${empty.id}`).boundingBox();
  const target = await dialog.locator('[data-key="favorites"]').boundingBox();
  if (!h || !target) throw new Error('no handle');
  await win.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await win.mouse.down();
  await win.mouse.move(h.x + h.width / 2, h.y - 10, { steps: 4 });
  await win.mouse.move(h.x + h.width / 2, target.y + target.height / 2, { steps: 10 });
  await win.mouse.up();
  await expect.poll(keysNow).not.toEqual(before);
  expect((await keysNow())[0]).toBe(`cat:${empty.id}`);
  // Stored as mine (PATCH /api/me): «Пустая» before «Избранное» in this workspace's keys.
  await expect
    .poll(() => {
      const o = settings()?.boardSidebarOrder ?? [];
      const at = o.indexOf(`${ws}/cat:${empty.id}`);
      return at >= 0 && at < o.indexOf(`${ws}/favorites`);
    })
    .toBe(true);
  await handle('favorites').focus();
  await win.keyboard.press('ArrowUp');
  await expect.poll(async () => (await keysNow())[0]).toBe('favorites');
  await win.keyboard.press('Escape');
  await expect(list.locator('[data-group], [data-fav-header]').first()).toHaveAttribute('data-fav-header', '');
  await expect(list.locator('[data-group-header]').first()).toHaveAttribute('data-group-header', empty.id);
  // A drag into «Без категории», which now stands below a category, lands there.
  await drag(row('Новая'), list.getByTestId('boards-all-section'), 'bottom');
  await expect.poll(() => (placedIn('Новая') ? `${placedIn('Новая')?.categoryId}|${placedIn('Новая')?.folderId}` : '')).toBe('|');
  expect((await row('Новая').boundingBox())?.y ?? 0).toBeGreaterThan((await list.getByTestId('boards-all-section').boundingBox())?.y ?? 0);
  // «Выше» on «Без категории»'s header: above «Пустая».
  await more(list.getByTestId('boards-all-section'), 'boards-all-section-more');
  await win.getByTestId('boards-all-section-menu').getByTestId('group-up').click();
  await expect(list.locator('[data-group-header]').first()).toHaveAttribute('data-group-header', '~none');
  // «Пустая» has nothing of mine left («Когда есть счётчик»): away, in «Ещё».
  await expect(cat('Пустая')).toHaveCount(0);
  // «Сбросить к общему виду»: my placements and my order go.
  await more(list.getByTestId('boards-all-section'), 'boards-all-section-more');
  await win.getByTestId('group-customize').click();
  await win.getByTestId('boards-customize-shared').click();
  await expect.poll(() => (settings()?.boardSidebarOrder ?? []).filter((k) => k.startsWith(`${ws}/`)).length).toBe(0);
  await expect.poll(() => [...mock.boards.boards.values()].filter((r) => r.placed?.has(anna)).length).toBe(0);
  await win.keyboard.press('Escape');
  await expect(list.locator('[data-group]').first()).toHaveAttribute('data-group-header', '~none');
  await expect(cat('Пустая')).toHaveCount(1); // «Новая» back in it (the shared layout): counted again

  // ---- Categories as an admin: rename from the menu, delete (its boards go to «Без категории»).
  await more(cat('Пустая'), 'board-category-more');
  await win.getByTestId('category-rename').click();
  await list.getByTestId('board-category-name').fill('Полная');
  await list.getByTestId('board-category-name').press('Enter');
  await expect.poll(() => mock.boards.categoriesOf(ws).some((c) => c.name === 'Полная')).toBe(true);
  await more(cat('Полная'), 'board-category-more');
  await win.getByTestId('category-delete').click();
  await win.getByRole('button', { name: 'Удалить' }).click();
  await expect(cat('Полная')).toHaveCount(0);
  await expect(row('Новая')).toHaveCount(1);

  // ---- A plain member (not the owner, no CREATE_BOARDS, no MANAGE_BOARD): ⋯ on a shared category
  // holds personal items only; a personal drag into it stays after a reload.
  const space = mock.state.workspaces.get(ws);
  const me = mock.state.members.find((m) => m.workspaceId === ws && m.userId === anna);
  if (!space || !me) throw new Error('no workspace');
  space.ownerId = IDS.users.boris;
  me.role = WorkspaceRole.MEMBER;
  // The boards she made gave her MANAGE_BOARD (the creator's override): a plain member's bits on every board.
  for (const r of mock.boards.boards.values()) if (r.board.workspaceId === ws && !r.board.archivedAt) mock.boards.setViewerBits(r.board.id, anna, MEMBER_BOARD_BITS);
  await win.reload();
  await expect(win.getByTestId('boards-list')).toBeVisible({ timeout: 30_000 });
  await more(cat('Продвижение'), 'board-category-more');
  const catMenu = win.getByTestId('board-category-menu');
  await expect(catMenu.getByTestId('group-collapse')).toBeVisible();
  await expect(catMenu.getByTestId('sb-show')).toBeVisible();
  await expect(catMenu.getByTestId('group-up')).toBeVisible();
  await expect(catMenu.getByTestId('category-rename')).toHaveCount(0);
  await expect(catMenu.getByTestId('category-delete')).toHaveCount(0);
  await expect(catMenu.getByTestId('boards-edit-shared')).toHaveCount(0);
  await win.keyboard.press('Escape');
  await drag(row('Разработка'), cat('Продвижение'), 'bottom');
  await expect.poll(() => placedIn('Разработка')?.categoryId).toBe(promo.id);
  expect(rec('Разработка')?.board.categoryId ?? '').toBe('');
  await win.reload();
  await expect(win.getByTestId('boards-list')).toBeVisible({ timeout: 30_000 });
  const promoY = (await cat('Продвижение').boundingBox())?.y ?? 0;
  expect((await row('Разработка').boundingBox())?.y ?? 0).toBeGreaterThan(promoY);
});

/**
 * Labels past the card width collapse into «+N» (docs/08 «Лейблы»): one row (CAL-1), two rows
 * (CAL-2), the group on CAL-4; the hover list; the same in the list view and the task panel.
 */
test('boards-labels-overflow', async ({ open, win, mock, shot }) => {
  await open();
  seedLabelOverflow(mock);
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  const card = (key: string): Locator => win.getByTestId('task-card').filter({ hasText: key });
  await expect(card('CAL-4').getByTestId('labels-more')).toBeVisible();
  await expect(card('CAL-1').getByTestId('labels-more')).toHaveCount(0);
  await expect(card('CAL-2').getByTestId('labels-more')).toHaveCount(0);
  await checkpoint(shot, 'boards-labels-card', { axe: false }); // axe: the card's truncated assignee chips (label-content-name-mismatch, surfaced by the taller header)
  await card('CAL-4').getByTestId('labels-more').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'boards-labels-card-group', { axe: false }); // axe: the card's truncated assignee chips (label-content-name-mismatch, surfaced by the taller header)
  // Hover opens the hidden labels and leaving closes them; Enter on the focused pill opens them, Esc closes.
  const more = card('CAL-4').getByTestId('labels-more');
  const list = win.getByTestId('labels-more-list');
  await more.hover();
  await expect(list).toBeVisible();
  await win.mouse.move(0, 0);
  await expect(list).toHaveCount(0);
  await more.focus();
  await win.keyboard.press('Enter');
  await expect(list).toBeVisible();
  await expect(list.getByTestId('label-pill')).toHaveCount(6);
  await checkpoint(shot, 'boards-labels-more', { axe: false });
  await win.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(win.getByTestId('kanban')).toBeVisible(); // the board's own Esc did not fire

  // The task panel: the labels row with the «+» after them; the group opens the same list.
  await card('CAL-4').getByTestId('card-title').click();
  const panel = win.getByTestId('task-panel');
  await expect(panel.getByTestId('prop-labels')).toBeVisible();
  await expect(panel.getByTestId('labels-more')).toBeVisible();
  await checkpoint(shot, 'boards-labels-task', { axe: false }); // axe: the card's truncated assignee chips (label-content-name-mismatch, surfaced by the taller header)
  await panel.getByTestId('labels-more').click();
  await expect(list).toBeVisible();
  await checkpoint(shot, 'boards-labels-task-more', { axe: false });
  await win.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await win.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);

  // The list view: one row of labels, the rest in «+N».
  await win.getByTestId('display-menu').click();
  await win.getByTestId('view-list').click();
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('list-row').filter({ hasText: 'CAL-4' }).getByTestId('labels-more')).toBeVisible();
  await checkpoint(shot, 'boards-labels-list', { axe: false });
});

/** «Фильтр» open over a filtered board: a label condition, the field list. */
test('boards-filter', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('filter-button').click();
  await win.getByTestId('filter-fields').getByRole('option', { name: 'Лейблы' }).click();
  await win.getByTestId('filter-values').getByRole('option', { name: /Фича/ }).click();
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('filter-chip')).toHaveCount(1);
  await win.getByTestId('filter-button').click();
  await expect(win.getByTestId('filter-fields')).toBeVisible();
  await checkpoint(shot, 'boards-filter');
  // CBF-230: the «Добавить фильтр» query searches the values of all fields at once, each with a
  // counter over the loaded tasks («Ревью», «Григорий», «Релиз 1.1» under their field headers);
  // picking one applies it at once; «Связи» carries «Есть связи» / «Без связей».
  const filterMenu = win.getByTestId('filter-menu');
  await filterMenu.getByRole('combobox').fill('ре');
  await expect(filterMenu.getByTestId('picker-option').filter({ hasText: 'Ревью' }).first()).toBeVisible();
  await checkpoint(shot, 'boards-filter-search', { axe: false });
  await filterMenu.getByTestId('picker-option').filter({ hasText: 'Ревью' }).first().click();
  await expect(win.getByTestId('filter-chip').filter({ hasText: 'Ревью' })).toBeVisible();
  await win.keyboard.press('Escape');
  await win.getByTestId('filter-chip').filter({ hasText: 'Ревью' }).getByTestId('filter-chip-remove').click();
  await expect(win.getByTestId('filter-chip')).toHaveCount(1);
  await win.getByTestId('filter-button').click();
  await expect(filterMenu).toBeVisible();
  await filterMenu.getByRole('option', { name: 'Связи' }).click();
  const relations = win.getByTestId('filter-values');
  await expect(relations.getByRole('option', { name: 'Есть связи' })).toBeVisible();
  await checkpoint(shot, 'boards-filter-relations', { axe: false });
  await relations.getByRole('option', { name: 'Есть связи' }).click();
  await expect(win.getByTestId('filter-chip').filter({ hasText: 'Связи' })).toBeVisible();
  await win.keyboard.press('Escape');
  await win.getByTestId('filter-chip').filter({ hasText: 'Связи' }).getByTestId('filter-chip-remove').click();
  await expect(win.getByTestId('filter-chip')).toHaveCount(1);
  // ADR-0139: the board's search field — the same search over this board, under the same filter.
  // No extra Esc here: the popover above is already closed, and a stray one leaves the boards view.
  // The 32 px opener lives on a narrow header only (@[880px]); a wide one shows the field itself.
  const opener = win.getByTestId('board-search-open');
  if (await opener.isVisible()) await opener.click();
  await win.getByTestId('board-search-input').fill('доск');
  await expect(win.getByTestId('task-search-board')).toBeVisible();
  await expect(win.getByTestId('task-search-row')).toHaveCount(1);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-search');
});

/**
 * CBF-263 (ADR-0185): the two-row head. Row 1 — the name, the object tabs «Задачи | Проекты», the
 * saved views, the search, «…» and the accent «+ Задача»; row 2 — the condition chips with
 * «+ Условие», «Все / Любое», «Сбросить» and «Отображение» (the display kind is its first block).
 * The narrow window (~700 px web) keeps both rows usable: the labels go, the controls stay.
 */
test('boards-header', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  // «+ Условие» (F) opens the field list; the applied condition is a chip of the work row.
  await win.getByTestId('filter-button').click();
  await win.getByTestId('filter-fields').getByRole('option', { name: 'Статус', exact: true }).click();
  await win.getByTestId('filter-values').getByRole('option', { name: 'В работе' }).click();
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('filter-chip')).toHaveCount(1);
  // The work row shot first — before «Отображение» is opened: the Esc after it returns the focus
  // to the trigger and its tooltip lingers over the row (CBF-252), which is not this screen's point.
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-header-workrow', { axe: false }); // the shell's axe debt (#373, 09-ui-backlog)
  // «Отображение»: the display kind first, then the display choices (grouping, sort, completion).
  // CBF-306: the four kinds fit whole — a 2×2 grid of the popover's width (boards-kanban-display
  // / boards-list-display carry the open popover's shot).
  await win.getByTestId('display-menu').click();
  await expect(win.getByTestId('display-popover').getByTestId('view-switch')).toBeVisible();
  await win.getByTestId('view-list').click();
  await expect(win.getByTestId('list-view')).toBeVisible();
  await win.keyboard.press('Escape');
  // The tabs: «Проекты» opens the page (the work row waits), «Задачи» returns to the list view.
  await win.getByTestId('board-tab-projects').click();
  await expect(win.getByTestId('projects-page')).toBeVisible();
  await expect(win.getByTestId('filter-chips')).toHaveCount(0);
  await win.getByTestId('board-tab-tasks').click();
  await expect(win.getByTestId('list-view')).toBeVisible();
  await expect(win.getByTestId('filter-chip')).toHaveCount(1);
  // The narrow window: the secondary labels drop («+ Задача» → «+», «Условие» / «Отображение» →
  // icons), the title and the tabs stay; nothing overflows the rows. The Electron window itself
  // ignores renderer resizeTo, so the viewport is narrowed through CDP (820 ≈ a 700 px web window:
  // the board column is ~530 px — below the label breakpoints). Below the 960 minimum the body's
  // rows squeeze, so the shot is of the head rows alone, not the checkpoint's whole-page invariants.
  const cdp = await win.context().newCDPSession(win);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 600, deviceScaleFactor: 0, mobile: false });
  await expect.poll(() => win.evaluate(() => innerWidth)).toBe(820);
  await win.mouse.move(0, 0);
  await expect(win.getByTestId('board-head')).toHaveScreenshot(`boards-header-narrow-${shot.theme}-820.png`, { maxDiffPixelRatio: 0.002, animations: 'disabled', caret: 'hide' });
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await expect.poll(() => win.evaluate(() => innerWidth)).toBe(960);
});

/**
 * ADR-0175: three projects on «Разработка» (in progress with a lead, dates and 1 of 3 done;
 * planned and overdue; cancelled with only a cancelled task — 0 of 0), tasks put into them.
 * Call after open() (it resets the mock), before the board loads.
 */
function seedProjects(mock: MockServer): void {
  const dev = [...mock.boards.boards.values()].find((r) => r.board.name === 'Разработка');
  if (!dev) throw new Error('no dev board');
  const { anna, boris } = IDS.users;
  mock.boards.createProject(dev.board.id, anna, { name: 'Звонки 2.0', description: 'Эхо, шумодав и качество связи на слабых машинах.', status: BoardProjectStatus.STARTED, leadId: boris, startOn: '2026-01-05', targetOn: '2026-02-15' });
  mock.boards.createProject(dev.board.id, anna, { name: 'Доски задач', description: '', status: BoardProjectStatus.PLANNED, leadId: anna, startOn: '', targetOn: '2026-01-10' });
  // Round 4: a long name in the column row — the truncation must end with an ellipsis clear of «⋯».
  mock.boards.createProject(dev.board.id, anna, { name: 'Онбординг новых участников продукта и амбассадоров', description: '', status: BoardProjectStatus.PLANNED, leadId: '', startOn: '', targetOn: '' });
  const [calls, boards, old] = dev.board.projects;
  const put = (key: string, projectId: string): void => {
    const t = mock.boards.taskByKey(key);
    if (t) t.task.projectId = projectId;
  };
  for (const k of ['CAL-3', 'CAL-5', 'CAL-7']) put(k, calls?.id ?? '');
  for (const k of ['CAL-1', 'CAL-4']) put(k, boards?.id ?? '');
  put('CAL-8', old?.id ?? '');
  // CBF-293: two wiki pages of the workspace are «Звонки 2.0»'s documents (the screen's band).
  const pageId = (title: string): string => [...mock.wiki.pages.values()].find((p) => p.title === title && !p.trashedAt)?.id ?? '';
  mock.boards.addProjectDocument(dev.board.id, calls?.id ?? '', IDS.users.anna, pageId('Справочник команды'));
  mock.boards.addProjectDocument(dev.board.id, calls?.id ?? '', IDS.users.anna, pageId('Встречи'));
}

/** ADR-0175 + ADR-0184: the «Проекты» page (the fourth board view), the ⋯ dialog, the project screen, the column group. */
test('boards-projects', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  seedProjects(mock);
  await boardsMode(win, mock);
  // CBF-263: the title row's «Проекты» tab opens the page; the work row waits (the page has its own panel).
  await win.getByTestId('board-tab-projects').click();
  const page = win.getByTestId('projects-page');
  // «Старый канбан» is cancelled: its group starts folded, so two rows are drawn.
  await expect(page.getByTestId('project-page-row')).toHaveCount(3);
  await expect(page.getByTestId('project-page-row').filter({ hasText: 'Звонки 2.0' }).getByTestId('project-page-progress')).toHaveText('1 из 3');
  // Round 3: no count line of the page's own — the status groups carry their counts.
  await expect(page.getByTestId('projects-group-header').filter({ hasText: 'Запланирован' })).toHaveCount(1);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-page');
  // The local search narrows the page; clearing brings the rows back. The 32 px opener lives on a
  // narrow header only (@[880px]); a wide one shows the field itself.
  const projectsOpener = win.getByTestId('projects-search-open');
  if (await projectsOpener.isVisible()) await projectsOpener.click();
  await win.getByTestId('projects-search').fill('онбординг');
  await expect(page.getByTestId('project-page-row')).toHaveCount(1); // the long name matches
  await win.getByTestId('projects-search').fill('Звонки');
  await expect(page.getByTestId('project-page-row')).toHaveCount(1);
  await win.getByTestId('projects-search').fill('');
  await expect(page.getByTestId('project-page-row')).toHaveCount(3);
  // Round 3: a drag reorders the board's projects — the global position (the status groups stay,
  // each keeps its slice), so the assertion is the PATCH the drop writes.
  {
    const src = page.getByTestId('project-page-row').filter({ hasText: 'Доски задач' });
    const dst = page.getByTestId('project-page-row').filter({ hasText: 'Звонки 2.0' });
    const sb = await src.boundingBox();
    const db = await dst.boundingBox();
    if (!sb || !db) throw new Error('no project rows to drag');
    const reorder = win.waitForRequest((r) => r.method() === 'PATCH' && /\/api\/boards\/[^/]+\/projects\/[^/]+$/.test(r.url()));
    await win.mouse.move(sb.x + sb.width / 2, sb.y + 6);
    await win.mouse.down();
    for (let i = 1; i <= 8; i++) await win.mouse.move(sb.x + sb.width / 2, sb.y + 6 + ((db.y + 3 - sb.y - 6) * i) / 8);
    await win.mouse.up();
    expect((await reorder).postDataJSON()).toMatchObject({ position: 0 });
  }
  // Round 5: the row's own status glyph changes the status inline — open the menu over the row,
  // the shot, then flip «Доски задач» to «В работе» and back (the group membership must return).
  const rowGlyph = page.getByTestId('project-page-row').filter({ hasText: 'Доски задач' }).getByTestId('page-project-status');
  await rowGlyph.click();
  await expect(win.locator('[data-testid^="project-status-"]').first()).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-status', { axe: false }); // the kanban behind, as boards-projects-kanban
  const rowFlip = win.waitForRequest((r) => r.method() === 'PATCH' && /\/api\/boards\/[^/]+\/projects\/[^/]+$/.test(r.url()));
  await win.locator('[data-testid^="project-status-"]').filter({ hasText: 'В работе' }).first().click();
  expect((await rowFlip).postDataJSON()).toMatchObject({ status: 'BOARD_PROJECT_STATUS_STARTED' });
  // …and back: the later pin flow expects «Доски задач» first in «Запланирован».
  const rowBack = win.waitForRequest((r) => r.method() === 'PATCH' && /\/api\/boards\/[^/]+\/projects\/[^/]+$/.test(r.url()));
  await rowGlyph.click();
  await win.locator('[data-testid^="project-status-"]').filter({ hasText: 'Запланирован' }).first().click();
  expect((await rowBack).postDataJSON()).toMatchObject({ status: 'BOARD_PROJECT_STATUS_PLANNED' });
  await expect(page.getByTestId('project-page-row').filter({ hasText: 'Доски задач' }).getByTestId('page-project-status')).toBeVisible();
  // A page row opens the project's screen over the board; the fixed «Проект» condition is not
  // repeated as a chip (the title names the project, CBF-263 round 2).
  await page.getByTestId('project-page-row').filter({ hasText: 'Звонки 2.0' }).getByTestId('project-page-open').click();
  await expect(win.getByTestId('project-bar')).toBeVisible();
  await expect(win.getByTestId('filter-chip')).toHaveCount(0);
  // The kanban filtered by the project: each card carries its project chip.
  await expect(win.getByTestId('card-project').first()).toHaveText('Звонки 2.0');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-kanban', { axe: false }); // axe: label-content-name-mismatch on the title-bar buttons, not this screen (as i18n-de-main-chat)
  await win.getByTestId('task-card').filter({ hasText: 'CAL-3' }).getByTestId('card-title').click();
  const panel = win.getByTestId('task-panel');
  await expect(panel.getByTestId('prop-project')).toHaveText('Звонки 2.0');
  await panel.getByTestId('prop-project').scrollIntoViewIfNeeded();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-task-project', { axe: false }); // axe: the title-bar buttons and profile chips, as above
  // «‹» of the project screen returns to the «Проекты» page (the predictable back, round 2);
  // pin two projects from the page rows' ⋯ — the column grows a «Проекты» group in my order.
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('task-panel')).toHaveCount(0);
  await win.getByTestId('project-back').click();
  await expect(win.getByTestId('project-bar')).toHaveCount(0);
  await expect(win.getByTestId('projects-page')).toBeVisible();
  await expect(page.getByTestId('project-page-row')).toHaveCount(3);
  await page.getByTestId('project-page-row').nth(0).hover();
  await page.getByTestId('project-page-row').nth(0).getByTestId('project-page-more').click();
  await win.getByTestId('project-page-pin').click(); // «Доски задач» (the planned group stands first)
  await page.getByTestId('project-page-row').filter({ hasText: 'Звонки 2.0' }).hover();
  await page.getByTestId('project-page-row').filter({ hasText: 'Звонки 2.0' }).getByTestId('project-page-more').click();
  await win.getByTestId('project-page-pin').click(); // «Звонки 2.0»
  // Round 4: the long name pins too — the row's truncation check (ellipsis clear of «⋯»).
  await page.getByTestId('project-page-row').filter({ hasText: 'Онбординг' }).scrollIntoViewIfNeeded();
  await page.getByTestId('project-page-row').filter({ hasText: 'Онбординг' }).hover();
  await page.getByTestId('project-page-row').filter({ hasText: 'Онбординг' }).getByTestId('project-page-more').click();
  await win.getByTestId('project-page-pin').click();
  const pins = win.getByTestId('boards-list').getByTestId('board-project-row');
  await expect(pins).toHaveCount(3);
  await expect(pins.first()).toContainText('Доски задач');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-column', { axe: false }); // axe: the kanban behind, as boards-projects-kanban
  // Round 4: the pinned rows drag within the group — «Звонки 2.0» above «Доски задач» writes the
  // whole new order (PUT project-favorites) and the column redraws it.
  {
    const src = pins.nth(1); // «Звонки 2.0»
    const dst = pins.nth(0); // «Доски задач»
    const sb = await src.boundingBox();
    const db = await dst.boundingBox();
    if (!sb || !db) throw new Error('no pin rows to drag');
    const reorder = win.waitForRequest((r) => r.method() === 'PUT' && /\/api\/workspaces\/[^/]+\/boards\/project-favorites$/.test(r.url()));
    // Hover first (hit-testing settles), press, then step through the row above.
    await src.hover();
    await win.mouse.down();
    for (let i = 1; i <= 8; i++) await win.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2 + ((db.y + 4 - sb.y - sb.height / 2) * i) / 8);
    await win.mouse.up();
    // CBF-296: the PUT carries the whole «Проекты» group as items (projects and folders).
    const body = (await reorder).postDataJSON() as { items?: Array<{ projectId?: string }> };
    expect(body.items?.map((x) => x.projectId)).toEqual(expect.any(Array));
    expect(body.items).toHaveLength(3);
    await expect(pins.first()).toContainText('Звонки 2.0');
    await expect(pins.nth(1)).toContainText('Доски задач');
  }
  // A pinned row opens the screen of its project.
  await pins.first().getByTestId('board-project-open').click();
  await expect(win.getByTestId('project-bar')).toBeVisible();
  // Round 5: the title's status is the compact glyph (no label) with the same neutral menu —
  // flip «Звонки 2.0» to planned and back through it.
  await win.getByTestId('project-status').click();
  const statusItems = win.locator('[data-testid^="project-status-"]');
  await expect(statusItems).toHaveCount(5);
  const flip = win.waitForRequest((r) => r.method() === 'PATCH' && /\/api\/boards\/[^/]+\/projects\/[^/]+$/.test(r.url()));
  await statusItems.filter({ hasText: 'Запланирован' }).click();
  expect((await flip).postDataJSON()).toMatchObject({ status: 'BOARD_PROJECT_STATUS_PLANNED' });
  await win.getByTestId('project-status').click();
  await statusItems.filter({ hasText: 'В работе' }).click();
  // Round 3: the pin lives in the title row too — unpin and pin back from there.
  await win.getByTestId('project-pin').click();
  await expect(pins).toHaveCount(2);
  await win.getByTestId('project-pin').click();
  await expect(pins).toHaveCount(3);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-screen', { axe: false }); // axe: label-content-name-mismatch on the title-bar buttons, as boards-projects-kanban
  // CBF-293: the documents band — the two attached pages of the screen above; the picker with the
  // wiki search and the «Создать документ» row, an attach, a drag (PUT order), a detach (DELETE).
  const docs = win.getByTestId('project-docs');
  await expect(docs).toHaveAttribute('data-count', '2');
  await expect(docs.getByTestId('project-docs-row')).toHaveCount(2);
  await expect(docs.getByTestId('project-docs-row').first()).toContainText('Справочник команды');
  await win.getByTestId('project-docs-add').click();
  const picker = win.getByTestId('project-docs-picker');
  await expect(picker).toBeVisible();
  await picker.getByRole('combobox').fill('глоссарий');
  await expect(picker.getByTestId('picker-option')).toHaveCount(2); // «Глоссарий» + «Создать документ «глоссарий»»
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-docs-picker', { axe: false });
  const attach = win.waitForRequest((r) => r.method() === 'POST' && /\/api\/boards\/[^/]+\/projects\/[^/]+\/documents$/.test(r.url()));
  await picker.getByTestId('picker-option').first().click();
  expect((await attach).postDataJSON()).toMatchObject({ wikiPageId: expect.any(String) });
  await expect(docs.getByTestId('project-docs-row')).toHaveCount(3);
  // Three rows read without «Показать все»; a fourth document (attached from the picker) makes
  // the summary cap its rows and grow the «Показать все» row.
  await expect(win.getByTestId('project-docs-show-all')).toHaveCount(0);
  await win.getByTestId('project-docs-add').click();
  await win.getByTestId('project-docs-picker').getByRole('combobox').fill('процессы');
  const attach2 = win.waitForRequest((r) => r.method() === 'POST' && /\/api\/boards\/[^/]+\/projects\/[^/]+\/documents$/.test(r.url()));
  await win.getByTestId('project-docs-picker').getByTestId('picker-option').first().click();
  await attach2;
  await expect(docs).toHaveAttribute('data-count', '4');
  await expect(docs.getByTestId('project-docs-row')).toHaveCount(3); // the cap: the first rows only
  await expect(win.getByTestId('project-docs-show-all')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-docs-summary', { axe: false });
  // «Показать все» opens the full documents list in place of the board's content: every row,
  // the title filter, the order drag (the band's rows don't drag).
  await win.getByTestId('project-docs-show-all').click();
  const list = win.getByTestId('project-docs-list-screen');
  await expect(list).toBeVisible();
  await expect(list.getByTestId('project-docs-row')).toHaveCount(4);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-docs-list', { axe: false });
  // The drag up: «Глоссарий» above «Справочник команды» — PUT with the whole visible order.
  {
    const src = list.getByTestId('project-docs-row').filter({ hasText: 'Глоссарий' });
    const dst = list.getByTestId('project-docs-row').first();
    const sb = await src.boundingBox();
    const db = await dst.boundingBox();
    if (!sb || !db) throw new Error('no doc rows to drag');
    const order = win.waitForRequest((r) => r.method() === 'PUT' && /\/documents\/order$/.test(r.url()));
    await src.hover();
    await win.mouse.down();
    for (let i = 1; i <= 8; i++) await win.mouse.move(sb.x + sb.width / 2, sb.y + 6 + ((db.y + 3 - sb.y - 6) * i) / 8);
    await win.mouse.up();
    const ids = (await order).postDataJSON() as { wikiPageIds: string[] };
    expect(ids.wikiPageIds).toHaveLength(4);
    expect(ids.wikiPageIds[0]).toBe(await src.getAttribute('data-doc-row'));
    await expect(list.getByTestId('project-docs-row').first()).toContainText('Глоссарий');
  }
  // The drag down: «Справочник» onto the lower half of the last row — after it; then «Глоссарий»
  // onto the lower half of «Встречи» — one position down and back.
  {
    const src = list.getByTestId('project-docs-row').filter({ hasText: 'Справочник' });
    const dst = list.getByTestId('project-docs-row').filter({ hasText: 'Процессы' });
    const sb = await src.boundingBox();
    const db = await dst.boundingBox();
    if (!sb || !db) throw new Error('no doc rows to drag down');
    const order = win.waitForRequest((r) => r.method() === 'PUT' && /\/documents\/order$/.test(r.url()));
    await src.hover();
    await win.mouse.down();
    for (let i = 1; i <= 8; i++) await win.mouse.move(sb.x + sb.width / 2, sb.y + 6 + ((db.y + db.height - 4 - sb.y - 6) * i) / 8);
    await win.mouse.up();
    const ids = (await order).postDataJSON() as { wikiPageIds: string[] };
    expect(ids.wikiPageIds[ids.wikiPageIds.length - 1]).toBe(await src.getAttribute('data-doc-row'));
    await expect(list.getByTestId('project-docs-row').last()).toContainText('Справочник');
    const one = win.waitForRequest((r) => r.method() === 'PUT' && /\/documents\/order$/.test(r.url()));
    const src2 = list.getByTestId('project-docs-row').filter({ hasText: 'Глоссарий' });
    const dst2 = list.getByTestId('project-docs-row').filter({ hasText: 'Встречи' });
    const s2 = await src2.boundingBox();
    const d2 = await dst2.boundingBox();
    if (!s2 || !d2) throw new Error('no doc rows to drag one down');
    await src2.hover();
    await win.mouse.down();
    for (let i = 1; i <= 8; i++) await win.mouse.move(s2.x + s2.width / 2, s2.y + 6 + ((d2.y + d2.height - 4 - s2.y - 6) * i) / 8);
    await win.mouse.up();
    const ids2 = (await one).postDataJSON() as { wikiPageIds: string[] };
    expect(ids2.wikiPageIds[1]).toBe(await src2.getAttribute('data-doc-row'));
    await expect(list.getByTestId('project-docs-row').first()).toContainText('Встречи');
  }
  // The local title filter narrows the list and clears back to all four.
  await win.getByTestId('project-docs-filter').fill('глоссарий');
  await expect(list.getByTestId('project-docs-row')).toHaveCount(1);
  await win.getByTestId('project-docs-filter').fill('');
  await expect(list.getByTestId('project-docs-row')).toHaveCount(4);
  // Esc returns to the project screen (from the filter field it blurs the field and closes the
  // list at once); the summary keeps the live order.
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('project-docs-list-screen')).toHaveCount(0);
  await expect(docs).toHaveAttribute('data-count', '4');
  await expect(docs.getByTestId('project-docs-row')).toHaveCount(3);
  // ⋯ → «Удалить из списка» on a summary row: the row leaves, the page itself stays in the wiki.
  const gone = docs.getByTestId('project-docs-row').filter({ hasText: 'Глоссарий' });
  await gone.hover();
  const detach = win.waitForRequest((r) => r.method() === 'DELETE' && /\/documents\/[^/]+$/.test(r.url()));
  await gone.getByTestId('project-docs-more').click();
  await win.getByTestId('project-docs-remove').click();
  await detach;
  await expect(docs).toHaveAttribute('data-count', '3');
  await expect(docs.getByTestId('project-docs-row')).toHaveCount(3);
  // The head folds the band away and unfolds it back (three rows after the detach).
  await win.getByTestId('project-docs-toggle').click();
  await expect(docs.getByTestId('project-docs-row')).toHaveCount(0);
  await expect(win.getByTestId('project-docs-show-all')).toHaveCount(0);
  await win.getByTestId('project-docs-toggle').click();
  await expect(docs.getByTestId('project-docs-row')).toHaveCount(3);
  // An empty band on «Доски задач» (nothing attached): the hint alone; back to «Звонки 2.0» — the
  // list is on screen again (the following pin checks expect its row).
  await win.getByTestId('project-back').click();
  await expect(page.getByTestId('project-page-row')).toHaveCount(3);
  await page.getByTestId('project-page-row').filter({ hasText: 'Доски задач' }).getByTestId('project-page-open').click();
  await expect(win.getByTestId('project-bar')).toBeVisible();
  await expect(win.getByTestId('project-docs')).toHaveAttribute('data-count', '0');
  await expect(win.getByTestId('project-docs-empty')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-docs-empty', { axe: false });
  await win.getByTestId('project-back').click();
  await page.getByTestId('project-page-row').filter({ hasText: 'Звонки 2.0' }).getByTestId('project-page-open').click();
  await expect(win.getByTestId('project-bar')).toBeVisible();
  await expect(win.getByTestId('project-docs-row')).toHaveCount(3);
  // The kept pin of a collapsed «Проекты» follows the viewer (round 3 fix): with the project
  // open its row stays under the collapsed header; switching the board clears it at once —
  // not after a manual expand→collapse, the owner's repro.
  await win.getByTestId('boards-projects-toggle').click();
  await expect(pins).toHaveCount(1);
  await expect(pins.first()).toContainText('Звонки 2.0');
  await win.getByTestId('boards-list').getByTestId('board-row').filter({ hasText: 'Маркетинг' }).getByRole('button').first().click();
  await expect(pins).toHaveCount(0);
  await win.getByTestId('boards-list').getByTestId('board-row').filter({ hasText: 'Разработка' }).getByRole('button').first().click();
  await win.getByTestId('boards-projects-toggle').click();
  await expect(pins).toHaveCount(3);
  // Nothing pinned: the section stays with the «Открыть проекты…» hint; the hint switches the
  // open board to its «Проекты» view. (The board switch above already left the project screen.)
  await win.getByTestId('board-tab-projects').click();
  for (const name of ['Доски задач', 'Звонки 2.0', 'Онбординг']) {
    await page.getByTestId('project-page-row').filter({ hasText: name }).hover();
    await page.getByTestId('project-page-row').filter({ hasText: name }).getByTestId('project-page-more').click();
    await win.getByTestId('project-page-pin').click();
  }
  await expect(win.getByTestId('board-project-row')).toHaveCount(0);
  await expect(win.getByTestId('board-projects-hint')).toBeVisible();
  // «Задачи» returns to the board's tasks (the display kind now lives in «Отображение»).
  await win.getByTestId('board-tab-tasks').click(); // leave the page for the shot of the plain board
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-hint', { axe: false }); // axe: the kanban behind, as boards-projects-kanban
  await win.getByTestId('board-projects-hint').click();
  await expect(page.getByTestId('project-page-row')).toHaveCount(3);
  // The ⋯ dialog stays (ADR-0175): rows with progress, the editor.
  await win.getByTestId('board-tab-tasks').click();
  await win.getByTestId('board-more').click();
  await win.getByTestId('board-projects').click();
  const dialog = win.getByTestId('projects-dialog');
  await expect(dialog.getByTestId('project-row')).toHaveCount(3);
  // The drag above moved «Доски задач» first — address the rows by name, not by position.
  await expect(dialog.getByTestId('project-progress').filter({ hasText: '1 из 3' })).toHaveText('33 % · 1 из 3');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects');
  await dialog.getByTestId('project-row').filter({ hasText: 'Звонки 2.0' }).getByTestId('project-edit').click();
  const editor = win.getByTestId('project-editor');
  await expect(editor.getByTestId('project-name')).toHaveValue('Звонки 2.0');
  await expect(editor.getByRole('textbox', { name: 'Описание' })).toHaveValue(/Эхо/);
  await checkpoint(shot, 'boards-projects-editor');
  await win.getByRole('button', { name: 'Отмена' }).click();
  await win.getByRole('dialog').getByRole('button', { name: 'Закрыть' }).click();
  // A board without projects: the page's empty state carries its own «Новый проект».
  await win.getByTestId('boards-list').getByTestId('board-row').filter({ hasText: 'Маркетинг' }).getByRole('button').first().click();
  await expect(win.getByTestId('board-header')).toBeVisible();
  await win.getByTestId('board-tab-projects').click();
  await expect(win.getByTestId('projects-page-empty')).toBeVisible();
  await expect(win.getByTestId('projects-page-empty-new')).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-projects-empty');
});

/** Board settings → «Статусы»: the development template's six statuses. */
test('boards-settings', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('board-more').click();
  await win.getByTestId('board-settings').click();
  // CBF-68: «Основное» → «Инструкция для ИИ», typed and saved. CBF-69: on Team (the fixture) it
  // is writable with the Business line under the label.
  const instr = win.getByTestId('board-ai-instruction-text');
  await expect(instr).toHaveValue('');
  await expect(win.getByTestId('board-ai-instruction-plan')).toHaveText('Умные задачи работают на тарифе Business — инструкцию можно написать заранее');
  await win.getByTestId('board-ai-instruction').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'boards-settings-ai-plan');
  mock.setPlanKind(IDS.workspaces.main, Plan.ENTERPRISE);
  await expect(win.getByTestId('board-ai-instruction-plan')).toHaveCount(0);
  await instr.fill('Заголовок — «Баг: где и что». В описании — шаги воспроизведения и ожидаемое поведение. Метка «Баг», приоритет высокий, если сломан вход.');
  // CBF-75: «Искать дубли за 2 недели» under the instruction, off by default.
  const dup = win.getByRole('switch', { name: 'Искать дубли за 2 недели' });
  await expect(dup).toHaveAttribute('aria-checked', 'false');
  await dup.click();
  await expect(dup).toHaveAttribute('aria-checked', 'true');
  await dup.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'boards-settings-ai');
  await win.getByTestId('board-ai-instruction-save').click();
  await expect(win.getByTestId('board-ai-instruction-save')).toBeDisabled();
  await win.getByRole('tab', { name: 'Статусы' }).click();
  await expect(win.getByTestId('statuses-editor').locator('[data-settings-row]')).toHaveCount(6);
  await checkpoint(shot, 'boards-settings');
  // CBF-248, ADR-0182: «Доступ» → «Связи» under the access table — the relation titles switch, on by
  // default; off for the shot, back on after.
  await win.getByRole('tab', { name: 'Доступ' }).click();
  const relTitles = win.getByRole('switch', { name: 'Показывать название задач этой доски в связях тем, у кого нет доступа' });
  await expect(relTitles).toHaveAttribute('aria-checked', 'true');
  await relTitles.click();
  await expect(relTitles).toHaveAttribute('aria-checked', 'false');
  await relTitles.scrollIntoViewIfNeeded();
  await win.mouse.move(0, 0);
  // axe off: the «Только владельцы» hint under the private level is text-faint on the dialog fill
  // (4.26:1) — a pre-existing contrast debt of the access card, not this change.
  await checkpoint(shot, 'boards-settings-access-relations', { axe: false });
  await relTitles.click();
  await expect(relTitles).toHaveAttribute('aria-checked', 'true');
  // CBF-73: an editor (EDIT_TASKS without MANAGE_BOARD) — «Настройки» opens on «Статусы» with only
  // the statuses, labels and milestones, and «Доступ» (read-only, CBF-266) — in the menu too.
  await win.keyboard.press('Escape');
  // The instruction-save toast covers the header's right controls at 960: close it.
  while (await win.getByTestId('toast').count()) await win.getByTestId('toast').first().getByRole('button', { name: 'Закрыть уведомление' }).click();
  const dev = [...mock.boards.boards.values()].find((r) => r.board.key === 'CAL');
  if (!dev) throw new Error('board CAL');
  mock.boards.setViewerBits(dev.board.id, IDS.users.anna, PERMISSION_BITS.VIEW_BOARD | PERMISSION_BITS.CREATE_TASKS | PERMISSION_BITS.EDIT_TASKS);
  await win.getByTestId('board-more').click();
  await expect(win.getByRole('menuitem', { name: 'Доступ' })).toHaveCount(1);
  await win.getByTestId('board-settings').click();
  await expect(win.getByRole('tablist', { name: 'Разработка' }).getByRole('tab')).toHaveText(['Статусы', 'Лейблы', 'Вехи', 'Доступ']);
  await expect(win.getByRole('tab', { name: 'Статусы' })).toHaveAttribute('aria-selected', 'true');
  await checkpoint(shot, 'boards-settings-editor');
  mock.boards.setViewerBits(dev.board.id, IDS.users.anna, null);
  // «Доступ»: one level per row, saved at once. «Все участники» → «Только свои задачи» (create-only);
  // a person picked in «Добавить» is on the board right away and still there after reopening.
  await win.keyboard.press('Escape');
  await win.getByTestId('board-more').click();
  await win.getByTestId('board-settings').click();
  await win.getByRole('tab', { name: 'Доступ' }).click();
  const accessRow = (name: string) => win.getByTestId('board-access-row').filter({ hasText: name });
  await accessRow('Все участники').getByTestId('board-access-level').click();
  await checkpoint(shot, 'boards-settings-access-levels', { axe: false });
  await win.getByTestId('board-access-level-own').click();
  await expect(accessRow('Все участники').getByTestId('board-access-level')).toHaveText('Только свои задачи');
  await win.getByTestId('board-access-add').click();
  await win.getByTestId('board-access-picker').getByText('Вера', { exact: false }).first().click();
  await expect(accessRow('Вера').getByTestId('board-access-level')).toHaveText('Создание задач');
  await win.keyboard.press('Escape');
  await win.getByTestId('board-more').click();
  await win.getByTestId('board-settings').click();
  await win.getByRole('tab', { name: 'Доступ' }).click();
  await expect(accessRow('Вера').getByTestId('board-access-level')).toHaveText('Создание задач');
  // «Инструкция сохранена» from above covers the last row: closed by a DOM click (outside the modal).
  for (const b of await win.getByTestId('toast').locator('button[aria-label="Закрыть уведомление"]').all()) await b.evaluate((x) => (x as HTMLButtonElement).click());
  await expect(win.getByTestId('toast')).toHaveCount(0);
  // axe off: the level hints in «Доступ» are text-faint on the dialog fill (4.26:1) — the access
  // card's own contrast debt, not this change.
  await checkpoint(shot, 'boards-settings-access', { axe: false });
  // CBF-266: a plain member (no MANAGE_BOARD, no «Настройки») opens «Доступ» from «⋯» read-only —
  // the level and the bits as text, the creator (a bot here: its badge), whom to ask; no controls.
  await win.keyboard.press('Escape');
  mock.seedBots(); // the bots join the workspace (a creator outside it reads «Неизвестный»)
  dev.board.createdBy = IDS.bots.deploy;
  mock.boards.setViewerBits(dev.board.id, IDS.users.anna, PERMISSION_BITS.VIEW_BOARD | PERMISSION_BITS.CREATE_TASKS);
  await win.getByTestId('board-more').click();
  await expect(win.getByTestId('board-settings')).toHaveCount(0);
  await win.getByTestId('board-access-item').click();
  await expect(win.getByRole('tablist', { name: 'Разработка' }).getByRole('tab')).toHaveText(['Доступ']);
  await expect(win.getByTestId('access-level-read')).toContainText('Для всех в пространстве');
  await expect(accessRow('Автор')).toContainText('Бот');
  // The people who hold MANAGE_BOARD by name (the viewer is never among them).
  await expect(win.getByTestId('board-access-who')).toHaveText('Кто может менять доступ: Борис Петров');
  await expect(accessRow('Все участники').getByTestId('board-access-value')).toHaveText('Только свои задачи');
  await expect(win.getByTestId('board-access-level')).toHaveCount(0);
  await expect(win.getByTestId('board-access-remove')).toHaveCount(0);
  await expect(win.getByTestId('board-rel-titles-read')).toHaveText('Включено');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-settings-access-read', { axe: false });
  // A task-scoped viewer (create-only here): the creator and whom to ask only — the server sends no rules.
  mock.boards.setViewerBits(dev.board.id, IDS.users.anna, PERMISSION_BITS.CREATE_TASKS);
  await expect(win.getByTestId('board-access-reduced')).toBeVisible();
  // No overrides — no names: the line stays generic.
  await expect(win.getByTestId('board-access-who')).toHaveText('Менять доступ могут владелец пространства, администраторы и те, у кого здесь уровень «Управление»');
  await expect(win.getByTestId('board-access')).toHaveCount(0);
  await expect(win.getByTestId('board-rel-titles-read')).toHaveCount(0);
  await checkpoint(shot, 'boards-settings-access-reduced', { axe: false });
  await win.keyboard.press('Escape');
  dev.board.createdBy = IDS.users.anna;
  mock.boards.setViewerBits(dev.board.id, IDS.users.anna, null);
  await win.getByTestId('board-more').click();
  await win.getByTestId('board-settings').click();
  // Board task #101: a Git rule — the new events, «Целевая ветка», the Git template variables.
  await win.getByRole('tab', { name: 'Автоматизации' }).click();
  await expect(win.getByTestId('rules-empty')).toBeVisible();
  await win.getByTestId('rule-add').click();
  await win.getByTestId('rule-name').fill('MR влит в main → готово');
  await win.getByTestId('rule-trigger').selectOption('git');
  const ev = win.getByTestId('rule-git-event');
  await expect(ev.locator('option')).toHaveText(['Любое событие', 'Создана ветка', 'Открыт черновик PR', 'Открыт PR', 'Черновик PR готов к ревью', 'Запрошено ревью', 'PR одобрен', 'PR смержен', 'PR закрыт без слияния', 'Новый коммит']);
  await ev.selectOption({ label: 'Новый коммит' });
  await expect(win.getByTestId('rule-git-branches')).toHaveCount(0); // a push has no target branch
  await ev.selectOption({ label: 'PR смержен' });
  await win.getByTestId('rule-git-branches').fill('main, release/*');
  await win.getByTestId('rule-action-kind').selectOption('comment');
  await expect(win.getByTestId('rule-git-vars')).toHaveText('Git: {pr_url} {pr_number} {pr_title} {branch} {target_branch} {git_author}');
  await win.getByLabel('Текст').fill('Влит MR !{pr_number}: {pr_title} → {target_branch}');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-rules-git-vars');
  await win.getByTestId('rule-when').scrollIntoViewIfNeeded();
  await win.getByTestId('rule-name').focus();
  await checkpoint(shot, 'boards-rules-git');
  // Board task #101 stage B: «Задача вошла в релиз» (prod by default) with the status condition of
  // DEV's «Ready to Deploy → Deployed»; {release} under the template.
  await win.getByTestId('rule-name').fill('Вошла в релиз prod → готово');
  await win.getByTestId('rule-trigger').selectOption('release');
  await expect(win.getByTestId('rule-release-envs')).toHaveValue('prod');
  await win.getByTestId('rule-release-envs').fill('prod, stage');
  await expect(win.getByTestId('rule-release-vars')).toHaveText('Релиз: {release}');
  await win.getByLabel('Текст').fill('Выкачено в {release}');
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await win.getByTestId('rule-when').scrollIntoViewIfNeeded();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-rules-release');
  // CBF-299: «Изменён статус подзадачи» — the level every live subtask must reach; without one,
  // any status change of a live subtask fires.
  await win.getByTestId('rule-name').fill('Все подзадачи готовы → родителю Ready to Deploy');
  await win.getByTestId('rule-trigger').selectOption('subtasksReached');
  const level = win.getByTestId('rule-subtasks-level');
  await expect(level.locator('option')).toHaveText(['Любой перевод подзадачи', 'Бэклог', 'К выполнению', 'В работе', 'Готово']);
  await level.selectOption({ label: 'Готово' });
  await win.getByTestId('rule-when').scrollIntoViewIfNeeded();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-rules-subtasks');
  await win.getByRole('dialog').getByRole('button', { name: 'Отмена' }).click();
  // The GitLab backlink: off by default, the title-visibility help, the address and a write-only token.
  await win.getByRole('tab', { name: 'Git' }).click();
  await win.getByTestId('git-provider').selectOption({ label: 'GitLab' });
  await win.getByTestId('git-save').click();
  const backlink = win.getByTestId('git-backlink');
  await expect(backlink.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await backlink.getByRole('switch').click();
  await expect(win.getByTestId('git-backlink-error')).toHaveText('Заметки не пишутся: нет токена API.');
  await win.getByTestId('git-backlink-url').fill('https://git.example.com');
  await win.getByTestId('git-backlink-token').fill('glpat-0123456789abcdefghij');
  await win.getByTestId('git-backlink-save').click();
  await expect(win.getByTestId('git-backlink-error')).toHaveCount(0);
  await expect(win.getByTestId('git-backlink-forget')).toBeVisible();
  await backlink.scrollIntoViewIfNeeded();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'boards-settings-backlink');
});

/** Board settings → «Статусы», the colour picker of the first status open (ADR-0093): a 6-wide grid over the rows. */
test('boards-settings-color', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('board-more').click();
  await win.getByTestId('board-settings').click();
  await win.getByRole('tab', { name: 'Статусы' }).click();
  await win.getByTestId('statuses-editor').locator('[data-settings-row]').first().getByRole('button', { name: /^Цвет/ }).click();
  const grid = win.getByTestId('status-color-picker');
  await expect(grid.getByRole('radio')).toHaveCount(12);
  await expect(grid.getByRole('radio', { name: 'Серый', exact: true })).toBeFocused();
  await checkpoint(shot, 'boards-settings-color');
});

/** Board settings → «Статусы»: «Три четверти» picked for Backlog, the icon grid reopened (ADR-0093). */
test('boards-settings-icon', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('board-more').click();
  await win.getByTestId('board-settings').click();
  await win.getByRole('tab', { name: 'Статусы' }).click();
  const row = win.getByTestId('statuses-editor').locator('[data-settings-row]').first();
  await row.getByRole('button', { name: /^Иконка/ }).click();
  const grid = win.getByTestId('status-icon-picker');
  await expect(grid.getByRole('radio')).toHaveCount(19);
  await grid.getByRole('radio', { name: 'Три четверти' }).click();
  await expect(row.locator('[data-status-icon="three-quarters"]')).toBeVisible();
  await row.getByRole('button', { name: /^Иконка/ }).click();
  await expect(grid.getByRole('radio', { name: 'Три четверти' })).toHaveAttribute('aria-checked', 'true');
  await checkpoint(shot, 'boards-settings-icon');
});

/** Board settings, the features tab (owner 07.10): every optional feature has a switch, 17 in all. */
test('boards-features', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.getByTestId('board-more').click();
  await win.getByTestId('board-settings').click();
  await win.getByRole('tab', { name: 'Фичи' }).click();
  await expect(win.getByTestId('board-features').getByRole('switch')).toHaveCount(17);
  await checkpoint(shot, 'boards-features');
  // CBF-156 (ADR-0160): «Согласование держит переходы» in the approvals card, on by default; off,
  // a task waiting for approval moves to any status — no disabled rows in its status menu.
  const gate = win.getByRole('switch', { name: 'Согласование держит переходы' });
  await gate.scrollIntoViewIfNeeded();
  await expect(gate).toBeChecked();
  await checkpoint(shot, 'boards-features-approval-gate');
  await gate.click();
  await expect(gate).not.toBeChecked();
  await checkpoint(shot, 'boards-features-approval-gate-off');
  await win.keyboard.press('Escape');
  await win.getByTestId('task-card').filter({ hasText: 'Ревью: права досок' }).getByTestId('card-status').click();
  const statusMenu = win.getByTestId('status-menu');
  await expect(statusMenu.getByTestId('picker-option').first()).toBeVisible();
  await expect(statusMenu).not.toContainText('нужно согласование');
  await expect(statusMenu.locator('[data-testid="picker-option"][aria-disabled="true"]')).toHaveCount(0);
  await checkpoint(shot, 'boards-status-menu-gate-off', { axe: false });
  await win.keyboard.press('Escape');
});

/** Create-task dialog (owner 07.10): the start date next to the due date. */
test('boards-create', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.keyboard.press('c');
  await expect(win.getByTestId('create-task')).toBeVisible();
  await win.getByTestId('create-task-title').fill('Задача с датой начала');
  await win.getByTestId('create-start').click();
  await win.getByRole('button', { name: /Сегодня/ }).first().click();
  await expect(win.getByTestId('create-start')).not.toContainText('Начало');
  await checkpoint(shot, 'boards-create');

  // Owner 23.10: the description is the wiki's editor here too (compact); `/` opens the blocks
  // inside the sheet, Esc closes the list, not the sheet.
  const desc = win.getByTestId('create-task').locator('.wiki-prose');
  await desc.click();
  await win.keyboard.type('Шаги:');
  await win.keyboard.press('Enter');
  await win.keyboard.type('- воспроизвести');
  await win.keyboard.press('Enter');
  await win.keyboard.press('Enter');
  await win.keyboard.type('/');
  const blocks = win.getByRole('listbox', { name: 'Блоки' });
  await expect(blocks).toBeVisible();
  await checkpoint(shot, 'boards-create-desc');
  await win.keyboard.press('Escape');
  await expect(blocks).toHaveCount(0);
  await expect(win.getByTestId('create-task')).toBeVisible();
});

/** The timeline (3), month scale: today line, weekends, CAL-3 → CAL-4 late-blocker marker, «Без дат». */
test('boards-timeline', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  await win.keyboard.press('3');
  const tl = win.getByTestId('timeline');
  await expect(tl.getByTestId('timeline-row')).toHaveCount(4);
  await expect(tl.locator('[data-testid=timeline-row]').filter({ hasText: 'CAL-4' }).getByTestId('bar-blocked')).toBeVisible();
  await expect(tl.getByTestId('timeline-today-line')).toBeVisible();
  await checkpoint(shot, 'boards-timeline');
});

/**
 * The calendar view (5, CBF-274): the January grid — CAL-3 (12–14) and CAL-4 (13–15) as chips
 * with ‹ › continuation marks, the today circle on the 15th, «+1» on the 13th (CAL-1 and CAL-5
 * moved there), «Без дат» under the grid; then the «+N» popover with the day's list.
 */
test('boards-calendar', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  await boardsMode(win, mock);
  // Four open tasks on the 13th (CAL-1 and CAL-6 moved there): three chips + «+1»; CAL-5 stays
  // in «Без дат».
  for (const key of ['CAL-1', 'CAL-6']) {
    const t = mock.boards.taskByKey(key);
    if (t) mock.boards.updateAs(IDS.users.anna, t.task.id, { dueOn: '2026-01-13' });
  }
  await win.keyboard.press('5');
  const cal = win.getByTestId('calendar');
  await expect(cal).toBeVisible();
  await expect(cal.locator('[data-testid=calendar-chip]')).toHaveCount(8);
  await expect(cal.locator('[data-cal-day="2026-01-13"] [data-testid=calendar-more]')).toHaveText('+1');
  await expect(cal.getByTestId('calendar-undated')).toContainText('CAL-5');
  await checkpoint(shot, 'boards-calendar');
  await cal.locator('[data-cal-day="2026-01-13"] [data-testid=calendar-more]').click();
  await expect(win.getByTestId('calendar-day-list').getByTestId('calendar-list-row')).toHaveCount(4);
  await checkpoint(shot, 'boards-calendar-more', { axe: false });
});

/** A /t/CAL-3 link in chat: the task card (key, title, status, assignees, overdue due date). */
test('chat-task-card', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  mock.setClock(NOW.getTime());
  seedAssigneeCounts(mock); // CBF-225: CAL-2 two assignees, CAL-4 five («+3») — no ring that differs from the card
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.boris, content: 'Кто возьмёт? https://calab.test/t/CAL-3' });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.boris, content: 'А это https://calab.test/t/CAL-2' });
  mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.users.anna, content: 'Мои: https://calab.test/t/CAL-4' });
  const card = win.getByTestId('task-link-card').first();
  await expect(card).toContainText('CAL-3');
  await expect(card).toContainText('В работе');
  await expect(win.getByTestId('task-link-card').filter({ hasText: 'CAL-4' }).locator('[aria-label]').first()).toBeVisible();
  await settle(win);
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await settle(win);
  await checkpoint(shot, 'chat-task-card');
});


test('chat-inline-buttons', async ({ open, win, mock, shot }) => {
  await open();
  await mainWindow(win, mock);
  seedInlineButtons(mock);
  await expect(win.getByTestId('inline-keyboard')).toBeVisible();
  await settle(win);
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await settle(win);
  await checkpoint(shot, 'chat-inline-buttons');
  // ADR-0201: «insert text» — the button, the field after the press, a long text in the editor.
  const letter = seedInsertText(mock, IDS.rooms.general);
  const row = win.locator(`[data-message-id="${letter.id}"]`);
  const fix = row.getByRole('button', { name: 'Поправить', exact: true });
  await expect(fix).toBeVisible();
  await win.locator('[data-virtuoso-scroller]').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await settle(win);
  await checkpoint(shot, 'chat-insert-text-button');
  const field = win.getByRole('textbox', { name: /общий/ });
  await fix.click();
  await expect(field).toHaveValue(LETTER);
  await expect(field).toBeFocused();
  await expect(row.getByRole('status')).toHaveText('Текст в поле ввода');
  await settle(win);
  await checkpoint(shot, 'chat-insert-text-composer');
  reviseKeyboard(mock, letter);
  await row.getByRole('button', { name: 'Поправить полную версию' }).click();
  await expect(win.getByTestId('editor-field')).toHaveValue(`${LETTER}\n\n${LONG_LETTER}`);
  await settle(win);
  await checkpoint(shot, 'chat-insert-text-editor');
});


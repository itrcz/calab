import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create } from '@bufbuild/protobuf';
import { DISK_BITS, DiskItemKind, DiskPermissionEntrySchema, PermissionTargetType } from '@calaba/protocol';
import { expect, test } from './app';
import { IDS, MOCK_UPLOAD_RATE_LIMITED } from '../e2e-support/mock-server';
import { checkpoint, expectToolbarHeights, joinVoice } from './harness';

/**
 * «Диск» on the desktop (ADR-0094 §8, docs/08 «Диск»): the root as tiles and as a list, the
 * trash, the «Доступ» dialog of a restricted folder. Fixture (e2e-support mock-server seedDisk):
 * «Команда Calab» — folders «Дизайн», «Договоры» (restricted: Борис — правка, Вера — просмотр),
 * «Проекты»; two pictures, a PDF, a table, a video with a public link, an archive; two items in
 * the trash. Projects `disk-dark-960` (all four) and `disk-light-960` (`disk-share` only);
 * run with -g:
 *
 *   CALABA_VISUAL_MOCK_PORT=4313 MOCK_LIVEKIT_ROOM_PREFIX=disk_ \
 *     pnpm -F @calaba/desktop e2e:visual -g "disk-"
 */

const ONLY_DARK = (theme: string): boolean => theme !== 'dark';

test('disk-tiles', async ({ open, win, shot, theme }) => {
  test.skip(ONLY_DARK(theme), 'dark only');
  await open();
  await win.getByTestId('section-disk').click();
  const tiles = win.getByTestId('disk-tile');
  await expect(tiles).toHaveCount(9);
  await expect(tiles.first()).toContainText('Дизайн');
  await expect(win.getByTestId('disk-meter')).toBeVisible();
  await expectToolbarHeights(win.getByTestId('disk-bar'), 'disk toolbar');
  await checkpoint(shot, 'disk-tiles');
  // CBF-343: a folder's menu downloads it as one archive.
  await tiles.filter({ hasText: 'Дизайн' }).click({ button: 'right' });
  await expect(win.getByTestId('disk-menu-download')).toHaveText('Скачать');
  await checkpoint(shot, 'disk-folder-menu-download');
  await win.keyboard.press('Escape');
  // Three items picked as in a file explorer (click, then Ctrl/Cmd+click): the menu acts on all of them.
  await tiles.filter({ hasText: 'Проекты' }).click();
  await tiles.filter({ hasText: 'Бюджет 2026.xlsx' }).click({ modifiers: ['ControlOrMeta'] });
  await tiles.filter({ hasText: 'Отчёт за квартал.pdf' }).click({ modifiers: ['ControlOrMeta'] });
  await expect(win.locator('[data-testid="disk-tile"][data-selected]')).toHaveCount(3);
  await tiles.filter({ hasText: 'Бюджет 2026.xlsx' }).click({ button: 'right' });
  await expect(win.getByTestId('disk-menu-download')).toHaveText('Скачать (3)');
  await checkpoint(shot, 'disk-multi-menu');
  await win.keyboard.press('Escape');
  // «Скачать всё» in the open folder's header.
  await tiles.filter({ hasText: 'Проекты' }).dblclick();
  await expect(win.getByTestId('disk-crumbs')).toContainText('Проекты');
  await win.getByTestId('disk-download-all').hover();
  await checkpoint(shot, 'disk-download-all', { keepPointer: true });
});

/**
 * ADR-0146: outside «Команда» the bottom island is folded into my avatar on the rail; hovering it
 * opens the full island over the Disk, its avatar on the same pixels; in a call the avatar carries
 * the call mark (green speaker, red crossed mic when muted). Dark and light (collapsed + open);
 * the call in dark only.
 */
test('disk-island', async ({ open, win, shot, theme }) => {
  await open();
  await win.getByTestId('section-disk').click();
  await expect(win.getByTestId('disk-tile')).toHaveCount(9);
  const avatar = win.getByTestId('island-avatar');
  const island = win.getByTestId('bottom-island');
  await expect(avatar).toBeVisible();
  await expect(island).toBeHidden();
  // Nothing reserved for the island: the Disk's own bottom padding only.
  expect(await win.getByTestId('disk').evaluate((el) => getComputedStyle(el).getPropertyValue('--island-height'))).toBe('');
  const folded = await avatar.boundingBox();
  await checkpoint(shot, 'disk-island');

  // Hover: the full island over the content, its avatar exactly where the folded one is.
  await avatar.hover();
  await expect(island).toBeVisible();
  await expect(avatar).toHaveAttribute('aria-expanded', 'true');
  const inner = await island.locator('[data-presence]').first().locator('..').boundingBox();
  expect(inner && folded && Math.abs(inner.x - folded.x) < 0.5 && Math.abs(inner.y - folded.y) < 0.5).toBe(true);
  await checkpoint(shot, 'disk-island-open', { keepPointer: true });
  // Leaving closes it (after the grace).
  await win.mouse.move(600, 300);
  await expect(island).toBeHidden();

  // Keyboard: Enter opens, Esc closes and keeps focus on the avatar.
  await avatar.focus();
  await win.keyboard.press('Enter');
  await expect(island).toBeVisible();
  await win.keyboard.press('Escape');
  await expect(island).toBeHidden();
  await expect(avatar).toBeFocused();
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  if (theme !== 'dark') return;

  // In a call: the folded avatar carries the call mark; muted — the red crossed mic.
  await joinVoice(win);
  await win.getByTestId('section-disk').click();
  await expect(win.getByTestId('disk-tile')).toHaveCount(9);
  const mark = win.getByTestId('island-call-mark');
  await expect(mark).toBeVisible();
  await expect(mark).not.toHaveAttribute('data-muted');
  await checkpoint(shot, 'disk-island-voice');
  await avatar.hover();
  await expect(island).toContainText('Голос подключён');
  await island.getByRole('button', { name: /^Выключить микрофон/ }).click();
  await expect(island.getByRole('button', { name: /^Включить микрофон/ })).toBeVisible();
  await checkpoint(shot, 'disk-island-voice-open', { keepPointer: true });
  await win.mouse.move(600, 300);
  await expect(island).toBeHidden();
  await expect(mark).toHaveAttribute('data-muted', 'true');
  await checkpoint(shot, 'disk-island-voice-muted');
});

test('disk-list', async ({ open, win, shot, theme }) => {
  test.skip(ONLY_DARK(theme), 'dark only');
  await open({ prefs: { diskView: 'list' } });
  await win.getByTestId('section-disk').click();
  await expect(win.getByTestId('disk-row')).toHaveCount(9);
  // A selected row (the «⋯» shows on it).
  await win.getByTestId('disk-row').filter({ hasText: 'Отчёт за квартал.pdf' }).click();
  await checkpoint(shot, 'disk-list');
  // CBF-22: type plates in «Проекты / Q4» and the previews (Space = Quick Look, ←/→ among the viewable files).
  await win.getByTestId('disk-row').filter({ hasText: 'Проекты' }).dblclick();
  await win.getByTestId('disk-row').filter({ hasText: 'Q4' }).dblclick();
  await expect(win.getByTestId('disk-row')).toHaveCount(4);
  await checkpoint(shot, 'disk-type-icons');
  await win.getByTestId('disk-row').filter({ hasText: 'План релиза.md' }).click();
  await win.keyboard.press('Space');
  await expect(win.getByTestId('disk-view-markdown')).toBeVisible();
  await checkpoint(shot, 'disk-preview-markdown');
  await win.keyboard.press('ArrowRight');
  await expect(win.getByTestId('disk-viewer')).toHaveAttribute('data-kind', /./);
  await win.keyboard.press('ArrowLeft');
  await expect(win.getByTestId('disk-view-markdown')).toBeVisible();
  await win.keyboard.press('Space');
  await expect(win.getByTestId('disk-viewer')).toHaveCount(0);
  await win.getByTestId('disk-row').filter({ hasText: 'Выгрузка продаж.csv' }).click();
  await expect(win.getByTestId('disk-row').filter({ hasText: 'Выгрузка продаж.csv' })).toHaveAttribute('data-selected', 'true');
  await win.keyboard.press('Space');
  await expect(win.getByTestId('disk-view-csv')).toBeVisible();
  await checkpoint(shot, 'disk-preview-csv');
  await win.keyboard.press('Escape');
  await win.getByTestId('disk-row').filter({ hasText: 'Подкаст' }).click();
  await win.keyboard.press('Space');
  await expect(win.getByTestId('audio-player')).toBeVisible();
  await checkpoint(shot, 'disk-preview-audio');
  await win.keyboard.press('Escape');
  await win.getByTestId('disk-crumb').filter({ hasText: 'Диск' }).first().click();
  await expect(win.getByTestId('disk-row')).toHaveCount(9);
  // CBF-21: «Колонки» — the root column, a folder opens the next one, a file adds the card column.
  await win.getByTestId('disk-view').getByRole('radio', { name: 'Колонки' }).click();
  await expect(win.getByTestId('disk-column')).toHaveCount(1);
  await win.getByTestId('disk-col-row').filter({ hasText: 'Проекты' }).click();
  await expect(win.getByTestId('disk-column')).toHaveCount(2);
  await win.keyboard.press('ArrowRight');
  await expect(win.getByTestId('disk-column')).toHaveCount(3);
  await checkpoint(shot, 'disk-columns');
  await win.getByTestId('disk-col-row').filter({ hasText: 'Отчёт за квартал.pdf' }).click();
  await expect(win.getByTestId('disk-col-preview')).toBeVisible();
  await expect(win.getByTestId('disk-column')).toHaveCount(1);
  await checkpoint(shot, 'disk-columns-card');
});

test('disk-trash', async ({ open, win, shot, theme }) => {
  test.skip(ONLY_DARK(theme), 'dark only');
  await open();
  await win.getByTestId('section-disk').click();
  await win.getByTestId('disk-more').click();
  await win.getByTestId('disk-open-trash').click();
  await expect(win.getByTestId('disk-trash-row')).toHaveCount(2);
  await expect(win.getByTestId('disk-empty-trash')).toBeVisible();
  await checkpoint(shot, 'disk-trash');
});

test('disk-share', async ({ open, win, mock, shot }) => {
  await open();
  await win.getByTestId('section-disk').click();
  await win.getByTestId('disk-tile').filter({ hasText: 'Договоры' }).click({ button: 'right' });
  await win.getByTestId('disk-menu-access').click();
  const dialog = win.getByTestId('disk-access');
  await expect(dialog.getByTestId('disk-access-row')).toHaveCount(2);
  await expect(dialog.getByRole('switch', { name: 'Только выбранные' })).toBeChecked();
  await checkpoint(shot, 'disk-share');
  // CBF-161: the third level «Управление» (people only) — Борис manages, Дина is added with «Правка».
  const level = (name: string) => dialog.getByTestId('disk-access-row').filter({ hasText: name }).getByTestId('disk-access-level');
  await expect(level('Борис').locator('option')).toHaveText(['Просмотр', 'Правка', 'Управление', 'Нет доступа']);
  await level('Борис').selectOption('manage');
  await dialog.getByTestId('disk-access-add').click();
  await win.getByTestId('disk-access-picker').getByTestId('picker-option').filter({ hasText: 'Дина' }).click();
  await expect(dialog.getByTestId('disk-access-row')).toHaveCount(3);
  await level('Дина').selectOption('edit');
  await checkpoint(shot, 'disk-share-levels');
  // CBF-20: a file without a viewer opens its card (no download), «Отправить в чат» opens the picker.
  await win.keyboard.press('Escape');
  await win.getByTestId('disk-tile').filter({ hasText: 'Бюджет 2026.xlsx' }).click({ button: 'right' });
  await win.getByTestId('disk-menu-open').click();
  await expect(win.getByTestId('disk-file-card')).toBeVisible();
  await checkpoint(shot, 'disk-file-card');
  await win.getByTestId('disk-card-send').click();
  await expect(win.getByTestId('forward-dialog')).toBeVisible();
  await checkpoint(shot, 'disk-send-to-chat');
  // CBF-66: a folder has «Копировать ссылку» in its menu and goes to a chat as its own card.
  await win.keyboard.press('Escape');
  await win.getByTestId('disk-tile').filter({ hasText: 'Проекты' }).click({ button: 'right' });
  await expect(win.getByTestId('disk-menu-copy-link')).toBeVisible();
  await win.getByTestId('disk-menu-send').click();
  await expect(win.getByTestId('forward-dialog')).toBeVisible();
  await win.getByRole('option', { name: /#разработка/ }).click();
  await win.getByTestId('forward-send').click();
  await win.getByRole('button', { name: 'Открыть' }).first().click();
  const card = win.getByTestId('disk-folder-card').last();
  await expect(card).toBeVisible();
  await expect(card.getByTestId('disk-folder-card-name')).toHaveText('Проекты');
  await expect(card.getByTestId('disk-folder-card-summary')).toContainText('папка');
  await checkpoint(shot, 'disk-folder-card');
  // CBF-166 (ADR-0165): a folder's public link — «Ссылка…» in its menu, the same panel as a file's, the folder hint.
  await win.getByTestId('section-disk').click();
  await win.getByTestId('disk-tile').filter({ hasText: 'Проекты' }).click({ button: 'right' });
  await win.getByTestId('disk-menu-link').click();
  const link = win.getByTestId('disk-link');
  await expect(link).toContainText('Папки «Только выбранные» внутри по ссылке не видны');
  await link.getByRole('switch').click();
  await expect(link.getByTestId('disk-link-url')).toHaveValue(/\/d\//);
  await checkpoint(shot, 'disk-folder-link');
  // CBF-201: the mark «Доступна по ссылке» with «Скопировать ссылку» in the opened folder.
  await win.keyboard.press('Escape');
  await win.getByTestId('disk-tile').filter({ hasText: 'Проекты' }).dblclick();
  await expect(win.getByTestId('disk-public-mark')).toContainText('Доступна по ссылке');
  await checkpoint(shot, 'disk-folder-public-mark');
  await win.getByTestId('disk-crumb').first().click();
  await win.getByTestId('disk-tile').filter({ hasText: 'Проекты' }).click({ button: 'right' });
  await win.getByTestId('disk-menu-link').click();
  // CBF-168 (ADR-0167): a password (only «set / not set» is shown) and «Без скачивания».
  await link.getByTestId('disk-link-password-edit').click();
  await link.getByTestId('disk-link-password-input').fill('сезам-2026');
  // CBF-168 follow-up: «Показать пароль» in the field (the shared PasswordInput).
  await link.getByTestId('password-toggle').click();
  await expect(link.getByTestId('disk-link-password-input')).toHaveAttribute('type', 'text');
  await checkpoint(shot, 'disk-link-password');
  await link.getByTestId('disk-link-password-save').click();
  await expect(link.getByTestId('disk-link-password-state')).toHaveText('Задан — посетитель вводит его перед открытием');
  await link.getByRole('switch', { name: 'Без скачивания' }).click();
  await expect(link.getByRole('switch', { name: 'Без скачивания' })).toBeChecked();
  await checkpoint(shot, 'disk-link-protection');
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('disk-tile').filter({ hasText: 'Проекты' }).getByTestId('disk-badges')).toBeVisible();
  // CBF-309: «Доступ…» for a viewer who cannot change it — a folder in Вера's private folder
  // (Анна — «Просмотр»): the level («как у папки выше», private above), the owner, whom to ask;
  // no switch, select, picker, «Ссылка…» or «Сохранить».
  await open();
  const U = IDS.users;
  const person = (id: string, allow: bigint) => create(DiskPermissionEntrySchema, { targetType: PermissionTargetType.USER, targetId: id, allow });
  const hr = mock.disk.put({ workspaceId: IDS.workspaces.main, kind: DiskItemKind.FOLDER, name: 'Кадры', ownerId: U.vera, restricted: true });
  mock.disk.perms.set(hr.id, [person(U.anna, DISK_BITS.VIEW), person(U.grigory, DISK_BITS.VIEW | DISK_BITS.WRITE | DISK_BITS.MANAGE)]);
  mock.disk.put({ workspaceId: IDS.workspaces.main, kind: DiskItemKind.FOLDER, parentId: hr.id, name: 'Отпуска', ownerId: U.vera });
  await win.getByTestId('section-disk').click();
  await win.getByTestId('disk-tile').filter({ hasText: 'Кадры' }).dblclick();
  await win.getByTestId('disk-tile').filter({ hasText: 'Отпуска' }).click({ button: 'right' });
  await expect(win.getByTestId('disk-menu-link')).toHaveCount(0);
  await win.getByTestId('disk-menu-access').click();
  const read = win.getByTestId('disk-access');
  await expect(read).toHaveAttribute('data-readonly', '');
  await expect(read.getByTestId('tree-access-level')).toContainText('Доступ как у папки выше');
  await expect(read.getByRole('switch')).toHaveCount(0);
  await expect(read.getByTestId('disk-access-add')).toHaveCount(0);
  await expect(win.getByTestId('disk-access-save')).toHaveCount(0);
  await expect(read.getByTestId('disk-access-who')).toContainText('«Управление» на папке выше');
  await checkpoint(shot, 'disk-share-read');
  // The folder itself: its rows with their level as text.
  await win.keyboard.press('Escape');
  await win.getByTestId('disk-crumb').first().click();
  await win.getByTestId('disk-tile').filter({ hasText: 'Кадры' }).click({ button: 'right' });
  await win.getByTestId('disk-menu-access').click();
  await expect(read.getByTestId('disk-access-level-text')).toHaveText(['Просмотр', 'Управление']);
  await expect(read.getByTestId('disk-access-who')).toHaveText(/^Кто может менять доступ: .+, .+$/);
  await checkpoint(shot, 'disk-share-read-folder');
});

/**
 * The upload rows (ADR-0155): a file held by the upload rate limit waits («Ждёт лимита загрузок»,
 * Retry-After 600 s in the mock), a file over the workspace's limit (1 MB here) names the limit.
 */
test('disk-uploads', async ({ open, win, mock, shot }) => {
  await open();
  mock.state.uploadLimits.set(IDS.workspaces.main, { maxFileMb: 1 });
  await win.getByTestId('section-disk').click();
  await expect(win.getByTestId('disk-tile')).toHaveCount(9);
  await win.getByTestId('disk-file-input').setInputFiles([
    { name: `${MOCK_UPLOAD_RATE_LIMITED}-Смета.xlsx`, mimeType: 'application/octet-stream', buffer: Buffer.alloc(1024, 1) },
    { name: 'Видео с презентации.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(2 * 1024 * 1024, 1) },
  ]);
  const rows = win.getByTestId('disk-upload-row');
  await expect(rows).toHaveCount(2);
  await expect(win.getByTestId('disk-upload-waiting')).toHaveText('Ждёт лимита загрузок…');
  await expect(rows.nth(1)).toContainText(/Больше лимита 1[,.]0+ МБ на файл/);
  await checkpoint(shot, 'disk-uploads');

  // CBF-328: «Загрузить папку» sits under «Загрузить файлы» in the «+» menu.
  // Re-query the first row each time: a click removes its row, a snapshot of `.all()` would go stale.
  for (let left = await rows.count(); left > 0; left--) {
    await rows.first().getByRole('button', { name: /^(Отмена|Закрыть)$/ }).click();
    await expect(rows).toHaveCount(left - 1);
  }
  await win.getByTestId('disk-create').click();
  await expect(win.getByTestId('disk-upload-folder')).toHaveText('Загрузить папку');
  await checkpoint(shot, 'disk-upload-folder-menu', { keepPointer: true });
  await win.keyboard.press('Escape');

  // A chosen folder: one row «2 из 3» (its rate-limited file waits), and one that ends with an error summary.
  const root = mkdtempSync(join(tmpdir(), 'calaba-folder-'));
  try {
    const waiting = join(root, 'Трудовые договоры');
    mkdirSync(join(waiting, 'Топ-менеджеры'), { recursive: true });
    writeFileSync(join(waiting, 'Приказ.pdf'), 'x');
    writeFileSync(join(waiting, 'Топ-менеджеры', 'Аташов.docx'), 'x');
    writeFileSync(join(waiting, 'Топ-менеджеры', `${MOCK_UPLOAD_RATE_LIMITED}-Допсоглашение.docx`), 'x');
    const big = join(root, 'Выгрузки');
    mkdirSync(big);
    writeFileSync(join(big, 'Реестр.csv'), 'x');
    writeFileSync(join(big, 'Архив 2025.zip'), Buffer.alloc(2 * 1024 * 1024, 1));
    await win.getByTestId('disk-folder-input').setInputFiles(waiting);
    await win.getByTestId('disk-folder-input').setInputFiles(big);
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).getByTestId('disk-upload-count')).toHaveText('2 из 3');
    await expect(rows.nth(0).getByTestId('disk-upload-waiting')).toBeVisible();
    await expect(rows.nth(1)).toContainText(/Не загружено 1 из 2: Больше лимита/);
    await checkpoint(shot, 'disk-uploads-folder');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // CBF-352: downloads show from the press to the end, on top of the screen; rows are driven by the
  // visual-test hook, so nothing lands in this machine's Downloads.
  const download = (id: string, name: string, received: number, total: number, done = false): Promise<void> =>
    win.evaluate((a) => (window as unknown as { __calabaDownload: (...x: unknown[]) => void }).__calabaDownload(...a), [id, name, received, total, done] as const);
  await download('v:known', 'Презентация для клиента, финальная версия 2026.pdf', 4_200_000, 10_000_000);
  await expect(win.getByTestId('download-figure')).toHaveText('42%');
  // The card is below the screen's header: the view switcher stays clear.
  const bar = await win.getByTestId('disk-bar').boundingBox();
  const card = await win.getByTestId('downloads').boundingBox();
  expect(bar && card && card.y >= bar.y + bar.height).toBe(true);
  await checkpoint(shot, 'disk-download-progress');
  await download('v:archive', 'Дизайн.zip', 18_400_000, 0);
  await expect(win.getByTestId('download-row')).toHaveCount(2);
  await checkpoint(shot, 'disk-download-unknown');
  // Folded into the title bar's pill, and back.
  await win.getByTestId('downloads-fold').click();
  await expect(win.getByTestId('downloads')).toHaveCount(0);
  await expect(win.getByTestId('downloads-pill')).toHaveText('2');
  await checkpoint(shot, 'disk-download-folded');
  await win.getByTestId('downloads-pill').click();
  await download('v:known', 'Презентация для клиента, финальная версия 2026.pdf', 10_000_000, 10_000_000, true);
  await expect(win.getByTestId('download-row')).toHaveCount(1);
  await expect(win.getByTestId('toast').getByRole('button', { name: /^Показать в (Finder|папке)$/ })).toBeVisible();
  await checkpoint(shot, 'disk-download-done');
});

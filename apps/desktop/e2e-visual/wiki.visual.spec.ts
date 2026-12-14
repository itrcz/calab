import { create } from '@bufbuild/protobuf';
import { PermissionTargetType, WIKI_BITS, WikiPermissionEntrySchema } from '@calaba/protocol';
import { IDS } from '../e2e-support/fixtures';
import { expect, test } from './app';
import { checkpoint, joinVoice } from './harness';

/**
 * «Вики» on the desktop (ADR-0096 §9, docs/08 «Вики: раздел»): the page with its cover, icon,
 * document (live through the mock sync socket) and subpages; the trash in the tree column; the
 * «Поделиться» dialog. Fixture (e2e-support mock-server seedWiki): «Команда Calab» —
 * «Справочник команды» (cover, 📘, headings, checklist, quote, code, table; «Онбординг»,
 * «Процессы», «Глоссарий» inside), «Встречи», «Черновики» (restricted, Борис — правка); two pages
 * in the trash. Projects `wiki-dark-960` and `wiki-light-960` (the `wiki-page` test, with the
 * subscription bell); the rest are dark-only;
 * run with -g:
 *
 *   CALABA_VISUAL_MOCK_PORT=4319 MOCK_LIVEKIT_ROOM_PREFIX=wiki_ \
 *     pnpm -F @calaba/desktop e2e:visual -g "wiki-"
 */

const ONLY_DARK = (theme: string): boolean => theme !== 'dark';

test('wiki-page', async ({ open, win, shot }) => {
  await open();
  await win.getByTestId('section-wiki').click();
  await expect(win.getByTestId('wiki-node').first()).toContainText('Справочник команды');
  await expect(win.getByTestId('wiki-title')).toHaveValue('Справочник команды');
  // The document came through the sync socket (the seeded snapshot).
  await expect(win.locator('.wiki-prose')).toContainText('Первая неделя');
  await expect(win.getByTestId('wiki-subpage')).toHaveCount(3);
  // One node expanded so the tree shows depth.
  await win.getByTestId('wiki-node').filter({ hasText: 'Справочник команды' }).getByTestId('wiki-node-toggle').click();
  await expect(win.getByTestId('wiki-node')).toHaveCount(6);
  await win.mouse.move(5, 5);
  await checkpoint(shot, 'wiki-page');

  // CBF-303: the subscription bell and its popover. The signed-in Анна created the handbook, so
  // she is subscribed: the popover lists her and Борис with «Отписаться»; unsubscribing flips the
  // button to «Подписаться» and drops her chip.
  await win.getByTestId('wiki-subs-bell').click();
  await expect(win.getByTestId('wiki-subs')).toBeVisible();
  await expect(win.getByTestId('wiki-subs-chip')).toHaveCount(2);
  await checkpoint(shot, 'wiki-subs');
  await win.getByTestId('wiki-subs-off').click();
  await expect(win.getByTestId('wiki-subs-on')).toBeVisible();
  await expect(win.getByTestId('wiki-subs-chip')).toHaveCount(1);
  await checkpoint(shot, 'wiki-subs-off');
  await win.getByTestId('wiki-subs-on').click();
  await expect(win.getByTestId('wiki-subs-off')).toBeVisible();
  await win.keyboard.press('Escape');

  // Audio (CBF-301): the voice note pill (waveform + duration) and the titled file pill, in read mode.
  const pills = win.getByTestId('wiki-audio-player');
  await expect(pills).toHaveCount(2);
  await expect(pills.first()).toContainText('0:05');
  await expect(pills.nth(1)).toContainText('Джингл релиза');
  await win.mouse.move(5, 5);
  await checkpoint(shot, 'wiki-audio');
  // The titled variant (an uploaded file: name, no waveform) further down the page.
  await pills.nth(1).scrollIntoViewIfNeeded();
  await win.mouse.move(5, 5);
  await checkpoint(shot, 'wiki-audio-file');

  // Edit mode: the same pills inside the editor, selectable like images (back to the page top).
  await win.mouse.wheel(0, -10000);
  await win.getByTestId('wiki-edit-toggle').click();
  await expect(win.locator('.wiki-editor[data-editable]')).toBeVisible();
  await win.mouse.move(5, 5);
  await checkpoint(shot, 'wiki-audio-edit');

  // In a call: the island folded into my avatar with the call mark (ADR-0146).
  await win.getByTestId('wiki-edit-toggle').click();
  await joinVoice(win);
  await win.getByTestId('section-wiki').click();
  await expect(win.getByTestId('wiki-title')).toHaveValue('Справочник команды');
  await win.mouse.move(5, 5);
  await checkpoint(shot, 'wiki-voice');
});

test('wiki-tree-trash', async ({ open, win, shot, theme }) => {
  test.skip(ONLY_DARK(theme), 'dark only');
  await open();
  await win.getByTestId('section-wiki').click();
  await win.getByTestId('wiki-open-trash').click();
  await expect(win.getByTestId('wiki-trash-row')).toHaveCount(2);
  await win.getByTestId('wiki-trash-row').first().click();
  await expect(win.getByTestId('wiki-trashed')).toBeVisible();
  await checkpoint(shot, 'wiki-tree-trash');
});

// CBF-301: «/Аудио» → «Записать с микрофона»: the recording card in place of the future node, then
// «Готово» uploads the note and inserts it (a third pill; its real-mic waveform is not shot).
test('wiki-audio-record', async ({ open, win, shot, theme }) => {
  test.skip(ONLY_DARK(theme), 'dark only');
  await open();
  await win.getByTestId('section-wiki').click();
  await win.getByTestId('wiki-edit-toggle').click();
  const prose = win.locator('.wiki-prose');
  await expect(prose).toHaveAttribute('contenteditable', 'true');
  await prose.getByText('Не бойтесь задавать вопросы').click();
  await win.keyboard.press('End');
  await win.keyboard.type(' /ауд');
  await expect(win.getByRole('listbox')).toContainText('Аудио');
  await win.keyboard.press('Enter');
  await expect(win.getByRole('listbox')).toContainText('Записать с микрофона');
  await win.keyboard.press('Enter');
  await expect(win.getByTestId('wiki-audio-recording')).toBeVisible();
  await win.evaluate(() => {
    (window as unknown as { __calabaVoiceElapsedMs?: number }).__calabaVoiceElapsedMs = 7400;
  });
  await expect(win.getByTestId('wiki-audio-timer')).toHaveText('0:07,4');
  // The caret scroll may leave the card half-clipped at the pane's top edge: show it whole.
  await win.getByTestId('wiki-audio-recording').scrollIntoViewIfNeeded();
  await win.mouse.move(5, 5);
  await checkpoint(shot, 'wiki-audio-record');
  await win.waitForTimeout(1200); // ≥ VOICE_MIN_MS of real (fake mic) audio
  await win.getByTestId('wiki-audio-done').click();
  // The card flips to uploading and the note lands as a third pill (the mock upload is quick,
  // so the card itself may be gone before it can be asserted).
  await expect(win.getByTestId('wiki-audio-player')).toHaveCount(3);
  await expect(win.getByTestId('wiki-audio-player').nth(1)).toContainText(/0:0[12]/);
  await expect(win.getByTestId('wiki-audio-recording')).toHaveCount(0);
});

test('wiki-share', async ({ open, win, shot, theme }) => {
  test.skip(ONLY_DARK(theme), 'dark only');
  await open();
  await win.getByTestId('section-wiki').click();
  await win.getByTestId('wiki-node').filter({ hasText: 'Черновики' }).click();
  await expect(win.getByTestId('wiki-title')).toHaveValue('Черновики');
  await win.getByTestId('wiki-share').click();
  const dialog = win.getByTestId('wiki-share-dialog');
  await expect(dialog.getByTestId('wiki-access-row')).toHaveCount(1);
  await expect(dialog.getByRole('switch', { name: 'Только выбранные' })).toBeChecked();
  // Leaving a page never renames it (the title field saves only typed text).
  await expect(win.getByTestId('wiki-node').first()).toContainText('Справочник команды');
  await checkpoint(shot, 'wiki-share');
});

// CBF-194: the «Ссылка» tab — the organization-only link first (the «Скопировать ссылку» address),
// public access without signing in only through the explicit switch (off by default).
test('wiki-share-link', async ({ open, win, mock, shot }) => {
  await open();
  await win.getByTestId('section-wiki').click();
  // «Встречи» has no public link in the fixture (the handbook has one).
  await win.getByTestId('wiki-node').filter({ hasText: 'Встречи' }).click();
  await expect(win.getByTestId('wiki-title')).toHaveValue('Встречи');
  await win.getByTestId('wiki-share').click();
  const dialog = win.getByTestId('wiki-share-dialog');
  await dialog.getByRole('radio', { name: 'Ссылка' }).click();
  await expect(dialog.getByTestId('wiki-link-org-url')).toHaveValue(/\/wiki\/[^/]+$/);
  await expect(dialog.getByRole('switch', { name: 'Доступ по ссылке' })).not.toBeChecked();
  await expect(dialog.getByTestId('wiki-link-url')).toHaveCount(0);
  await checkpoint(shot, 'wiki-share-link-org');
  await dialog.getByRole('switch', { name: 'Доступ по ссылке' }).click();
  await expect(dialog.getByTestId('wiki-link-url')).toHaveValue(/\/w\//);
  await checkpoint(shot, 'wiki-share-link-public');
  // CBF-309: «Доступ» for a viewer who cannot change it, from the page's «⋯» — Вера's private
  // page, Анна with «Просмотр»: the level and the rows as text, whom to ask; no «Ссылка» tab, no
  // «Поделиться» button, no «Сохранить».
  await open();
  const U = IDS.users;
  const person = (id: string, allow: bigint) => create(WikiPermissionEntrySchema, { targetType: PermissionTargetType.USER, targetId: id, allow });
  const hr = mock.wiki.put({ workspaceId: IDS.workspaces.main, title: 'Кадры', icon: '🗂️', ownerId: U.vera, restricted: true }, 'Кадровые документы.');
  mock.wiki.perms.set(hr.id, [person(U.anna, WIKI_BITS.VIEW), person(U.boris, WIKI_BITS.VIEW | WIKI_BITS.WRITE)]);
  await win.getByTestId('section-wiki').click();
  await win.getByTestId('wiki-node').filter({ hasText: 'Кадры' }).click();
  await expect(win.getByTestId('wiki-title')).toHaveValue('Кадры');
  await expect(win.getByTestId('wiki-share')).toHaveCount(0);
  await win.getByTestId('wiki-more').click();
  await expect(win.getByTestId('wiki-menu-link')).toHaveCount(0);
  await win.getByTestId('wiki-menu-access').click();
  const read = win.getByTestId('wiki-access');
  await expect(read).toHaveAttribute('data-readonly', '');
  await expect(win.getByTestId('wiki-share-tabs')).toHaveCount(0);
  await expect(read.getByTestId('wiki-access-level-text')).toHaveText(['Просмотр', 'Правка']);
  await expect(read.getByRole('switch')).toHaveCount(0);
  await expect(win.getByTestId('wiki-access-save')).toHaveCount(0);
  await expect(read.getByTestId('wiki-access-who')).toHaveText(/^Кто может менять доступ: /);
  await checkpoint(shot, 'wiki-share-read');
});

// CBF-302 (ADR-0189): inline comments — the marks over the anchored ranges (open and resolved;
// the third thread's range is gone: no mark, the list marks «фрагмент удалён»), the thread popover
// at the range, the header's «Комментарии N» with its list, and a new thread from a selection.
test('wiki-comments', async ({ open, win, shot }) => {
  await open();
  await win.getByTestId('section-wiki').click();
  await win.getByTestId('wiki-node').first().click();
  await expect(win.locator('.wiki-prose')).toContainText('Первая неделя');
  // The seeded threads: one open (with a reply), one resolved, one without an anchor — the gone
  // thread is open too (nothing anchors it, but it is not resolved): two open of three.
  await expect(win.getByTestId('wiki-comments-button')).toContainText('Комментарии: 2');
  await expect(win.locator('.wiki-comment-mark')).toHaveCount(2);
  await expect(win.locator('.wiki-comment-mark[data-resolved]')).toHaveCount(1);
  // A click on the open mark opens the thread at its range.
  await win.locator('.wiki-comment-mark').filter({ hasText: 'новому человеку' }).click();
  const thread = win.getByTestId('wiki-comment-popover');
  await expect(thread).toBeVisible();
  await expect(thread.getByTestId('wiki-comment')).toHaveCount(2);
  await expect(thread.getByTestId('wiki-comment-resolve')).toBeVisible();
  await checkpoint(shot, 'wiki-comments-thread');
  await win.keyboard.press('Escape');
  await expect(thread).toHaveCount(0);
  // The header's list: rows with «Показать решённые» off hide the resolved one.
  await win.getByTestId('wiki-comments-button').click();
  const panel = win.getByTestId('wiki-comments-panel');
  await expect(panel.getByTestId('wiki-comments-row')).toHaveCount(2);
  await expect(panel.getByTestId('wiki-comments-row').filter({ hasText: 'фрагмент удалён' })).toHaveCount(1);
  await checkpoint(shot, 'wiki-comments-panel');
  await panel.getByRole('switch', { name: 'Показать решённые' }).click();
  await expect(panel.getByTestId('wiki-comments-row')).toHaveCount(3);
  await win.getByTestId('wiki-comments-button').click();
  await expect(panel).toHaveCount(0);
  // A new thread: the pencil first (pages open for reading), then select a word of plain prose
  // (a checklist label's checkbox would eat the click) — the bubble bar offers «Комментировать» (⌘⌥M).
  await win.getByTestId('wiki-edit-toggle').click();
  await expect(win.locator('.wiki-prose')).toHaveAttribute('contenteditable', 'true');
  await win.locator('.wiki-prose').getByText('неточность').first().dblclick();
  await expect(win.getByTestId('wiki-comment-add')).toBeVisible();
  await win.getByTestId('wiki-comment-add').click();
  const draft = win.getByTestId('wiki-comment-popover');
  await draft.getByTestId('wiki-comment-input').fill('Новое замечание из теста');
  await draft.getByTestId('wiki-comment-send').click();
  await expect(win.locator('.wiki-comment-mark')).toHaveCount(3);
  await expect(win.getByTestId('wiki-comment-popover').getByTestId('wiki-comment').first()).toContainText('Новое замечание из теста');
  await win.mouse.move(5, 5);
  await checkpoint(shot, 'wiki-comments-new');
});

test('wiki-versions', async ({ open, win, shot, theme }) => {
  test.skip(ONLY_DARK(theme), 'dark only');
  await open();
  await win.getByTestId('section-wiki').click();
  await expect(win.locator('.wiki-prose')).toContainText('Первая неделя');
  await win.getByTestId('wiki-more').click();
  await win.getByTestId('wiki-menu-versions').click();
  // The older version differs most: it is the one to compare.
  await win.getByTestId('wiki-version-row').nth(1).click();
  // Both columns share one block layout; changed blocks carry the accent bar and word marks.
  await expect(win.getByTestId('wiki-version-before').locator('[data-changed]').first()).toBeVisible();
  await expect(win.getByTestId('wiki-version-after').locator('ins').first()).toBeVisible();
  await checkpoint(shot, 'wiki-versions');
  await win.getByRole('switch', { name: 'Только изменения' }).click();
  await expect(win.getByTestId('wiki-version-after').locator('[data-changed]').first()).toBeVisible();
  await checkpoint(shot, 'wiki-versions-changes');
});


// CBF-304: creation from a template. The fixture seeds «Протокол встречи» and «Отчёт по неделе» —
// never tree rows, but the «+» offers them above «Новая страница»; the copy carries the template's
// document; «Сделать шаблоном» turns a page into one (the badge, the tree row gone).
test('wiki-templates', async ({ open, win, shot }) => {
  await open();
  await win.getByTestId('section-wiki').click();
  await expect(win.getByTestId('wiki-node')).toHaveCount(3); // the templates are not tree rows
  await win.getByTestId('wiki-new-page').click();
  const menu = win.getByTestId('wiki-new-page-menu');
  await expect(menu.getByTestId('wiki-template-row')).toHaveCount(2);
  await expect(menu.getByTestId('wiki-template-row').first()).toContainText('Протокол встречи');
  await expect(menu.getByTestId('wiki-new-plain')).toContainText('Новая страница');
  await win.mouse.move(5, 5);
  await checkpoint(shot, 'wiki-new-menu');
  await menu.getByTestId('wiki-template-row').first().click();
  await expect(win.getByTestId('wiki-title')).toHaveValue('Копия «Протокол встречи»');
  await expect(win.locator('.wiki-prose')).toContainText('Повестка');
  await expect(win.getByTestId('wiki-template-badge')).toHaveCount(0); // the copy is no template
  await expect(win.getByTestId('wiki-node')).toHaveCount(4); // the copy joined the tree
  await win.mouse.move(5, 5);
  await checkpoint(shot, 'wiki-template-copy');
  // «Сделать шаблоном» of the copy: the badge in the header, the row leaves the tree.
  await win.getByTestId('wiki-more').click();
  await win.getByTestId('wiki-menu-template-on').click();
  await expect(win.getByTestId('wiki-template-badge')).toBeVisible();
  await expect(win.getByTestId('wiki-node')).toHaveCount(3);
  await win.mouse.move(5, 5);
  await checkpoint(shot, 'wiki-template-page');
});

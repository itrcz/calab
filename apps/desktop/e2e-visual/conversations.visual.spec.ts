import { IDS } from '../e2e-support/mock-server';
import { expect, test } from './app';
import { NOW, checkpoint } from './harness';

/**
 * «Переговоры» (ADR-0181 §5.6, docs/08 «Переговоры»): the archive of a continuously recorded room
 * — «Переговорка» of «Команда Calab» with the fixture archive (mock-conversations.ts): today's planning
 * read in full and a conversation going on, yesterday's one heard in part and one seen as times
 * only. The list by days; a conversation with its summary and remarks; the part heard; search by
 * text; nothing found; an empty room. Projects `conversations-dark-960` (all) and
 * `conversations-light-960` (the list and the conversation); run with -g:
 *
 *   CALABA_VISUAL_MOCK_PORT=47395 MOCK_LIVEKIT_ROOM_PREFIX=crr3c_ CALABA_VISUAL_WORKERS=1 \
 *     pnpm -F @calaba/desktop e2e:visual -g "conversations"
 */

const SEED = { ui: { activeWorkspaceId: IDS.workspaces.main, lastRoom: { [IDS.workspaces.main]: IDS.rooms.meeting } } };

test('conversations', async ({ open, win, mock, shot, theme }) => {
  await open(SEED);
  mock.seedConversations(NOW.getTime());
  mock.reready();
  await expect(win.getByRole('heading', { name: 'Переговорка' }).first()).toBeVisible();
  await win.getByTestId('room-conversations').click();
  const dialog = win.getByRole('dialog', { name: 'Переговоры' });
  const rows = dialog.getByTestId('conversation-row');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('Идёт');
  await expect(rows.nth(1)).toContainText('Планёрка по релизу 4.34');
  await expect(rows.nth(2)).toContainText('Вы слышали часть');
  await expect(rows.nth(3)).toContainText('Только время');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'conversations-list');

  // The planning, read in full: the summary and six remarks, each playable.
  await rows.nth(1).click();
  const detail = dialog.getByTestId('conversation-detail');
  await expect(detail.getByTestId('conversation-summary')).toContainText('решили выпустить в пятницу');
  await expect(detail.getByTestId('conversation-remark').first()).toContainText('Начинаем планёрку по релизу');
  await expect(detail.getByRole('button', { name: 'Прослушать реплику' }).first()).toBeVisible();
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'conversations-detail');
  if (theme === 'light') return;

  // Heard in part: no summary, the remarks heard and the line saying so.
  await detail.getByTestId('conversation-back').click();
  await rows.nth(2).click();
  await expect(detail.getByText('показаны реплики, которые вы слышали')).toBeVisible();
  await expect(detail.getByTestId('conversation-summary')).toHaveCount(0);
  await expect(detail.getByTestId('conversation-remark')).toHaveCount(2);
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'conversations-partial');

  // Search by text: the remarks with the words marked, newest first.
  await detail.getByTestId('conversation-back').click();
  await dialog.getByTestId('conversations-q').fill('релиз');
  await expect(rows).toHaveCount(4);
  await expect(rows.first()).toContainText('Борис Петров');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'conversations-search');
  // A hit opens the conversation on its remark.
  await rows.nth(1).click();
  await expect(detail.getByTestId('conversation-remark').filter({ hasText: 'Тогда выпускаем релиз в пятницу' })).toBeVisible();
  await detail.getByTestId('conversation-back').click();

  // Nothing found; then an empty room.
  await dialog.getByTestId('conversations-q').fill('бюджет');
  await expect(dialog.getByTestId('conversations-empty')).toContainText('Ничего не найдено');
  await checkpoint(shot, 'conversations-nothing');
  await dialog.getByRole('button', { name: 'Сбросить' }).click();
  await dialog.getByTestId('conversations-room').selectOption({ label: 'Созвон' });
  await expect(dialog.getByTestId('conversations-empty')).toContainText('Переговоров пока нет');
  await win.mouse.move(0, 0);
  await checkpoint(shot, 'conversations-empty');
});

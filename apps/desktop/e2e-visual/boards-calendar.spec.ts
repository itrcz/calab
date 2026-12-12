import type { Page } from '@playwright/test';
import { IDS } from '../e2e-support/mock-server';
import { expect, signIn, test } from './calendarWeb';

/**
 * The board's calendar view (CBF-274, docs/08): the drags as PATCH bodies — a chip moves the
 * span, the last day's right edge shifts the due date, a chip of «Без дат» dropped on a day sets
 * the due date; «+N» lists the day; a click opens the task panel. Behaviour only, the web build
 * in Chromium against the mock (the page and the mock frozen at NOW, 15 January 2026).
 *
 *   pnpm -F @calaba/desktop build:web && pnpm -F @calaba/desktop exec playwright test --config playwright.visual.config.ts --project boards -g calendar
 */

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / 8, from.y + ((to.y - from.y) * i) / 8);
  await page.mouse.up();
}

const patchOf = (page: Page) => page.waitForRequest((r) => r.method() === 'PATCH' && /\/api\/tasks\/[^/]+$/.test(r.url()));

/** The day cell of `day` (grid coordinates), asserted visible first. */
async function dayBox(page: Page, day: string) {
  const cell = page.locator(`[data-cal-day="${day}"]`);
  await expect(cell).toBeVisible();
  const b = await cell.boundingBox();
  if (!b) throw new Error(`no cell ${day}`);
  return b;
}

test('boards calendar: month grid, move, resize, place from «Без дат», +N', async ({ page, mock }) => {
  await signIn(page, mock);
  await page.getByTestId('section-boards').click();
  await expect(page.getByTestId('kanban')).toBeVisible();
  await page.keyboard.press('5');
  const cal = page.getByTestId('calendar');
  await expect(cal).toBeVisible();

  // January 2026: CAL-3 (12–14) on every day with ‹ › marks, CAL-4 (13–15), CAL-2 (20), CAL-6 (22).
  const chip = (key: string, day: string) => page.locator(`[data-cal-day="${day}"]`).getByTestId('calendar-chip').filter({ hasText: key });
  await expect(chip('CAL-3', '2026-01-12')).toBeVisible();
  await expect(chip('CAL-3', '2026-01-13')).toContainText('‹');
  await expect(chip('CAL-3', '2026-01-13')).toContainText('›');
  await expect(chip('CAL-2', '2026-01-20')).toBeVisible();
  await expect(chip('CAL-6', '2026-01-22')).toBeVisible();
  // «Без дат»: CAL-1 and CAL-5 as chips under the grid.
  await expect(cal.getByTestId('undated-task').filter({ hasText: 'CAL-1' })).toBeVisible();
  // Today's number is marked.
  await expect(page.locator('[data-cal-day="2026-01-15"]')).toBeVisible();

  // Move CAL-2 (due 20) onto the 21st: one-day task keeps one date.
  const from = await chip('CAL-2', '2026-01-20').boundingBox();
  const to = await dayBox(page, '2026-01-21');
  if (!from) throw new Error('no chip');
  let patch = patchOf(page);
  await drag(page, { x: from.x + from.width / 2, y: from.y + from.height / 2 }, { x: to.x + to.width / 2, y: to.y + to.height / 2 });
  expect((await patch).postDataJSON()).toEqual({ dueOn: '2026-01-21' });
  await expect(chip('CAL-2', '2026-01-21')).toBeVisible();

  // Resize CAL-4 (13–15): the last day's right edge onto the 16th — the due date moves.
  const edge = chip('CAL-4', '2026-01-15').getByTestId('chip-end');
  await chip('CAL-4', '2026-01-15').hover();
  const e = await edge.boundingBox();
  if (!e) throw new Error('no edge');
  const d16 = await dayBox(page, '2026-01-16');
  patch = patchOf(page);
  await drag(page, { x: e.x + e.width / 2, y: e.y + e.height / 2 }, { x: d16.x + d16.width / 2, y: d16.y + d16.height / 2 });
  expect((await patch).postDataJSON()).toEqual({ dueOn: '2026-01-16' });

  // «Без дат»: CAL-1 dropped on the 26th sets the due date (no start).
  const c = await cal.getByTestId('undated-task').filter({ hasText: 'CAL-1' }).boundingBox();
  const d26 = await dayBox(page, '2026-01-26');
  if (!c) throw new Error('no chip');
  patch = patchOf(page);
  await drag(page, { x: c.x + 20, y: c.y + c.height / 2 }, { x: d26.x + d26.width / 2, y: d26.y + d26.height / 2 });
  expect((await patch).postDataJSON()).toEqual({ dueOn: '2026-01-26' });

  // A click on a chip opens the task panel.
  await chip('CAL-3', '2026-01-12').click();
  await expect(page.getByTestId('task-panel').getByTestId('task-title')).toHaveValue('Эхо в звонке при включённых колонках');
});

test('boards calendar: «+N» lists the day the chips did not fit', async ({ page, mock }) => {
  // Four open tasks on the 13th (CAL-3, CAL-4 + two moved): 3 chips + «+1».
  const anna = IDS.users.anna;
  const t1 = mock.boards.taskByKey('CAL-1');
  const t5 = mock.boards.taskByKey('CAL-5');
  if (!t1 || !t5) throw new Error('no tasks');
  mock.boards.updateAs(anna, t1.task.id, { dueOn: '2026-01-13' });
  mock.boards.updateAs(anna, t5.task.id, { dueOn: '2026-01-13' });
  await signIn(page, mock);
  await page.getByTestId('section-boards').click();
  await expect(page.getByTestId('kanban')).toBeVisible();
  await page.keyboard.press('5');
  const day13 = page.locator('[data-cal-day="2026-01-13"]');
  await expect(day13).toBeVisible();
  await expect(day13.getByTestId('calendar-chip')).toHaveCount(3);
  const more = day13.getByTestId('calendar-more');
  await expect(more).toHaveText('+1');
  await more.click();
  const list = page.getByTestId('calendar-day-list');
  await expect(list).toBeVisible();
  await expect(list.getByTestId('calendar-list-row')).toHaveCount(4);
  // A row of the list opens the task.
  await list.getByTestId('calendar-list-row').filter({ hasText: 'CAL-1' }).click();
  await expect(page.getByTestId('task-panel').getByTestId('task-title')).toHaveValue('Экспорт доски в CSV');
});

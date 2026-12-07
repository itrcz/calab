import { expect, signIn, test } from './calendarWeb';

/**
 * The board's work row (CBF-269, ADR-0185): with conditions that need more width than there is,
 * the row stays ONE line — the chips that do not fit fold into an «Ещё N» chip whose popover
 * carries the same chips; «+ Условие», «Все условия», «Сбросить» and «Отображение» are always
 * visible. Widths from wide (nothing folds) down to narrow (everything folds).
 *
 *   pnpm -F @calaba/desktop build:web && pnpm -F @calaba/desktop exec playwright test --config playwright.visual.config.ts --project boards -g "work row"
 */
test('boards: the work row folds overflowing conditions into «Ещё N»', async ({ page, mock }) => {
  await signIn(page, mock);
  await page.getByTestId('section-boards').click();
  await expect(page.getByTestId('kanban')).toBeVisible();

  // Three conditions: an assignee, three statuses, a label.
  const open = (): Promise<void> => page.getByTestId('filter-button').click();
  await open();
  await page.getByTestId('filter-fields').getByRole('option', { name: 'Исполнитель', exact: true }).click();
  await page.getByTestId('filter-values').getByRole('option', { name: /Борис Петров/ }).click();
  await page.keyboard.press('Escape');
  await open();
  await page.getByTestId('filter-fields').getByRole('option', { name: 'Статус', exact: true }).click();
  for (const name of ['Todo', 'В работе', 'Готово']) await page.getByTestId('filter-values').getByRole('option', { name, exact: true }).click();
  await page.keyboard.press('Escape');
  await open();
  await page.getByTestId('filter-fields').getByRole('option', { name: 'Лейблы', exact: true }).click();
  await page.getByTestId('filter-values').getByRole('option', { name: /Баг/ }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('filter-chip')).toHaveCount(3);

  const row = page.getByTestId('filter-chips');
  // One line at every width: the band never grows beyond its min-height row.
  for (const width of [1280, 960, 800]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(row).toBeVisible();
    const box = await row.boundingBox();
    if (!box) throw new Error('no row box');
    expect(box.height, `width ${width}: one line`).toBeLessThan(48);
    const more = page.getByTestId('filter-more');
    if (width <= 960) {
      await expect(more).toBeVisible();
      const folded = await more.textContent();
      expect(folded).toMatch(/Ещё \d/);
    }
    // The right end («Отображение») is inside the row, not clipped.
    const display = page.getByTestId('display-menu');
    await expect(display).toBeVisible();
    const dbox = await display.boundingBox();
    if (dbox) expect(dbox.x + dbox.width, `width ${width}: display inside`).toBeLessThanOrEqual(box.x + box.width + 1);
    await expect(row).toHaveScreenshot(`cbf269-row-${width}.png`);
  }

  // The folded chips live in the «Ещё N» popover, editable and removable.
  await page.getByTestId('filter-more').click();
  const popover = page.getByTestId('filter-more-popover');
  await expect(popover).toBeVisible();
  await expect(popover.getByTestId('filter-chip')).not.toHaveCount(0);
  await expect(popover).toHaveScreenshot('cbf269-more-popover.png');
  await page.keyboard.press('Escape');
});

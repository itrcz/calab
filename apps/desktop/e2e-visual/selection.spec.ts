import { expect, test, type Locator, type Page } from '@playwright/test';
import { IDS } from '../e2e-support/mock-server';
import { RecordingStatus } from '@calaba/protocol';
import { launch, login, settle, type Env } from './harness';

/**
 * Issue #13 (docs/09 #72): a mouse drag over a message selects its text (plain, a link, a code
 * block), the author's name and the time stay out of a selection, ⌘C / Ctrl+C copies it, and a
 * file dragged over the chat does not break it. The production renderer against the mock API;
 * behaviour only, no screenshots.
 */

let env: Env | undefined;
test.afterEach(async () => {
  await env?.close();
});

const selection = (page: Page): Promise<string> => page.evaluate(() => window.getSelection()?.toString() ?? '');
const bubble = (page: Page, text: string): Locator => page.getByTestId('message-bubble').filter({ visible: true, hasText: text }).first();

/** Scrolls `el` into the feed's view and waits until the virtualized list stops moving it. */
async function inView(page: Page, el: Locator, bottom = 500): Promise<void> {
  await expect(async () => {
    await el.scrollIntoViewIfNeeded();
    await settle(page);
    const b = await el.boundingBox();
    expect(b && b.y > 40 && b.y + b.height < bottom).toBe(true);
  }).toPass({ timeout: 10_000 });
}

/** Drags the primary button inside `el` from the first character of `from` to the last of `to`. */
async function dragAcross(page: Page, el: Locator, from: string, to = from, bottom?: number): Promise<void> {
  await inView(page, el, bottom);
  const box = await el.evaluate(
    (node, [from, to]) => {
      const rect = (t: string, first: boolean): DOMRect | null => {
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const i = n.textContent?.indexOf(t) ?? -1;
          if (i < 0) continue;
          const at = first ? i : i + t.length - 1;
          const r = document.createRange();
          r.setStart(n, at);
          r.setEnd(n, at + 1);
          return r.getBoundingClientRect();
        }
        return null;
      };
      const a = rect(from, true);
      const b = rect(to, false);
      return a && b ? { x0: a.left + 1, y0: a.top + a.height / 2, x1: b.right - 1, y1: b.top + b.height / 2 } : null;
    },
    [from, to] as const,
  );
  if (!box) throw new Error(`«${from}»…«${to}» not found`);
  await page.mouse.move(box.x0, box.y0);
  await page.mouse.down();
  await page.mouse.move((box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2, { steps: 5 });
  await page.mouse.move(box.x1, box.y1, { steps: 5 });
  await page.mouse.up();
}

test('drag-select message text, copy it; a file drag keeps the selection', async () => {
  env = await launch({ theme: 'dark', viewport: { width: 960, height: 600 }, onboarded: true });
  const { page, app } = env;
  await login(page);
  await page.locator('aside').getByRole('button', { name: /общий/ }).first().click();
  await expect(page.getByRole('heading', { name: 'общий' })).toBeVisible();

  // Plain text in a bubble.
  const checklist = bubble(page, 'Чек-лист: миграции');
  await dragAcross(page, checklist, 'миграции, конфиг LiveKit');
  expect(await selection(page)).toBe('миграции, конфиг LiveKit');
  // The press focused nothing that draws a ring: the bubble is not left focused.
  expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '')).not.toBe('message-bubble');

  // ⌘C / Ctrl+C copies exactly the selection.
  await app.evaluate(({ clipboard }) => clipboard.writeText(''));
  await page.keyboard.press('ControlOrMeta+c');
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('миграции, конфиг LiveKit');

  // Across a link's text.
  await dragAcross(page, bubble(page, 'Дашборд:'), 'Дашборд:', 'Grafana');
  expect(await selection(page)).toBe('Дашборд: Grafana');

  // CBF-324: «Копировать текст» puts rich text (a real link) and plain text without markup on the
  // clipboard; pasted into the composer it comes back as the message's markdown.
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await app.evaluate(({ clipboard }) => clipboard.clear());
  const dash = bubble(page, 'Дашборд:');
  // On the word «Дашборд», not on the link (a link has a menu of its own).
  await dash.locator('[data-message-text]').click({ button: 'right', position: { x: 8, y: 8 } });
  await page.getByRole('menuitem', { name: 'Копировать текст' }).click();
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('Дашборд: Grafana — голос (https://grafana.calaba.test/d/voice)');
  // Electron 44: the clipboard reads as items (types, getType), like the web's.
  const html = await app.evaluate(async ({ clipboard }) => {
    const [item] = await clipboard.read('text/html');
    return item ? (await item.getType('text/html')).text() : '';
  });
  expect(html).toContain('<a href="https://grafana.calaba.test/d/voice">Grafana — голос</a>');
  const field = page.getByTestId('composer').getByRole('textbox');
  await field.click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(field).toHaveValue('Дашборд: [Grafana — голос](https://grafana.calaba.test/d/voice)');
  await field.fill('');

  // Inside a code block.
  await dragAcross(page, bubble(page, 'Предлагаю так'), 'defer');
  expect(await selection(page)).toBe('defer');

  // A selection over whole messages leaves out the author's name and the time.
  const morning = bubble(page, 'Всем доброе утро');
  await inView(page, morning);
  const whole = await page.evaluate(() => {
    const all = [...document.querySelectorAll('[data-testid="message-bubble"]')].filter((b) => b.checkVisibility());
    const a = all.find((b) => b.textContent.includes('Всем доброе утро'));
    const b = all.find((b) => b.textContent.includes('Повестка в'));
    const sel = window.getSelection();
    if (!a || !b || !sel) return '';
    const r = document.createRange();
    r.setStartBefore(a);
    r.setEndAfter(b);
    sel.removeAllRanges();
    sel.addRange(r);
    return sel.toString();
  });
  expect(whole).toContain('Всем доброе утро!');
  expect(whole).toContain('закреплённом');
  expect(whole).not.toContain('Борис');
  expect(whole).not.toContain('12:02');

  // A file dragged over the chat (the drop overlay shows and goes) leaves the selection alone…
  // (A press inside a selection would drag the selected text: start from none.)
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await dragAcross(page, morning, 'Всем доброе');
  expect(await selection(page)).toBe('Всем доброе');
  await page.evaluate(() => {
    const target = document.querySelector('[data-testid="composer"]')?.parentElement ?? document.body;
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'a.txt', { type: 'text/plain' }));
    for (const type of ['dragenter', 'dragover', 'dragleave'])
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  expect(await selection(page)).toBe('Всем доброе');
  // …and a drag-select afterwards works as before.
  await dragAcross(page, morning, 'утро! Сегодня');
  expect(await selection(page)).toBe('утро! Сегодня');

});

test('drag-select a recording summary and a transcript remark; the drag does not seek', async () => {
  env = await launch({ theme: 'dark', viewport: { width: 960, height: 700 }, onboarded: true });
  const { page, app, mock } = env;
  await login(page);
  mock.injectRecordingCard({ roomId: IDS.rooms.meeting, byUserId: IDS.users.boris, durationSec: 42 * 60 + 10, status: RecordingStatus.DONE, result: true });
  await page.locator('aside').getByRole('button', { name: /^Переговорка/ }).first().click();
  await expect(page.getByRole('heading', { name: 'Переговорка' })).toBeVisible();
  const card = page.getByTestId('recording-card');
  await expect(card).toHaveCount(1);

  // The summary: a fragment of a list item, ⌘C copies it; the copy button / «Показать всё» stay out.
  const summary = card.getByTestId('recording-card-summary');
  await dragAcross(page, summary, 'Эталоны скриншотов после', 'Эталоны скриншотов после', 600);
  expect(await selection(page)).toBe('Эталоны скриншотов после');
  await app.evaluate(({ clipboard }) => clipboard.writeText(''));
  await page.keyboard.press('ControlOrMeta+c');
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('Эталоны скриншотов после');

  // The transcript dialog: a drag over a remark selects its text and does not start the player.
  // (The summary selection is still there: it must not block seeking from other remarks.)
  await card.getByRole('button', { name: 'Полный транскрипт' }).click();
  const dialog = page.getByRole('dialog', { name: 'Транскрипт встречи' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('recording-transcript-row').first()).toContainText('Коллеги, начнём');
  await dragAcross(page, dialog.getByTestId('recording-transcript-row').first(), 'начнём. Сегодня релиз');
  expect(await selection(page)).toBe('начнём. Сегодня релиз');
  await settle(page);
  await expect(dialog.locator('[aria-current]')).toHaveCount(0);

  // A click on another remark's timestamp seeks even with a foreign selection around.
  await page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.querySelector('[data-testid="recording-card-summary"]') as Node);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await dialog.getByTestId('recording-transcript-row').nth(1).getByText(/^\d+:\d\d/).first().click();
  await expect(dialog.locator('[aria-current]')).toHaveCount(1);

  // Keyboard activation (Enter on a focused remark) seeks too: back to the first one (the mock clip is short).
  await expect(dialog.getByTestId('recording-transcript-row').nth(1)).toHaveAttribute('aria-current', 'true');
  await dialog.getByTestId('recording-transcript-row').first().focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByTestId('recording-transcript-row').first()).toHaveAttribute('aria-current', 'true');
});

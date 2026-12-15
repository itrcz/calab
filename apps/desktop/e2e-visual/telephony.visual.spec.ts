import { SipCallStatus } from '@calaba/protocol';
import { IDS } from '../e2e-support/mock-server';
import { expect, test } from './app';
import { checkpoint, login, settle } from './harness';

/**
 * «Телефония» (docs/08 «Телефония»): the station's settings in the section (ADR-0137 §5, T5;
 * CBF-314 R4) — the column's settings mode: «Подключение» (before anything is connected the
 * section is the three setup steps), «Входящие звонки» — the call's path on one page (the company
 * number over a registration at the provider, ADR-0121: registered / a refused password — then the
 * broken bar; the working hours, ADR-0138: two intervals on Monday, a Friday night shift, an
 * overlap refused; the main menu's tree: key 9 leading to a deleted menu, «Поддержка» with a
 * deleted fallback; «Все группы», «Все меню» — «Выходные» without a recording, «Загрузить запись»
 * in its row), «Запись звонков», «Хранение и лимиты» (the numbers are in «Сотрудники» since CBF-314
 * R5 — telephony-frame); the settings window without «Телефония»; the internal number set from a
 * profile (a taken one says whose).
 * Fixture: mock-server seedSipExchange / seedSipSchedule. And the incoming phone call (ADR-0117
 * step 2): the sheet with the caller's number and the menu it came through; a group's fallback off
 * / on (ADR-0124); an exchange from scratch (a new menu with its greeting chosen in the form:
 * refused files at once, the upload right after «Сохранить» — the conversion, a server refusal that
 * keeps the saved menu open). A call taken while in a voice room parks the room (ADR-0133): me and
 * Борис dimmed with a handset. Projects `telephony-dark-960` (all) and `telephony-light-960`
 * (telephony-menu with the schedule, telephony-exchange up to the inbound path, and the incoming
 * call); run with -g:
 *
 *   CALABA_VISUAL_MOCK_PORT=4513 MOCK_LIVEKIT_ROOM_PREFIX=tel_ \
 *     pnpm -F @calaba/desktop e2e:visual -g "telephony-"
 */

type Page = import('@playwright/test').Page;
type Locator = import('@playwright/test').Locator;

const DARK = (theme: string): boolean => theme === 'dark';

type SetPage = 'connection' | 'inbound' | 'recording' | 'policy';

/** «Телефония → Настройки телефонии → <page>»: the rail's tile, the column's settings door (ADR-0193), then the page. */
async function settingsPage(win: Page, page: SetPage): Promise<Locator> {
  if (!(await win.getByTestId('tel-nav').isVisible())) await win.getByTestId('section-telephony').click();
  const door = win.getByTestId('tel-settings-door');
  if (await door.isVisible()) await door.click();
  await win.getByTestId(`tel-nav-set-${page}`).click();
  const centre = win.getByTestId(`tel-settings-${page}`);
  await expect(centre).toBeVisible();
  return centre;
}

/** «Сохранено» sits over the form's foot: close it by a DOM click. */
async function dropToasts(win: Page): Promise<void> {
  await expect(async () => {
    await win.evaluate(() => {
      for (const b of document.querySelectorAll<HTMLButtonElement>('[data-testid="toast"] button[aria-label="Закрыть уведомление"]')) b.click();
    });
    await expect(win.getByTestId('toast')).toHaveCount(0, { timeout: 1000 });
  }).toPass();
}

test('telephony-exchange', async ({ open, win, mock, shot, theme }) => {
  await open();
  // Nothing connected yet: the administrator still finds the section (ADR-0137 §5) — «Подключите
  // телефонию» with the three steps (CBF-314 C7), only the first open; the column is just the
  // settings' door «Не подключена». «Начать» opens «Подключение» with «‹ Телефония» back.
  mock.seedSipExchange(true);
  mock.setSip(IDS.workspaces.main, null);
  await win.getByTestId('section-telephony').click();
  await expect(win.getByTestId('tel-nav-calls')).toHaveCount(0);
  const empty = win.getByTestId('tel-not-connected');
  await expect(empty).toContainText('Подключите телефонию');
  await expect(win.getByTestId('tel-settings-state')).toHaveText('Не подключена');
  await expect(empty.getByTestId('tel-setup-step-2')).toHaveAttribute('aria-disabled', 'true');
  await checkpoint(shot, 'telephony-not-connected');
  await empty.getByRole('button', { name: 'Начать' }).click();
  await expect(win.getByTestId('sip-form')).toBeVisible();
  await expect(win.getByTestId('tel-settings-back')).toBeVisible();

  if (DARK(theme)) {
    // The settings window has no «Телефония» any more (ADR-0137 §5).
    await win.getByTestId('titlebar-title').click();
    await win.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
    const dialog = win.getByRole('dialog');
    await expect(dialog.getByRole('tab', { name: 'Тариф' })).toBeVisible();
    await expect(dialog.getByRole('tab', { name: 'Телефония' })).toHaveCount(0);
    await checkpoint(shot, 'settings-no-telephony');
    await win.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }

  await open();
  mock.seedSipExchange();
  mock.setSipRegistration('registered');
  mock.seedSipSchedule();

  // CBF-314 C6 «Входящие звонки»: the call's path on one page. The entry point moves to the main
  // menu from its <select> (saved at once): ① the number over a registration, ② the hours with the
  // off-hours menu, ③ the menu's keys — 1 → «Отдел продаж» (nested, its fallback to Анна), 3 →
  // «Поддержка» (its fallback deleted), 9 → deleted, «no key» → the sales group again (a reference).
  let page = await settingsPage(win, 'inbound');
  await page.getByTestId('tel-flow-entry').selectOption({ label: 'Главное меню' });
  const main = page.getByTestId('tel-flow-menu');
  await expect(main).toContainText('Голосовое меню «Главное меню»');
  await expect(main.getByTestId('tel-flow-key-9')).toContainText('Назначение удалено');
  await expect(main.getByTestId('tel-flow-no-input').getByTestId('tel-flow-ref')).toHaveText('Группа «Отдел продаж» (выше)');
  await expect(page.getByTestId('tel-flow-group')).toHaveCount(2);
  // Thursday 13:30 MSK (the fixed clock) is working time by the hours; the RU calendar is on — «по графику».
  await expect(page.getByTestId('tel-flow-summary')).toHaveText('Сейчас по графику рабочее время — звонок попадёт в меню «Главное меню»');
  await expect(page.getByTestId('tel-flow-reg')).toHaveText('Зарегистрировано до 13:39');
  await dropToasts(win);
  await checkpoint(shot, 'telephony-inbound-flow');
  if (!DARK(theme)) return;

  // «Изменить» of a group unfolds its form in its card; another node hides it and keeps the draft.
  const sales = page.getByTestId('tel-flow-group').filter({ hasText: 'Отдел продаж' });
  await sales.getByTestId('tel-flow-edit').click();
  const salesForm = sales.getByTestId('sip-group-form');
  await expect(salesForm).toBeVisible();
  await salesForm.getByTestId('sip-group-name').fill('Продажи и сервис');
  await sales.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await checkpoint(shot, 'telephony-inbound-flow-edit-group');
  await page.getByTestId('tel-flow-hours').getByTestId('tel-flow-edit').click();
  await expect(salesForm).toBeHidden();
  await expect(page.getByTestId('tset-schedule')).toBeVisible();
  await sales.getByTestId('tel-flow-edit').click();
  await expect(salesForm.getByTestId('sip-group-name')).toHaveValue('Продажи и сервис');
  await salesForm.getByRole('button', { name: 'Отмена' }).click();
  await expect(sales.getByTestId('sip-group-form')).toHaveCount(0);
  // The hours' form opened above stays mounted (its draft), hidden.
  await expect(page.getByTestId('tset-schedule')).toBeHidden();

  // The warnings stay in place: «Поддержка» forwards to a deleted menu — «Выбрать…» beside it.
  const support = page.getByTestId('tel-flow-group').filter({ hasText: 'Поддержка' });
  await expect(support.getByTestId('tel-flow-fallback')).toHaveAttribute('data-warn', 'true');
  await support.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await checkpoint(shot, 'telephony-inbound-flow-warnings');

  // «Все группы» and «Все меню» under the path: every group and menu, the unused ones too. The
  // off-hours menu is only there: its link in the hours' card opens its form in «Все меню».
  await page.getByTestId('tel-flow-off-hours').getByTestId('tel-flow-ref').click();
  const weekendForm = page.locator('[data-flow-row^="menu:"]').getByTestId('sip-menu-form');
  await expect(weekendForm).toBeVisible();
  await weekendForm.getByRole('button', { name: 'Отмена' }).click();
  await expect(page.getByTestId('sip-group-row')).toHaveCount(2);
  await page.getByTestId('sip-group-list').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-groups');
  await page.getByTestId('sip-group-row').filter({ hasText: 'Поддержка' }).getByRole('button', { name: 'Изменить' }).click();
  const group = page.getByTestId('sip-group-form');
  await expect(group.getByTestId('sip-target-missing')).toBeVisible();
  await group.getByTestId('sip-group-add-member').selectOption({ label: '102 · Вера Ким' });
  await group.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-group-form');
  await group.getByRole('button', { name: 'Отмена' }).click();
  // «Выходные» has no recording — «Загрузить запись» right in its row.
  await expect(page.getByTestId('sip-menu-row')).toHaveCount(2);
  await expect(page.getByTestId('sip-menu-row').filter({ hasText: 'Выходные' }).getByTestId('sip-menu-row-upload')).toHaveText('Загрузить запись');
  await expect(page.getByTestId('sip-menu-row').filter({ hasText: 'Главное меню' }).getByTestId('sip-menu-row-upload')).toHaveCount(0);
  await page.getByTestId('sip-menu-list').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-ivr');

  // «Подключение»: the provider form and the test; the column in its settings mode — four pages
  // («Внутренние номера» moved to «Сотрудники», CBF-314 R5), the connection's dot green.
  page = await settingsPage(win, 'connection');
  await expect(page.getByTestId('sip-form')).toBeVisible();
  await expect(win.getByTestId('tel-nav').locator('[data-testid^="tel-nav-set-"]')).toHaveCount(4);
  await checkpoint(shot, 'telephony-settings');

  // ① «Номер компании» → «Изменить»: the inbound form (ADR-0121) in its card over a registration at
  // the provider — the mode, the state line (registered until …, the masked contact) with the
  // registrar fields open; then the provider refuses the password: saving re-reads the settings,
  // the line turns into the error, and the section says it is broken.
  page = await settingsPage(win, 'inbound');
  await page.getByTestId('tel-flow-number').getByTestId('tel-flow-edit').click();
  await expect(page.getByTestId('sip-reg-status')).toHaveText('Зарегистрировано до 13:39 · контакт sip:c…@141.105.69.177:5080');
  await expect(page.getByTestId('sip-inbound-mode').getByRole('radio', { name: 'По регистрации' })).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('sip-reg-advanced').click();
  await page.getByTestId('sip-reg-status').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-inbound-register');
  mock.setSipRegistration('failed');
  await page.getByTestId('sip-inbound-save').click();
  await expect(page.getByTestId('sip-reg-status')).toHaveText('Ошибка регистрации: провайдер не принял логин или пароль');
  await dropToasts(win);
  await page.getByTestId('sip-reg-status').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-inbound-register-failed');

  // CBF-314 C7: broken — the door says «Нет связи», a bar over every page of the section.
  await win.getByTestId('tel-settings-back').click();
  const bar = win.getByTestId('tel-broken-bar');
  await expect(bar).toContainText('Телефония не работает: ошибка регистрации у провайдера — провайдер не принял логин или пароль');
  await expect(bar.getByTestId('tel-broken-open')).toHaveText('Открыть входящие звонки');
  await expect(win.getByTestId('tel-settings-state')).toHaveText('Нет связи');
  await checkpoint(shot, 'telephony-broken-bar');
  await bar.getByTestId('tel-broken-open').click();
  // The registration lives in the company number's form: it opens unfolded; the bar steps aside.
  await expect(win.getByTestId('tel-settings-inbound')).toBeVisible();
  await expect(win.getByTestId('tel-flow-number').getByTestId('sip-inbound-form')).toBeVisible();
  await expect(win.getByTestId('tel-broken-bar')).toHaveCount(0);

  // ADR-0131: «Запись звонков» — incoming on (the fixture), outgoing switched on here.
  page = await settingsPage(win, 'recording');
  const rec = page.getByTestId('sip-recording');
  await expect(rec.getByRole('switch', { name: 'Записывать входящие звонки' })).toHaveAttribute('aria-checked', 'true');
  await rec.getByRole('switch', { name: 'Записывать исходящие звонки' }).click();
  await expect(rec.getByRole('switch', { name: 'Записывать исходящие звонки' })).toHaveAttribute('aria-checked', 'true');
  await dropToasts(win);
  await checkpoint(shot, 'telephony-recording');

  // «Хранение и лимиты» (PUT sip/policy): 6 months and a member limit out of range.
  page = await settingsPage(win, 'policy');
  await page.getByRole('radio', { name: '6 месяцев' }).click();
  await page.getByTestId('tset-limit-member').fill('2000');
  await expect(page.getByTestId('tset-policy-save')).toBeDisabled();
  await checkpoint(shot, 'telephony-retention');
  await page.getByTestId('tset-limit-member').fill('20');
  await page.getByTestId('tset-policy-save').click();
  await expect(win.getByTestId('toast')).toContainText('Сохранено');
  await dropToasts(win);

  // CBF-314 C7: inbound calls switched off — «Осталось настроить» over «Звонки» until both steps
  // are done or the administrator hides it.
  page = await settingsPage(win, 'inbound');
  await page.getByTestId('tel-flow-number').getByTestId('tel-flow-edit').click();
  await page.getByTestId('sip-inbound').getByRole('switch').click();
  await page.getByTestId('sip-inbound-save').click();
  await expect(win.getByTestId('toast')).toContainText('Сохранено');
  await dropToasts(win);
  await expect(win.getByTestId('tel-broken-bar')).toHaveCount(0);
  await win.getByTestId('tel-settings-back').click();
  const left = win.getByTestId('tel-setup-left');
  await expect(left.getByTestId('tel-setup-left-2')).toContainText('2. Входящие звонки');
  await expect(left.getByTestId('tel-setup-left-3')).toContainText('3. Номера сотрудникам');
  await checkpoint(shot, 'telephony-setup-left');
  await left.getByTestId('tel-setup-hide').click();
  await expect(left).toHaveCount(0);

  // The internal number from a profile (owner 27.10): the administrator's pencil, a taken number
  // says whose it is.
  await win.getByTestId('section-chats').click();
  const members = win.getByRole('complementary', { name: 'Участники' });
  if (!(await members.isVisible())) await win.getByRole('button', { name: 'Участники' }).click();
  await members.getByRole('button', { name: /Борис Петров/ }).click();
  const card = win.getByRole('dialog', { name: 'Борис Петров' });
  await expect(card.getByTestId('profile-extension')).toContainText('101');
  await card.getByTestId('profile-extension-edit').click();
  await card.getByTestId('profile-extension-input').fill('102');
  await card.getByTestId('profile-extension-save').click();
  await expect(card.getByTestId('profile-extension-error')).toHaveText('Номер 102 уже у: Вера Ким');
  await checkpoint(shot, 'telephony-profile-extension');
});

test('telephony-menu', async ({ open, win, mock, shot, theme }) => {
  // An exchange set up from scratch: a group has nobody to add until people get numbers.
  await open();
  mock.seedSipExchange(true);
  // Nobody has a number: «Сотрудники» says so to the administrator (CBF-314 R5).
  await win.getByTestId('section-telephony').click();
  await win.getByTestId('tel-nav-people').click();
  await expect(win.getByTestId('tel-people-hint')).toBeVisible();
  // «Группы» and «Автоответ» are the lists under «Входящие звонки» now (CBF-314 R4).
  let page = await settingsPage(win, 'inbound');
  await page.getByTestId('sip-group-add').click();
  await expect(page.getByTestId('sip-group-form')).toContainText('сначала дайте сотрудникам или ботам номера');
  await page.getByTestId('sip-group-form').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-empty');
  await page.getByTestId('sip-group-form').getByRole('button', { name: 'Отмена' }).click();

  // A new menu: the greeting is chosen right in the form — a wrong format and a file over
  // 10 MB are refused at once; a fitting one waits for «Сохранить».
  await expect(page.getByTestId('sip-menu-empty')).toBeVisible();
  await page.getByTestId('sip-menu-add').click();
  let menu = page.getByTestId('sip-menu-form');
  await menu.getByTestId('sip-menu-name').fill('Приветствие');
  await expect(menu.getByTestId('sip-menu-upload')).toHaveText('Выбрать файл');
  await expect(menu).toContainText('Пока записи нет, меню не звучит');
  let file = menu.getByTestId('sip-menu-prompt-file');
  const prompt = menu.getByTestId('sip-menu-prompt-error');
  await file.setInputFiles({ name: 'big.wav', mimeType: 'audio/wav', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) });
  await expect(prompt).toHaveText('Файл больше 10 МБ — сожмите или укоротите запись');
  await file.setInputFiles({ name: 'greeting.docx', mimeType: 'application/msword', buffer: Buffer.from('doc') });
  await expect(prompt).toHaveText('Этот файл не подходит — нужен MP3, WAV или OGG');
  await menu.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-prompt-error');
  await file.setInputFiles({ name: 'greeting.mp3', mimeType: 'audio/mpeg', buffer: Buffer.alloc(4096, 1) });
  await expect(menu.getByTestId('sip-menu-prompt')).toContainText('greeting.mp3 — загрузится после «Сохранить»');
  await expect(prompt).toHaveCount(0);
  await expect(menu.getByTestId('sip-menu-upload')).toHaveText('Заменить');
  await menu.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-menu-new-file');

  // «Сохранить»: the menu is created, the form stays open on it and the file uploads — the
  // conversion shows «Обрабатываем запись…», then the length and ▶.
  const release = mock.holdSipPrompt();
  await menu.getByTestId('sip-menu-save').click();
  menu = page.getByTestId('sip-menu-form');
  await expect(menu.getByTestId('sip-menu-prompt')).toContainText('Обрабатываем запись…');
  await dropToasts(win);
  await checkpoint(shot, 'telephony-prompt-processing');
  release();
  await expect(menu.getByTestId('sip-menu-listen')).toBeVisible();
  await expect(menu.getByTestId('sip-menu-prompt')).toContainText('0:42');
  await expect(menu.getByTestId('sip-menu-upload')).toHaveText('Заменить');
  await menu.getByRole('button', { name: 'Отмена' }).click();

  // The server refuses the file after the menu is saved: the menu stays, its form stays open
  // with the refusal and the picker; closed — its row offers «Загрузить запись».
  await page.getByTestId('sip-menu-add').click();
  menu = page.getByTestId('sip-menu-form');
  await menu.getByTestId('sip-menu-name').fill('Ночной режим');
  await menu.getByTestId('sip-menu-prompt-file').setInputFiles({ name: 'notes.mp3', mimeType: 'text/plain', buffer: Buffer.from('not audio') });
  await menu.getByTestId('sip-menu-save').click();
  menu = page.getByTestId('sip-menu-form');
  await expect(menu.getByTestId('sip-menu-prompt-error')).toHaveText('Нужен свой файл MP3, WAV или OGG до 10 МБ и до 3 минут');
  await expect(menu.getByTestId('sip-menu-upload')).toHaveText('Загрузить запись');
  await expect(menu.getByRole('button', { name: 'Удалить меню' })).toBeVisible();
  await dropToasts(win);
  await menu.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-prompt-refused');
  await menu.getByRole('button', { name: 'Отмена' }).click();
  const night = page.getByTestId('sip-menu-row').filter({ hasText: 'Ночной режим' });
  await expect(night).toContainText('Нет записи');
  await checkpoint(shot, 'telephony-ivr-no-prompt');
  // The row's «Загрузить запись» opens the form and uploads there.
  await night.getByTestId('sip-menu-row-file').setInputFiles({ name: 'night.ogg', mimeType: 'audio/ogg', buffer: Buffer.alloc(4096, 1) });
  menu = page.getByTestId('sip-menu-form');
  await expect(menu.getByTestId('sip-menu-listen')).toBeVisible();
  await expect(menu.getByTestId('sip-menu-name')).toHaveValue('Ночной режим');
  file = menu.getByTestId('sip-menu-prompt-file');
  await expect(file).toHaveCount(1);
  await menu.getByRole('button', { name: 'Отмена' }).click();
  await dropToasts(win);

  await open();
  mock.seedSipExchange();
  mock.seedSipSchedule();
  page = await settingsPage(win, 'inbound');
  await expect(page.getByTestId('sip-group-row').filter({ hasText: 'Отдел продаж' })).toContainText('переадресация через 45 с');

  // ADR-0124: a new group rings until somebody answers (the fallback off); switched on — after
  // N seconds the call goes to another group / a person / a bot / a menu / hangs up.
  await page.getByTestId('sip-group-add').click();
  const group = page.getByTestId('sip-group-form');
  await group.getByTestId('sip-group-name').fill('Бухгалтерия');
  await group.getByTestId('sip-group-number').fill('1003');
  await group.getByTestId('sip-group-add-member').selectOption({ label: '102 · Вера Ким' });
  const fallback = group.getByTestId('sip-group-fallback');
  await expect(fallback).toContainText('пока кто-нибудь не ответит');
  await expect(group.getByTestId('sip-group-onfail')).toHaveCount(0);
  await fallback.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-group-fallback-off');
  await fallback.getByRole('switch', { name: 'Переадресация, если никто не ответил' }).click();
  await group.getByTestId('sip-group-fallback-sec').fill('20');
  await group.getByTestId('sip-group-onfail').selectOption({ label: '1001 · Отдел продаж' });
  await fallback.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-group-fallback');
  await group.getByRole('button', { name: 'Отмена' }).click();

  await page.getByTestId('sip-menu-row').filter({ hasText: 'Главное меню' }).getByRole('button', { name: 'Изменить' }).click();
  const form = page.getByTestId('sip-menu-form');
  await expect(form.getByTestId('sip-menu-listen')).toBeVisible();
  await expect(form.getByTestId('sip-menu-key-9')).toHaveValue('missing');
  await form.getByTestId('sip-menu-keys').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-menu-form');
  // ADR-0129: «Разрешить набор добавочного номера» on for the main menu.
  const dial = form.getByTestId('sip-menu-dial');
  await expect(dial.getByRole('switch', { name: 'Разрешить набор добавочного номера' })).toHaveAttribute('aria-checked', 'true');
  await dial.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-menu-dial');
  // ADR-0131: the recording notice of the main menu — ▶, its length, «Заменить» / «Удалить».
  const notice = form.getByTestId('sip-menu-notice');
  await expect(form.getByTestId('sip-menu-notice-listen')).toBeVisible();
  await expect(notice).toContainText('0:06');
  await notice.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-menu-notice');
  await form.getByRole('button', { name: 'Отмена' }).click();

  // ADR-0138 «Рабочие часы»: the summary, Monday's two intervals, the Friday night shift running
  // into Saturday, the Russian calendar, off hours → «Выходные» after a notice; then Tuesday gets
  // a second interval overlapping its 9:00–18:00 — refused before the save, under the day. The
  // form unfolds in the hours' card of «Входящие звонки» (CBF-314 R4).
  const hours = page.getByTestId('tel-flow-hours');
  await hours.getByTestId('tel-flow-edit').click();
  await hours.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await expect(page.getByTestId('tset-schedule-summary')).toContainText('Пн 9:00–13:00, 14:00–18:00; Вт–Чт 9:00–18:00; Пт 9:00–18:00, 22:00–2:00 · РФ календарь → Выходные');
  await expect(page.getByTestId('tset-day-1').getByTestId('tset-interval')).toHaveCount(2);
  await expect(page.getByTestId('tset-day-5').getByTestId('tset-interval-night')).toHaveText('до утра — Сб');
  await expect(page.getByTestId('tset-schedule-notice-listen')).toBeVisible();
  await checkpoint(shot, 'telephony-schedule');
  if (!DARK(theme)) return;
  const tue = page.getByTestId('tset-day-2');
  await tue.getByTestId('tset-interval-add').click();
  await tue.getByTestId('tset-interval-from').nth(1).fill('17:00');
  await tue.getByTestId('tset-interval-to').nth(1).fill('20:00');
  await expect(tue.getByTestId('tset-day-error')).toHaveText('Интервалы пересекаются — с учётом ночных смен');
  await expect(page.getByTestId('tset-schedule-save')).toBeDisabled();
  await tue.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-schedule-overlap');
  await page.getByTestId('tset-schedule-target').scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-schedule-off-hours');
});

// ADR-0117 step 2: an inbound call rings me — the number, «Входящий на номер · <группа>», the
// buttons; «Отклонить» closes it.
test('telephony-incoming', async ({ open, win, mock, shot }) => {
  await open();
  mock.ringSipInbound(IDS.users.anna, '+79161234567', 'Отдел продаж');
  const modal = win.getByTestId('sip-incoming');
  await expect(modal).toContainText('+7 916 123-45-67');
  await expect(modal).toContainText('Входящий на номер · Отдел продаж');
  await expect(modal.getByRole('button', { name: 'Принять' })).toBeFocused();
  await settle(win);
  await checkpoint(shot, 'telephony-incoming');
  await modal.getByRole('button', { name: 'Отклонить' }).click();
  await expect(modal).toHaveCount(0);

  // ADR-0132: the next call taken — the island's «Перевести» opens the picker (groups by their
  // number, colleagues with theirs, «Перевести на номер N» for digits); a pick rings Борис while I
  // stay on the call — «Переводим: Борис» with «Отменить перевод».
  mock.seedSipExchange();
  mock.ringSipInbound(IDS.users.anna, '+79161234567', 'Отдел продаж');
  await modal.getByRole('button', { name: 'Принять' }).click();
  const panel = win.getByRole('region', { name: 'Голосовое подключение' });
  await expect(panel).toContainText('Звонок · +7 916 123-45-67');
  await expect(panel).toContainText('Голос подключён', { timeout: 30_000 });
  const transfer = panel.getByTestId('sip-transfer');
  await expect(transfer).toBeVisible();
  await settle(win);
  await checkpoint(shot, 'telephony-in-call');
  await transfer.click();
  const picker = win.getByTestId('sip-transfer-picker');
  await expect(picker.getByRole('option', { name: /Отдел продаж/ })).toBeVisible();
  await expect(picker.getByRole('option', { name: /Борис/ })).toBeVisible();
  await checkpoint(shot, 'telephony-transfer-picker');
  await win.keyboard.type('105');
  await expect(picker.getByRole('option', { name: 'Перевести на номер 105' })).toBeVisible();
  await win.keyboard.press('Backspace');
  await win.keyboard.press('Backspace');
  await win.keyboard.press('Backspace');
  await picker.getByRole('option', { name: /Борис/ }).click();
  const ringing = panel.getByTestId('sip-transferring');
  await expect(ringing).toContainText('Переводим: Борис');
  await checkpoint(shot, 'telephony-transferring');
  await ringing.getByRole('button', { name: 'Отменить перевод' }).click();
  await expect(transfer).toBeVisible();
  await panel.getByRole('button', { name: 'Отключиться' }).click();
  await expect(panel).toHaveCount(0);

  // ADR-0133: a call taken while in a voice room parks the room - I stay in «Переговорка» for the
  // others, dimmed with a handset (Борис too, parked by his own call), and the island says «Комната:
  // Переговорка — на паузе» with «Выйти». The hang-up brings the room back without a reconnect.
  const sidebar = win.locator('aside').first();
  await sidebar.getByRole('button', { name: /Переговорка/ }).first().click();
  await win.getByRole('region', { name: 'Переговорка' }).getByRole('button', { name: 'Войти в голос', exact: true }).click();
  await expect(panel).toContainText('Голос подключён', { timeout: 30_000 });
  mock.setVoiceState({ userId: IDS.users.boris, roomId: IDS.rooms.meeting, onPhone: true });
  mock.ringSipInbound(IDS.users.anna, '+79161234567', 'Отдел продаж');
  await modal.getByRole('button', { name: 'Принять' }).click();
  await expect(panel).toContainText('Звонок · +7 916 123-45-67');
  await expect(panel).toContainText('Голос подключён', { timeout: 30_000 });
  const parked = panel.getByTestId('voice-parked');
  await expect(parked).toContainText('Комната: Переговорка — на паузе');
  await expect(sidebar.locator('li[data-on-phone]')).toHaveCount(2);
  await expect(sidebar.locator('li[data-on-phone] [data-voice-icon="on-phone"]')).toHaveCount(2);
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await settle(win);
  await checkpoint(shot, 'telephony-parked-room');
  await panel.getByRole('button', { name: 'Отключиться' }).click();
  await expect(panel).not.toContainText('Звонок ·');
  await expect(panel).toContainText('Голос подключён');
  await expect(parked).toHaveCount(0);
  await expect(sidebar.locator('li[data-on-phone]')).toHaveCount(1); // Борис is still on his call
});

// ADR-0137 «Телефония» (T3): the section on the rail — the tile with my missed calls, «Недавние»
// (a call ringing now, the day groups, a missed one in red, an outbound one to a company, a long
// name with a long company, a hidden number, an employee's phone), the detail of a call through
// the main menu, a group «по очереди» and a transfer (the floating panel at 960, its rings
// unfolded), a live call moving on through SIP_JOURNAL_ENTRY, the empty journal. The light theme
// takes the detail only.
test('telephony-section', async ({ open, win, mock, shot, theme }) => {
  await open();
  mock.seedSipExchange();
  mock.seedSipJournal();
  if (shot.viewport.width >= 1440) {
    // CBF-314 R2, the wide window (project telephony-dark-1440, this step only): the full table —
    // «Ждал» too — with the detail docked as a column beside it, nothing over the rows.
    await win.getByTestId('section-telephony').click();
    const wide = win.getByTestId('tel-recents');
    await wide.getByRole('button', { name: 'Звонок: Анна Петрова' }).click();
    await expect(win.getByTestId('tel-detail')).toHaveAttribute('data-placement', 'column');
    await expect(wide.getByTestId('tel-table-head')).toContainText('Ждал');
    await expect(wide.getByTestId('tel-row').filter({ hasText: 'Анна Петрова' })).toHaveAttribute('data-selected', 'true');
    await expect(win.getByTestId('tel-detail').getByTestId('tel-recording')).toContainText('6:20');
    await checkpoint(shot, 'telephony-recents-wide');
    return;
  }
  const tile = win.getByTestId('section-telephony');
  await expect(tile.getByTestId('section-telephony-count')).toHaveText('2');
  // The frame is about the rail: the room feed behind it settles its scroll on its own time.
  if (DARK(theme)) await checkpoint(shot, 'telephony-rail', { mask: [win.locator('[data-virtuoso-scroller]')] });
  await tile.click();
  const recents = win.getByTestId('tel-recents');
  await expect(recents.getByTestId('tel-group').first()).toHaveText('Сейчас');
  await expect(recents.getByTestId('tel-row').first()).toContainText('+7 916 700-11-22');
  // Looking at «Недавние» clears the badge (journal/seen).
  await expect(tile.getByTestId('section-telephony-count')).toHaveCount(0);
  // CBF-314 R2: a table — who, whom, direction, result, when, how long in one glance; at 960 (the
  // centre 648) without «Ждал»; the green handset on every row that can be called back.
  const missed = recents.getByTestId('tel-row').filter({ hasText: '+7 495 765-43-21' });
  await expect(missed.getByTestId('tel-row-result')).toHaveText('Пропущен');
  await expect(missed.getByTestId('tel-row-employee')).toHaveText('Отдел продаж');
  const lutik = recents.getByTestId('tel-row').filter({ hasText: 'ООО Лютик' });
  await expect(lutik.getByTestId('tel-row-result')).toHaveText('Состоялся');
  await expect(lutik.getByTestId('tel-row-employee')).toHaveText('Вы');
  await expect(lutik.getByTestId('tel-row-talk')).toHaveText('2:03');
  await expect(lutik.getByTestId('tel-row-call')).toBeVisible();
  await expect(recents.getByTestId('tel-table-head')).not.toContainText('Ждал');
  // CBF-314 R6: ▶ between «Итог» and the handset on the rows whose recording I may play.
  await expect(recents.getByTestId('tel-row').filter({ hasText: 'Анна Петрова' }).getByTestId('tel-row-rec')).toBeVisible();
  await expect(recents.getByTestId('tel-row').filter({ hasText: 'Константинопольский' }).getByTestId('tel-row-rec')).toBeVisible();
  await expect(lutik.getByTestId('tel-row-rec')).toHaveCount(0);
  await checkpoint(shot, 'telephony-recents');

  // «С записью»: only the two recorded calls (filter=recorded), the chip on.
  if (DARK(theme)) {
    await win.getByTestId('tel-chip-kind-recorded').click();
    await expect(win.getByTestId('tel-chip-kind-recorded')).toHaveAttribute('aria-checked', 'true');
    await expect(recents.getByTestId('tel-row')).toHaveCount(2);
    await expect(recents.getByTestId('tel-row').first()).toContainText('Анна Петрова');
    await checkpoint(shot, 'telephony-recents-recorded');
    await win.getByTestId('tel-chip-kind-all').click();
    await expect(recents.getByTestId('tel-row').first()).toContainText('+7 916 700-11-22');
  }

  // The keyboard: ↓ puts the cursor on the first row, Enter opens its detail (in the list's place
  // at 960, «‹ Звонки»), Esc returns to the list.
  await win.locator('body').press('ArrowDown');
  await expect(recents.getByTestId('tel-row').first()).toHaveAttribute('data-cursor', 'true');
  await win.locator('body').press('Enter');
  await expect(win.getByTestId('tel-detail')).toHaveAttribute('data-placement', 'replace');
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('tel-detail')).toHaveCount(0);

  // The detail: menu → key → «Отдел продаж» one by one → Анна answers → transfers to Борис.
  await recents.getByRole('button', { name: 'Звонок: Анна Петрова' }).click();
  const detail = win.getByTestId('tel-detail');
  await expect(detail).toHaveAttribute('data-placement', 'replace');
  await expect(detail.getByTestId('tel-detail-back')).toContainText('Звонки');
  await expect(detail.getByTestId('tel-detail-name')).toHaveText('Анна Петрова');
  // The recording (ADR-0131): the player card and «Открыть в Диске».
  await expect(detail.getByTestId('tel-recording')).toContainText('6:20');
  if (DARK(theme)) await checkpoint(shot, 'telephony-detail-recording');
  await expect(detail.getByTestId('tel-step')).toHaveCount(13);
  await detail.getByTestId('tel-step-rings').first().click();
  await expect(detail.getByTestId('tel-step-attempts').first()).toContainText('Вера Ким');
  await detail.getByTestId('tel-step').filter({ hasText: 'переводит' }).scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-detail-transfer');
  if (!DARK(theme)) return;
  await win.keyboard.press('Escape');
  await expect(detail).toHaveCount(0);

  // SIP_JOURNAL_ENTRY: the ringing call is answered (still «Сейчас»), then ends — it joins «Сегодня».
  mock.advanceSipJournal(undefined, IDS.users.boris);
  // The live row in the table's own columns: who talks under «Сотрудник», the state under «Итог».
  await expect(recents.getByTestId('tel-row').first().getByTestId('tel-row-employee')).toHaveText('Борис Петров');
  await expect(recents.getByTestId('tel-row').first().getByTestId('tel-row-result')).toHaveText('Разговор');
  mock.advanceSipJournal();
  await expect(recents.getByTestId('tel-group').first()).toHaveText('Сегодня');

  // Nothing yet.
  await open();
  mock.seedSipExchange();
  mock.seedSipJournal({ empty: true });
  await win.getByTestId('section-telephony').click();
  await expect(win.getByTestId('tel-empty')).toContainText('Звонков пока нет');
  await expect(win.getByTestId('tel-empty-call')).toBeVisible();
  await checkpoint(shot, 'telephony-recents-empty');
});

// ADR-0193 «Телефония» (CBF-314 R1): the working column — «Позвонить», «Звонки» · «Сейчас» ·
// «Сотрудники» · «Контакты», the settings door with its state; the field's matches in three groups
// («102»: Вера by her internal number first, a contact whose number has it — no trunk row for a
// short number), the keypad popover beside the column, a refused call's line under the field; «Сотрудники» (me first, number pills, states; a search with
// nothing found); the administrator's numbers (CBF-314 R5: the row's number menu, a taken number
// in Григорий's row, «Раздать номера…» — the preview, the run with 105 taken meanwhile —, «Номера
// без сотрудника и боты» with a bot's number); Вера without PLACE_CALLS — the number row is off.
// Light: the field, the list and the bulk preview.
test('telephony-frame', async ({ open, win, mock, shot, theme }) => {
  await open();
  mock.seedSipExchange();
  mock.seedSipJournal();
  mock.seedSipContacts();
  mock.seedSipActiveCalls();
  await win.getByTestId('section-telephony').click();
  const nav = win.getByTestId('tel-nav');
  await expect(nav).toHaveAttribute('data-mode', 'pages');
  await expect(nav.getByTestId('tel-settings-state')).toHaveText('Работает');
  await expect(nav.getByTestId('tel-live-count')).toHaveText(/^\d+$/);
  if (DARK(theme)) await checkpoint(shot, 'telephony-column');

  // CBF-314 R3 «Сейчас»: the board — «Ждут ответа» (the group ringing Борис and Вера, Анна Петрова in
  // the main menu) over «Разговаривают» (the long-named contact with Вера, the room's call), each with
  // its timer; at 960 «Перевести» is in «⋯». Dark: the row's menu, the masked board of a reader
  // without VIEW_JOURNALS, the empty board (the count goes, the page stays).
  await nav.getByTestId('tel-nav-now').click();
  const board = win.getByTestId('tel-live');
  await expect(board.getByTestId('tel-live-group-waiting').getByTestId('tel-live-row')).toHaveCount(2);
  await expect(board.getByTestId('tel-live-group-talking').getByTestId('tel-live-row')).toHaveCount(2);
  await expect(board.getByTestId('tel-live-row').filter({ hasText: 'Анна Петрова' }).getByTestId('tel-live-what')).toHaveText('Слушает меню «Главное меню»');
  const longRow = board.getByTestId('tel-live-row').filter({ hasText: 'Константин' });
  await expect(longRow.getByTestId('tel-live-what')).toContainText('Вера Ким');
  await expect(board.getByTestId('tel-live-total')).toHaveText('4 звонка');
  await expect(nav.getByTestId('tel-live-count')).toHaveText('4');
  await checkpoint(shot, 'telephony-live');
  if (DARK(theme)) {
    await longRow.getByTestId('tel-live-more').click();
    const menu = win.getByTestId('tel-live-menu');
    await expect(menu.getByTestId('tel-live-transfer-item')).toBeVisible();
    await expect(menu.getByTestId('tel-live-hangup')).toHaveText('Завершить звонок');
    await checkpoint(shot, 'telephony-live-menu');
    await win.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await win.mouse.move(400, 560);
    mock.setSipLiveMasked(true);
    await expect(board.getByTestId('tel-live-who').first()).toContainText('*****');
    await expect(board.getByText('Анна Петрова')).toHaveCount(0);
    await checkpoint(shot, 'telephony-live-masked');
    mock.seedSipActiveCalls({ empty: true });
    await expect(board.getByTestId('tel-live-empty')).toContainText('Сейчас никто не разговаривает');
    await expect(nav.getByTestId('tel-live-count')).toHaveCount(0);
    await checkpoint(shot, 'telephony-live-empty');
  }
  // Back to the R1 frames as they were: the calls live again, «Звонки» open.
  mock.seedSipActiveCalls();
  await nav.getByTestId('tel-nav-calls').click();
  await expect(nav.getByTestId('tel-live-count')).toHaveText('4');

  const field = win.getByTestId('tel-call-field');
  await field.click();
  await win.keyboard.type('102');
  const matches = win.getByTestId('tel-call-matches');
  await expect(matches.getByTestId('tel-match-person').first()).toContainText('Вера');
  await expect(matches.getByTestId('tel-match-contact').first()).toBeVisible();
  // 102 is Вера's internal number (and an emergency number outside): no trunk row for it.
  await expect(matches.getByTestId('tel-match-number')).toHaveCount(0);
  await expect(matches.getByTestId('tel-match-person').first()).toHaveAttribute('data-selected', 'true');
  await checkpoint(shot, 'telephony-call-field');
  if (DARK(theme)) {
    await win.getByTestId('tel-keypad-open').click();
    const pad = win.getByTestId('tel-keypad-popover');
    await pad.locator('[data-key="5"]').click();
    await expect(field).toHaveValue('1025');
    await checkpoint(shot, 'telephony-keypad');
    await win.keyboard.press('Escape');
    // A refused call (the hour's limit) says why under the field for 5 s, not in a toast.
    await field.fill('+7 999 000-04-29');
    await expect(win.getByTestId('tel-call-matches').getByTestId('tel-match-number')).toBeVisible();
    await win.keyboard.press('Enter');
    await expect(win.getByTestId('tel-call-error')).toContainText('Слишком много звонков');
    await expect(win.getByTestId('tel-call-popover')).toHaveCount(0);
    await checkpoint(shot, 'telephony-call-field-error');
  }
  await field.fill('');
  await win.keyboard.press('Escape');

  await nav.getByTestId('tel-nav-people').click();
  const people = win.getByTestId('tel-people');
  await expect(people.getByTestId('tel-person').first()).toHaveAttribute('data-self', 'true');
  await expect(people.getByTestId('tel-person').filter({ hasText: 'Борис' }).getByTestId('tel-person-ext')).toHaveText('101');
  await checkpoint(shot, 'telephony-people');

  // CBF-314 R5 — the administrator's numbers in «Сотрудники». Dark: the row's number menu; Григорий
  // (no number) gets 101 in his row — Борис has it, the row says so.
  const row = (name: string): Locator => people.getByTestId('tel-person').filter({ hasText: name });
  if (DARK(theme)) {
    await row('Борис').hover();
    await row('Борис').getByTestId('tel-person-more').click();
    const menu = win.getByTestId('tel-person-number-menu');
    await expect(menu.getByTestId('tel-person-num-noMenu')).toHaveAttribute('data-state', 'checked');
    await expect(menu.getByTestId('tel-person-num-unassign')).toHaveText('Снять номер');
    // The menu fits its longest item (no «…» on «Не набирается из голосового меню»).
    expect(await menu.getByTestId('tel-person-num-noMenu').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await checkpoint(shot, 'telephony-people-admin');
    await win.keyboard.press('Escape');
    await row('Григорий').getByTestId('tel-person-ext').click();
    const input = row('Григорий').getByTestId('tel-person-ext-input');
    await expect(input).toBeFocused();
    await input.fill('101');
    await win.keyboard.press('Enter');
    const refusal = row('Григорий').getByTestId('tel-person-ext-error');
    await expect(refusal).toHaveText('101 занят: Борис Петров');
    // The holder's name is read in full, not cut at the row's state column.
    expect(await refusal.evaluate((el) => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(people.getByTestId('tel-person-ext-input')).toHaveCount(1);
    // The field keeps the focus through the save (Esc below cancels in the field).
    await expect(input).toBeFocused();
    await checkpoint(shot, 'telephony-people-edit-conflict');
    await win.keyboard.press('Escape');
    await expect(people.getByTestId('tel-person-ext-input')).toHaveCount(0);
  }
  // Another administrator took 101 and 102 away: three people without a number — «Раздать номера…»
  // plans 104, 105, 106 (100–103 taken), nothing sent yet.
  mock.setSipNumber('101', '');
  mock.setSipNumber('102', '');
  await expect(row('Вера').getByTestId('tel-person-ext')).toHaveText('＋ номер');
  expect(await row('Вера').getByTestId('tel-person-ext').evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
  await people.getByTestId('tel-people-bulk').click();
  const bulk = win.getByTestId('tel-bulk');
  await expect(bulk).toHaveAttribute('data-phase', 'preview');
  await expect(bulk.getByTestId('tel-bulk-start')).toHaveValue('104');
  await expect(bulk.getByTestId('tel-bulk-number')).toHaveCount(3);
  await expect(win.getByTestId('tel-bulk-apply')).toHaveText('Назначить 3 номера');
  await checkpoint(shot, 'telephony-people-bulk-preview');
  if (!DARK(theme)) {
    await win.keyboard.press('Escape');
    return;
  }
  // 105 is taken meanwhile: its row says «уже занят», the others are given; «Повторить для 1».
  mock.setSipNumber('105', '');
  // For the spare block below: «Погода» joins with 200 (the run's refresh reads it).
  mock.seedBots();
  mock.setSipNumber('200', IDS.bots.weather, 'Прогноз');
  await win.getByTestId('tel-bulk-apply').click();
  await expect(bulk).toHaveAttribute('data-phase', 'done', { timeout: 10_000 });
  await expect(bulk.getByTestId('tel-bulk-summary')).toHaveText('Назначено 2, пропущено 1');
  await expect(bulk.locator('[data-testid="tel-bulk-row"][data-state="failed"]').getByTestId('tel-bulk-status')).toHaveText('уже занят');
  await expect(win.getByTestId('tel-bulk-retry')).toHaveText('Повторить для 1');
  await checkpoint(shot, 'telephony-people-bulk-result');
  await win.getByTestId('tel-bulk-done').click();
  await expect(bulk).toHaveCount(0);
  // «Номера без сотрудника и боты» at the list's foot: 101 102 103 105 unassigned, «Погода» on 200.
  const spare = people.getByTestId('tel-spare');
  await expect(async () => {
    await people.locator('[data-virtuoso-scroller]').evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(spare.getByTestId('tel-spare-row')).toHaveCount(5, { timeout: 1000 });
  }).toPass();
  await spare.scrollIntoViewIfNeeded();
  await checkpoint(shot, 'telephony-people-spare');
  await people.locator('[data-virtuoso-scroller]').evaluate((el) => el.scrollTo(0, 0));

  await people.getByTestId('tel-people-search').fill('Щ');
  await expect(people.getByTestId('tel-people-empty')).toContainText('Никого не найдено');
  await checkpoint(shot, 'telephony-people-search-empty');

  // Вера: a member with an internal number and without PLACE_CALLS.
  await open({ auth: 'out' });
  await login(win, 'vera@calaba.test');
  await expect(win.locator('aside').first()).toBeVisible({ timeout: 30_000 });
  mock.seedSipExchange();
  mock.seedSipContacts();
  await win.getByTestId('section-telephony').click();
  await expect(win.getByTestId('tel-settings-door')).toHaveCount(0);
  await expect(win.getByTestId('tel-nav-now')).toHaveCount(0);
  await win.getByTestId('tel-call-field').click();
  await win.keyboard.type('84951234567');
  await expect(win.getByTestId('tel-match-no-place')).toContainText('Звонить на городские номера вам нельзя');
  await checkpoint(shot, 'telephony-call-field-no-rights');
  // The worker's app stays signed in between tests: back to the owner.
  await open({ auth: 'out' });
  await login(win);
  await expect(win.locator('aside').first()).toBeVisible({ timeout: 30_000 });
});

// ADR-0137 «Телефония» (T4) on the desktop: «Контакты» (the list by letters, the card in the
// floating panel at 960, the form, the CSV import preview), «Позвонить» (a number typed into the
// column's field, its contact first, Enter), the personal call — «Набираем…» in the island, then the
// tone keypad — and an inbound call from a contact (its name, company and number). The light
// theme takes the card and the inbound call.
test('telephony-contacts', async ({ open, win, mock, shot, theme }) => {
  await open();
  mock.seedSipExchange();
  mock.seedSipJournal();
  mock.seedSipContacts();
  await win.getByTestId('section-telephony').click();
  await win.getByTestId('tel-nav-contacts').click();
  const page = win.getByTestId('telc-page');
  await expect(page.getByTestId('telc-letter').first()).toHaveText('А');
  if (DARK(theme)) await checkpoint(shot, 'telephony-contacts');
  await page.getByRole('button', { name: 'Анна Петрова', exact: true }).click();
  const card = win.getByTestId('telc-card');
  await expect(card.getByTestId('telc-number')).toHaveCount(3);
  await expect(card.getByTestId('telc-call').first()).toBeVisible();
  await checkpoint(shot, 'telephony-contact-card');
  if (DARK(theme)) {
    await card.getByTestId('telc-card-edit').click();
    const form = win.getByRole('dialog');
    await expect(form.getByTestId('telc-f-number')).toHaveCount(3);
    await checkpoint(shot, 'telephony-contact-form');
    await form.getByRole('button', { name: 'Отмена' }).click();
    await expect(form).toHaveCount(0);
    await win.keyboard.press('Escape');
    // «…» → «Импорт CSV»: a file → the preview with its skips.
    await page.getByTestId('telc-more').click();
    await win.getByTestId('telc-import-open').click();
    await win.getByTestId('telc-import-file').setInputFiles({
      name: 'contacts.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('Имя;Компания;Телефон;Заметка\nИрина Белова;ООО Лютик;8 916 000-11-22;\nДубль Анны;;+7 916 123-45-67;\n;;+7 916 000-99-88;\nПётр;;доб. 12;\n'),
    });
    await expect(win.getByTestId('telc-import-preview')).toContainText('Будет добавлено: 1');
    await checkpoint(shot, 'telephony-import-preview');
    await win.keyboard.press('Escape');
  }

  // «Позвонить» (ADR-0193): the number typed into the column's field; the contact of the number
  // is the first match, Enter calls it.
  const field = win.getByTestId('tel-call-field');
  await field.click();
  await win.keyboard.type('89161234567');
  await expect(win.getByTestId('tel-call-matches').getByTestId('tel-match-contact').first()).toContainText('Анна Петрова');
  if (DARK(theme)) {
    // Enter calls: the island says «Набираем…» until the answer, then «Клавиатура» sends tones.
    await win.keyboard.press('Enter');
    const panel = win.getByRole('region', { name: 'Голосовое подключение' });
    await expect(panel).toContainText('Звонок · Анна Петрова (ООО Ромашка)');
    await expect(panel.getByTestId('voice-phase')).toHaveText('Набираем…');
    await checkpoint(shot, 'telephony-calling');
    mock.advanceSipPersonal();
    await expect(panel.getByTestId('voice-phase')).toHaveText('Голос подключён', { timeout: 30_000 });
    await panel.getByTestId('dtmf-open').click();
    const pad = win.getByTestId('dtmf-pad');
    for (const k of '12#') await pad.locator(`[data-key="${k}"]`).click();
    await expect(win.getByTestId('dtmf-typed')).toHaveText('12#');
    await checkpoint(shot, 'telephony-dtmf');
    await win.keyboard.press('Escape');
    await panel.getByRole('button', { name: 'Отключиться' }).click();
    await expect(panel).toHaveCount(0);
  }

  // An inbound call from a contact's number: the name big, the company, the number under them.
  mock.ringSipInbound(IDS.users.anna, '+79161234567', 'Отдел продаж');
  const ring = win.getByTestId('sip-incoming');
  await expect(ring.getByTestId('call-sheet-title')).toHaveText('Анна Петрова');
  await expect(ring).toContainText('ООО Ромашка');
  await expect(ring).toContainText('+7 916 123-45-67');
  await checkpoint(shot, 'telephony-incoming-contact');
});

// ADR-0046 addendum «Тональный набор»: a voice room's phone line. «Позвонить на номер» keeps
// «доб. 101» after the masked number; the line rings without «Клавиатура», answers with «доб. 101»
// in the room's list and «Клавиатура» left of «Завершить» — the shared tone pad beside the row,
// «Тоновый набор: <number> доб. 101» on top, the keys pressed. Dark: all; light: the keypad.
test('telephony-room-call', async ({ open, win, mock, shot, theme }) => {
  await open();
  mock.seedSipExchange();
  const sidebar = win.locator('aside').first();
  await sidebar.getByRole('button', { name: /Переговорка/ }).first().click();
  await win.getByRole('region', { name: 'Переговорка' }).getByRole('button', { name: 'Войти в голос', exact: true }).click();
  const panel = win.getByRole('region', { name: 'Голосовое подключение' });
  await expect(panel).toContainText('Голос подключён', { timeout: 30_000 });

  await win.getByTestId('sip-dial').click();
  const field = win.getByTestId('sip-number');
  await expect(field).toBeFocused();
  await win.keyboard.type('+74951234567 доб. 101');
  await expect(field).toHaveValue('+7 495 123-45-67 доб. 101');
  if (DARK(theme)) await checkpoint(shot, 'telephony-room-dial-ext');
  await win.keyboard.press('Enter');
  const row = sidebar.getByTestId('sip-call-row');
  await expect(row).toHaveAttribute('data-status', 'dialing');
  await expect(row.getByTestId('sip-call-ext')).toHaveText('· доб. 101');
  await expect(panel.getByTestId('sip-keypad')).toHaveCount(0); // not while it rings

  mock.setSipCallStatus(mock.liveSipCallOf(IDS.rooms.meeting), SipCallStatus.ACTIVE);
  await expect(row).toHaveAttribute('data-status', 'active');
  await expect(row).toHaveAttribute('aria-label', 'Телефон +7 495 123-45-67 доб. 101');
  const keys = panel.getByTestId('sip-keypad');
  await expect(keys).toHaveText('Клавиатура');
  await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  // At 600 px the island covers the list's foot: the row to the top of the list.
  await row.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await settle(win);
  if (DARK(theme)) await checkpoint(shot, 'telephony-room-call-row', { mask: [row.getByTestId('sip-status')] });

  await keys.click();
  const sheet = win.getByTestId('sip-keypad-popover');
  await expect(sheet.getByTestId('dtmf-for')).toHaveText('Тоновый набор: +7 495 123-45-67 доб. 101');
  for (const k of '2#') await sheet.locator(`[data-key="${k}"]`).click();
  await expect(sheet.getByTestId('dtmf-typed')).toHaveText('2#');
  await checkpoint(shot, 'telephony-room-keypad');
  await win.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await panel.getByRole('button', { name: 'Отключиться' }).click();
});

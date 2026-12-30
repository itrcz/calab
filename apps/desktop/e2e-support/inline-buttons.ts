import { create } from '@bufbuild/protobuf';
import { InlineButtonKind, InlineKeyboardSchema, type Message } from '@calaba/protocol';
import { IDS, type MockServer } from './mock-server';

/** A public, author-bound bot draft shared by the desktop/mobile/behaviour checks. */
export function seedInlineButtons(mock: MockServer): Message {
  mock.seedBots();
  const m = mock.injectMessage({ roomId: IDS.rooms.general, authorId: IDS.bots.deploy, content: 'Черновик готов. Подтвердите действие или предложите правки.' });
  m.inlineKeyboard = create(InlineKeyboardSchema, {
    allowedUserIds: [IDS.users.anna],
    rows: [{ buttons: [
      { id: 'confirm', label: 'Подтвердить', data: 'draft:v1' },
      { id: 'revise', label: 'Изменить' },
    ] }, { buttons: [{ id: 'unavailable', label: 'Недоступно', disabled: true }] }],
  });
  m.keyboardRevision = 1n;
  mock.dispatch({ event: { case: 'messageUpdate', value: { workspaceId: IDS.workspaces.main, message: m } } });
  return m;
}

export const LETTER = 'Добрый день, Вера!\n\nОтправляем договор на согласование, срок — до пятницы.\n\nС уважением, команда Calab';
export const LONG_LETTER = [LETTER, ...Array.from({ length: 6 }, (_, i) => `${i + 1}. Условие договора, которое стоит проверить до подписания.`)].join('\n\n');

/** A letter draft with «insert text» buttons (ADR-0201) in a room or a task's comments; the bots are seeded by the caller. */
export function seedInsertText(mock: MockServer, roomId: string): Message {
  const m = mock.injectMessage({ roomId, authorId: IDS.bots.deploy, content: `Черновик письма:\n\n${LETTER}` });
  m.inlineKeyboard = create(InlineKeyboardSchema, {
    allowedUserIds: [IDS.users.anna],
    rows: [
      { buttons: [{ id: 'send', label: 'Отправить', data: 'letter:v1' }, { id: 'fix', label: 'Поправить', data: 'letter:v1', kind: InlineButtonKind.INSERT_TEXT, text: LETTER }] },
      { buttons: [{ id: 'full', label: 'Поправить полную версию', kind: InlineButtonKind.INSERT_TEXT, text: LONG_LETTER }] },
    ],
  });
  reviseKeyboard(mock, m);
  return m;
}

/** The bot edits the message: a new keyboard revision, its buttons are live again. */
export function reviseKeyboard(mock: MockServer, m: Message): void {
  m.keyboardRevision += 1n;
  mock.dispatch({ event: { case: 'messageUpdate', value: { workspaceId: IDS.workspaces.main, message: m } } });
}

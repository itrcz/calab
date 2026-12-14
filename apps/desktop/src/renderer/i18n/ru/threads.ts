/**
 * Russian UI strings — message threads (ADR-0192). Same rules as ru.ts: flat dotted keys,
 * `{param}` placeholders, short, verb-first, no exclamation marks (docs/08).
 */
export const ruThreads = {
  'thread.title': 'Тред',
  'thread.replies': { one: '{n} ответ', few: '{n} ответа', many: '{n} ответов', other: '{n} ответа' },
  'thread.open': 'Открыть тред',
  'thread.reply': 'Ответить в треде',
  'thread.close': 'Закрыть тред',
  'thread.alsoRoom': 'Также отправить в {room}',
  'thread.alsoDm': 'Также отправить в ЛС',
  'thread.alsoQuoteBlocked': 'Цитата из треда не уходит в комнату',
  'thread.empty': 'Ответов пока нет',
  'thread.emptyHint': 'Ответ увидят все, кто открыл тред',
  'thread.deleted': 'Сообщение удалено',
  'thread.loadFailed': 'Не удалось загрузить тред',
  'thread.placeholder': 'Ответить в треде…',
  'thread.inThread': 'Ответ в треде',
  'thread.lastReply': 'Последний ответ {time}',
  'thread.err.unavailable': 'Тред недоступен',
  'thread.err.full': 'В треде уже 10 000 ответов',
  'thread.err.quote': 'Цитировать можно только сообщения этого треда',
} as const;

import type { ruThreads } from '../ru/threads';
import type { DictShape } from '../types';

/** German UI strings — message threads (ADR-0192). */
export const deThreads: DictShape<typeof ruThreads> = {
  'thread.title': 'Thread',
  'thread.replies': { one: '{n} Antwort', other: '{n} Antworten' },
  'thread.open': 'Thread öffnen',
  'thread.reply': 'Im Thread antworten',
  'thread.close': 'Thread schließen',
  'thread.alsoRoom': 'Auch an {room} senden',
  'thread.alsoDm': 'Auch in den Chat senden',
  'thread.alsoQuoteBlocked': 'Ein Zitat aus dem Thread kann nicht in den Raum gehen',
  'thread.empty': 'Noch keine Antworten',
  'thread.emptyHint': 'Alle, die den Thread öffnen, sehen deine Antwort',
  'thread.deleted': 'Nachricht gelöscht',
  'thread.loadFailed': 'Thread konnte nicht geladen werden',
  'thread.placeholder': 'Im Thread antworten…',
  'thread.inThread': 'Antwort im Thread',
  'thread.lastReply': 'Letzte Antwort {time}',
  'thread.err.unavailable': 'Der Thread ist nicht verfügbar',
  'thread.err.full': 'Der Thread hat bereits 10.000 Antworten',
  'thread.err.quote': 'Zitiert werden können nur Nachrichten dieses Threads',
};

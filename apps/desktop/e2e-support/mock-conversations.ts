import { ConversationAccess, ConversationStatus, RemarkStatus } from '@calaba/protocol';

/**
 * «Переговоры» of the mock (ADR-0181 stage 3c): a fixed archive of one voice room — the shapes of
 * the real server's answers (GET /api/rooms/{id}/conversations, GET /api/conversations/{id},
 * search type=conversations). The access of each conversation is part of the fixture (the real
 * rule is the server's and is tested there): one read in full, one going on, one heard in part,
 * one seen as times only.
 */

export interface MockRemark {
  id: string;
  userId: string;
  name: string;
  atMs: number;
  durationMs: number;
  text: string;
  status: RemarkStatus;
  hasAudio: boolean;
  /** Hidden (ADR-0200 §7): who and when; `text` stays here and goes out only by …/hidden. */
  hidden?: { by: string; byName: string; atMs: number };
}

export interface MockConversation {
  id: string;
  workspaceId: string;
  roomId: string;
  startedAtMs: number;
  endedAtMs: number | null;
  speechMs: number;
  status: ConversationStatus;
  access: ConversationAccess;
  participants: string[];
  summary: string;
  audioDeleted: boolean;
  remarks: MockRemark[];
}

const MIN = 60_000;

/** The archive of `roomId` around `nowMs`: ids are stable (cv-1…, rm-1-1…). */
export function conversationFixtures(workspaceId: string, roomId: string, nowMs: number, people: { anna: string; boris: string; vera: string }): MockConversation[] {
  // Offsets from «now» (the visual clock: 15 Jan 13:30 MSK) — today 10:05 and 13:12, yesterday 16:40 and 11:00 in any zone of the run.
  const ago = (h: number, m: number): number => nowMs - (h * 60 + m) * MIN;
  const name = { [people.anna]: 'Анна Смирнова', [people.boris]: 'Борис Петров', [people.vera]: 'Вера Ким' };
  const remark = (conv: number, i: number, userId: string, atMs: number, text: string, status = RemarkStatus.DONE): MockRemark => ({
    id: `rm-${conv}-${i}`,
    userId,
    name: name[userId] ?? '',
    atMs,
    durationMs: 6000,
    text,
    status,
    hasAudio: true,
  });
  const a = ago(3, 25);
  const b = ago(0, 18);
  const c = ago(20, 50);
  const d = ago(26, 30);
  return [
    {
      id: 'cv-2',
      workspaceId,
      roomId,
      startedAtMs: b,
      endedAtMs: null,
      speechMs: 4 * MIN,
      status: ConversationStatus.OPEN,
      access: ConversationAccess.FULL,
      participants: [people.anna, people.vera],
      summary: '',
      audioDeleted: false,
      remarks: [
        remark(2, 1, people.vera, b, 'Аня, у тебя есть минута? Хочу показать макет онбординга.'),
        remark(2, 2, people.anna, b + 30_000, 'Да, давай, показывай экран.'),
        remark(2, 3, people.vera, b + 4 * MIN, '', RemarkStatus.PENDING),
      ],
    },
    {
      id: 'cv-1',
      workspaceId,
      roomId,
      startedAtMs: a,
      endedAtMs: a + 42 * MIN,
      speechMs: 27 * MIN,
      status: ConversationStatus.DONE,
      access: ConversationAccess.FULL,
      participants: [people.anna, people.boris, people.vera],
      summary:
        'Планёрка по релизу 4.34: решили выпустить в пятницу после проверки миграции на стенде.\n• Борис — прогнать миграцию на копии базы до четверга.\n• Вера — обновить скриншоты в сторе.\n• Анна — написать «Коротко» в CHANGELOG.',
      audioDeleted: false,
      remarks: [
        remark(1, 1, people.anna, a, 'Начинаем планёрку по релизу. Главный вопрос — когда выпускаем 4.34.'),
        {
          ...remark(1, 2, people.boris, a + 2 * MIN, 'Миграция готова, но я хочу прогнать её на копии продовой базы, там двести миллионов строк.'),
          hidden: { by: people.boris, byName: 'Борис Петров', atMs: a + 50 * MIN },
        },
        remark(1, 3, people.vera, a + 5 * MIN, 'Скриншоты в сторе устарели, обновлю их к пятнице.'),
        remark(1, 4, people.anna, a + 9 * MIN, 'Тогда выпускаем релиз в пятницу, если миграция пройдёт на стенде.'),
        remark(1, 5, people.boris, a + 20 * MIN, 'Прогоню до четверга и отпишусь в канале релиза.'),
        remark(1, 6, people.anna, a + 41 * MIN, 'Отлично, я напишу «Коротко» в CHANGELOG. Всем спасибо.'),
      ],
    },
    {
      id: 'cv-3',
      workspaceId,
      roomId,
      // Heard in part (ADR-0181 §6.4): the bounds of the two remarks heard, no status.
      startedAtMs: c + 31 * MIN,
      endedAtMs: c + 33 * MIN + 6000,
      speechMs: 12_000,
      status: ConversationStatus.UNSPECIFIED,
      access: ConversationAccess.PARTIAL,
      participants: [people.anna, people.boris],
      summary: '',
      audioDeleted: false,
      remarks: [
        remark(3, 1, people.boris, c + 31 * MIN, 'Про релиз: я бы не трогал схему поиска до следующей недели.'),
        remark(3, 2, people.anna, c + 33 * MIN, 'Согласна, переносим индексы в 4.35.'),
      ],
    },
    {
      id: 'cv-4',
      workspaceId,
      roomId,
      startedAtMs: d,
      endedAtMs: d + 12 * MIN,
      speechMs: 6 * MIN,
      status: ConversationStatus.DONE,
      access: ConversationAccess.TIMES,
      participants: [],
      summary: '',
      audioDeleted: false,
      remarks: [],
    },
  ];
}

/** The conversation's remarks the caller reads (none for TIMES). */
export function readableRemarks(c: MockConversation): MockRemark[] {
  return c.access === ConversationAccess.TIMES ? [] : c.remarks;
}

/** Search over the archive like the server: remarks with the text (case-insensitive), newest first; without text — the readable conversations. */
export function searchConversations(
  all: readonly MockConversation[],
  f: { q: string; room: string; fromMs: number | null; toMs: number | null; person: string },
): Array<{ conv: MockConversation; remark: MockRemark | null }> {
  const inRange = (ms: number): boolean => (f.fromMs === null || ms >= f.fromMs) && (f.toMs === null || ms < f.toMs);
  const rooms = all.filter((c) => !f.room || c.roomId === f.room);
  const q = f.q.trim().toLowerCase();
  if (!q) {
    return rooms
      .filter((c) => c.access !== ConversationAccess.TIMES && inRange(c.startedAtMs) && (!f.person || c.participants.includes(f.person)))
      .sort((x, y) => y.startedAtMs - x.startedAtMs)
      .map((conv) => ({ conv, remark: null }));
  }
  return rooms
    .flatMap((conv) => readableRemarks(conv).map((remark) => ({ conv, remark })))
    .filter(({ conv, remark }) => !remark.hidden && remark.text.toLowerCase().includes(q) && inRange(remark.atMs) && (!f.person || remark.userId === f.person || conv.participants.includes(f.person)))
    .sort((x, y) => y.remark.atMs - x.remark.atMs);
}

import { describe, expect, it } from 'vitest';
import {
  EVENT_DESCRIPTION_MAX,
  TASK_DESCRIPTION_MAX,
  fromMessageActions,
  fromMessageLabels,
  meetingDescriptionFromMessage,
  taskDraftFromMessage,
  titleFromMessage,
  type DraftLabels,
  type MenuFacts,
  type MessageSource,
} from './fromMessage';

const LINK = 'https://app.example.test/m/r1/m1';
const src = (text: string, more: Partial<MessageSource> = {}): MessageSource => ({ text, authorName: 'Анна', when: '15 дек. 2026, 14:30', link: LINK, hasFiles: false, ...more });
const L: DraftLabels = { link: 'Сообщение', linkFiles: 'Сообщение с вложениями', untitled: 'Сообщение от Анна', byline: 'Анна, 15 дек. 2026, 14:30' };

describe('titleFromMessage', () => {
  it('takes the first non-empty line as plain text', () => {
    expect(titleFromMessage('\n\n**Починить** экспорт в `CSV`\nвторая строка')).toBe('Починить экспорт в CSV');
    expect(titleFromMessage('> цитата\nдальше')).toBe('цитата');
    expect(titleFromMessage('- пункт списка')).toBe('пункт списка');
    expect(titleFromMessage('```\ncode\n```')).toBe('code');
  });
  it('drops mentions', () => {
    expect(titleFromMessage('@0d6f1c62-1111-4222-8333-944445555666 глянь отчёт')).toBe('глянь отчёт');
    expect(titleFromMessage('@&0d6f1c62-1111-4222-8333-944445555666 глянь отчёт')).toBe('глянь отчёт');
  });
  it('a link keeps its text, a bare address stays', () => {
    expect(titleFromMessage('см. [макет](https://figma.test/x?a=1) **срочно**')).toBe('см. макет срочно');
    expect(titleFromMessage('https://a.test/b')).toBe('https://a.test/b');
  });
  it('trims to 200 characters with an ellipsis', () => {
    const t = titleFromMessage('а'.repeat(300));
    expect(t).toHaveLength(200);
    expect(t.endsWith('…')).toBe(true);
  });
});

describe('taskDraftFromMessage', () => {
  it('keeps the text as written, then the byline and the link', () => {
    const text = 'План:\n- первое\n- [сайт](https://x.test)\n\n```\ngo test ./...\n```';
    const d = taskDraftFromMessage(src(text), L);
    expect(d.title).toBe('План:');
    expect(d.description).toBe(`${text}\n\nАнна, 15 дек. 2026, 14:30 · [Сообщение](${LINK})`);
  });
  it('a message with only an attachment: the author in the title, the link says attachments', () => {
    const d = taskDraftFromMessage(src('', { hasFiles: true }), L);
    expect(d.title).toBe('Сообщение от Анна');
    expect(d.description).toBe(`Анна, 15 дек. 2026, 14:30 · [Сообщение с вложениями](${LINK})`);
  });
  it('no link: the byline alone', () => {
    expect(taskDraftFromMessage(src('x', { link: '' }), L).description).toBe('x\n\nАнна, 15 дек. 2026, 14:30');
  });
  it('a fragment (stage 2) replaces the text, the byline and link stay', () => {
    const d = taskDraftFromMessage(src('один\nдва\nтри'), L, ' два ');
    expect(d.title).toBe('два');
    expect(d.description).toBe(`два\n\nАнна, 15 дек. 2026, 14:30 · [Сообщение](${LINK})`);
  });
  it('a formatted fragment keeps its markup; the title is its first line as plain text', () => {
    const part = '- [макет](https://figma.test/x) к **пятнице**\n- `make gen`';
    const d = taskDraftFromMessage(src(`План:\n${part}\n- третье`), L, part);
    expect(d.title).toBe('макет к пятнице');
    expect(d.description).toBe(`${part}\n\nАнна, 15 дек. 2026, 14:30 · [Сообщение](${LINK})`);
    expect(d.description).not.toContain('третье');
  });
  it('a long text is cut so the description fits the limit with its link', () => {
    const d = taskDraftFromMessage(src('б'.repeat(TASK_DESCRIPTION_MAX + 50)), L);
    expect(d.description.length).toBeLessThanOrEqual(TASK_DESCRIPTION_MAX);
    expect(d.description.endsWith(`[Сообщение](${LINK})`)).toBe(true);
    expect(d.description).toContain('…\n\n');
  });
});

describe('meetingDescriptionFromMessage', () => {
  it('quotes every line and ends with the link', () => {
    expect(meetingDescriptionFromMessage(src('созвон?\n\nзавтра'), L)).toBe(`> созвон?\n>\n> завтра\n\nАнна, 15 дек. 2026, 14:30 · [Сообщение](${LINK})`);
  });
  it('a fragment: only it is quoted', () => {
    expect(meetingDescriptionFromMessage(src('один\nдва\nтри'), L, 'два\nтри')).toBe(`> два\n> три\n\nАнна, 15 дек. 2026, 14:30 · [Сообщение](${LINK})`);
  });
  it('fits the event limit', () => {
    expect(meetingDescriptionFromMessage(src('в'.repeat(9000)), L).length).toBeLessThanOrEqual(EVENT_DESCRIPTION_MAX);
  });
});

describe('fromMessageActions', () => {
  const base: MenuFacts = { sent: true, system: false, own: false, hasText: true, hasFiles: false, canCreateTask: true, canCreateEvent: true, authorInvitable: true };
  it('both items for a colleague’s message', () => {
    expect(fromMessageActions(base)).toEqual({ task: true, meeting: true });
  });
  it('my own message: a task, no meeting with myself', () => {
    expect(fromMessageActions({ ...base, own: true })).toEqual({ task: true, meeting: false });
  });
  it('nothing on a pending or a system message', () => {
    expect(fromMessageActions({ ...base, sent: false })).toEqual({ task: false, meeting: false });
    expect(fromMessageActions({ ...base, system: true })).toEqual({ task: false, meeting: false });
  });
  it('a task needs a board that takes tasks and something to take', () => {
    expect(fromMessageActions({ ...base, canCreateTask: false }).task).toBe(false);
    expect(fromMessageActions({ ...base, hasText: false }).task).toBe(false);
    expect(fromMessageActions({ ...base, hasText: false, hasFiles: true }).task).toBe(true);
  });
  it('a meeting needs the calendar and an invitable author (not a bot or a guest)', () => {
    expect(fromMessageActions({ ...base, canCreateEvent: false }).meeting).toBe(false);
    expect(fromMessageActions({ ...base, authorInvitable: false }).meeting).toBe(false);
  });
});

describe('fromMessageLabels', () => {
  it('the «…фрагмента» pair only with a fragment', () => {
    expect(fromMessageLabels(false)).toEqual({ task: 'boards.fromMessage', meeting: 'cal.fromMessage' });
    expect(fromMessageLabels(true)).toEqual({ task: 'boards.fromFragment', meeting: 'cal.fromFragment' });
  });
});

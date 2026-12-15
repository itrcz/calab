/**
 * «Создать задачу» / «Назначить встречу» from a message (CBF-312, ADR-0195): the forms' prefill and
 * the menu's rules. Pure (unit-tested in fromMessage.test.ts); services/fromMessage.ts reads the
 * stores and opens the forms. Stage 2 («из выделенного фрагмента») passes `fragment`: the text taken
 * instead of the whole message — the byline and the link stay the message's.
 */
import type { MessageKey } from '../i18n/types';

/** The message as the builders need it (the caller formats the date and resolves the names). */
export interface MessageSource {
  /** Wire text: markdown-lite with `@<user_id>` mentions — the task description's dialect too. */
  text: string;
  authorName: string;
  /** The message's date and time, formatted for the reader. */
  when: string;
  /** The message's deep link (`/m/<room>/<msg>`, a task comment: the task's `/t/<KEY>`); '' = none. */
  link: string;
  /** The message has attachments: they are not copied, the link leads to them. */
  hasFiles: boolean;
}

/** The texts the builders write, already in the reader's language (i18n `boards.fromMessage.*`). */
export interface DraftLabels {
  /** The link's text («Сообщение»). */
  link: string;
  /** The link's text when the message has attachments («Сообщение с вложениями»). */
  linkFiles: string;
  /** The title of a message without text («Сообщение от {name}»), the name filled in. */
  untitled: string;
  /** «{name}, {when}», filled in. */
  byline: string;
}

export interface TaskDraft {
  title: string;
  description: string;
}

/** The server's limits (CreateTaskRequest.title ≤ 200, description ≤ 20 000; an event's ≤ 4 000). */
export const TITLE_MAX = 200;
export const TASK_DESCRIPTION_MAX = 20_000;
export const EVENT_DESCRIPTION_MAX = 4_000;

/** The first line of a message as a title: plain text (no quote / heading / list marks, mentions, emphasis, link addresses), ≤ 200. */
export function titleFromMessage(text: string): string {
  const line =
    text
      .split('\n')
      .map((l) => l.replace(/^\s*(?:>+|#+|[-*]\s)\s*/, '').trim())
      .find((l) => l && !/^```/.test(l)) ?? '';
  const plain = line
    .replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, '$1')
    .replace(/<?@&?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}>?/gi, '')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > TITLE_MAX ? `${plain.slice(0, TITLE_MAX - 1)}…` : plain;
}

/** «Имя, дата · [Сообщение](ссылка)»: who wrote it, when, and the way back to it. */
function footer(src: MessageSource, l: DraftLabels): string {
  const label = src.hasFiles ? l.linkFiles : l.link;
  return src.link ? `${l.byline} · [${label}](${src.link})` : l.byline;
}

/** `body` cut so that `body + sep + tail` fits `max` (an ellipsis marks the cut). */
function fit(body: string, tail: string, max: number): string {
  const room = max - tail.length - 2;
  if (body.length <= room) return body;
  return room > 1 ? `${body.slice(0, room - 1).trimEnd()}…` : '';
}

/**
 * The create-task form's prefill: the title is the first line (≤ 200), the description the text as
 * written (lists, links, code — one markdown dialect with messages), then the author, the date and
 * the link. Attachments are not copied: the link leads to them.
 */
export function taskDraftFromMessage(src: MessageSource, labels: DraftLabels, fragment?: string): TaskDraft {
  const body = (fragment ?? src.text).trim();
  const tail = footer(src, labels);
  const text = fit(body, tail, TASK_DESCRIPTION_MAX);
  return {
    title: titleFromMessage(body) || labels.untitled.slice(0, TITLE_MAX),
    description: text ? `${text}\n\n${tail}` : tail,
  };
}

/** The meeting form's description: the message quoted, then the author, the date and the link. */
export function meetingDescriptionFromMessage(src: MessageSource, labels: DraftLabels, fragment?: string): string {
  const body = (fragment ?? src.text).trim();
  const tail = footer(src, labels);
  const quoted = body
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n');
  const text = fit(quoted, tail, EVENT_DESCRIPTION_MAX);
  return text ? `${text}\n\n${tail}` : tail;
}

/** What the menu knows about a message when it opens. */
export interface MenuFacts {
  /** Delivered (not pending / failed). */
  sent: boolean;
  system: boolean;
  own: boolean;
  hasText: boolean;
  hasFiles: boolean;
  /** Some board of the context's workspace takes new tasks from the viewer (CREATE_TASKS). */
  canCreateTask: boolean;
  /** The viewer may create meetings there (a member, not a guest). */
  canCreateEvent: boolean;
  /** The author can be invited: a member of that workspace, not a guest, not a bot. */
  authorInvitable: boolean;
}

/**
 * Which of the two items the menu shows. The server checks everything again (CREATE_TASKS, the
 * message's visibility, the attendees); this only hides what would be refused.
 */
export function fromMessageActions(f: MenuFacts): { task: boolean; meeting: boolean } {
  const base = f.sent && !f.system;
  return {
    task: base && (f.hasText || f.hasFiles) && f.canCreateTask,
    meeting: base && !f.own && f.canCreateEvent && f.authorInvitable,
  };
}

/** The two items' labels: «Создать задачу» / «Назначить встречу», or their «…фрагмента» pair (stage 2). */
export function fromMessageLabels(fragment: boolean): { task: MessageKey; meeting: MessageKey } {
  return fragment ? { task: 'boards.fromFragment', meeting: 'cal.fromFragment' } : { task: 'boards.fromMessage', meeting: 'cal.fromMessage' };
}

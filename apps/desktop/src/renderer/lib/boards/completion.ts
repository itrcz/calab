import { BoardStatusType, type Task } from '@calaba/protocol';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import type { MessageKey } from '../../i18n/types';

/**
 * The «Незавершённые · Завершённые · Все» quick filter of a board view and of «Мои задачи»
 * (docs/08 «Доски»), plus the recency values of «Отображение»:
 * «Завершённые за день / неделю / месяц» show the active tasks together with the ones completed
 * within the window. «Завершённые» = a status of type COMPLETED or CANCELLED (the board's status
 * types); a task carries it as `completedAt`. Replaces the old «Показывать завершённые» toggle:
 * a stored `showCompleted` false → 'open', true → 'all'.
 */
export type Completion = 'open' | 'done' | 'all' | 'day' | 'week' | 'month';

/** The quick switch of the header / «Мои задачи»; the recency values are picked in «Отображение». */
export const COMPLETIONS: readonly Completion[] = ['open', 'done', 'all'];
/** «Показывать» of «Отображение»: every value, «Завершённые» first, then its recency variants. */
export const COMPLETION_CHOICES: readonly Completion[] = ['open', 'done', 'day', 'week', 'month', 'all'];

const VALUES: readonly string[] = ['open', 'done', 'all', 'day', 'week', 'month'];

export function isCompletion(v: unknown): v is Completion {
  return typeof v === 'string' && VALUES.includes(v);
}

const COMPLETION_LABEL: Record<Completion, MessageKey> = {
  open: 'boards.completion.open',
  done: 'boards.completion.done',
  all: 'boards.completion.all',
  day: 'boards.completion.day',
  week: 'boards.completion.week',
  month: 'boards.completion.month',
};
export const completionLabel = (c: Completion): MessageKey => COMPLETION_LABEL[c];

const doneStatus = (type: BoardStatusType | undefined): boolean => type === BoardStatusType.COMPLETED || type === BoardStatusType.CANCELLED;

/**
 * Tasks of a status of this type are shown under the filter. The recency values let a done status
 * through — whether a particular task is recent enough is `taskShown`'s to say.
 */
export function statusShown(c: Completion, type: BoardStatusType | undefined): boolean {
  if (c === 'open') return !doneStatus(type);
  if (c === 'done') return doneStatus(type);
  return true;
}

const DAY = 86_400_000;
/** «за день / неделю / месяц»: the completion window in ms (a month = 31 days). */
const RECENT_WINDOW: Record<'day' | 'week' | 'month', number> = { day: DAY, week: 7 * DAY, month: 31 * DAY };

/** One of the «Завершённые за …» values. */
export const isRecentCompletion = (c: Completion): c is 'day' | 'week' | 'month' => c in RECENT_WINDOW;

/** A task outside a loaded board (my tasks): by `completedAt`, set while in a done status. */
export function taskShown(c: Completion, t: Pick<Task, 'completedAt'>, nowMs: number = Date.now()): boolean {
  const at = t.completedAt ? timestampMs(t.completedAt) : 0;
  if (c === 'open') return !at;
  if (c === 'done') return !!at;
  if (isRecentCompletion(c)) return !at || at >= nowMs - RECENT_WINDOW[c];
  return true;
}

/** The filter of stored board prefs: the new field, else the old boolean, else the default. */
export function migrateCompletion(stored: { completion?: unknown; showCompleted?: unknown } | undefined, fallback: Completion = 'open'): Completion {
  if (isCompletion(stored?.completion)) return stored.completion;
  if (typeof stored?.showCompleted === 'boolean') return stored.showCompleted ? 'all' : 'open';
  return fallback;
}

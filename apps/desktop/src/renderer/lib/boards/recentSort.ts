import { t } from '../../i18n';
import { fmt } from '../format';

/**
 * «Мои задачи → Недавние» ordering (CBF-223): by when I last opened the task, by its latest event
 * (the notice, the original order) or by its due date. Pure, so it is unit-tested.
 */
export const RECENT_SORTS = ['viewed', 'event', 'due'] as const;
export type RecentSort = (typeof RECENT_SORTS)[number];
export const isRecentSort = (v: unknown): v is RecentSort => typeof v === 'string' && (RECENT_SORTS as readonly string[]).includes(v);

/** One task to order: `seenAt` / `eventAt` in ms (0 = never opened / unknown), `dueOn` «YYYY-MM-DD» or ''. */
export interface RecentSortRow {
  id: string;
  seenAt: number;
  eventAt: number;
  dueOn: string;
}

/**
 * The ids in the order of `sort`; ties and the rest fall back to the latest event, then to the
 * given order. «viewed»: opened last first, never opened last; «due»: soonest first, undated last.
 */
export function sortRecent(rows: readonly RecentSortRow[], sort: RecentSort): string[] {
  const rank = new Map(rows.map((r, i) => [r.id, i]));
  const byEvent = (a: RecentSortRow, b: RecentSortRow): number => b.eventAt - a.eventAt || (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0);
  const out = [...rows];
  switch (sort) {
    case 'viewed':
      out.sort((a, b) => b.seenAt - a.seenAt || byEvent(a, b));
      break;
    case 'due':
      out.sort((a, b) => (a.dueOn || '9999').localeCompare(b.dueOn || '9999') || byEvent(a, b));
      break;
    default:
      out.sort(byEvent);
  }
  return out.map((r) => r.id);
}

/**
 * The time at the right of a row for the active order: the open time under «viewed» («не
 * просмотрена» when never), the latest event's otherwise; «14:32» today, «вчера», «30 нояб.».
 */
export function recentTimeLabel(sort: RecentSort, seenAt: number, eventAt: number, now = new Date()): string {
  const ms = sort === 'viewed' ? seenAt : eventAt;
  if (!ms) return sort === 'viewed' ? t('boards.recent.neverSeen') : '';
  return fmt.listTime(new Date(ms), now);
}

/** Both times in full, two lines for the hover tip: «Просмотрена: …» / «Последнее событие: …». */
export function recentTimeTip(seenAt: number, eventAt: number): string[] {
  return [
    seenAt ? t('boards.recent.seenAt', { when: fmt.full(new Date(seenAt)) }) : t('boards.recent.seenNever'),
    t('boards.recent.eventAt', { when: eventAt ? fmt.full(new Date(eventAt)) : '—' }),
  ];
}

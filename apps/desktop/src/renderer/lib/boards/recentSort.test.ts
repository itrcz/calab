import { afterEach, describe, expect, it } from 'vitest';
import { setLocale } from '../../i18n';
import { isRecentSort, recentTimeLabel, recentTimeTip, sortRecent, type RecentSortRow } from './recentSort';

/** «Недавние» orders and the row time (CBF-223). */
const row = (id: string, seenAt: number, eventAt: number, dueOn = ''): RecentSortRow => ({ id, seenAt, eventAt, dueOn });
const rows = [row('a', 0, 500, '2026-12-20'), row('b', 300, 400), row('c', 900, 100, '2026-12-05'), row('d', 0, 600, '2026-12-05'), row('e', 300, 450)];

describe('sortRecent', () => {
  it('viewed: opened last first, never opened at the end by their event', () => {
    expect(sortRecent(rows, 'viewed')).toEqual(['c', 'e', 'b', 'd', 'a']);
  });

  it('event: the latest event first', () => {
    expect(sortRecent(rows, 'event')).toEqual(['d', 'a', 'e', 'b', 'c']);
  });

  it('due: soonest first, undated last, ties by the latest event', () => {
    expect(sortRecent(rows, 'due')).toEqual(['d', 'c', 'a', 'e', 'b']);
  });

  it('keeps the given order for equal rows and does not mutate the input', () => {
    const same = [row('x', 0, 0), row('y', 0, 0), row('z', 0, 0)];
    expect(sortRecent(same, 'viewed')).toEqual(['x', 'y', 'z']);
    sortRecent(rows, 'viewed');
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('knows its values', () => {
    expect(isRecentSort('viewed')).toBe(true);
    expect(isRecentSort('created')).toBe(false);
  });
});

describe('row time', () => {
  afterEach(async () => {
    await setLocale('ru');
  });
  const now = new Date(2026, 11, 2, 15, 0);
  const at = (d: number, h = 14, m = 32): number => new Date(2026, d < 0 ? 10 : 11, d < 0 ? -d : d, h, m).getTime();

  it('viewed shows the open time: today «14:32», yesterday «вчера», earlier «30 нояб.»', async () => {
    await setLocale('ru');
    expect(recentTimeLabel('viewed', at(2), 0, now)).toBe('14:32');
    expect(recentTimeLabel('viewed', at(1), 0, now)).toBe('вчера');
    expect(recentTimeLabel('viewed', at(-30), 0, now)).toMatch(/^30 нояб/);
  });

  it('a task never opened reads «не просмотрена» under viewed only', async () => {
    await setLocale('ru');
    expect(recentTimeLabel('viewed', 0, at(2), now)).toBe('не просмотрена');
    expect(recentTimeLabel('event', 0, at(2), now)).toBe('14:32');
  });

  it('event and due show the latest event time', async () => {
    await setLocale('ru');
    expect(recentTimeLabel('event', at(2), at(1), now)).toBe('вчера');
    expect(recentTimeLabel('due', at(2), at(1), now)).toBe('вчера');
  });

  it('the tip lists both times, «не просмотрена» for a task never opened', async () => {
    await setLocale('ru');
    const [seen = '', event = ''] = recentTimeTip(0, at(2));
    expect(seen).toBe('Ещё не просмотрена');
    expect(event).toContain('Последнее событие: ');
    expect(event).toContain('14:32');
  });
});

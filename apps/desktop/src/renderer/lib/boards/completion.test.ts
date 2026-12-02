import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { BoardStatusType } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { COMPLETION_CHOICES, isCompletion, isRecentCompletion, migrateCompletion, statusShown, taskShown } from './completion';
import { DEFAULT_PREFS, migratePrefs } from '../../stores/boardsUi';

describe('the completion filter «Незавершённые · Завершённые · Все»', () => {
  const types = [BoardStatusType.BACKLOG, BoardStatusType.UNSTARTED, BoardStatusType.STARTED, BoardStatusType.COMPLETED, BoardStatusType.CANCELLED];
  it('by status type: done = COMPLETED or CANCELLED', () => {
    expect(types.filter((x) => statusShown('open', x))).toEqual([BoardStatusType.BACKLOG, BoardStatusType.UNSTARTED, BoardStatusType.STARTED]);
    expect(types.filter((x) => statusShown('done', x))).toEqual([BoardStatusType.COMPLETED, BoardStatusType.CANCELLED]);
    expect(types.filter((x) => statusShown('all', x))).toEqual(types);
  });
  it('by task (my tasks): completedAt', () => {
    const closed = { completedAt: timestampFromMs(1) };
    const open = { completedAt: undefined };
    expect([taskShown('open', open), taskShown('open', closed)]).toEqual([true, false]);
    expect([taskShown('done', open), taskShown('done', closed)]).toEqual([false, true]);
    expect([taskShown('all', open), taskShown('all', closed)]).toEqual([true, true]);
  });
  it('migrates the old toggle: off → open, on → all; the new field wins; default open', () => {
    expect(migrateCompletion({ showCompleted: false })).toBe('open');
    expect(migrateCompletion({ showCompleted: true })).toBe('all');
    expect(migrateCompletion({ completion: 'done', showCompleted: true })).toBe('done');
    expect(migrateCompletion({ completion: 'bogus' })).toBe('open');
    expect(migrateCompletion(undefined)).toBe('open');
    expect(DEFAULT_PREFS.completion).toBe('open');
  });
  it('migrates stored board prefs and drops the old field', () => {
    const out = migratePrefs({ b1: { kind: 'list', showCompleted: false }, b2: { kind: 'kanban', showCompleted: true, hidden: ['s1'] }, b3: 'junk' });
    expect(out['b1']).toMatchObject({ kind: 'list', completion: 'open' });
    expect(out['b2']).toMatchObject({ kind: 'kanban', completion: 'all', hidden: ['s1'] });
    expect('showCompleted' in (out['b1'] ?? {})).toBe(false);
    expect(out['b3']).toBeUndefined();
    expect(migratePrefs(null)).toEqual({});
  });
});

describe('«Завершённые за день / неделю / месяц» (CBF-229)', () => {
  const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
  const DAY = 86_400_000;
  it('every value is a completion; the quick switch keeps the three', () => {
    for (const c of ['day', 'week', 'month'] as const) {
      expect(isCompletion(c)).toBe(true);
      expect(isRecentCompletion(c)).toBe(true);
    }
    expect(isRecentCompletion('open')).toBe(false);
    expect(COMPLETION_CHOICES).toEqual(['open', 'done', 'day', 'week', 'month', 'all']);
  });
  it('a done status passes the gate — the window is the task\'s', () => {
    expect(statusShown('day', BoardStatusType.COMPLETED)).toBe(true);
    expect(statusShown('month', BoardStatusType.STARTED)).toBe(true);
    expect(statusShown('week', BoardStatusType.CANCELLED)).toBe(true);
  });
  it('the window: active always, done only within it, an unknown age without completedAt stays out', () => {
    const at = (ms: number): { completedAt: ReturnType<typeof timestampFromMs> } => ({ completedAt: timestampFromMs(ms) });
    const active = { completedAt: undefined };
    // day: 24 h.
    expect(taskShown('day', active, NOW)).toBe(true);
    expect(taskShown('day', at(NOW - DAY + 1000), NOW)).toBe(true);
    expect(taskShown('day', at(NOW - DAY - 1), NOW)).toBe(false);
    // week: 7 days; month: 31 days.
    expect(taskShown('week', at(NOW - 7 * DAY), NOW)).toBe(true);
    expect(taskShown('week', at(NOW - 7 * DAY - 1), NOW)).toBe(false);
    expect(taskShown('month', at(NOW - 31 * DAY), NOW)).toBe(true);
    expect(taskShown('month', at(NOW - 32 * DAY), NOW)).toBe(false);
    // A done task of a legacy state (no completedAt) reads as active: it stays visible rather than silently dropping.
    expect(taskShown('day', active, NOW)).toBe(true);
    expect(taskShown('all', at(0), NOW)).toBe(true);
  });
  it('stored prefs: the recency value survives migration, junk falls back', () => {
    expect(migrateCompletion({ completion: 'week' })).toBe('week');
    const out = migratePrefs({ b1: { completion: 'day' }, b2: { completion: 'nope' } });
    expect(out['b1']?.completion).toBe('day');
    expect(out['b2']?.completion).toBe('open');
  });
});

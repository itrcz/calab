import { describe, expect, it } from 'vitest';
import { CHIPS_MAX, calDraggable, calIndex, continues, dayChips, edgePatch, movePatch, placeDuePatch } from './calendar';
import { dayNum } from './timeline';

const t = (id: string, startOn: string, dueOn: string, number = 1) => ({ id, startOn, dueOn, number });

describe('calendar index', () => {
  it('spreads a task over start…due, one date is that day, none goes to «Без дат»', () => {
    const { byDay, undated } = calIndex([t('a', '2026-01-12', '2026-01-14'), t('b', '', '2026-01-20'), t('c', '2026-01-05', ''), t('d', '', '')]);
    expect(byDay.get(dayNum('2026-01-12'))).toEqual(['a']);
    expect(byDay.get(dayNum('2026-01-13'))).toEqual(['a']);
    expect(byDay.get(dayNum('2026-01-14'))).toEqual(['a']);
    expect(byDay.has(dayNum('2026-01-15'))).toBe(false);
    expect(byDay.get(dayNum('2026-01-20'))).toEqual(['b']);
    expect(byDay.get(dayNum('2026-01-05'))).toEqual(['c']);
    expect(undated).toEqual(['d']);
  });

  it('orders a day by start, then end, then the board number', () => {
    const { byDay } = calIndex([t('late', '2026-01-02', '2026-01-20', 1), t('early', '2026-01-01', '2026-01-20', 9), t('mid', '2026-01-01', '2026-01-19', 2)]);
    expect(byDay.get(dayNum('2026-01-19'))).toEqual(['mid', 'early', 'late']);
  });

  it('caps a day at CHIPS_MAX and counts the rest into «+N»', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    expect(dayChips(ids)).toEqual({ shown: ['a', 'b', 'c'], more: 2 });
    expect(dayChips(['a'])).toEqual({ shown: ['a'], more: 0 });
    expect(dayChips(undefined)).toEqual({ shown: [], more: 0 });
    expect(CHIPS_MAX).toBe(3);
  });

  it('marks the days a multi-day task continues beyond (‹ ›)', () => {
    expect(continues(t('a', '2026-01-12', '2026-01-14'), dayNum('2026-01-12'))).toEqual({ left: false, right: true });
    expect(continues(t('a', '2026-01-12', '2026-01-14'), dayNum('2026-01-13'))).toEqual({ left: true, right: true });
    expect(continues(t('a', '2026-01-12', '2026-01-14'), dayNum('2026-01-14'))).toEqual({ left: true, right: false });
    expect(continues(t('a', '', '2026-01-14'), dayNum('2026-01-14'))).toEqual({ left: false, right: false });
  });
});

describe('calendar drags', () => {
  it('moves the whole span, a single date stays single', () => {
    expect(movePatch(t('a', '2026-01-12', '2026-01-14'), dayNum('2026-01-12'), dayNum('2026-01-18'))).toEqual({ startOn: '2026-01-18', dueOn: '2026-01-20' });
    expect(movePatch(t('b', '', '2026-01-20'), dayNum('2026-01-20'), dayNum('2026-01-25'))).toEqual({ dueOn: '2026-01-25' });
    expect(movePatch(t('c', '2026-01-05', ''), dayNum('2026-01-05'), dayNum('2026-01-06'))).toEqual({ startOn: '2026-01-06' });
    expect(movePatch(t('a', '2026-01-12', '2026-01-14'), dayNum('2026-01-12'), dayNum('2026-01-12'))).toEqual({});
  });

  it('shifts one edge, never past the other; an edge of a single date gives it the other date', () => {
    expect(edgePatch(t('a', '2026-01-12', '2026-01-14'), 'start', dayNum('2026-01-10'))).toEqual({ startOn: '2026-01-10' });
    expect(edgePatch(t('a', '2026-01-12', '2026-01-14'), 'start', dayNum('2026-01-20'))).toEqual({ startOn: '2026-01-14' });
    expect(edgePatch(t('a', '2026-01-12', '2026-01-14'), 'end', dayNum('2026-01-11'))).toEqual({ dueOn: '2026-01-12' });
    expect(edgePatch(t('b', '', '2026-01-14'), 'start', dayNum('2026-01-12'))).toEqual({ startOn: '2026-01-12' });
    expect(edgePatch(t('c', '2026-01-12', ''), 'end', dayNum('2026-01-16'))).toEqual({ dueOn: '2026-01-16' });
    expect(edgePatch(t('a', '2026-01-12', '2026-01-14'), 'end', dayNum('2026-01-14'))).toEqual({});
  });

  it('places an undated task as a due date only', () => {
    expect(placeDuePatch(dayNum('2026-02-01'))).toEqual({ dueOn: '2026-02-01' });
  });

  it('never writes the date of a switched-off feature (ADR-0058 §3)', () => {
    expect(calDraggable(t('a', '2026-01-12', '2026-01-14'), 'move', true, true)).toBe(true);
    expect(calDraggable(t('a', '2026-01-12', '2026-01-14'), 'move', false, true)).toBe(false);
    expect(calDraggable(t('a', '2026-01-12', '2026-01-14'), 'move', true, false)).toBe(false);
    expect(calDraggable(t('b', '', '2026-01-14'), 'move', false, true)).toBe(true);
    expect(calDraggable(t('c', '2026-01-12', ''), 'move', true, false)).toBe(true);
    expect(calDraggable(t('b', '', '2026-01-14'), 'start', false, true)).toBe(false);
    expect(calDraggable(t('b', '', '2026-01-14'), 'end', false, true)).toBe(true);
  });
});

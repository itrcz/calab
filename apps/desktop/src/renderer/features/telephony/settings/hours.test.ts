import { describe, expect, it } from 'vitest';
import { endOf, fmtMinutes, hoursProblem, openAt, parseTime, timeValue, weekSummary, type Hours } from './hours';

const DAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const nineToSix = (days: number[]): Hours[] => days.map((weekday) => ({ weekday, start: 540, end: 1080 }));

describe('schedule times', () => {
  it('formats and parses minutes', () => {
    expect(fmtMinutes(540)).toBe('9:00');
    expect(fmtMinutes(1440)).toBe('24:00');
    expect(timeValue(1440)).toBe('00:00');
    expect(timeValue(570)).toBe('09:30');
    expect(parseTime('09:30')).toBe(570);
    expect(parseTime('24:00')).toBeNull();
    expect(parseTime('')).toBeNull();
    expect(endOf(0)).toBe(1440);
    expect(endOf(120)).toBe(120);
  });
});

describe('hoursProblem (the server rules of ADR-0138 §2)', () => {
  it('accepts a working week, a split day and a night shift', () => {
    expect(hoursProblem(nineToSix([1, 2, 3, 4, 5]))).toBeNull();
    expect(hoursProblem([{ weekday: 1, start: 540, end: 780 }, { weekday: 1, start: 840, end: 1080 }])).toBeNull();
    expect(hoursProblem([{ weekday: 5, start: 1320, end: 120 }, { weekday: 6, start: 540, end: 1080 }])).toBeNull();
  });

  it('finds an overlap inside a day', () => {
    expect(hoursProblem([{ weekday: 2, start: 540, end: 780 }, { weekday: 2, start: 720, end: 1080 }])).toEqual({ weekday: 2, kind: 'overlap' });
  });

  it('counts a night shift into the next day, Sunday into Monday', () => {
    expect(hoursProblem([{ weekday: 1, start: 1320, end: 600 }, { weekday: 2, start: 540, end: 1080 }])).toEqual({ weekday: 2, kind: 'overlap' });
    expect(hoursProblem([{ weekday: 7, start: 1320, end: 600 }, { weekday: 1, start: 540, end: 1080 }])?.kind).toBe('overlap');
    expect(hoursProblem([{ weekday: 7, start: 1320, end: 300 }, { weekday: 1, start: 540, end: 1080 }])).toBeNull();
  });

  it('refuses an empty interval and a seventh one a day', () => {
    expect(hoursProblem([{ weekday: 3, start: 600, end: 600 }])).toEqual({ weekday: 3, kind: 'range' });
    const many = Array.from({ length: 7 }, (_, i): Hours => ({ weekday: 4, start: i * 60, end: i * 60 + 30 }));
    expect(hoursProblem(many)).toEqual({ weekday: 4, kind: 'tooMany' });
  });
});

describe('weekSummary', () => {
  it('folds runs of equal days', () => {
    expect(weekSummary(nineToSix([1, 2, 3, 4, 5]), DAYS)).toBe('Пн–Пт 9:00–18:00');
    expect(weekSummary([...nineToSix([1, 2, 3, 4, 5]), { weekday: 6, start: 600, end: 960 }], DAYS)).toBe('Пн–Пт 9:00–18:00; Сб 10:00–16:00');
    expect(weekSummary(nineToSix([1, 2, 4]), DAYS)).toBe('Пн, Вт 9:00–18:00; Чт 9:00–18:00');
  });

  it('lists a split day and a night shift as they are', () => {
    expect(weekSummary([{ weekday: 1, start: 840, end: 1080 }, { weekday: 1, start: 540, end: 780 }, { weekday: 7, start: 1320, end: 120 }], DAYS)).toBe('Пн 9:00–13:00, 14:00–18:00; Вс 22:00–2:00');
    expect(weekSummary([], DAYS)).toBe('');
  });
});

describe('openAt — working time now (CBF-314 C6 summary)', () => {
  const week: Hours[] = [
    { weekday: 1, start: 540, end: 1080 },
    { weekday: 5, start: 1320, end: 120 }, // Friday night into Saturday
    { weekday: 7, start: 1200, end: 1440 }, // Sunday 20:00 to midnight
  ];
  // 2026-01-12 is a Monday; MSK = UTC+3.
  const at = (iso: string, zone = 'Europe/Moscow'): boolean => openAt(week, zone, new Date(iso));
  it('reads the weekday and the time in the schedule zone', () => {
    expect(at('2026-01-12T06:00:00Z')).toBe(true); // Mon 9:00 MSK
    expect(at('2026-01-12T05:59:00Z')).toBe(false); // Mon 8:59
    expect(at('2026-01-12T15:00:00Z')).toBe(false); // Mon 18:00 — the end is not working time
    expect(at('2026-01-13T06:00:00Z')).toBe(false); // Tue: no hours
    expect(at('2026-01-12T06:00:00Z', 'UTC')).toBe(false); // Mon 6:00 UTC
  });
  it('a night shift runs into the next morning; Sunday to midnight; an unknown zone is UTC', () => {
    expect(at('2026-01-16T19:30:00Z')).toBe(true); // Fri 22:30
    expect(at('2026-01-16T22:59:00Z')).toBe(true); // Sat 1:59
    expect(at('2026-01-16T23:00:00Z')).toBe(false); // Sat 2:00
    expect(at('2026-01-18T20:30:00Z')).toBe(true); // Sun 23:30
    expect(at('2026-01-18T21:00:00Z')).toBe(false); // Mon 0:00
    expect(at('2026-01-12T09:00:00Z', 'Not/AZone')).toBe(true); // Mon 9:00 UTC
    expect(openAt([{ weekday: 1, start: 540, end: 0 }], 'UTC', new Date('2026-01-12T23:59:00Z'))).toBe(true); // 0 = midnight
  });
});

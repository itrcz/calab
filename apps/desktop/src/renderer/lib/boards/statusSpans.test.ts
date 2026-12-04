import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { TaskStatusSpanSchema } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { setLocale } from '../../i18n';
import { formatSpan, spanRows } from './statusSpans';

/** «Время в статусе»: folding the spans and the compact duration. */

const H = 3_600_000;
const span = (board: string, status: string, from: number, to?: number) =>
  create(TaskStatusSpanSchema, { boardId: board, statusId: status, from: timestampFromMs(from), ...(to !== undefined ? { to: timestampFromMs(to) } : {}) });

describe('spanRows', () => {
  it('one row per status, repeats summed, keyed by board and status', () => {
    const now = 100 * H;
    const rows = spanRows([span('b', 'a', 0, 10 * H), span('b', 'c', 10 * H, 30 * H), span('b', 'a', 30 * H, 50 * H), span('b', 'c', 50 * H)], now);
    expect(rows.map((r) => [r.key, r.ms / H, r.open])).toEqual([
      ['b:c', 70, true], // the open one first: 20 h closed + now − 50 h
      ['b:a', 30, false], // repeats summed: 10 h + 20 h, the older
    ]);
  });

  it('statuses of different boards never merge (the task moved)', () => {
    const rows = spanRows([span('b1', 'a', 0, 5 * H), span('b2', 'a', 5 * H, 6 * H)], 6 * H);
    expect(rows.map((r) => r.key)).toEqual(['b2:a', 'b1:a']);
  });

  it('closed rows sort by how recently the task left them', () => {
    const rows = spanRows([span('b', 'old', 0, 2 * H), span('b', 'mid', 2 * H, 8 * H), span('b', 'new', 8 * H, 9 * H), span('b', 'cur', 9 * H)], 10 * H);
    expect(rows.map((r) => r.statusId)).toEqual(['cur', 'new', 'mid', 'old']);
  });

  it('an empty list is empty', () => {
    expect(spanRows([], 0)).toEqual([]);
  });
});

describe('formatSpan', () => {
  it('compact, at most two units', async () => {
    await setLocale('ru');
    expect(formatSpan(0)).toBe('< 1 мин');
    expect(formatSpan(59_999)).toBe('< 1 мин');
    expect(formatSpan(12 * 60_000)).toBe('12 мин');
    expect(formatSpan(2 * H + 5 * 60_000)).toBe('2 ч 5 мин');
    expect(formatSpan(2 * H)).toBe('2 ч');
    expect(formatSpan(3 * 24 * H + 4 * H)).toBe('3 д 4 ч');
    expect(formatSpan(3 * 24 * H)).toBe('3 д');
    // A second unit below ten keeps no leading zero.
    expect(formatSpan(5 * H + 3 * 60_000)).toBe('5 ч 3 мин');
  });
});

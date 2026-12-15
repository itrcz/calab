import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { SipCallDirection, SipCallOrigin, SipCallSchema, SipCallStatus, SipJournalEntrySchema } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { COLUMN_WIDTH, WHO_MIN, detailPlacement, gridTemplate, journalColumns, journalLayout, stepCursor } from './journalColumns';
import { resultOf } from './timeline';

describe('journalLayout (CBF-314 C2 «Сужение»)', () => {
  it('the full table from 740, without «Ждал» from 628, the two-line row below', () => {
    expect(journalLayout(1100)).toBe('full');
    expect(journalLayout(752)).toBe('full'); // 1440 with the 256 column and the 360 detail
    expect(journalLayout(740)).toBe('full');
    expect(journalLayout(739)).toBe('noWait');
    expect(journalLayout(630)).toBe('noWait'); // a 960 window with the default 256 column
    expect(journalLayout(628)).toBe('noWait');
    expect(journalLayout(627)).toBe('compact');
    expect(journalLayout(620)).toBe('compact');
    expect(journalLayout(0)).toBe('compact');
  });

  it('the columns of each layout; «Ждал» is the first to go', () => {
    expect(journalColumns('full')).toEqual(['dir', 'who', 'employee', 'when', 'wait', 'talk', 'result', 'rec', 'call']);
    expect(journalColumns('noWait')).not.toContain('wait');
    expect(journalColumns('noWait')).toContain('rec'); // ▶ goes with «Итог» (into the compact row)
    expect(journalColumns('noWait')).toHaveLength(8);
    expect(journalColumns('compact')).toEqual([]);
  });

  it('the fixed columns leave «Кто» its minimum at each threshold (the row has 32 px of padding)', () => {
    const fixed = (l: 'full' | 'noWait'): number => journalColumns(l).reduce((n, c) => n + (c === 'who' ? 0 : COLUMN_WIDTH[c]), 0);
    expect(740 - 32 - fixed('full')).toBeGreaterThanOrEqual(WHO_MIN);
    expect(628 - 32 - fixed('noWait')).toBeGreaterThanOrEqual(WHO_MIN);
    expect(gridTemplate('full')).toBe(`28px minmax(${WHO_MIN}px, 1fr) 122px 64px 64px 56px 112px 32px 32px`);
  });

  it('the real windows: rail 72, the column 200–320 (default 256), each with its 1 px line; the detail column 360 from 1200', () => {
    const centre = (win: number, column: number, detail = 0): number => win - 72 - 1 - column - 1 - detail;
    expect(journalLayout(centre(960, 256))).toBe('noWait'); // the default window: a table
    expect(journalLayout(centre(960, 200))).toBe('noWait');
    expect(journalLayout(centre(960, 258))).toBe('noWait');
    expect(journalLayout(centre(960, 264))).toBe('compact'); // a wider column: the two-line row, not a clipped table
    expect(journalLayout(centre(960, 320))).toBe('compact'); // never a clipped table
    expect(journalLayout(centre(1440, 256, 360))).toBe('full');
    expect(journalLayout(centre(1440, 320, 360))).toBe('noWait');
    expect(journalLayout(centre(1200, 320, 360))).toBe('compact'); // the docked detail never squeezes the table
    // A table layout always has room for its fixed columns and «Кто» ≥ WHO_MIN (no overflow, the handset seen).
    for (let w = 0; w <= 1600; w += 4) {
      const l = journalLayout(w);
      if (l === 'compact') continue;
      const fixed = journalColumns(l).reduce((n, c) => n + (c === 'who' ? 0 : COLUMN_WIDTH[c]), 0);
      expect(w - 32 - fixed).toBeGreaterThanOrEqual(WHO_MIN);
    }
  });

  it('the detail: a column from a 1200 px window, the list’s place below (also at 960)', () => {
    expect(detailPlacement(1440)).toBe('column');
    expect(detailPlacement(1200)).toBe('column');
    expect(detailPlacement(1199)).toBe('replace');
    expect(detailPlacement(960)).toBe('replace');
  });

  it('↑/↓: from nothing to the first / last, then step by step, stopping at the ends', () => {
    const ids = ['a', 'b', 'c'];
    expect(stepCursor(ids, null, 1)).toBe('a');
    expect(stepCursor(ids, null, -1)).toBe('c');
    expect(stepCursor(ids, 'a', 1)).toBe('b');
    expect(stepCursor(ids, 'c', 1)).toBe('c');
    expect(stepCursor(ids, 'a', -1)).toBe('a');
    expect(stepCursor(ids, 'gone', 1)).toBe('a');
    expect(stepCursor([], null, 1)).toBeNull();
  });
});

const T0 = Date.parse('2026-01-15T10:00:00Z');
const call = (f: { dir?: SipCallDirection; status?: SipCallStatus; reason?: string; answered?: boolean; origin?: SipCallOrigin; missed?: boolean }) =>
  create(SipJournalEntrySchema, {
    call: create(SipCallSchema, {
      id: 'c',
      direction: f.dir ?? SipCallDirection.IN,
      status: f.status ?? SipCallStatus.ENDED,
      reason: f.reason ?? '',
      startedAt: timestampFromMs(T0),
      ...(f.answered ? { answeredAt: timestampFromMs(T0 + 5000) } : {}),
    }),
    origin: f.origin ?? SipCallOrigin.INBOUND,
    missed: f.missed ?? false,
  });

describe('resultOf — «Итог» of a row (Принят · Пропущен · Состоялся · Занято · Не ответили · Сбой связи · Проверка связи · Идёт сейчас)', () => {
  const OUT = SipCallDirection.OUT;
  it('inbound', () => {
    expect(resultOf(call({ answered: true }))).toBe('answered');
    expect(resultOf(call({ missed: true }))).toBe('missed');
    expect(resultOf(call({ status: SipCallStatus.FAILED, reason: 'unavailable' }))).toBe('failed');
    expect(resultOf(call({ reason: 'hangup' }))).toBe('refused');
  });
  it('outbound', () => {
    expect(resultOf(call({ dir: OUT, origin: SipCallOrigin.PERSONAL, answered: true }))).toBe('talked');
    expect(resultOf(call({ dir: OUT, origin: SipCallOrigin.PERSONAL, status: SipCallStatus.FAILED, reason: 'busy' }))).toBe('busy');
    expect(resultOf(call({ dir: OUT, origin: SipCallOrigin.PERSONAL, reason: 'no_answer' }))).toBe('noAnswer');
    expect(resultOf(call({ dir: OUT, origin: SipCallOrigin.PERSONAL, reason: 'declined' }))).toBe('noAnswer');
    expect(resultOf(call({ dir: OUT, origin: SipCallOrigin.PERSONAL, status: SipCallStatus.FAILED, reason: 'error: 503' }))).toBe('failed');
  });
  it('the connection test and a live call', () => {
    expect(resultOf(call({ dir: OUT, origin: SipCallOrigin.TEST }))).toBe('test');
    expect(resultOf(call({ status: SipCallStatus.RINGING }))).toBe('live');
    expect(resultOf(call({ dir: OUT, status: SipCallStatus.ACTIVE, answered: true }))).toBe('live');
  });
});

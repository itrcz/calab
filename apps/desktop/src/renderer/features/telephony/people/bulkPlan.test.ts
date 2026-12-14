import { describe, expect, it } from 'vitest';
/** The shape of the API client's ApiError (code, status, field). */
class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly field?: string,
  ) {
    super(message);
  }
}
import { bulkPlan, bulkSummary, nextFree, retryPeople, runBulk, suggestStart, takenNumbers, withUnsent, type BulkRow } from './bulkPlan';

const P = (userId: string, departmentId = ''): { userId: string; departmentId: string } => ({ userId, departmentId });
const nums = (rows: BulkRow[]): string[] => rows.map((r) => `${r.userId}:${r.number}${r.problem ? `!${r.problem}` : ''}`);

describe('bulkPlan — «Раздать номера…» (CBF-314 R5)', () => {
  it('starts from N and skips taken numbers, in the list’s order', () => {
    const rows = bulkPlan({ people: [P('a'), P('b'), P('c')], taken: ['100', '101', '103', '1001'], start: '100' });
    expect(nums(rows)).toEqual(['a:102', 'b:104', 'c:105']);
  });

  it('keeps the width of «Начать с» and grows past it', () => {
    expect(nums(bulkPlan({ people: [P('a'), P('b')], taken: [], start: '09' }))).toEqual(['a:09', 'b:10']);
    expect(nums(bulkPlan({ people: [P('a'), P('b')], taken: ['99'], start: '98' }))).toEqual(['a:98', 'b:100']);
  });

  it('by departments: only the chosen ones, «Без отдела» is the empty id', () => {
    const people = [P('a', 'd1'), P('b', 'd2'), P('c', ''), P('d', 'd1')];
    expect(nums(bulkPlan({ people, taken: [], start: '200', departments: new Set(['d1']) }))).toEqual(['a:200', 'd:201']);
    expect(nums(bulkPlan({ people, taken: [], start: '200', departments: new Set(['']) }))).toEqual(['c:200']);
  });

  it('stops at six digits: the rest get «нет свободного номера»', () => {
    const rows = bulkPlan({ people: [P('a'), P('b'), P('c')], taken: ['999999'], start: '999998' });
    expect(nums(rows)).toEqual(['a:999998', 'b:!exhausted', 'c:!exhausted']);
    expect(nextFree('999999', new Set(['999999']))).toBeNull();
    expect(nextFree('1', new Set())).toBe('10');
  });

  it('a bad «Начать с» plans nothing', () => {
    expect(bulkPlan({ people: [P('a')], taken: [], start: '' })[0]?.problem).toBe('exhausted');
    expect(bulkPlan({ people: [P('a')], taken: [], start: '1234567' })[0]?.problem).toBe('exhausted');
  });

  it('a number typed in the preview stays with its person and is skipped by the others; a bad one is marked', () => {
    const overrides = new Map([
      ['a', '101'],
      ['c', '5'],
    ]);
    expect(nums(bulkPlan({ people: [P('a'), P('b'), P('c')], taken: ['100'], start: '100', overrides }))).toEqual(['a:101', 'b:102', 'c:5!invalid']);
    const clash = new Map([
      ['a', '300'],
      ['b', '300'],
      ['c', '100'],
    ]);
    expect(nums(bulkPlan({ people: [P('a'), P('b'), P('c')], taken: ['100'], start: '100', overrides: clash }))).toEqual(['a:300!duplicate', 'b:300!duplicate', 'c:100!taken']);
  });

  it('a retry plans only the failed people', () => {
    expect(nums(bulkPlan({ people: [P('a'), P('b'), P('c')], taken: ['100'], start: '100', only: new Set(['c']) }))).toEqual(['c:101']);
  });

  it('a «Начать с» already past the free numbers: everyone «нет свободного номера», nothing sent', () => {
    expect(nums(bulkPlan({ people: [P('a'), P('b')], taken: ['999999'], start: '999999' }))).toEqual(['a:!exhausted', 'b:!exhausted']);
  });

  it('fills the gaps between taken numbers, never a taken one', () => {
    const rows = bulkPlan({ people: [P('a'), P('b'), P('c'), P('d')], taken: ['101', '102', '104', '106', '107'], start: '101' });
    expect(nums(rows)).toEqual(['a:103', 'b:105', 'c:108', 'd:109']);
  });

  it('bots’, unassigned and groups’ numbers count as taken, as do the members’ own', () => {
    const taken = takenNumbers([{ number: '100' }, { number: '101' }, { number: '' }], ['102', '', '100']);
    expect([...taken].sort()).toEqual(['100', '101', '102']);
    expect(nums(bulkPlan({ people: [P('a')], taken, start: '100' }))).toEqual(['a:103']);
  });

  it('deterministic: the same input — the same plan, in the people’s order', () => {
    const input = { people: [P('z'), P('a'), P('m')], taken: ['201'], start: '200' };
    expect(nums(bulkPlan(input))).toEqual(['z:200', 'a:202', 'm:203']);
    expect(bulkPlan(input)).toEqual(bulkPlan(input));
  });

  it('a typed number ahead of the cursor is skipped by the people planned before it', () => {
    const overrides = new Map([['c', '101']]);
    expect(nums(bulkPlan({ people: [P('a'), P('b'), P('c')], taken: [], start: '100', overrides }))).toEqual(['a:100', 'b:102', 'c:101']);
  });

  it('suggests the number after the highest three-digit one', () => {
    expect(suggestStart(['100', '101', '1001', '12'])).toBe('102');
    expect(suggestStart([])).toBe('100');
  });
});

describe('runBulk — sequential, bounded, partial failures (CBF-314 R5)', () => {
  const rows = (...n: string[]): BulkRow[] => n.map((number, i) => ({ userId: `u${i}`, number, edited: false, problem: null }));
  const clock = (): { now: () => number; sleep: (ms: number) => Promise<void>; slept: number[] } => {
    let t = 0;
    const slept: number[] = [];
    return {
      now: () => t,
      sleep: (ms) => {
        slept.push(ms);
        t += ms;
        return Promise.resolve();
      },
      slept,
    };
  };

  it('one request at a time, at least gapMs apart', async () => {
    const c = clock();
    let inFlight = 0;
    let max = 0;
    const out = await runBulk(
      rows('101', '102', '103'),
      async () => {
        inFlight++;
        max = Math.max(max, inFlight);
        await Promise.resolve();
        inFlight--;
      },
      { gapMs: 150, describe: () => '', now: c.now, sleep: c.sleep },
    );
    expect(max).toBe(1);
    expect(c.slept).toEqual([150, 150]);
    expect(bulkSummary(out)).toEqual({ done: 3, failed: 0 });
  });

  it('a row refused alone (409 number / userId) is reported and the run goes on; the retry skips «уже есть номер»', async () => {
    const c = clock();
    const results: string[] = [];
    const out = await runBulk(
      rows('101', '102', '103'),
      (r) => {
        if (r.number === '101') return Promise.reject(new ApiError('ERROR_CODE_SIP_EXTENSION_TAKEN', 'number taken', 409, 'number'));
        if (r.number === '102') return Promise.reject(new ApiError('ERROR_CODE_SIP_EXTENSION_TAKEN', 'userId taken', 409, 'userId'));
        return Promise.resolve();
      },
      { gapMs: 0, describe: (e) => (e as Error).message, now: c.now, sleep: c.sleep, onResult: (o) => results.push(o.ok ? 'ok' : o.reason) },
    );
    expect(results).toEqual(['numberTaken', 'hasNumber', 'ok']);
    expect(bulkSummary(out)).toEqual({ done: 1, failed: 2 });
    expect([...retryPeople(out)]).toEqual(['u0']);
  });

  it('an error that would refuse every row stops the run; the rest are «not sent» and retried', async () => {
    const c = clock();
    let sent = 0;
    const out = await runBulk(
      rows('101', '102', '103'),
      () => {
        sent++;
        return Promise.reject(new ApiError('ERROR_CODE_RATE_LIMITED', 'slow down', 429));
      },
      { gapMs: 0, describe: () => 'Слишком часто', now: c.now, sleep: c.sleep },
    );
    expect(sent).toBe(1);
    expect(out.map((o) => (o.ok ? 'ok' : o.reason))).toEqual(['other', 'notSent', 'notSent']);
    expect([...retryPeople(out)]).toEqual(['u0', 'u1', 'u2']);
  });

  it('an abort mid-request keeps that answer; the rows never reached are «not sent» and retried', async () => {
    const c = clock();
    const ctl = new AbortController();
    const list = rows('101', '102', '103');
    const out = await runBulk(
      list,
      async () => {
        ctl.abort();
        await Promise.resolve();
      },
      { gapMs: 120, signal: ctl.signal, describe: () => '', now: c.now, sleep: c.sleep },
    );
    expect(out.map((o) => o.ok)).toEqual([true]);
    const all = withUnsent(list, out);
    expect(all.map((o) => (o.ok ? 'ok' : o.reason))).toEqual(['ok', 'notSent', 'notSent']);
    expect(bulkSummary(all)).toEqual({ done: 1, failed: 2 });
    expect([...retryPeople(all)]).toEqual(['u1', 'u2']);
  });

  it('a network error stops the run like a rate limit (the rest not sent)', async () => {
    const c = clock();
    const out = await runBulk(rows('101', '102'), () => Promise.reject(new TypeError('Failed to fetch')), { gapMs: 0, describe: () => 'Нет сети', now: c.now, sleep: c.sleep });
    expect(out.map((o) => (o.ok ? 'ok' : o.reason))).toEqual(['other', 'notSent']);
  });

  it('an abort stops before the next request', async () => {
    const c = clock();
    const ctl = new AbortController();
    const out = await runBulk(
      rows('101', '102', '103'),
      () => {
        ctl.abort();
        return Promise.resolve();
      },
      { gapMs: 0, signal: ctl.signal, describe: () => '', now: c.now, sleep: c.sleep },
    );
    expect(out).toHaveLength(1);
  });
});

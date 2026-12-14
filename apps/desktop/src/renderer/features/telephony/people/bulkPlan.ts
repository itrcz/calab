/**
 * «Раздать номера…» (CBF-314 C4, R5) — pure, tested: who gets which internal number, and how the
 * sequential run reports. There is no batch request on the server (one `POST …/sip/extensions` per
 * number, ≤ 500 per workspace), so the client plans, shows the plan, then sends one by one.
 */

export interface BulkPerson {
  userId: string;
  /** '' — «Без отдела». */
  departmentId: string;
}

export type BulkProblem = 'invalid' | 'taken' | 'duplicate' | 'exhausted';

export interface BulkRow {
  userId: string;
  /** '' when `problem` is 'exhausted' (no free number up to 6 digits). */
  number: string;
  /** The admin typed this one in the preview. */
  edited: boolean;
  /** Why the row will not be sent; null — it will. */
  problem: BulkProblem | null;
}

export interface BulkInput {
  /** The people without a number, in the list's order (me first, then by department and name). */
  people: readonly BulkPerson[];
  /** Every number in use (people, bots, unassigned, groups). */
  taken: Iterable<string>;
  /** «Начать с»: 2–6 digits; its width is kept («01» → 01, 02 … 10). */
  start: string;
  /** Only these departments ('' — «Без отдела»); null — everyone. */
  departments?: ReadonlySet<string> | null;
  /** Only these people (a retry of the failed ones); null — everyone. */
  only?: ReadonlySet<string> | null;
  /** Numbers the admin typed in the preview, by person. */
  overrides?: ReadonlyMap<string, string>;
}

const MAX = 999_999;
/** lib/sipPbx numberValid (2–6 digits; that module pulls the API client). */
const numberValid = (s: string): boolean => /^\d{2,6}$/.test(s);

/** The first free number from `from` up (the width of `from` kept with leading zeros), null past 6 digits. */
export function nextFree(from: string, taken: ReadonlySet<string>): string | null {
  if (!/^\d{1,6}$/.test(from)) return null;
  const width = from.length;
  for (let n = Number(from); n <= MAX; n++) {
    const s = String(n).padStart(width, '0');
    if (s.length > 6) return null;
    if (!taken.has(s) && numberValid(s)) return s;
  }
  return null;
}

/**
 * The plan: everyone chosen gets the next free number from «Начать с», taken numbers skipped; a
 * number typed in the preview stays with its person (and is skipped by the others) unless it is
 * not 2–6 digits, already taken or typed twice — then that row is marked and not sent. Past
 * 999999 the rest are marked «нет свободного номера».
 */
export function bulkPlan(i: BulkInput): BulkRow[] {
  const people = i.people.filter((p) => (!i.departments || i.departments.has(p.departmentId)) && (!i.only || i.only.has(p.userId)));
  const taken = new Set(i.taken);
  const overrides = i.overrides ?? new Map<string, string>();
  // The typed numbers first: they are reserved for their people.
  const typed = new Map<string, number>();
  for (const p of people) {
    const v = overrides.get(p.userId);
    if (v !== undefined) typed.set(v, (typed.get(v) ?? 0) + 1);
  }
  const used = new Set(taken);
  for (const v of typed.keys()) used.add(v);
  let cursor = i.start;
  let exhausted = !numberValid(i.start);
  return people.map((p): BulkRow => {
    const v = overrides.get(p.userId);
    if (v !== undefined) {
      const problem: BulkProblem | null = !numberValid(v) ? 'invalid' : taken.has(v) ? 'taken' : (typed.get(v) ?? 0) > 1 ? 'duplicate' : null;
      return { userId: p.userId, number: v, edited: true, problem };
    }
    const n = exhausted ? null : nextFree(cursor, used);
    if (n === null) {
      exhausted = true;
      return { userId: p.userId, number: '', edited: false, problem: 'exhausted' };
    }
    used.add(n);
    cursor = n;
    return { userId: p.userId, number: n, edited: false, problem: null };
  });
}

/**
 * A suggested «Начать с»: right after the highest three-digit number in use (the usual 100–999
 * plan), else 100.
 */
export function suggestStart(taken: Iterable<string>): string {
  let max = 99;
  for (const s of taken) if (/^\d{3}$/.test(s)) max = Math.max(max, Number(s));
  return max >= 999 ? '100' : String(max + 1);
}

// ---------------------------------------------------------------- the run

/** Why one number was not given: the server's word, or the run stopped before it. */
export type BulkFail = 'numberTaken' | 'hasNumber' | 'invalid' | 'other' | 'notSent';

export type BulkOutcome = { userId: string; number: string; ok: true } | { userId: string; number: string; ok: false; reason: BulkFail; text: string };

/**
 * A refusal of one row (the number taken, the person already has one, a bad number) — the run goes
 * on; anything else (the network, rights, the plan, a rate limit, the server) stops it: the same
 * error would hit every next row.
 */
export function bulkReason(e: unknown): { reason: BulkFail; stop: boolean } {
  // An ApiError's code and field (read by shape: this module stays free of the API client).
  const { code, field } = (typeof e === 'object' && e !== null ? e : {}) as { code?: unknown; field?: unknown };
  if (code === 'ERROR_CODE_SIP_EXTENSION_TAKEN') return { reason: field === 'userId' ? 'hasNumber' : 'numberTaken', stop: false };
  if (code === 'ERROR_CODE_VALIDATION' && field === 'number') return { reason: 'invalid', stop: false };
  if (code === 'ERROR_CODE_VALIDATION' && field === 'userId') return { reason: 'other', stop: false };
  return { reason: 'other', stop: true };
}

export interface RunOptions {
  /** At least this long between two requests' starts (a bounded rate). */
  gapMs: number;
  signal?: AbortSignal;
  /** Text of an error for a row (the caller's describeError). */
  describe: (e: unknown) => string;
  onResult?: (o: BulkOutcome, index: number) => void;
  /** Tests: the clock. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Sends the rows one by one (never in parallel), at least `gapMs` apart. A row refused alone is
 * reported and the run goes on; an error that would refuse every row stops it — the rest are
 * «notSent» (retried with the failed ones). An abort (the dialog closed) stops before the next
 * request; the outcome list then has only what was sent.
 */
export async function runBulk(rows: readonly BulkRow[], send: (r: BulkRow) => Promise<unknown>, o: RunOptions): Promise<BulkOutcome[]> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? realSleep;
  const out: BulkOutcome[] = [];
  let last = -Infinity;
  let stopped: string | null = null;
  for (const [i, r] of rows.entries()) {
    if (o.signal?.aborted) break;
    let res: BulkOutcome;
    if (stopped !== null) {
      res = { userId: r.userId, number: r.number, ok: false, reason: 'notSent', text: stopped };
    } else {
      const wait = last + o.gapMs - now();
      if (wait > 0) await sleep(wait);
      if (o.signal?.aborted) break;
      last = now();
      try {
        await send(r);
        res = { userId: r.userId, number: r.number, ok: true };
      } catch (e) {
        const why = bulkReason(e);
        const text = o.describe(e);
        if (why.stop) stopped = text;
        res = { userId: r.userId, number: r.number, ok: false, reason: why.reason, text };
      }
    }
    out.push(res);
    o.onResult?.(res, i);
  }
  return out;
}

/**
 * Every row of a run with its outcome: a row the run never reached (stopped, or the dialog closed)
 * is «notSent» — it counts as not given and goes into the retry.
 */
export function withUnsent(rows: readonly BulkRow[], outcomes: ReadonlyArray<BulkOutcome | undefined>): BulkOutcome[] {
  return rows.map((r, i) => outcomes[i] ?? { userId: r.userId, number: r.number, ok: false, reason: 'notSent', text: '' });
}

/** Every number in use, for the plan to skip: the station's list (people, bots, unassigned, groups) and the members' own. */
export function takenNumbers(extensions: Iterable<{ number: string }>, memberExtensions: Iterable<string>): Set<string> {
  const s = new Set<string>();
  for (const e of extensions) if (e.number) s.add(e.number);
  for (const n of memberExtensions) if (n) s.add(n);
  return s;
}

export function bulkSummary(outcomes: readonly BulkOutcome[]): { done: number; failed: number } {
  let done = 0;
  for (const o of outcomes) if (o.ok) done++;
  return { done, failed: outcomes.length - done };
}

/**
 * The people a retry is for: every failed row but those who got a number meanwhile («уже есть
 * номер» — a retry would fail again). Their numbers are planned anew (a taken one is skipped).
 */
export function retryPeople(outcomes: readonly BulkOutcome[]): Set<string> {
  const s = new Set<string>();
  for (const o of outcomes) if (!o.ok && o.reason !== 'hasNumber') s.add(o.userId);
  return s;
}

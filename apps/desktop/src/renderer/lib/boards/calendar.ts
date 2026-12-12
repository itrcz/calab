import type { Task } from '@calaba/protocol';
import { datePatch, dayNum, isoDay, spanOf, type DragMode, type Span } from './timeline';

/**
 * The calendar view's math (CBF-274, docs/08 «Доски задач — вид „Календарь"»): a month grid of
 * day keys (lib/calendar/time's `monthGrid`, the locale's week start), the dated tasks indexed by
 * day number (a task occupies every day of start … due; one date is that day), the per-day chip
 * cap with the «+N» overflow, and what a drag turns into as a PATCH (the timeline's `datePatch` /
 * `dragSpan` do the span part). Pure: the view only draws. Days are the contract's "YYYY-MM-DD"
 * (boards.proto) counted in UTC day numbers, so no zone shifts them.
 */

/** Chips a day cell draws before «+N» (the window: 6 × 7 cells × (cap + 1) rows at most). */
export const CHIPS_MAX = 3;

/** A task's days on the grid: start … due; a single date is that day (due alone — the due day). */
export const calSpan = (t: Pick<Task, 'startOn' | 'dueOn'>): Span | null => spanOf(t);

type RowTask = Pick<Task, 'id' | 'startOn' | 'dueOn' | 'number'>;

export interface CalIndex {
  /** UTC day number → task ids occupying it (multi-day tasks on every day of their span). */
  byDay: Map<number, string[]>;
  /** Tasks without any date — the «Без дат» block under the grid. */
  undated: string[];
}

/**
 * The grid's index: dated tasks spread over their days (ordered by start, then the board's
 * number), undated apart. A day's slice up to `CHIPS_MAX` is drawn, the rest counts into «+N».
 */
export function calIndex(tasks: readonly RowTask[]): CalIndex {
  const byDay = new Map<number, string[]>();
  const undated: string[] = [];
  const dated: Array<{ t: RowTask; s: Span }> = [];
  for (const t of tasks) {
    const s = calSpan(t);
    if (s) dated.push({ t, s });
    else undated.push(t.id);
  }
  dated.sort((a, b) => a.s.start - b.s.start || a.s.end - b.s.end || a.t.number - b.t.number);
  for (const { t, s } of dated) {
    for (let d = s.start; d <= s.end; d++) {
      const list = byDay.get(d);
      if (list) list.push(t.id);
      else byDay.set(d, [t.id]);
    }
  }
  return { byDay, undated };
}

/** The ids a day cell draws and how many more its «+N» counts. */
export function dayChips(ids: readonly string[] | undefined): { shown: string[]; more: number } {
  const all = ids ?? [];
  return { shown: all.slice(0, CHIPS_MAX), more: Math.max(0, all.length - CHIPS_MAX) };
}

/**
 * May the viewer drag this task's chip: a move of a range writes both dates, of a single date —
 * that one; an edge writes its own date (start / due), giving a single-date task the other date.
 * `startOn` / `dueOn`: the board's START_DATE / DUE_DATE features (ADR-0058 §3 — a switched-off
 * field is not written).
 */
export function calDraggable(t: Pick<Task, 'startOn' | 'dueOn'>, mode: DragMode, startOn: boolean, dueOn: boolean): boolean {
  const hasStart = !Number.isNaN(dayNum(t.startOn));
  const hasDue = !Number.isNaN(dayNum(t.dueOn));
  if (mode === 'start') return startOn;
  if (mode === 'end') return dueOn;
  return hasStart && hasDue ? startOn && dueOn : hasStart ? startOn : dueOn;
}

/** A chip dropped from the grid onto day `day` (move: the whole span shifts). */
export function movePatch(t: Pick<Task, 'startOn' | 'dueOn'>, from: number, to: number): { startOn?: string; dueOn?: string } {
  const span = calSpan(t);
  if (!span || to === from) return {};
  return datePatch(t, { start: span.start + (to - from), end: span.end + (to - from) });
}

/** A chip's edge dropped onto day `day`: the start / due moves there (never past the other edge). */
export function edgePatch(t: Pick<Task, 'startOn' | 'dueOn'>, mode: 'start' | 'end', day: number): { startOn?: string; dueOn?: string } {
  const span = calSpan(t);
  if (!span) return {};
  const delta = mode === 'start' ? day - span.start : day - span.end;
  if (delta === 0) return {};
  return datePatch(t, { start: mode === 'start' ? Math.min(span.start + delta, span.end) : span.start, end: mode === 'end' ? Math.max(span.end + delta, span.start) : span.end });
}

/** A task dropped from «Без дат» onto a day: the day becomes its due date (CBF-274). */
export function placeDuePatch(day: number): { dueOn: string } {
  return { dueOn: isoDay(day) };
}

/** Does the task continue on the left / right of this day (the chip's ‹ › marks)? */
export function continues(t: Pick<Task, 'startOn' | 'dueOn'>, day: number): { left: boolean; right: boolean } {
  const span = calSpan(t);
  return span ? { left: day > span.start, right: day < span.end } : { left: false, right: false };
}

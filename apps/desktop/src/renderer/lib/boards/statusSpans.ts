import { timestampMs } from '@bufbuild/protobuf/wkt';
import type { TaskStatusSpan } from '@calaba/protocol';
import { t } from '../../i18n';

/**
 * «Время в статусе» (the hover tooltip of the task's status): the spans of
 * GET /api/tasks/{id}/status-spans folded into one row per status — repeats summed, the current
 * status first, then the rest by how recently the task left them. Pure apart from `t()`.
 */

/** One status of the tooltip: its total time over every period. */
export interface SpanRow {
  /** `boardId:statusId` — statuses of different boards never merge (a task may have moved). */
  key: string;
  boardId: string;
  statusId: string;
  /** Total ms over all periods; for the open status, up to `now` of the last render. */
  ms: number;
  /** End of its newest period, ms (0 while it is the open one) — the sort key. */
  lastEnd: number;
  /** The status the task is in now (the span with no `to`). */
  open: boolean;
}

/** The spans as tooltip rows: one per status, the open one first, then by recency. */
export function spanRows(spans: readonly TaskStatusSpan[], now: number): SpanRow[] {
  const by = new Map<string, SpanRow>();
  for (const s of spans) {
    const from = s.from ? timestampMs(s.from) : 0;
    const to = s.to ? timestampMs(s.to) : now;
    const key = `${s.boardId}:${s.statusId}`;
    const row = by.get(key);
    if (row) {
      row.ms += Math.max(0, to - from);
      if (s.to) row.lastEnd = Math.max(row.lastEnd, to);
      else row.open = true; // a repeated status whose latest period is the open one
    } else {
      by.set(key, { key, boardId: s.boardId, statusId: s.statusId, ms: Math.max(0, to - from), lastEnd: s.to ? to : 0, open: !s.to });
    }
  }
  return [...by.values()].sort((a, b) => (a.open === b.open ? b.lastEnd - a.lastEnd || b.ms - a.ms : a.open ? -1 : 1));
}

/** A duration in at most two units: «12 мин», «2 ч 5 мин», «3 д 4 ч», «< 1 мин». */
export function formatSpan(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min === 0) return t('boards.span.less');
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  if (d > 0) return h > 0 ? t('boards.span.dh', { d, h }) : t('boards.span.d', { d });
  if (h > 0) return m > 0 ? t('boards.span.hm', { h, m }) : t('boards.span.h', { h });
  return t('boards.span.m', { m });
}

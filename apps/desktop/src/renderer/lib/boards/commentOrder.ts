import type { RowMeta } from '../../features/chat/grouping';

/**
 * The order of a task's comments (CBF-234): «oldest» is the chat's own (the default, nobody's habit
 * breaks), «newest» puts the latest on top so a long thread needs no scrolling. Personal, kept in
 * boardsUi. Comments and system entries are one list, so they stay interleaved in either order.
 */
export const COMMENT_ORDERS = ['oldest', 'newest'] as const;
export type CommentOrder = (typeof COMMENT_ORDERS)[number];
export const isCommentOrder = (v: unknown): v is CommentOrder => typeof v === 'string' && (COMMENT_ORDERS as readonly string[]).includes(v);

/** The items of `order` (the input is chronological); the same array when oldest first. */
export function orderComments<T>(items: readonly T[], order: CommentOrder): readonly T[] {
  return order === 'newest' ? items.toReversed() : items;
}

/**
 * Metas for a reversed list. The chronological metas say where a group starts and ends and where a
 * day changes; shown upside down the group's first row is its newest, and a date pill belongs above
 * the first row of a day on screen. `cache` (per key) keeps an unchanged meta's identity so memo rows
 * do not re-render.
 */
export function reverseMetas(metas: readonly RowMeta[], dayOf: (i: number) => string, keyOf: (i: number) => string, cache: Map<string, RowMeta>): RowMeta[] {
  const n = metas.length;
  const out = new Array<RowMeta>(n);
  for (let r = 0; r < n; r++) {
    const i = n - 1 - r;
    const m = metas[i] as RowMeta;
    const day = r === 0 || dayOf(i + 1) !== dayOf(i);
    const k = keyOf(i);
    const old = cache.get(k);
    const v = old && old.day === day && old.isNew === m.isNew && old.first === m.last && old.last === m.first ? old : { day, isNew: m.isNew, first: m.last, last: m.first };
    cache.set(k, v);
    out[r] = v;
  }
  return out;
}

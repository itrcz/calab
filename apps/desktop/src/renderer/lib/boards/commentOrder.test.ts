import { describe, expect, it } from 'vitest';
import { COMMENT_ORDERS, isCommentOrder, orderComments, reverseMetas } from './commentOrder';
import type { RowMeta } from '../../features/chat/grouping';

const meta = (day: boolean, first: boolean, last: boolean): RowMeta => ({ day, isNew: false, first, last });

describe('comment order (CBF-234)', () => {
  it('knows its values and defaults to the chat order', () => {
    expect(COMMENT_ORDERS[0]).toBe('oldest');
    expect(isCommentOrder('newest')).toBe(true);
    expect(isCommentOrder('desc')).toBe(false);
  });

  it('keeps the list oldest first and reverses it newest first, system entries included', () => {
    const feed = ['c1', 'sys-status', 'c2'];
    expect(orderComments(feed, 'oldest')).toBe(feed);
    expect(orderComments(feed, 'newest')).toEqual(['c2', 'sys-status', 'c1']);
  });

  it('puts a just-posted comment where the order says', () => {
    const after = ['a', 'b', 'new'];
    expect(orderComments(after, 'oldest').at(-1)).toBe('new');
    expect(orderComments(after, 'newest')[0]).toBe('new');
  });

  it('flips group edges and moves the date pill to the first row of a day on screen', () => {
    // chronological: day 1 [x, x], day 2 [y]
    const metas = [meta(true, true, false), meta(false, false, true), meta(true, true, true)];
    const days = ['d1', 'd1', 'd2'];
    const out = reverseMetas(metas, (i) => days[i] ?? '', (i) => `k${i}`, new Map());
    expect(out.map((m) => m.day)).toEqual([true, true, false]);
    expect(out[1]).toMatchObject({ first: true, last: false });
    expect(out[2]).toMatchObject({ first: false, last: true });
  });

  it('keeps meta identity across rebuilds so memo rows stay quiet', () => {
    const metas = [meta(true, true, true), meta(true, true, true)];
    const cache = new Map<string, RowMeta>();
    const run = (): RowMeta[] => reverseMetas(metas, (i) => `d${i}`, (i) => `k${i}`, cache);
    const a = run();
    const b = run();
    expect(b[0]).toBe(a[0]);
    expect(b[1]).toBe(a[1]);
  });
});

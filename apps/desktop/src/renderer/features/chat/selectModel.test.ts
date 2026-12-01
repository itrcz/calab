import { describe, expect, it } from 'vitest';
import { MAX_SELECTED, addRange, chronological, createPacer, toggleId } from './selectModel';

describe('toggleId', () => {
  it('adds and removes without touching the input', () => {
    const a = new Set<string>();
    const r1 = toggleId(a, 'x');
    expect([...r1.next]).toEqual(['x']);
    expect(a.size).toBe(0);
    expect(toggleId(r1.next, 'x').next.size).toBe(0);
  });
  it('refuses past the limit but still lets one go', () => {
    const full = new Set(Array.from({ length: MAX_SELECTED }, (_, i) => `m${i}`));
    const r = toggleId(full, 'extra');
    expect(r.full).toBe(true);
    expect(r.next.has('extra')).toBe(false);
    expect(toggleId(full, 'm0').next.size).toBe(MAX_SELECTED - 1);
  });
});

describe('addRange', () => {
  const feed = ['a', 'b', 'c', 'd', 'e'];
  it('selects both ends and everything between, either direction', () => {
    expect([...addRange(new Set(), feed, 'b', 'd').next]).toEqual(['b', 'c', 'd']);
    expect([...addRange(new Set(['a']), feed, 'e', 'c').next].sort()).toEqual(['a', 'c', 'd', 'e']);
  });
  it('falls back to a toggle when an end is not in the feed', () => {
    expect([...addRange(new Set(), feed, 'zz', 'c').next]).toEqual(['c']);
  });
  it('stops at the limit and says so', () => {
    const r = addRange(new Set(), feed, 'a', 'e', 3);
    expect(r.next.size).toBe(3);
    expect(r.full).toBe(true);
  });
});

describe('chronological', () => {
  it('orders by the feed regardless of the picking order', () => {
    expect(chronological(new Set(['m3', 'm1', 'm2']), ['m1', 'm2', 'm3', 'm4'])).toEqual(['m1', 'm2', 'm3']);
  });
  it('puts ids outside the loaded window first, by id', () => {
    expect(chronological(new Set(['m9', 'm2', 'm0']), ['m2', 'm3'])).toEqual(['m0', 'm9', 'm2']);
  });
});

describe('createPacer', () => {
  it('lets a burst of 5 through, then one per second', () => {
    let now = 0;
    const next = createPacer(5, 1, () => now);
    expect([1, 2, 3, 4, 5].map(() => next())).toEqual([0, 0, 0, 0, 0]);
    expect(next()).toBe(1000);
    // the caller sleeps 1 s, the next one needs another second
    now += 1000;
    expect(next()).toBe(1000);
  });
  it('refills while idle', () => {
    let now = 0;
    const next = createPacer(5, 1, () => now);
    for (let i = 0; i < 5; i++) next();
    now += 3000;
    expect([next(), next(), next()]).toEqual([0, 0, 0]);
    expect(next()).toBeGreaterThan(0);
  });
});

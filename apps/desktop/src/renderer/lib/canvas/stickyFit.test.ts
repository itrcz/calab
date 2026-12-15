import { describe, expect, it } from 'vitest';
import { STICKY_MIN_FONT, ellipsize, fitStickyFont } from './stickyFit';
import { STICKY_FONT, TextLayouter, isAutoSize } from './textLayout';
import type { TextBoxRec } from './types';

// Half an em per character, as in estimateMeasure: size 18 → 9 px per character.
const L = () => new TextLayouter((t, s) => t.length * s * 0.5);
const BASE = STICKY_FONT.m;

describe('fitStickyFont', () => {
  it('keeps the normal size while the text fits', () => {
    expect(fitStickyFont(L(), 'short', undefined, 200, 100)).toBe(BASE);
    expect(fitStickyFont(L(), '', undefined, 10, 10)).toBe(BASE);
  });

  it('shrinks a long text until it fits, and grows back when it is cut', () => {
    const l = L();
    const long = 'word '.repeat(40).trim();
    const size = fitStickyFont(l, long, undefined, 180, 120);
    expect(size).toBeLessThan(BASE);
    expect(size).toBeGreaterThan(STICKY_MIN_FONT);
    expect(l.layout(long, size, 180).height).toBeLessThanOrEqual(120);
    // The next size up does not fit: the result is the largest one that does.
    expect(l.layout(long, size + 1, 180).height).toBeGreaterThan(120);
    expect(fitStickyFont(l, 'word word', undefined, 180, 120)).toBe(BASE);
  });

  it('grows again when the sticky is stretched', () => {
    const l = L();
    const long = 'word '.repeat(40).trim();
    expect(fitStickyFont(l, long, undefined, 360, 240)).toBeGreaterThan(fitStickyFont(l, long, undefined, 180, 120));
  });

  it('shrinks for one word wider than the box instead of breaking it', () => {
    const l = L();
    const word = 'x'.repeat(30); // 270 px at 18
    const size = fitStickyFont(l, word, undefined, 150, 200);
    expect(size).toBeLessThan(BASE);
    expect(l.width(word, size)).toBeLessThanOrEqual(150);
    expect(l.layout(word, size, 150).lines).toEqual([word]);
  });

  it('stops at 8 px', () => {
    expect(fitStickyFont(L(), 'word '.repeat(500), undefined, 100, 40)).toBe(STICKY_MIN_FONT);
  });

  it('rejects far too much text with a few measurements and lays nothing out into the cache', () => {
    let calls = 0;
    const l = new TextLayouter((t, s) => {
      calls++;
      return t.length * s * 0.5;
    });
    expect(fitStickyFont(l, 'word '.repeat(1000), undefined, 160, 120)).toBe(STICKY_MIN_FONT);
    expect(calls).toBeLessThanOrEqual(4);
    expect(fitStickyFont(l, 'word '.repeat(40), undefined, 180, 120)).toBeLessThan(BASE);
    expect(l.size).toBe(0);
  });

  it('is deterministic and cached by its inputs', () => {
    const l = L();
    const a = fitStickyFont(l, 'word '.repeat(40), undefined, 180, 120);
    expect(fitStickyFont(L(), 'word '.repeat(40), undefined, 180, 120)).toBe(a);
    expect(l.fits.size).toBe(1);
    fitStickyFont(l, 'word '.repeat(40), undefined, 180, 120);
    expect(l.fits.size).toBe(1);
    l.setMeasure((t, s) => t.length * s * 0.6);
    expect(l.fits.size).toBe(0);
  });
});

describe('ellipsize', () => {
  it('cuts the tail to the lines that fit and ends it with an ellipsis', () => {
    const l = L();
    const lay = l.layout('word '.repeat(500), STICKY_MIN_FONT, 100);
    const out = ellipsize(l, lay, STICKY_MIN_FONT, 100, 40);
    expect(out.lines.length).toBe(Math.floor(40 / lay.lineHeight));
    expect(out.lines[out.lines.length - 1]?.endsWith('…')).toBe(true);
    expect(out.height).toBeLessThanOrEqual(40);
    expect(Math.max(...out.widths)).toBeLessThanOrEqual(100);
  });
  it('cuts again when the same layout gets a taller box', () => {
    const l = L();
    const lay = l.layout('word '.repeat(500), STICKY_MIN_FONT, 100);
    const short = ellipsize(l, lay, STICKY_MIN_FONT, 100, 40);
    const tall = ellipsize(l, lay, STICKY_MIN_FONT, 100, 80);
    expect(tall.lines.length).toBeGreaterThan(short.lines.length);
  });
  it('leaves a layout that fits alone', () => {
    const l = L();
    const lay = l.layout('hi', 18, 100);
    expect(ellipsize(l, lay, 18, 100, 100)).toBe(lay);
  });
});

describe('isAutoSize', () => {
  const sticky = (over: Record<string, unknown> = {}): TextBoxRec => ({ kind: 'sticky', id: 'a', z: 'a', x: 0, y: 0, w: 100, h: 100, color: 'yellow', text: '', ...over });
  it('is a sticky with no size picked', () => {
    expect(isAutoSize(sticky())).toBe(true);
    expect(isAutoSize(sticky({ fontSize: 'm' }))).toBe(false);
    expect(isAutoSize(sticky({ fontPx: 20 }))).toBe(false);
  });
});

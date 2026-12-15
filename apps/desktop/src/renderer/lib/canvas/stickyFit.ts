/**
 * Auto size of a sticky's text (CBF-308): the normal size while the text fits the box, smaller (down to 8 px) when it does not.
 * A pure function of (text, formatting, box, measure): every client computes the same size, so nothing is stored or synced.
 */
import { F_BOLD, type Fmt } from './richText';
import { LINE_HEIGHT, STICKY_FONT, type TextLayout, type TextLayouter } from './textLayout';

export const STICKY_MIN_FONT = 8;
const ELLIPSIS = '…';
const FITS_CAP = 2000;

/** The size in px at which `text` fits a `w` × `h` box, wrapped on words: `base` when it already does, else the largest whole size that does. */
export function fitStickyFont(layouter: TextLayouter, text: string, fmt: Fmt | undefined, w: number, h: number, base = STICKY_FONT.m): number {
  if (text.trim() === '' || w <= 0 || h <= 0) return base;
  const bw = Math.max(1, Math.round(w));
  const key = `${base}|${bw}|${Math.round(h * 10)}|${fmt?.key ?? ''}|${text}`;
  const hit = layouter.fits.get(key);
  if (hit !== undefined) return hit;
  const words = text.split(/\s+/).filter((x) => x !== '');
  const bold = fmt !== undefined && fmt.spans.length > 0;
  const lists = fmt !== undefined && fmt.lists.some((l) => l !== null);
  const fits = (size: number): boolean => {
    // Too much text for the box at all, by one measurement: the lines hold at most `bw` each (plus the space a break
    // drops), and the regular face is never wider than bold, a list only narrows the lines. A 5k-char sticky that is
    // far past the floor is then rejected without laying it out at every probed size.
    const rows = Math.floor((h + 0.01) / (size * LINE_HEIGHT));
    if (rows < 1 || layouter.width(text, size) > rows * (bw + 2 * layouter.width(' ', size))) return false;
    // A word wider than the box would be broken by letters: that is a reason to shrink, not to wrap.
    const avail = bw - (lists ? size * 2 : 0);
    for (const word of words) if (layouter.width(word, size, bold ? F_BOLD : 0) > avail) return false;
    return layouter.peek(text, fmt, size, bw).height <= h + 0.01;
  };
  let out: number;
  if (fits(base)) out = base;
  else if (!fits(STICKY_MIN_FONT)) out = STICKY_MIN_FONT;
  else {
    let lo = STICKY_MIN_FONT;
    let hi = base;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (fits(mid)) lo = mid;
      else hi = mid;
    }
    out = lo;
  }
  if (layouter.fits.size >= FITS_CAP) {
    const first = layouter.fits.keys().next();
    if (!first.done) layouter.fits.delete(first.value);
  }
  layouter.fits.set(key, out);
  return out;
}

/** Cut layouts by source layout; the cut also depends on the box (a sticky stretched taller keeps its layout). */
const clipped = new WeakMap<TextLayout, { w: number; keep: number; out: TextLayout }>();

/**
 * The layout cut to the lines that fit `h`, the last of them ending in an ellipsis; `lay` itself when everything fits.
 * Only for the 8 px floor, where the fit gave up: the text never leaves the sticky.
 */
export function ellipsize(layouter: TextLayouter, lay: TextLayout, size: number, w: number, h: number): TextLayout {
  const keep = Math.max(1, Math.floor((h + 0.01) / lay.lineHeight));
  if (lay.lines.length <= keep) return lay;
  const hit = clipped.get(lay);
  if (hit && hit.w === w && hit.keep === keep) return hit.out;
  const last = keep - 1;
  const lines = lay.lines.slice(0, keep);
  const widths = lay.widths.slice(0, keep);
  const segs = lay.segs?.slice(0, keep).map((l) => [...l]);
  const marks = lay.marks?.slice(0, keep);
  if (segs) {
    const line = segs[last] ?? [];
    const tail = line[line.length - 1];
    if (tail) {
      let text = tail.text.trimEnd();
      while (text !== '' && tail.x + layouter.width(text + ELLIPSIS, size, tail.f) > w) text = text.slice(0, -1);
      const t = text + ELLIPSIS;
      const tw = layouter.width(t, size, tail.f);
      line[line.length - 1] = { text: t, x: tail.x, w: tw, f: tail.f };
      lines[last] = line.map((s) => s.text).join('');
      widths[last] = tail.x + tw;
    }
  } else {
    let text = (lines[last] ?? '').trimEnd();
    while (text !== '' && layouter.width(text + ELLIPSIS, size) > w) text = text.slice(0, -1);
    lines[last] = text + ELLIPSIS;
    widths[last] = layouter.width(lines[last] ?? '', size);
  }
  const out: TextLayout = { lines, widths, lineHeight: lay.lineHeight, height: keep * lay.lineHeight, ...(segs ? { segs } : {}), ...(marks ? { marks } : {}) };
  clipped.set(lay, { w, keep, out });
  return out;
}

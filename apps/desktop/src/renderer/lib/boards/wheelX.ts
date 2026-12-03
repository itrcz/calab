/**
 * Scrollbars are never drawn (docs/08), so on a mouse without a horizontal wheel (Windows laptops)
 * a wide board has no way to reach its last column. A plain vertical wheel turn over `root` that did not start
 * over a vertically scrollable ancestor (a column's card list, at any scroll position) scrolls `root` sideways.
 * Returns the delta to add to `root.scrollLeft`, or 0 to leave the event alone.
 */
export function wheelToScrollX(e: Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode' | 'shiftKey' | 'ctrlKey' | 'target'>, root: HTMLElement): number {
  if (e.ctrlKey || e.shiftKey || e.deltaY === 0 || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return 0;
  if (root.scrollWidth <= root.clientWidth) return 0;
  const dy = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * root.clientWidth : e.deltaY;
  for (let n = e.target instanceof Element ? e.target : null; n && n !== root; n = n.parentElement) {
    if (n.scrollHeight <= n.clientHeight) continue;
    const oy = getComputedStyle(n).overflowY;
    if (oy !== 'auto' && oy !== 'scroll') continue;
    // Over a scrollable column a vertical gesture is the column's, even at its top/bottom edge: a trackpad
    // keeps sending deltaY after the list ends, and that must not slide the board (CBF-239).
    return 0;
  }
  const max = root.scrollWidth - root.clientWidth;
  if (dy < 0 ? root.scrollLeft <= 0 : root.scrollLeft >= max - 1) return 0;
  return dy;
}

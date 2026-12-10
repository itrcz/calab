/** Where my voice room's row is relative to the visible part of the room list; null = on screen. */
export type JumpDirection = 'above' | 'below' | null;

export function jumpDirection(visible: boolean, rowTop: number, viewTop: number): JumpDirection {
  if (visible) return null;
  return rowTop < viewTop ? 'above' : 'below';
}

/**
 * The list's scrollTop that puts the row in the middle of the visible part (`viewHeight` = the
 * list minus the island over its foot); a row taller than that keeps its top line in view.
 * `rowTop` is relative to the list's top edge as it is now.
 */
export function revealScrollTop({ scrollTop, rowTop, rowHeight, viewHeight }: { scrollTop: number; rowTop: number; rowHeight: number; viewHeight: number }): number {
  const pad = rowHeight >= viewHeight ? 8 : (viewHeight - rowHeight) / 2;
  return Math.max(0, Math.round(scrollTop + rowTop - pad));
}

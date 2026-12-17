import type { ChatMessage } from '../../stores/messages';

/**
 * Pure parts of the jump to a mention (CBF-322): whether a loaded target is only a deleted
 * placeholder, and where the «К упоминанию» button points.
 */

/** The target is in the window but deleted (a thread root's placeholder): not something to show. */
export function jumpTargetGone(items: readonly ChatMessage[] | undefined, id: string): boolean {
  const c = items?.find((x) => x.key === id || x.msg.id === id);
  return !!c && c.msg.deleted;
}

/** The nearest ancestor that scrolls vertically (a task panel's body around its comments). */
export function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY;
    if (y === 'auto' || y === 'scroll') return p;
  }
  return null;
}

export type ReturnDir = 'up' | 'down' | null;

export interface Span {
  top: number;
  bottom: number;
}

/**
 * «К упоминанию»: null while any part of the target row is in the viewport; else the way back.
 * A row not rendered (virtualised away, or its window replaced) is placed by its id against the
 * first rendered row's — ids are time-ordered (uuidv7); `newestFirst` lists flip it (task
 * comments, CBF-234).
 */
export function returnDirection(row: Span | null, view: Span, target: string, firstRendered: string, newestFirst = false): ReturnDir {
  if (row) {
    if (row.bottom <= view.top + 1) return 'up';
    if (row.top >= view.bottom - 1) return 'down';
    return null;
  }
  if (!firstRendered || !target) return null;
  const older = target < firstRendered;
  if (newestFirst) return older ? 'down' : 'up';
  return older ? 'up' : 'down';
}

import { rangeToMarkdown, sameRange } from '../../lib/selectionMarkdown';

/*
 * The selected fragment of a message for its menu (CBF-312 stage 2, ADR-0195): «Создать задачу из
 * фрагмента» / «Встреча по фрагменту». Read once when the menu opens, from the bubble's own press
 * and open handlers — no selection listener, no store, nothing per feed row.
 *
 * Why the press: on macOS a right click outside the selection makes the browser select the word
 * under the pointer before the menu opens. A fragment counts only when the selection at the open
 * is the one the user had when pressing — a right click on the selection, the «…» button (its
 * mousedown keeps the selection). A menu opened from the keyboard after a drag has no such press:
 * it acts on the whole message.
 */

/** The selection as it was at the last press on a bubble (null: none or collapsed). */
let pressed: Range | null = null;

function currentRange(): Range | null {
  const sel = window.getSelection();
  return sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
}

/** A pointer goes down on a bubble: remember the selection before the browser changes it. */
export function notePress(): void {
  pressed = currentRange()?.cloneRange() ?? null;
}

/** The marker of a message's rendered markdown (MessageBubble): the root the fragment is mapped in. */
export const MD_ROOT = 'data-message-text';
/** Spread on that element. */
export const MD_ROOT_ATTR = { [MD_ROOT]: '' } as const;

/**
 * The fragment for the menu of `bubble` opening now: the selection's markdown when it lies inside
 * this message's text; its plain text when it is inside the bubble but not mappable (a table, a
 * link card, a caption); '' when there is none, it leaves the bubble (several messages: the menu
 * acts on its own message as a whole), it changed since the press, or it is the whole text.
 */
export function menuFragment(bubble: Element, source: string): string {
  const range = currentRange();
  const was = pressed;
  pressed = null;
  // No selection at the press means the browser made this one (the word under a right click).
  if (!range || !was || !sameRange(was, range)) return '';
  if (!bubble.contains(range.startContainer) || !bubble.contains(range.endContainer)) return '';
  const root = bubble.querySelector(`[${MD_ROOT}]`);
  if (root && root.contains(range.startContainer) && root.contains(range.endContainer)) {
    const md = rangeToMarkdown(root, range, source);
    return md === null || md === source ? '' : md;
  }
  // As the browser reads it: hidden text (the time's spacer) is not part of it.
  const plain = (window.getSelection()?.toString() ?? '').trim();
  return plain === source.trim() ? '' : plain;
}

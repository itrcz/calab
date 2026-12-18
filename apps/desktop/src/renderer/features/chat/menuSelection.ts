import { rangeToMarkdown, sameRange } from '../../lib/selectionMarkdown';

/*
 * The selected fragment of a message for its menu (CBF-312 stage 2, ADR-0195): «Создать задачу из
 * фрагмента» / «Встреча по фрагменту». Read once when the menu opens, from the bubble's own press
 * and open handlers — no selection listener, no store, nothing per feed row.
 *
 * Why the press: on macOS a right click (or Ctrl+click) outside the selection makes the browser
 * select the word under the pointer before the menu opens. Such a selection is the browser's, not
 * the reader's: it is dropped at the open (so «Копировать текст» copies the whole message too) and
 * the menu acts on the whole message. Any other selection — kept under a right click on it, kept by
 * the «…» button (its mousedown keeps it), or there when the menu opens from the keyboard — counts.
 */

/** The last press on a bubble: the selection then, and whether it opens the context menu itself. */
let pressed: { range: Range | null; secondary: boolean; at: number } | null = null;

/** A secondary press opens the menu within this time (macOS: on the press itself). */
const PRESS_MENU_MS = 1000;

function currentRange(): Range | null {
  const sel = window.getSelection();
  return sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
}

/** A pointer goes down on a bubble: remember the selection before the browser changes it. O(1). */
export function notePress(e: { button: number; ctrlKey: boolean }): void {
  pressed = {
    range: currentRange()?.cloneRange() ?? null,
    secondary: e.button === 2 || (e.button === 0 && e.ctrlKey),
    at: performance.now(),
  };
}

/** The marker of a message's rendered markdown (MessageBubble): the root the fragment is mapped in. */
export const MD_ROOT = 'data-message-text';
/** Spread on that element. */
export const MD_ROOT_ATTR = { [MD_ROOT]: '' } as const;

/** The marker of the message's text in the phone's menu card (MenuTextPicker). */
export const MENU_TEXT = 'data-menu-text';

/**
 * Drops a selection made in the phone's menu card. Left alone it outlives the card: iOS keeps its
 * «Скопировать / Перевести» bar over the screen until the card's nodes are gone.
 */
export function clearMenuText(): void {
  const sel = window.getSelection();
  const at = sel?.anchorNode;
  const el = at instanceof Element ? at : at?.parentElement;
  if (el?.closest(`[${MENU_TEXT}]`)) sel?.removeAllRanges();
}

/** No text between the end of `el` and the end of `range` (a triple click ends at the next block's offset 0). */
function endsRightAfter(el: Element, range: Range): boolean {
  const tail = range.cloneRange();
  tail.setStart(el, el.childNodes.length);
  return !tail.toString().trim();
}

/**
 * The fragment for the menu of `bubble` opening now: the selection's markdown, clipped to this
 * message's text (the author line, the time, a link card around it are not the message's text);
 * its plain text when it lies inside the bubble but outside the text (a table, a link card, a
 * caption); '' when there is none, it leaves the bubble (several messages: the menu acts on its
 * own message as a whole), the opening right click made it, or it is the whole text.
 */
export function menuFragment(bubble: Element, source: string): string {
  const range = currentRange();
  const was = pressed;
  pressed = null;
  if (!range) return '';
  if (was?.secondary && performance.now() - was.at < PRESS_MENU_MS && !(was.range && sameRange(was.range, range))) {
    // The right click selected the word under it: not the reader's selection.
    window.getSelection()?.removeAllRanges();
    return '';
  }
  if (!bubble.contains(range.startContainer)) return '';
  if (!bubble.contains(range.endContainer) && !endsRightAfter(bubble, range)) return '';
  const root = bubble.querySelector(`[${MD_ROOT}]`);
  if (root && range.intersectsNode(root)) {
    const r = range.cloneRange();
    if (!root.contains(r.startContainer)) r.setStart(root, 0);
    if (!root.contains(r.endContainer)) r.setEnd(root, root.childNodes.length);
    const md = rangeToMarkdown(root, r, source);
    return md === null || md === source ? '' : md;
  }
  // As the browser reads it: hidden text (the time's spacer) is not part of it.
  const plain = (window.getSelection()?.toString() ?? '').trim();
  return plain === source.trim() ? '' : plain;
}

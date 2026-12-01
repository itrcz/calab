/**
 * Formatting a textarea in place (docs/08 «Форматирование в поле»): the composer field and the
 * expanded editor apply the same edit (editorLogic.formatSelection) the same way.
 */
import { applyEdit, formatSelection, type FormatKind } from './editorLogic';

/**
 * Applies `kind` to the field's selection. `execCommand('insertText')` keeps the field's own undo
 * stack (⌘Z takes a bold back) and fires `input`, so the owner's onChange sees the new text. Where
 * it is gone, the value is set through the native setter and `input` is fired by hand (React reads
 * that as a change too); the undo stack is lost then.
 */
export function applyFormat(el: HTMLTextAreaElement, kind: FormatKind): void {
  const edit = formatSelection(el.value, el.selectionStart, el.selectionEnd, kind);
  el.focus();
  el.setSelectionRange(edit.from, edit.to);
  // An empty insert deletes the range; a no-op edit (nothing to clear) changes nothing.
  if (el.value.slice(edit.from, edit.to) === edit.insert) {
    el.setSelectionRange(edit.selStart, edit.selEnd);
    return;
  }
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to edit a textarea without losing its undo stack
  const done = edit.insert ? document.execCommand('insertText', false, edit.insert) : document.execCommand('delete');
  if (!done) {
    const next = applyEdit(el.value, edit);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, next.text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.setSelectionRange(edit.selStart, edit.selEnd);
}

/** Whether the field has a non-empty selection. */
export function hasSelection(el: HTMLTextAreaElement | null): boolean {
  return !!el && el.selectionStart !== el.selectionEnd;
}

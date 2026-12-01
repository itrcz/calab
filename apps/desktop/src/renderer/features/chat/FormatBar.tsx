/**
 * The formatting bar over a selection in a composer field (docs/08 «Форматирование в поле», like
 * Telegram): the editor's buttons, above the selected text on the desktop, a strip over the field
 * (so above the keyboard) on the phone. A leaf with its own state: a selection never re-renders
 * the composer or the feed. Listens to `selectionchange` only while its field has the focus.
 */
import { memo, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { t } from '../../i18n';
import { useMobile } from '../../lib/mobile';
import type { FormatKind } from './editorLogic';
import { FormatButtons } from './FormatButtons';

/** Where the bar goes: the selection's top centre, in px from the composer row's top-left. */
interface At {
  x: number;
  y: number;
}

/** Styles a measuring copy of the textarea needs to wrap its text the same way. */
const MIRROR = [
  'boxSizing',
  'width',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'fontStretch',
  'fontSize',
  'lineHeight',
  'fontFamily',
  'letterSpacing',
  'wordSpacing',
  'tabSize',
] as const;

/** Offsets (in the textarea's box, before its scroll) of the caret positions `a` and `b`. */
function caretBox(el: HTMLTextAreaElement, a: number, b: number): { ax: number; ay: number; bx: number; by: number } {
  const cs = getComputedStyle(el);
  const div = document.createElement('div');
  for (const p of MIRROR) div.style[p] = cs[p];
  Object.assign(div.style, { position: 'absolute', visibility: 'hidden', top: '0', left: '-9999px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', height: 'auto' });
  const v = el.value;
  const sa = document.createElement('span');
  const sb = document.createElement('span');
  div.append(v.slice(0, a), sa, v.slice(a, b), sb, v.slice(b) || '.');
  document.body.append(div);
  const r = { ax: sa.offsetLeft, ay: sa.offsetTop, bx: sb.offsetLeft, by: sb.offsetTop };
  div.remove();
  return r;
}

/** The bar's place for the field's selection, or null (no selection, not focused). */
function measure(el: HTMLTextAreaElement, row: HTMLElement): At | null {
  if (document.activeElement !== el || el.selectionStart === el.selectionEnd) return null;
  const c = caretBox(el, el.selectionStart, el.selectionEnd);
  const box = el.getBoundingClientRect();
  const rowBox = row.getBoundingClientRect();
  // One line: over its middle; several: over the field's middle, at the first line.
  const x = c.ay === c.by ? (c.ax + c.bx) / 2 : el.clientWidth / 2;
  // A first line scrolled out of the field: the bar stays at the field's top.
  const y = Math.max(0, c.ay - el.scrollTop);
  return { x: Math.round(box.left - rowBox.left + x), y: Math.round(box.top - rowBox.top + y) };
}

export const FormatBar = memo(function FormatBar({
  fieldRef,
  rowRef,
  onFormat,
  text,
}: {
  fieldRef: RefObject<HTMLTextAreaElement | null>;
  /** The composer row the bar is positioned in. */
  rowRef: RefObject<HTMLElement | null>;
  onFormat: (k: FormatKind) => void;
  /** The field's text: a value set by code (sent, cleared) fires no `selectionchange`. */
  text: string;
}): ReactNode {
  const mobile = useMobile();
  const [at, setAt] = useState<At | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const recheck = useRef<(() => void) | null>(null);
  const shown = at !== null;

  useEffect(() => {
    // Only while the bar is up: typing with no selection costs nothing here.
    if (shown) recheck.current?.();
  }, [text, shown]);

  useEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    let frame = 0;
    let dragging = false;
    const update = (): void => {
      frame = 0;
      const row = rowRef.current;
      const next = dragging || !row ? null : measure(el, row);
      setAt((was) => (was?.x === next?.x && was?.y === next?.y ? was : next));
    };
    // A task, not rAF: a burst of events measures once, and an occluded window (no frames) still hides it.
    const schedule = (): void => {
      if (!frame) frame = window.setTimeout(update, 0);
    };
    recheck.current = schedule;
    // The bar shows once the mouse lets go (not under a selection being dragged).
    const onUp = (): void => {
      dragging = false;
      schedule();
    };
    const onDown = (e: PointerEvent): void => {
      if (e.pointerType !== 'mouse') return;
      dragging = true;
      schedule();
      window.addEventListener('pointerup', onUp, { once: true });
    };
    const onFocus = (): void => {
      document.addEventListener('selectionchange', schedule);
      el.addEventListener('scroll', schedule, { passive: true });
      schedule();
    };
    const onBlur = (): void => {
      document.removeEventListener('selectionchange', schedule);
      el.removeEventListener('scroll', schedule);
      if (frame) window.clearTimeout(frame);
      frame = 0;
      setAt(null);
    };
    el.addEventListener('focus', onFocus);
    el.addEventListener('blur', onBlur);
    el.addEventListener('pointerdown', onDown);
    if (document.activeElement === el) onFocus();
    return () => {
      recheck.current = null;
      onBlur();
      el.removeEventListener('focus', onFocus);
      el.removeEventListener('blur', onBlur);
      el.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointerup', onUp);
    };
  }, [fieldRef, rowRef]);

  if (!at) return null;
  const row = rowRef.current;
  // Kept inside the composer row: half the bar's width from either edge.
  const half = (barRef.current?.offsetWidth ?? 320) / 2;
  const left = row ? Math.min(Math.max(at.x, half), Math.max(half, row.clientWidth - half)) : at.x;
  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t('chat.editor.format')}
      data-testid="format-bar"
      className={
        mobile
          ? 'mat-popover anim-in absolute inset-x-0 bottom-full z-[var(--z-popover)] mb-2 flex items-center gap-0.5 overflow-x-auto rounded-[var(--radius-card)] p-1'
          : 'mat-popover anim-in absolute z-[var(--z-popover)] flex -translate-x-1/2 -translate-y-full items-center gap-0.5 rounded-[var(--radius-card)] p-1'
      }
      style={mobile ? undefined : { left, top: at.y - 6 }}
    >
      <FormatButtons onFormat={onFormat} testIdPrefix="format" />
    </div>
  );
});

import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Markdown } from '../../lib/markdown/Markdown';
import { rangeToMarkdown } from '../../lib/selectionMarkdown';
import { MD_ROOT_ATTR, MENU_TEXT } from './menuSelection';
import { mentionLabel } from './mentionText';

/**
 * Phone (CBF-323, ADR-0195 stage 3): the message's text on top of its long-press menu, and this
 * copy is selectable — bubbles in the feed are not (styles.css: a long press there is the menu).
 * The iOS handles pick a fragment as in Telegram; the menu's «Копировать текст», «Ответить
 * с цитатой», «Цитировать в треде», «Создать задачу из фрагмента» act on it. The selection is read
 * on every change while the menu is open (one listener, only while this card is mounted): a tap on a
 * menu item may clear the selection before the item fires, so the menu keeps the last fragment
 * (MessageMenu).
 * `onOpen`: the card opened. `onPick`: the fragment as markdown, '' when the selection is gone or
 * outside this text.
 */
export function MenuTextPicker({ text, workspaceId, onOpen, onPick }: { text: string; workspaceId: string; onOpen: () => void; onPick: (md: string) => void }): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(onOpen, [onOpen]);
  useEffect(() => {
    const read = (): void => {
      const root = ref.current;
      // The card is closing: the selection goes with it, its items keep their labels.
      if (root?.closest('[data-state=closed]')) return;
      const sel = window.getSelection();
      const range = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
      const md = root && range && root.contains(range.startContainer) && root.contains(range.endContainer) ? rangeToMarkdown(root, range, text) : null;
      onPick(md ?? '');
    };
    document.addEventListener('selectionchange', read);
    return () => document.removeEventListener('selectionchange', read);
  }, [text, onPick]);
  // Mentions as names with the id the fragment needs (selectionMarkdown reads `data-mention`).
  const mention = useCallback(
    (v: string, key: string) => (
      <span key={key} data-mention={v} className="font-medium text-accent-text">
        {mentionLabel(workspaceId, v)}
      </span>
    ),
    [workspaceId],
  );
  return (
    <div
      ref={ref}
      {...MD_ROOT_ATTR}
      {...{ [MENU_TEXT]: '' }}
      data-testid="menu-text"
      className="selectable mx-0.5 mb-1 max-h-[38dvh] overflow-y-auto whitespace-pre-wrap break-words rounded-[8px] bg-hover px-2.5 py-2 text-body text-fg"
    >
      <Markdown text={text} mention={mention} />
    </div>
  );
}

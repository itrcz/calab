/**
 * The composer's expanded editor (docs/08 «Расширенный редактор», like Telegram): the same draft as
 * the field — `text` is the composer's own state, nothing is stored here — in a near-full-window
 * dialog with a formatting bar. Enter is a newline; ⌘/Ctrl+Enter or «Отправить» sends; Esc and
 * «Свернуть» go back to the field (draft kept); «Удалить» clears it after a confirmation.
 */
import { Redo2, Undo2 } from 'lucide-react';
import { memo, useCallback, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { confirmAction } from '../../components/Confirm';
import { Button, IconButton, MOD, Modal } from '../../components/ui';
import { t } from '../../i18n';
import { editorKey, type FormatKind } from './editorLogic';
import { windowShortcutWins } from '../../services/hotkeys';
import { applyFormat, hasSelection } from './fieldFormat';
import { FormatButtons, keepFocus } from './FormatButtons';

export interface Sel {
  start: number;
  end: number;
}

interface BarProps {
  onFormat: (k: FormatKind) => void;
  onHistory: (cmd: 'undo' | 'redo') => void;
}

/** The formatting bar: undo / redo and the composer's formatting set. Memo: props are stable, typing never re-renders it. */
const FormatBar = memo(function FormatBar({ onFormat, onHistory }: BarProps): ReactNode {
  return (
    <div role="toolbar" aria-label={t('chat.editor.format')} className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line py-1.5" data-testid="editor-toolbar">
      <IconButton label={t('chat.editor.undo')} shortcut={`${MOD}Z`} onMouseDown={keepFocus} onClick={() => onHistory('undo')} data-testid="editor-undo" className="mobile:size-11">
        <Undo2 className="size-4" aria-hidden />
      </IconButton>
      <IconButton label={t('chat.editor.redo')} shortcut={`${MOD}⇧Z`} onMouseDown={keepFocus} onClick={() => onHistory('redo')} data-testid="editor-redo" className="mobile:size-11">
        <Redo2 className="size-4" aria-hidden />
      </IconButton>
      <span className="mx-1.5 h-4 w-px shrink-0 bg-line" aria-hidden />
      <FormatButtons onFormat={onFormat} testIdPrefix="editor" />
    </div>
  );
});

export function ExpandedEditor({
  title,
  text,
  setText,
  maxLength,
  initialSel,
  attachments,
  canSubmit,
  editing,
  onSend,
  onCollapse,
  onDelete,
}: {
  /** Where the text goes: «Сообщение в #общий», «Сообщение для Анны»… */
  title: string;
  text: string;
  /** The composer's own setter: the field and the editor are one draft. */
  setText: (s: string) => void;
  maxLength: number;
  /** The field's selection when the editor opened: the caret stays where it was. */
  initialSel: Sel;
  /** The staged files (the composer's own grid), shown above the buttons. */
  attachments: ReactNode;
  /** There is something to send. */
  canSubmit: boolean;
  /** Editing a sent message: «Сохранить» instead of «Отправить». */
  editing: boolean;
  /** Sends; true when it went (the composer then collapses the editor). */
  onSend: () => void;
  /** Back to the field with the editor's selection. */
  onCollapse: (sel: Sel) => void;
  /** Clears the draft (after the confirmation here). */
  onDelete: () => void;
}): ReactNode {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  // The field's selection when the editor opened, read once on mount: later it is the user's.
  const initialSelRef = useRef(initialSel);

  // The textarea sits in a Radix portal that mounts one pass after this component, so «on mount» is
  // the moment the node is attached (a layout effect on first render sees `ref.current === null`
  // and would apply `initialSel` on the first keystroke instead — CBF-178).
  const attach = useCallback((el: HTMLTextAreaElement | null): void => {
    ref.current = el;
    if (!el) return;
    const sel = initialSelRef.current;
    el.focus();
    el.setSelectionRange(sel.start, sel.end);
    // Bring the caret into view (focus() alone leaves a long text at its top).
    const line = Number.parseFloat(getComputedStyle(el).lineHeight) || 24;
    const row = el.value.slice(0, sel.start).split('\n').length - 1;
    el.scrollTop = Math.max(0, row * line - el.clientHeight / 2);
  }, []);

  const collapse = useCallback((): void => {
    const el = ref.current;
    onCollapse(el ? { start: el.selectionStart, end: el.selectionEnd } : initialSel);
  }, [onCollapse, initialSel]);

  // The same edit as the composer field's (fieldFormat): `input` reaches onChange → setText.
  const onFormat = useCallback((kind: FormatKind): void => {
    if (ref.current) applyFormat(ref.current, kind);
  }, []);

  const onHistory = useCallback((cmd: 'undo' | 'redo'): void => {
    ref.current?.focus();
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- drives the field's own undo stack
    document.execCommand(cmd);
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    const a = editorKey(e.nativeEvent);
    if (!a) return;
    // ⌘⇧M is also the global «mute»: with nothing selected, or in a call, it stays that (as in the field).
    if (a.type === 'format' && windowShortcutWins(e.nativeEvent, hasSelection(e.currentTarget))) return;
    e.preventDefault();
    e.stopPropagation();
    if (a.type === 'send') {
      if (canSubmit) onSend();
    } else onFormat(a.kind);
  };

  const remove = (): void => {
    void confirmAction(t('chat.editor.deleteTitle'), t('chat.editor.deleteText'), t('common.delete')).then((ok) => {
      if (ok) onDelete();
    });
  };

  return (
    <Modal
      full
      open
      onClose={collapse}
      title={title}
      initialFocus={ref}
      focusOnPhone
      footer={
        <>
          <Button variant="destructive" className="mr-auto mobile:mr-0" onClick={remove} disabled={!text && !attachments} data-testid="editor-delete">
            {t('common.delete')}
          </Button>
          <Button variant="secondary" onClick={collapse} data-testid="editor-collapse">
            {t('chat.editor.collapse')}
          </Button>
          <Button variant="primary" onClick={onSend} disabled={!canSubmit} data-testid="editor-send">
            {editing ? t('common.save') : t('chat.send')}
          </Button>
        </>
      }
    >
      <FormatBar onFormat={onFormat} onHistory={onHistory} />
      <textarea
        ref={attach}
        value={text}
        maxLength={maxLength}
        aria-label={title}
        placeholder={t('chat.editor.placeholder')}
        data-testid="editor-field"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        className="selectable min-h-0 w-full flex-1 resize-none bg-transparent py-3 text-list leading-6 placeholder:text-faint focus:outline-none"
      />
      {text.length > maxLength - 200 ? (
        <div className="shrink-0 pb-2 text-right text-micro text-warn">
          {text.length}/{maxLength}
        </div>
      ) : null}
      {attachments ? <div className="shrink-0 pb-3">{attachments}</div> : null}
    </Modal>
  );
}

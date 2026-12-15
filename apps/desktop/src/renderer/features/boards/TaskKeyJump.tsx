import { memo, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Input, cx } from '../../components/ui';
import { t } from '../../i18n';
import { jumpToKey } from '../../services/boards';

/**
 * The task key of the header's breadcrumbs (CBF-313). A button with the key; a click (Enter, Space)
 * turns it into a field in place, prefilled and selected: another key («cbf-312») + Enter opens
 * that task, a bare queue key («DEV») its queue, Esc or a click outside gives the key back without
 * going anywhere. Nothing found (or not allowed: the same answer) — «Задача не найдена» beside the
 * field, the task stays. The state is local: the header does not render on typing, and the server
 * is asked on Enter only.
 */
export const TaskKeyJump = memo(function TaskKeyJump({ taskKey, workspaceId, className }: { taskKey: string; workspaceId: string; className: string }): ReactNode {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(taskKey);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  // An answer that arrives after Esc or after the field is gone is not acted on.
  const ask = useRef(0);
  const errId = useId();

  useEffect(() => {
    if (editing) input.current?.select();
    else if (refocus.current) {
      refocus.current = false;
      button.current?.focus();
    }
  }, [editing]);

  const close = useCallback((focusKey: boolean) => {
    ask.current++;
    refocus.current = focusKey;
    setBusy(false);
    setError(false);
    setEditing(false);
  }, []);

  const submit = useCallback(() => {
    if (busy) return;
    const n = ++ask.current;
    setBusy(true);
    setError(false);
    void jumpToKey(workspaceId, value).then((ok) => {
      if (ask.current !== n) return;
      setBusy(false);
      if (ok) close(false);
      else setError(true);
    });
  }, [busy, workspaceId, value, close]);

  if (!editing) {
    return (
      <button
        ref={button}
        type="button"
        onClick={() => {
          setValue(taskKey);
          setEditing(true);
        }}
        className={className}
        data-testid="panel-key"
      >
        {taskKey}
      </button>
    );
  }
  return (
    <>
      <Input
        ref={input}
        value={value}
        maxLength={16}
        autoFocus
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="characters"
        readOnly={busy}
        aria-label={t('boards.keyJump.label')}
        aria-invalid={error || undefined}
        aria-busy={busy || undefined}
        aria-describedby={errId}
        className={cx('w-28 shrink-0 tabular-nums', error && 'border-danger')}
        onChange={(e) => {
          setValue(e.target.value);
          setError(false);
        }}
        onBlur={() => close(false)}
        onKeyDown={(e) => {
          // The board's hotkeys and the panel's Esc stay out of the field.
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            submit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            close(true);
          }
        }}
        data-testid="panel-key-input"
      />
      <span id={errId} role="status" aria-live="polite" className={cx('min-w-0 truncate px-1 text-caption text-danger-text', !error && 'sr-only')} data-testid="panel-key-error">
        {error ? t('boards.keyJump.notFound') : ''}
      </span>
    </>
  );
});

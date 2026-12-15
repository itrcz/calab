import { memo, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Input, cx } from '../../components/ui';
import { t } from '../../i18n';
import { parseKeyJump } from '../../lib/boards/keyJump';
import { jumpToKey } from '../../services/boards';
import { linkOrigins } from '../../services/links';

/**
 * The task key of the header's breadcrumbs (CBF-313). A button with the key; a click (Enter, Space)
 * turns it into a field in place, prefilled and selected: another key («cbf-312») or a pasted task
 * link + Enter opens that task, a bare queue key («DEV») its queue, the same key just closes, Esc or
 * a click outside gives the key back without going anywhere (a lookup still in flight is dropped).
 * Nothing found (or not allowed: the same answer) — «Задача не найдена» under the field, floating
 * (the header keeps its height and its row), the task stays. The state is local: the header does not
 * render on typing, and the server is asked on Enter only.
 */
export const TaskKeyJump = memo(function TaskKeyJump({ taskKey, workspaceId, className }: { taskKey: string; workspaceId: string; className: string }): ReactNode {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(taskKey);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  // The current lookup; bumped when the field closes, the task changes or the header goes, so a
  // late answer neither navigates nor touches the state.
  const ask = useRef(0);
  const errId = useId();

  // Another task in the same header (j/k, a link, a jump): the field of the old one is gone.
  useEffect(() => {
    setEditing(false);
    setError(false);
    setBusy(false);
    const lookups = ask;
    return () => {
      lookups.current++;
    };
  }, [taskKey]);

  useEffect(() => {
    if (editing) refocus.current = false;
    else if (refocus.current) {
      refocus.current = false;
      button.current?.focus();
    }
  }, [editing]);

  const close = useCallback((focusKey: boolean) => {
    ask.current++;
    if (focusKey) refocus.current = true;
    setBusy(false);
    setError(false);
    setEditing(false);
  }, []);

  const submit = useCallback(() => {
    if (busy) return;
    const j = parseKeyJump(value);
    if (j?.kind === 'task' && j.key === taskKey.toUpperCase()) {
      close(true);
      return;
    }
    const n = ++ask.current;
    const alive = (): boolean => ask.current === n;
    setBusy(true);
    setError(false);
    void jumpToKey(workspaceId, value, { origins: linkOrigins(), alive }).then((ok) => {
      if (!alive()) return;
      setBusy(false);
      if (ok) close(false);
      else {
        setError(true);
        input.current?.select();
      }
    });
  }, [busy, value, taskKey, workspaceId, close]);

  if (!editing) {
    return (
      <button
        ref={button}
        type="button"
        onClick={() => {
          // Synchronously, inside the tap: a phone raises its keyboard only for a focus in the gesture.
          flushSync(() => {
            setValue(taskKey);
            setError(false);
            setEditing(true);
          });
          input.current?.focus();
          input.current?.select();
        }}
        className={className}
        data-testid="panel-key"
      >
        {taskKey}
      </button>
    );
  }
  return (
    // Phone: the field is a header control like the others (36 px, its 44 px target is the wrapper's
    // `bar-hit`) and takes the row's free room, shrinking; the header hides its crumbs meanwhile
    // (`data-key-editing`, PanelHeader), so nothing is pushed off a 375 px screen.
    <span className="relative flex shrink-0 items-center mobile:min-w-0 mobile:flex-1 mobile:shrink rounded-[var(--radius-control)] bar-hit" data-key-editing>
      <Input
        ref={input}
        value={value}
        maxLength={256}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="characters"
        readOnly={busy}
        aria-label={t('boards.keyJump.label')}
        aria-invalid={error || undefined}
        aria-busy={busy || undefined}
        aria-describedby={errId}
        className={cx('relative w-32 tabular-nums mobile:h-(--bar-ctl-h-phone)! mobile:min-h-(--bar-ctl-h-phone)! mobile:w-full mobile:min-w-0 mobile:px-3', error && 'border-danger')}
        onChange={(e) => {
          setValue(e.target.value);
          setError(false);
        }}
        onBlur={() => close(false)}
        onKeyDown={(e) => {
          // The board's hotkeys and the panel's Esc stay out of the field.
          e.stopPropagation();
          // An IME's Enter confirms the composition, not the field.
          if (e.nativeEvent.isComposing) return;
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
      {/* Present (empty) from the field's start, so the live region announces the error only. */}
      <span
        id={errId}
        role="status"
        aria-live="polite"
        className={cx(
          'absolute left-0 top-full z-20 mt-1 whitespace-nowrap rounded-[var(--radius-control)] border border-line bg-elev px-2 py-1 text-caption text-danger-text shadow-[var(--shadow-popover)]',
          !error && 'sr-only',
        )}
        data-testid="panel-key-error"
      >
        {error ? t('boards.keyJump.notFound') : ''}
      </span>
    </span>
  );
});

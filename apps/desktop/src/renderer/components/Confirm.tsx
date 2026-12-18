import { useId, useState, type ReactNode } from 'react';
import { create } from 'zustand';
import { t } from '../i18n';
import { Button, Input, Modal } from './ui';

/** The text field of a prompt (e.g. the reason of a ban); filling it is optional. */
export interface PromptField {
  label: string;
  placeholder?: string;
  maxLength?: number;
  /** The text the field starts with (an edit of an existing value). */
  initial?: string;
}

/** What else the action does, listed under the text (e.g. the bots a deactivation affects). */
export interface ConfirmDetails {
  heading: string;
  items: readonly string[];
}

/** One answer of a choice (chooseAction); the first one is the main button. */
export interface Choice<T extends string> {
  value: T;
  label: string;
}

interface ConfirmState {
  req: {
    title: string;
    text: string;
    action: string;
    tone: 'destructive' | 'primary';
    field?: PromptField | undefined;
    details?: ConfirmDetails | undefined;
    /** chooseAction: the answers instead of the one action; `value` is the chosen one. */
    choices?: readonly Choice<string>[] | undefined;
    resolve: (ok: boolean, value: string) => void;
  } | null;
  /** Grows per request: the field starts from its `initial` for each. */
  n: number;
}

const useConfirm = create<ConfirmState>()(() => ({ req: null, n: 0 }));

function ask(req: NonNullable<ConfirmState['req']>): void {
  useConfirm.getState().req?.resolve(false, ''); // a newer request replaces an open one
  useConfirm.setState({ req, n: useConfirm.getState().n + 1 });
}

/** In-app confirmation (no native window.confirm). `tone: 'primary'` for non-destructive actions. */
export function confirmAction(title: string, text: string, action: string, tone: 'destructive' | 'primary' = 'destructive', details?: ConfirmDetails): Promise<boolean> {
  return new Promise((resolve) => ask({ title, text, action, tone, details, resolve: (ok) => resolve(ok) }));
}

/** A confirmation with one text field: resolves to the trimmed text, or null when cancelled. */
export function promptAction(title: string, text: string, action: string, field: PromptField, tone: 'destructive' | 'primary' = 'destructive'): Promise<string | null> {
  return new Promise((resolve) =>
    ask({
      title,
      text,
      action,
      tone,
      field,
      resolve: (ok, value) => resolve(ok ? value.trim() : null),
    }),
  );
}

/**
 * A question with a few answers (e.g. «Только эту» / «Всю серию» of a repeating meeting): resolves
 * to the chosen value, or null when cancelled (Esc, «Отмена», a click outside).
 */
export function chooseAction<T extends string>(title: string, text: string, choices: readonly Choice<T>[], tone: 'destructive' | 'primary' = 'primary'): Promise<T | null> {
  return new Promise((resolve) =>
    ask({
      title,
      text,
      action: '',
      tone,
      choices,
      resolve: (ok, value) => resolve(ok ? (value as T) : null),
    }),
  );
}

export function ConfirmHost(): ReactNode {
  const req = useConfirm((s) => s.req);
  const n = useConfirm((s) => s.n);
  const [value, setValue] = useState('');
  const [seen, setSeen] = useState(n);
  if (seen !== n) {
    // A new request: its field starts from its own text (React's «adjust state on a prop change»).
    setSeen(n);
    setValue(req?.field?.initial ?? '');
  }
  const fieldId = useId();
  const close = (ok: boolean, chosen?: string): void => {
    req?.resolve(ok, chosen ?? value);
    useConfirm.setState({ req: null });
    setValue('');
  };
  const choices = req?.choices;
  const main = req?.tone === 'primary' ? 'primary' : 'destructive';
  return (
    <Modal
      open={req !== null}
      onClose={() => close(false)}
      title={req?.title ?? ''}
      closeButton={false}
      footer={
        <>
          {/* Primary-tone prompts guard external triggers (deep links): Enter must not accept. */}
          <Button variant="secondary" onClick={() => close(false)} autoFocus={req?.tone === 'primary' && !req.field}>
            {t('common.cancel')}
          </Button>
          {choices ? (
            // The main answer last (rightmost), as the single action of a confirmation.
            [...choices].reverse().map((c, i) => (
              <Button
                key={c.value}
                variant={i === choices.length - 1 ? main : 'secondary'}
                onClick={() => close(true, c.value)}
                data-testid={`choice-${c.value}`}
              >
                {c.label}
              </Button>
            ))
          ) : (
            <Button variant={req?.tone === 'primary' ? 'primary' : 'destructive'} onClick={() => close(true)} autoFocus={req?.tone !== 'primary' && !req?.field}>
              {req?.action}
            </Button>
          )}
        </>
      }
    >
      <p className="whitespace-pre-line text-muted">{req?.text}</p>
      {req?.details && req.details.items.length > 0 ? (
        <div className="mt-3 rounded-md border border-line px-3 py-2" data-testid="confirm-details">
          <div className="text-caption font-medium text-muted">{req.details.heading}</div>
          <ul className="mt-1 flex flex-col gap-0.5 text-body">
            {req.details.items.map((x) => (
              <li key={x} className="truncate" title={x}>
                {x}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {req?.field ? (
        <div className="mt-3 flex flex-col gap-1.5">
          <label htmlFor={fieldId} className="text-caption font-medium text-muted">
            {req.field.label}
          </label>
          <Input
            id={fieldId}
            autoFocus
            value={value}
            maxLength={req.field.maxLength}
            placeholder={req.field.placeholder}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                close(true);
              }
            }}
            data-testid="prompt-field"
          />
        </div>
      ) : null}
    </Modal>
  );
}

import { Copy, Download } from 'lucide-react';
import { forwardRef, useId, type ReactNode } from 'react';
import { Button, Field, Input, cx } from '../../components/ui';
import { t } from '../../i18n';
import { fmt } from '../../lib/format';
import { useSession } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { downloadBlob } from '../canvas/view/exportPng';
import { normalizeRecovery, normalizeTotp, recoveryFileText, TOTP_LENGTH } from './model';

/**
 * The fields and the recovery-code sheet shared by the setup wizard, the sign-in second step, the
 * account settings and the workspace lock (ADR-0178 §10) — one look and one behaviour everywhere.
 */

/**
 * A 6-digit TOTP code: one field (`one-time-code` lets the OS offer an SMS / password-manager
 * code), digits only, a «123 456» paste is fine; `onComplete` fires once the sixth digit lands.
 */
export const CodeInput = forwardRef<
  HTMLInputElement,
  {
    value: string;
    onChange: (value: string) => void;
    onComplete?: (value: string) => void;
    error?: string | null | undefined;
    hint?: string | undefined;
    /** A check is in flight: read-only, not disabled — the field keeps the focus for the next code. */
    busy?: boolean | undefined;
    autoFocus?: boolean | undefined;
    /** The field takes the row (the sign-in form); otherwise it is code-wide. */
    wide?: boolean;
    testId?: string;
  }
>(function CodeInput({ value, onChange, onComplete, error, hint, busy, autoFocus, wide = false, testId = 'tfa-code' }, ref) {
  return (
    <Field label={t('tfa.codeLabel')} error={error} hint={hint ?? t('tfa.codeHint')}>
      <Input
        ref={ref}
        value={value}
        inputMode="numeric"
        autoComplete="one-time-code"
        enterKeyHint="done"
        spellCheck={false}
        autoFocus={autoFocus}
        readOnly={busy}
        aria-busy={busy || undefined}
        aria-invalid={error ? true : undefined}
        onChange={(e) => {
          const next = normalizeTotp(e.target.value);
          onChange(next);
          if (next.length === TOTP_LENGTH && next !== value) onComplete?.(next);
        }}
        className={cx('h-10 text-center font-mono text-headline tabular-nums tracking-[0.3em] mobile:h-12', !wide && 'max-w-[13rem] mobile:max-w-none')}
        data-testid={testId}
      />
    </Field>
  );
});

/** A recovery code (`XXXX-XXXX-XXXX-XXXX`): upper case, the dashes put in as you type. */
export const RecoveryInput = forwardRef<
  HTMLInputElement,
  { value: string; onChange: (value: string) => void; error?: string | null | undefined; busy?: boolean | undefined; autoFocus?: boolean | undefined; testId?: string }
>(function RecoveryInput({ value, onChange, error, busy, autoFocus, testId = 'tfa-recovery' }, ref) {
  return (
    <Field label={t('tfa.recoveryLabel')} error={error}>
      <Input
        ref={ref}
        value={value}
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        autoFocus={autoFocus}
        readOnly={busy}
        aria-busy={busy || undefined}
        aria-invalid={error ? true : undefined}
        placeholder={t('tfa.recoveryPlaceholder')}
        onChange={(e) => onChange(normalizeRecovery(e.target.value))}
        className="h-10 font-mono text-body tracking-[0.08em] mobile:h-12"
        data-testid={testId}
      />
    </Field>
  );
});

/**
 * Step 4 of the wizard and «Создать новые»: the codes (shown once — only this component's props
 * hold them), «Скопировать», «Скачать .txt» and «Я сохранил коды».
 */
export function RecoveryCodes({ codes, saved, onSaved }: { codes: readonly string[]; saved: boolean; onSaved: (v: boolean) => void }): ReactNode {
  const email = useSession((s) => s.me?.email ?? '');
  const listId = useId();
  const text = (): string => recoveryFileText(codes, { email, date: fmt.date(new Date()) });
  return (
    <div className="flex flex-col gap-4" data-testid="tfa-recovery-codes">
      <p className="text-body text-muted">{t('tfa.codes.text')}</p>
      <ol
        id={listId}
        aria-label={t('tfa.codes.list')}
        className="selectable grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-[var(--radius-card)] bg-[var(--color-card)] px-4 py-3 font-mono text-body tabular-nums mobile:grid-cols-1"
      >
        {codes.map((c) => (
          <li key={c} className="whitespace-nowrap">
            {c}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2 mobile:[&>*]:flex-1">
        <Button
          variant="secondary"
          onClick={() =>
            void navigator.clipboard.writeText(codes.join('\n')).then(
              () => toast.success(t('tfa.copied')),
              (e: unknown) => toast.fail(e),
            )
          }
          data-testid="tfa-codes-copy"
        >
          <Copy className="size-3.5" aria-hidden />
          {t('tfa.copy')}
        </Button>
        <Button variant="secondary" onClick={() => downloadBlob(new Blob([text()], { type: 'text/plain;charset=utf-8' }), 'calab-recovery-codes.txt')} data-testid="tfa-codes-download">
          <Download className="size-3.5" aria-hidden />
          {t('tfa.codes.download')}
        </Button>
      </div>
      <label className="flex items-center gap-2.5 text-body mobile:min-h-11">
        <input type="checkbox" className="size-4 shrink-0 accent-[var(--color-accent)]" checked={saved} onChange={(e) => onSaved(e.target.checked)} data-testid="tfa-codes-saved" />
        {t('tfa.codes.saved')}
      </label>
    </div>
  );
}

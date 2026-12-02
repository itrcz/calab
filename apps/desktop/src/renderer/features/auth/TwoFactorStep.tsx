import { useRef, useState, type ReactNode } from 'react';
import { Logo } from '../../components/Logo';
import { Button } from '../../components/ui';
import { t } from '../../i18n';
import { platform } from '../../platform';
import { beginSession } from '../../services/session';
import { AuthLegalFooter } from '../legal/Legal';
import { CodeInput, RecoveryInput } from '../twoFactor/CodeFields';
import { loginCodeOutcome, recoveryComplete, TOTP_LENGTH } from '../twoFactor/model';

/**
 * The second sign-in step (ADR-0178 §5, §10): after 401 TWO_FACTOR_REQUIRED the form asks for the
 * code from the app, or a recovery code. The challenge lives only in the sign-in form's state (5
 * minutes, one use, 5 wrong codes); a dead one (422 CODE_EXPIRED) sends the user back to the
 * password. Same code on Electron (main keeps the session), the web (cookie) and the phone shell.
 */
export function TwoFactorStep({
  serverUrl,
  challenge,
  recovery,
  onToggleRecovery,
  onBack,
  onExpired,
}: {
  serverUrl: string;
  challenge: string;
  recovery: boolean;
  onToggleRecovery: () => void;
  onBack: () => void;
  onExpired: () => void;
}): ReactNode {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const ready = recovery ? recoveryComplete(code) : code.length === TOTP_LENGTH;
  const submit = async (value: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError('');
    const res = await platform.auth.loginTwoFactor({ serverUrl, challenge, code: value });
    setBusy(false);
    if (res.ok) {
      beginSession(res.data);
      return;
    }
    const out = loginCodeOutcome(res.error, recovery);
    if (out.expired) {
      onExpired();
      return;
    }
    setCode('');
    setError(out.text);
    input.current?.focus();
  };
  return (
    <div className="auth-backdrop drag flex h-full flex-col items-center overflow-y-auto px-4 py-10 mobile:pb-[calc(var(--safe-bottom)+24px)] mobile:pt-[calc(var(--safe-top)+16px)]">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) void submit(code);
        }}
        // Esc = «Назад», like closing a sheet.
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !busy) onBack();
        }}
        className="no-drag my-auto flex w-full max-w-[380px] shrink-0 flex-col items-stretch"
        data-testid="auth-two-factor"
      >
        <div className="mb-6 flex flex-col items-center text-center mobile:mb-4">
          <Logo size={72} className="mb-3 mobile:mb-2 mobile:size-14" />
          <h1 className="text-headline font-semibold">{t('tfa.login.title')}</h1>
        </div>
        <div className="mat-popover flex flex-col gap-5 rounded-[var(--radius-panel)] p-6">
          <p className="text-body text-muted">{t(recovery ? 'tfa.login.recoveryText' : 'tfa.login.text')}</p>
          {recovery ? (
            <RecoveryInput key="recovery" ref={input} value={code} onChange={setCode} error={error || null} disabled={busy} autoFocus />
          ) : (
            <CodeInput key="totp" ref={input} wide value={code} onChange={setCode} onComplete={(v) => void submit(v)} error={error || null} disabled={busy} autoFocus />
          )}
          <Button type="submit" busy={busy} disabled={!ready} className="h-9 w-full text-body font-semibold" data-testid="tfa-login-submit">
            {t('tfa.login.submit')}
          </Button>
          <button
            type="button"
            className="self-center rounded-[var(--radius-control)] text-body text-accent-text hover:underline"
            onClick={() => {
              setCode('');
              setError('');
              onToggleRecovery();
            }}
            data-testid="tfa-login-toggle"
          >
            {t(recovery ? 'tfa.login.useApp' : 'tfa.login.useRecovery')}
          </button>
        </div>
        <div className="mt-5 flex justify-center">
          <button type="button" className="rounded-[var(--radius-control)] text-body text-accent-text hover:underline" onClick={onBack} data-testid="tfa-login-back">
            {t('tfa.back')}
          </button>
        </div>
      </form>
      <AuthLegalFooter className="no-drag mt-6 w-full max-w-[380px] shrink-0 gap-2 mobile:gap-0" />
    </div>
  );
}

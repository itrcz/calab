import type { TwoFactorStatus } from '@calaba/protocol';
import { useQueryClient } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { Button, Modal } from '../../components/ui';
import { t, type MessageKey } from '../../i18n';
import { recentAuthRequired } from '../../lib/api/errors';
import { toast } from '../../stores/toasts';
import { LocalReauth } from '../identity/SignIn';
import { TWO_FACTOR_KEY, twoFactorApi } from './api';
import { CodeInput, RecoveryCodes } from './CodeFields';
import { secretForDisplay, twoFactorError, wizardCanFinish, wizardReducer, wizardStepNumber, WIZARD_START, WIZARD_STEPS, TOTP_LENGTH, type WizardStep } from './model';

const TITLE: Record<WizardStep, MessageKey> = {
  app: 'tfa.app.title',
  scan: 'tfa.scan.title',
  code: 'tfa.code.title',
  codes: 'tfa.codes.title',
};

/**
 * The two-factor setup (ADR-0178 §10): one component, four steps — the app, the QR code and the
 * key, the code, the recovery codes. `dialog`: a sheet over the account settings; `page`: inline,
 * in the workspace lock. The secret and the codes live only in this component's state: never a
 * store, storage, a log or an error report; the QR code is drawn here, the secret goes nowhere.
 * `holdOpen(true)` runs right before the code is sent (the server may open a locked workspace —
 * its gateway push can land before the HTTP answer — while the codes are still to be shown),
 * `holdOpen(false)` when the code was refused; `onDone` after «Готово».
 */
export function SetupWizard({
  mode,
  onDone,
  onCancel,
  holdOpen,
}: {
  mode: 'dialog' | 'page';
  onDone: (status: TwoFactorStatus | null) => void;
  onCancel?: () => void;
  holdOpen?: (on: boolean) => void;
}): ReactNode {
  const qc = useQueryClient();
  const [state, dispatch] = useReducer(wizardReducer, WIZARD_START);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reauth, setReauth] = useState(false);
  const [code, setCode] = useState('');
  const [qr, setQr] = useState<{ uri: string; png: string } | 'failed' | null>(null);
  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );

  const uri = state.setup?.otpauthUri ?? '';
  useEffect(() => {
    if (!uri) return;
    let active = true;
    // Drawn locally (the `qrcode` package, lazy): the otpauth URI never leaves the renderer.
    void import('qrcode')
      .then((m) => m.toDataURL(uri, { width: 208, margin: 2, errorCorrectionLevel: 'M' }))
      .then(
        (png) => active && setQr({ uri, png }),
        () => active && setQr('failed'),
      );
    return () => {
      active = false;
    };
  }, [uri]);
  const qrPng = qr && qr !== 'failed' && qr.uri === uri ? qr.png : '';

  const start = async (): Promise<void> => {
    if (busy) return;
    if (state.setup) {
      dispatch({ type: 'next' });
      return;
    }
    setBusy(true);
    setError('');
    try {
      const r = await twoFactorApi.setup();
      if (!live.current) return;
      setReauth(false);
      dispatch({ type: 'setup', setup: { secret: r.secret, otpauthUri: r.otpauthUri } });
    } catch (e) {
      if (!live.current) return;
      // A fresh password proof (5 min, ADR-0054): the shared confirmation, then the same step again.
      if (recentAuthRequired(e)) setReauth(true);
      else setError(twoFactorError(e).text);
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const confirm = async (value: string): Promise<void> => {
    if (busy || value.length !== TOTP_LENGTH) return;
    setBusy(true);
    setError('');
    holdOpen?.(true);
    try {
      const r = await twoFactorApi.confirm(value);
      if (!live.current) return;
      setCode('');
      setStatus(r.status ?? null);
      if (r.status) qc.setQueryData(TWO_FACTOR_KEY, r.status);
      // Every other session was revoked (ADR-0178 §4): the list in «Безопасность» is stale.
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      setQr(null); // the picture of the secret is not needed past this point
      dispatch({ type: 'confirmed', codes: r.recoveryCodes });
    } catch (e) {
      holdOpen?.(false);
      if (!live.current) return;
      const h = twoFactorError(e);
      setCode('');
      setError(h.text);
      if (h.restart) dispatch({ type: 'restart' });
      else codeRef.current?.focus();
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const finish = (): void => {
    if (!wizardCanFinish(state)) return;
    toast.success(t('tfa.enabledToast'));
    onDone(status);
  };

  const back = (): void => {
    setError('');
    setCode('');
    dispatch({ type: 'back' });
  };

  const step = state.step;
  const formId = `tfa-wizard-${mode}`;
  const stepLine = (
    <p className="text-caption text-muted" data-testid="tfa-step">
      {t('tfa.step', { n: wizardStepNumber(step), total: WIZARD_STEPS.length })}
    </p>
  );
  const errorLine = error ? (
    <p role="alert" className="text-body text-danger-text" data-testid="tfa-error">
      {error}
    </p>
  ) : null;

  let body: ReactNode;
  let actions: ReactNode;
  if (step === 'app') {
    body = (
      <div className="flex flex-col gap-3">
        <p className="text-body">{t('tfa.app.text')}</p>
        <p className="text-body text-muted">{t('tfa.app.signOut')}</p>
        {reauth ? (
          <LocalReauth
            open
            embedded
            onConfirmed={() => {
              setReauth(false);
              void start();
            }}
          />
        ) : null}
        {errorLine}
      </div>
    );
    actions = (
      <>
        {onCancel ? (
          <Button variant="secondary" onClick={onCancel}>
            {t('tfa.cancel')}
          </Button>
        ) : null}
        <Button busy={busy} disabled={reauth} onClick={() => void start()} data-testid="tfa-next">
          {t('tfa.next')}
        </Button>
      </>
    );
  } else if (step === 'scan') {
    const secret = state.setup?.secret ?? '';
    body = (
      <div className="flex flex-col gap-4">
        <p className="text-body">{t('tfa.scan.text')}</p>
        <div className="grid place-items-center">
          {qrPng ? (
            // White plate and a quiet zone in both themes: scanners need dark-on-light.
            <img src={qrPng} width={176} height={176} alt={t('tfa.scan.qr')} className="size-44 rounded-[var(--radius-card)] bg-white p-1.5" data-testid="tfa-qr" />
          ) : qr === 'failed' ? (
            <p role="alert" className="text-body text-danger-text">
              {t('tfa.scan.qrFailed')}
            </p>
          ) : (
            <div className="size-44 rounded-[var(--radius-card)] bg-[var(--color-card)]" aria-hidden />
          )}
        </div>
        <div className="flex flex-col gap-1.5">
          <p className="text-caption text-muted">{t('tfa.scan.manual')}</p>
          <div className="flex min-w-0 items-center gap-2 mobile:flex-col mobile:items-stretch">
            <code
              className="selectable min-w-0 flex-1 rounded-[var(--radius-card)] bg-[var(--color-card)] px-3 py-2 font-mono text-body tracking-[0.04em] [overflow-wrap:anywhere]"
              aria-label={t('tfa.scan.secret')}
              data-testid="tfa-secret"
            >
              {secretForDisplay(secret)}
            </code>
            <Button
              variant="secondary"
              className="shrink-0"
              onClick={() =>
                void navigator.clipboard.writeText(secret).then(
                  () => toast.success(t('tfa.copied')),
                  (e: unknown) => toast.fail(e),
                )
              }
              data-testid="tfa-secret-copy"
            >
              <Copy className="size-3.5" aria-hidden />
              {t('tfa.copy')}
            </Button>
          </div>
        </div>
      </div>
    );
    actions = (
      <>
        <Button variant="secondary" onClick={back}>
          {t('tfa.back')}
        </Button>
        <Button onClick={() => dispatch({ type: 'next' })} data-testid="tfa-next">
          {t('tfa.next')}
        </Button>
      </>
    );
  } else if (step === 'code') {
    body = (
      <form
        id={formId}
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void confirm(code);
        }}
      >
        <p className="text-body">{t('tfa.code.text')}</p>
        <CodeInput ref={codeRef} value={code} onChange={setCode} onComplete={(v) => void confirm(v)} error={error || null} busy={busy} autoFocus />
      </form>
    );
    actions = (
      <>
        <Button variant="secondary" onClick={back} disabled={busy}>
          {t('tfa.back')}
        </Button>
        <Button type="submit" form={formId} busy={busy} disabled={code.length !== TOTP_LENGTH} data-testid="tfa-confirm">
          {t('tfa.code.confirm')}
        </Button>
      </>
    );
  } else {
    body = <RecoveryCodes codes={state.codes} saved={state.saved} onSaved={(v) => dispatch({ type: 'saved', value: v })} />;
    actions = (
      <Button disabled={!wizardCanFinish(state)} onClick={finish} data-testid="tfa-done">
        {t('tfa.done')}
      </Button>
    );
  }

  if (mode === 'dialog')
    return (
      <Modal
        open
        title={t(TITLE[step])}
        // The codes are shown once: no closing them unseen (Esc / «×») until «Я сохранил коды».
        closeButton={step !== 'codes'}
        onClose={() => {
          if (step !== 'codes') onCancel?.();
          else if (wizardCanFinish(state)) finish();
        }}
        initialFocus="body"
        footer={actions}
      >
        <div className="flex flex-col gap-4" data-testid="tfa-wizard">
          {stepLine}
          {body}
        </div>
      </Modal>
    );
  return (
    <section className="flex flex-col gap-4" aria-labelledby={`${formId}-title`} data-testid="tfa-wizard">
      <div className="flex flex-col gap-1">
        {stepLine}
        <h2 id={`${formId}-title`} className="text-headline font-semibold">
          {t(TITLE[step])}
        </h2>
      </div>
      {body}
      <div className="flex justify-end gap-2 mobile:gap-3 mobile:[&>*]:flex-1">{actions}</div>
    </section>
  );
}

import { timestampDate } from '@bufbuild/protobuf/wkt';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Badge, Button, Card, Field, Modal, PasswordInput, Row, Spinner } from '../../components/ui';
import { t } from '../../i18n';
import { errorText } from '../../lib/api/errors';
import { fmt } from '../../lib/format';
import { toast } from '../../stores/toasts';
import { useWorkspaces } from '../../stores/workspaces';
import { TWO_FACTOR_KEY, twoFactorApi } from './api';
import { CodeInput, RecoveryCodes, RecoveryInput } from './CodeFields';
import { disableBlock, recoveryComplete, twoFactorError, TOTP_LENGTH } from './model';
import { SetupWizard } from './SetupWizard';

/**
 * Settings → «Безопасность» (ADR-0178 §10): the account's factor — status, «Включить» (the
 * wizard), «Создать новые» recovery codes, «Отключить» (password + code). «Отключить» is disabled
 * while a workspace of the account requires the factor (`requiredBy`), naming it. While the factor
 * is off and a workspace requires it, the status row says so: that workspace is closed to this
 * person, and READY gives a closed workspace no name to show anywhere else.
 */
export function TwoFactorCard(): ReactNode {
  const q = useQuery({ queryKey: TWO_FACTOR_KEY, queryFn: () => twoFactorApi.status() });
  const [dialog, setDialog] = useState<'setup' | 'regenerate' | 'disable' | null>(null);
  const requiredBy = q.data?.requiredBy ?? [];
  // Names of the workspaces that require the factor (a primitive slice by id; unknown ids drop out).
  const names = useWorkspaces(useShallow((s) => requiredBy.map((id) => s.byId[id]?.ws.name ?? '')));
  const block = disableBlock(requiredBy, (id) => names[requiredBy.indexOf(id)] || undefined);
  const close = (): void => setDialog(null);
  if (q.isPending) return <Spinner />;
  if (q.isError) return <p className="text-body text-danger-text">{errorText(q.error, t('err.ctx.load'))}</p>;
  const s = q.data;
  const left = s.recoveryCodesLeft;
  return (
    <>
      <Card title={t('tfa.title')} footer={s.enabled ? undefined : t('tfa.settings.signOutNote')}>
        <Row
          label={t('tfa.settings.status')}
          hint={s.enabled ? (s.confirmedAt ? t('tfa.settings.onSince', { date: fmt.date(timestampDate(s.confirmedAt)) }) : undefined) : t(requiredBy.length > 0 ? 'tfa.settings.requiredOff' : 'tfa.settings.offHint')}
        >
          {s.enabled ? (
            <Badge tone="accent">{t('tfa.settings.on')}</Badge>
          ) : (
            <Button onClick={() => setDialog('setup')} data-testid="tfa-enable">
              {t('tfa.settings.enable')}
            </Button>
          )}
        </Row>
        {s.enabled ? (
          <>
            <Row label={t('tfa.settings.codes')} hint={left > 0 ? t('tfa.settings.codesLeft', { n: left }) : t('tfa.settings.codesNone')}>
              <Button variant="secondary" onClick={() => setDialog('regenerate')} data-testid="tfa-regenerate">
                {t('tfa.settings.regenerate')}
              </Button>
            </Row>
            <Row label={t('tfa.settings.disableRow')} hint={block ?? undefined}>
              <Button variant="destructive" disabled={!!block} onClick={() => setDialog('disable')} data-testid="tfa-disable">
                {t('tfa.settings.disable')}
              </Button>
            </Row>
          </>
        ) : null}
      </Card>
      {dialog === 'setup' ? <SetupWizard mode="dialog" onCancel={close} onDone={close} /> : null}
      {dialog === 'regenerate' ? <RegenerateDialog onClose={close} /> : null}
      {dialog === 'disable' ? <DisableDialog onClose={close} /> : null}
    </>
  );
}

/** «Создать новые»: a current TOTP code → 10 new codes, shown with the wizard's step-4 sheet. */
function RegenerateDialog({ onClose }: { onClose: () => void }): ReactNode {
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [codes, setCodes] = useState<readonly string[] | null>(null);
  const [saved, setSaved] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const submit = async (value: string): Promise<void> => {
    if (busy || value.length !== TOTP_LENGTH) return;
    setBusy(true);
    setError('');
    try {
      const r = await twoFactorApi.regenerate(value);
      if (r.status) qc.setQueryData(TWO_FACTOR_KEY, r.status);
      setCodes(r.recoveryCodes);
      toast.success(t('tfa.regen.done'));
    } catch (e) {
      setCode('');
      setError(twoFactorError(e).text);
      input.current?.focus();
    } finally {
      setBusy(false);
    }
  };
  if (codes)
    return (
      <Modal
        open
        title={t('tfa.codes.title')}
        closeButton={false}
        onClose={() => saved && onClose()}
        initialFocus="body"
        footer={
          <Button disabled={!saved} onClick={onClose} data-testid="tfa-done">
            {t('tfa.done')}
          </Button>
        }
      >
        <RecoveryCodes codes={codes} saved={saved} onSaved={setSaved} />
      </Modal>
    );
  return (
    <Modal
      open
      title={t('tfa.regen.title')}
      onClose={onClose}
      initialFocus={input}
      focusOnPhone
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('tfa.cancel')}
          </Button>
          <Button type="submit" form="tfa-regen" busy={busy} disabled={code.length !== TOTP_LENGTH} data-testid="tfa-regen-submit">
            {t('tfa.regen.submit')}
          </Button>
        </>
      }
    >
      <form
        id="tfa-regen"
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(code);
        }}
      >
        <p className="text-body text-muted">{t('tfa.regen.text')}</p>
        <CodeInput ref={input} value={code} onChange={setCode} onComplete={(v) => void submit(v)} error={error || null} busy={busy} />
      </form>
    </Modal>
  );
}

/** «Отключить»: the password and a code — from the app, or a recovery code (no phone at hand). */
function DisableDialog({ onClose }: { onClose: () => void }): ReactNode {
  const qc = useQueryClient();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; field?: 'password' | 'code' } | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const ready = !!password && (recovery ? recoveryComplete(code) : code.length === TOTP_LENGTH);
  const submit = async (): Promise<void> => {
    if (busy || !ready) return;
    setBusy(true);
    setError(null);
    try {
      const status = await twoFactorApi.disable(password, code);
      qc.setQueryData(TWO_FACTOR_KEY, status);
      toast.success(t('tfa.disable.done'));
      onClose();
    } catch (e) {
      const h = twoFactorError(e, recovery);
      setError(h);
      if (h.field === 'password') setPassword('');
      else setCode('');
    } finally {
      setBusy(false);
    }
  };
  const fieldError = (f: 'password' | 'code'): string | null => (error?.field === f ? error.text : null);
  return (
    <Modal
      open
      title={t('tfa.disable.title')}
      onClose={onClose}
      initialFocus={passwordRef}
      focusOnPhone
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('tfa.cancel')}
          </Button>
          <Button type="submit" form="tfa-disable" variant="destructive" busy={busy} disabled={!ready} data-testid="tfa-disable-submit">
            {t('tfa.disable.submit')}
          </Button>
        </>
      }
    >
      <form
        id="tfa-disable"
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p className="text-body text-muted">{t('tfa.disable.text')}</p>
        <Field label={t('tfa.disable.password')} error={fieldError('password')}>
          <PasswordInput ref={passwordRef} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className="h-8" />
        </Field>
        <div className="flex flex-col gap-2">
          {recovery ? (
            <RecoveryInput value={code} onChange={setCode} error={fieldError('code')} busy={busy} />
          ) : (
            <CodeInput value={code} onChange={setCode} error={fieldError('code')} busy={busy} />
          )}
          <button
            type="button"
            className="self-start rounded-[var(--radius-control)] text-body text-accent-text hover:underline"
            onClick={() => {
              setRecovery(!recovery);
              setCode('');
              setError(null);
            }}
            data-testid="tfa-disable-toggle"
          >
            {t(recovery ? 'tfa.disable.useApp' : 'tfa.disable.useRecovery')}
          </button>
        </div>
        {error && !error.field ? (
          <p role="alert" className="text-body text-danger-text">
            {error.text}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}

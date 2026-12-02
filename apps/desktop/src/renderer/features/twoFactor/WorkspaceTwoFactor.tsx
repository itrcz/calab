import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';
import { Button, Card, Modal, Row, Spinner, Toggle } from '../../components/ui';
import { plural, t } from '../../i18n';
import { ApiError } from '../../lib/api/client';
import { api } from '../../lib/api/endpoints';
import { errorText, recentAuthRequired } from '../../lib/api/errors';
import { useWorkspaces } from '../../stores/workspaces';
import { LocalReauth } from '../identity/SignIn';
import { twoFactorApi, twoFactorSummaryKey } from './api';
import { SetupWizard } from './SetupWizard';

/**
 * Workspace settings → «Общие» → «Безопасность» (ADR-0178 §9): «Обязательная двухфакторная
 * аутентификация». MANAGE_WORKSPACE, like the rest of the tab; the server also wants a fresh
 * password (the shared confirmation) and the admin's own factor in this session (409
 * TWO_FACTOR_NOT_ENABLED → set it up here first). Before turning it on: how many people it locks.
 */
export function RequireTwoFactorCard({ workspaceId }: { workspaceId: string }): ReactNode {
  const on = useWorkspaces((s) => s.byId[workspaceId]?.ws.requireTwoFactor === true);
  const [dialog, setDialog] = useState<boolean | null>(null);
  return (
    <>
      <Card title={t('tfa.ws.card')}>
        <Row label={t('tfa.ws.require')} hint={t('tfa.ws.requireHint')}>
          <Toggle label={t('tfa.ws.require')} checked={on} onChange={(v) => setDialog(v)} />
        </Row>
      </Card>
      {dialog !== null ? <RequireDialog key={String(dialog)} workspaceId={workspaceId} turnOn={dialog} onClose={() => setDialog(null)} /> : null}
    </>
  );
}

type Phase = 'confirm' | 'reauth' | 'ownFirst' | 'setup';

function RequireDialog({ workspaceId, turnOn, onClose }: { workspaceId: string; turnOn: boolean; onClose: () => void }): ReactNode {
  const qc = useQueryClient();
  const summary = useQuery({ queryKey: twoFactorSummaryKey(workspaceId), queryFn: () => twoFactorApi.summary(workspaceId), enabled: turnOn, retry: false });
  const [phase, setPhase] = useState<Phase>('confirm');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const apply = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const r = await api.workspaces.update(workspaceId, { requireTwoFactor: turnOn });
      if (r.workspace) useWorkspaces.getState().updateWorkspace(r.workspace);
      void qc.invalidateQueries({ queryKey: twoFactorSummaryKey(workspaceId) });
      onClose();
    } catch (e) {
      if (recentAuthRequired(e)) setPhase('reauth');
      else if (e instanceof ApiError && e.reason === 'TWO_FACTOR_NOT_ENABLED') setPhase('ownFirst');
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  if (phase === 'setup') return <SetupWizard mode="dialog" onCancel={() => setPhase('ownFirst')} onDone={() => setPhase('confirm')} />;
  const s = summary.data;
  const body =
    phase === 'ownFirst' ? (
      <p className="text-body" data-testid="tfa-ws-own-first">
        {t('tfa.ws.ownFirst')}
      </p>
    ) : turnOn ? (
      <div className="flex flex-col gap-3">
        {summary.isPending ? (
          <p role="status" className="flex items-center gap-2 text-body text-muted">
            <Spinner className="size-4" />
            {t('tfa.ws.counting')}
          </p>
        ) : s ? (
          <p className="text-body" data-testid="tfa-ws-summary">
            {s.membersWithout > 0 ? plural('tfa.ws.without', s.membersTotal, { without: s.membersWithout }) : t('tfa.ws.allSet')}
          </p>
        ) : null}
        <ul className="flex list-disc flex-col gap-1.5 pl-5 text-body text-muted">
          <li>{t('tfa.ws.guests')}</li>
          <li>{t('tfa.ws.sso')}</li>
        </ul>
      </div>
    ) : (
      <p className="text-body">{t('tfa.ws.offText')}</p>
    );
  return (
    <Modal
      open
      title={t(turnOn ? 'tfa.ws.onTitle' : 'tfa.ws.offTitle')}
      onClose={onClose}
      initialFocus="body"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('tfa.cancel')}
          </Button>
          {phase === 'ownFirst' ? (
            <Button onClick={() => setPhase('setup')} data-testid="tfa-ws-setup-own">
              {t('tfa.ws.setupOwn')}
            </Button>
          ) : (
            <Button busy={busy} disabled={phase === 'reauth'} onClick={() => void apply()} data-testid="tfa-ws-apply">
              {t(turnOn ? 'tfa.ws.turnOn' : 'tfa.ws.turnOff')}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4" data-testid="tfa-ws-dialog">
        {body}
        {phase === 'reauth' ? (
          <LocalReauth
            open
            onConfirmed={() => {
              setPhase('confirm');
              void apply();
            }}
          />
        ) : null}
        {error ? (
          <p role="alert" className="text-body text-danger-text">
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

/**
 * The people of the workspace without a confirmed factor (ADR-0178 §11), for the members list of
 * an admin (MANAGE_WORKSPACE); empty while unknown. A query, not a store: it changes rarely.
 */
export function useMembersWithoutTwoFactor(workspaceId: string, admin: boolean): ReadonlySet<string> {
  const q = useQuery({ queryKey: twoFactorSummaryKey(workspaceId), queryFn: () => twoFactorApi.summary(workspaceId), enabled: admin, retry: false, staleTime: 60_000 });
  const ids = q.data?.userIdsWithout;
  return useMemo(() => new Set(ids ?? []), [ids]);
}

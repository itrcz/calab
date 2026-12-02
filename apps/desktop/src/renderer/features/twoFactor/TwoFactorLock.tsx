import { IdentityAccessReason } from '@calaba/protocol';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Spinner } from '../../components/ui';
import { t } from '../../i18n';
import { errorText } from '../../lib/api/errors';
import { logout, retryConnect } from '../../services/session';
import { useIdentity } from '../../stores/identity';
import { useWorkspaces } from '../../stores/workspaces';
import { TWO_FACTOR_KEY, twoFactorApi } from './api';
import { SetupWizard } from './SetupWizard';

/** How long «Готово» waits for the server's WorkspaceIdentityAccessUpdate before asking READY again. */
const OPEN_WAIT_MS = 4000;
/** How long the fresh READY may take before the lock stops saying «Открываем…». */
const REOPEN_WAIT_MS = 8000;

/**
 * The workspace lock for IDENTITY_ACCESS_REASON_TWO_FACTOR_REQUIRED (ADR-0178 §8, §10): why it
 * appeared, what to do, and the setup wizard right here. The server unlocks the workspace as soon
 * as the factor is confirmed (this session is marked; WorkspaceIdentityAccessUpdate +
 * WORKSPACE_CREATE); the lock stays on the recovery codes (`twoFactorHold`) until «Готово», then
 * the workspace opens without a reload — or a fresh READY when the push did not come. The rail,
 * the other workspaces and «Выйти» stay as they are.
 */
export function TwoFactorLock({ workspaceId }: { workspaceId: string }): ReactNode {
  const status = useQuery({ queryKey: TWO_FACTOR_KEY, queryFn: () => twoFactorApi.status(), retry: false });
  const [opening, setOpening] = useState(false);
  const held = useIdentity((s) => s.twoFactorHold === workspaceId);
  // A hold left behind (another workspace's, an unmounted lock) is not this one's.
  useEffect(
    () => () => {
      if (useIdentity.getState().twoFactorHold === workspaceId) useIdentity.getState().setTwoFactorHold(null);
    },
    [workspaceId],
  );
  // «Готово» → waiting for the access push; its timers die with the lock.
  const waiting = useRef<(() => void) | null>(null);
  useEffect(() => () => waiting.current?.(), []);
  const open = (): void => {
    setOpening(true);
    const ready = (): boolean =>
      useIdentity.getState().access[workspaceId]?.reason === IdentityAccessReason.ALLOWED && !!useWorkspaces.getState().byId[workspaceId];
    const release = (): void => {
      if (useIdentity.getState().twoFactorHold === workspaceId) useIdentity.getState().setTwoFactorHold(null);
    };
    if (ready()) {
      release();
      return;
    }
    let timer = 0;
    const unsubscribe: (() => void)[] = [];
    const stop = (): void => {
      for (const off of unsubscribe) off();
      window.clearTimeout(timer);
      waiting.current = null;
    };
    const check = (): void => {
      if (!ready()) return;
      stop();
      release();
    };
    // The access update and the WORKSPACE_CREATE come in either order: both stores are watched.
    unsubscribe.push(useWorkspaces.subscribe(check), useIdentity.subscribe(check));
    waiting.current = stop;
    timer = window.setTimeout(() => {
      stop();
      release();
      // The push did not come (an older gateway, a dropped frame): a fresh READY carries the access.
      void retryConnect();
      // Still closed after that READY: no endless spinner — the lock says what to do (sign in with the code).
      timer = window.setTimeout(() => setOpening(false), REOPEN_WAIT_MS);
      waiting.current = () => window.clearTimeout(timer);
    }, OPEN_WAIT_MS);
  };
  return (
    <div className="mat-content flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-6 mobile:p-4" data-testid="workspace-two-factor-lock">
      <div className="mx-auto flex w-full max-w-md flex-col gap-6">
        <div className="flex flex-col gap-3">
          <ShieldCheck className="size-8 text-accent" aria-hidden />
          <h1 className="text-title font-semibold">{t('tfa.lock.title')}</h1>
          <p className="text-body text-muted">{t('tfa.lock.text')}</p>
        </div>
        {opening ? (
          <p role="status" className="flex items-center gap-2 text-body text-muted">
            <Spinner className="size-4" />
            {t('tfa.lock.opening')}
          </p>
        ) : status.isPending ? (
          <Spinner />
        ) : status.isError ? (
          <p role="alert" className="text-body text-danger-text">
            {errorText(status.error, t('err.ctx.load'))}
          </p>
        ) : status.data.enabled && !held ? (
          // The account has the factor, this session signed in without it (before it was turned
          // on elsewhere): only a new sign-in with the code marks a session.
          <div className="flex flex-col gap-4">
            <p className="text-body">{t('tfa.lock.relogin')}</p>
            <Button className="self-start mobile:self-stretch" onClick={() => void logout()} data-testid="tfa-lock-signout">
              {t('tfa.lock.signOut')}
            </Button>
          </div>
        ) : (
          <SetupWizard mode="page" holdOpen={(on) => useIdentity.getState().setTwoFactorHold(on ? workspaceId : null)} onDone={open} />
        )}
      </div>
    </div>
  );
}

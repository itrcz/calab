import type { User } from '@calaba/protocol';
import type { Timestamp } from '@bufbuild/protobuf/wkt';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { memo, useCallback, type ReactNode } from 'react';
import { Avatar } from '../../components/Avatar';
import { confirmAction } from '../../components/Confirm';
import { Button, Card, Empty, Spinner } from '../../components/ui';
import { t } from '../../i18n';
import { api } from '../../lib/api/endpoints';
import { errorText } from '../../lib/api/errors';
import { fmt } from '../../lib/format';
import { toast } from '../../stores/toasts';
import { memberName } from '../../stores/workspaces';
import { bansKey, deactivatedKey } from '../../lib/moderation';

/**
 * Workspace settings → «Забаненные» (docs/09 #32; owner / admins): who is banned, why, when and
 * by whom, and «Разбанить» (the user can then be invited again; the membership is not restored).
 */
export function BansTab({ workspaceId }: { workspaceId: string }): ReactNode {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: bansKey(workspaceId),
    queryFn: ({ signal }) => api.workspaces.bans(workspaceId, signal),
  });
  const unban = useMutation({
    mutationFn: (userId: string) => api.workspaces.unban(workspaceId, userId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: bansKey(workspaceId) }),
    onError: (e) => toast.error(errorText(e)),
  });
  const { mutate } = unban;
  const ask = useCallback(
    async (u: User): Promise<void> => {
      if (await confirmAction(t('bans.unban'), t('bans.unbanText', { name: u.displayName }), t('bans.unban'), 'primary')) mutate(u.id);
    },
    [mutate],
  );
  const bans = q.data?.bans ?? [];
  if (q.isLoading) return <Spinner />;
  if (q.isError) return <Empty>{errorText(q.error)}</Empty>;
  if (bans.length === 0) return <Empty>{t('bans.none')}</Empty>;
  return (
    <Card title={t('bans.card', { n: bans.length })} footer={t('bans.hint')}>
      {bans.map((b) =>
        b.user ? (
          <BlockedRow
            key={b.user.id}
            user={b.user}
            email={b.email}
            meta={`${b.reason || t('bans.noReason')} · ${t('bans.meta', { when: when(b.createdAt), who: by(workspaceId, b.bannedBy) })}`}
            metaTitle={b.reason}
            action={t('bans.unban')}
            actionLabel={t('bans.unbanFor', { name: b.user.displayName })}
            testId="ws-ban-row"
            onAction={ask}
          />
        ) : null,
      )}
    </Card>
  );
}

/**
 * Workspace settings → «Отключённые» (ADR-0197; owner / admins, the same right as «Забаненные»):
 * dismissed employees whose access is disabled — when and by whom — and «Включить обратно». Not a
 * ban: no reason, no «нарушений», its own words.
 */
export function DeactivatedTab({ workspaceId }: { workspaceId: string }): ReactNode {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: deactivatedKey(workspaceId),
    queryFn: ({ signal }) => api.workspaces.deactivated(workspaceId, signal),
  });
  const enable = useMutation({
    mutationFn: (userId: string) => api.workspaces.reactivate(workspaceId, userId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: deactivatedKey(workspaceId) }),
    onError: (e) => toast.error(errorText(e)),
  });
  const { mutate } = enable;
  const ask = useCallback(
    async (u: User): Promise<void> => {
      if (await confirmAction(t('deactivated.enable'), t('deactivated.enableText', { name: u.displayName }), t('deactivated.enable'), 'primary')) mutate(u.id);
    },
    [mutate],
  );
  const rows = q.data?.deactivated ?? [];
  if (q.isLoading) return <Spinner />;
  if (q.isError) return <Empty>{errorText(q.error)}</Empty>;
  if (rows.length === 0) return <Empty>{t('deactivated.none')}</Empty>;
  return (
    <Card title={t('deactivated.card', { n: rows.length })} footer={t('deactivated.hint')}>
      {rows.map((d) =>
        d.user ? (
          <BlockedRow
            key={d.user.id}
            user={d.user}
            meta={t('deactivated.meta', { when: when(d.createdAt), who: by(workspaceId, d.deactivatedBy) })}
            action={t('deactivated.enable')}
            actionLabel={t('deactivated.enableFor', { name: d.user.displayName })}
            testId="ws-deactivated-row"
            onAction={ask}
          />
        ) : null,
      )}
    </Card>
  );
}

const when = (at: Timestamp | undefined): string => (at ? fmt.shortDate(timestampDate(at)) : '—');
const by = (workspaceId: string, userId: string): string => (userId ? memberName(workspaceId, userId) : '—');

interface BlockedRowProps {
  user: User;
  /** The account's address, shown on hover (bans). */
  email?: string;
  meta: string;
  metaTitle?: string;
  action: string;
  actionLabel: string;
  testId: string;
  onAction: (u: User) => Promise<void>;
}

/** A row of «Забаненные» / «Отключённые»: who, the line under the name, the lifting action. */
const BlockedRow = memo(function BlockedRow({ user: u, email, meta, metaTitle, action, actionLabel, testId, onAction }: BlockedRowProps): ReactNode {
  return (
    <div className="flex min-h-12 items-center gap-3 px-3 py-2" data-testid={testId}>
      <Avatar userId={u.id} name={u.displayName} fileId={u.avatarFileId || undefined} size={32} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-body font-medium" title={email || undefined}>
          {u.displayName}
        </div>
        <div className="truncate text-caption text-faint" title={metaTitle || undefined}>
          {meta}
        </div>
      </div>
      <Button size="sm" variant="secondary" aria-label={actionLabel} onClick={() => void onAction(u)}>
        {action}
      </Button>
    </div>
  );
});

import { WorkspaceRole } from '@calaba/protocol';
import { useQueryClient } from '@tanstack/react-query';
import { Plus, X } from 'lucide-react';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { Avatar } from '../../components/Avatar';
import { Button, IconButton, Modal } from '../../components/ui';
import { t } from '../../i18n';
import { api } from '../../lib/api/endpoints';
import { errorText } from '../../lib/api/errors';
import { useSession } from '../../stores/session';
import { useWorkspaces } from '../../stores/workspaces';
import { toggleMemberRole } from '../people/actions';
import { MemberPicker } from '../people/MemberPicker';
import { memberItems } from '../people/memberPickItems';
import { nameOf } from '../people/members';
import { ensureAuditorRole } from './auditor';

/**
 * The owner's dialog before the workspace key goes on (ADR-0181 §6.4, §8): what is recorded, who
 * sees it, the retention, what goes to external services, the employees' notice (the legal basis
 * is the owner's — a required checkbox), and «Аудиторы записей»: people to give the role with
 * VIEW_CONVERSATIONS (created when missing; an ordinary role afterwards). «Включить запись» →
 * PATCH crr_enabled, then the role and its holders. 409 CRR_NOT_AVAILABLE — the line in the card.
 */
export function CrrEnableDialog({
  workspaceId,
  audio,
  text,
  onClose,
  onUnavailable,
  isUnavailable,
}: {
  workspaceId: string;
  /** Retention in words («30 дней», «Бессрочно»). */
  audio: string;
  text: string;
  onClose: () => void;
  onUnavailable: () => void;
  isUnavailable: (e: unknown) => boolean;
}): ReactNode {
  const qc = useQueryClient();
  const me = useSession((s) => s.me?.user?.id ?? '');
  const members = useWorkspaces((s) => s.byId[workspaceId]?.members);
  const roles = useWorkspaces((s) => s.byId[workspaceId]?.roles);
  const [chosen, setChosen] = useState<string[]>([]);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const ackId = useId();
  // People only, never guests or bots (they never read conversations, §6.4); me neither — the owner sees them.
  const items = useMemo(
    () =>
      memberItems(
        Object.values(members ?? {}).filter((m) => m.role !== WorkspaceRole.GUEST && !m.user?.isBot),
        { ...(roles ? { roles } : {}), exclude: new Set([me, ...chosen]) },
      ),
    [chosen, me, members, roles],
  );
  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.workspaces.update(workspaceId, { crrEnabled: true });
      if (r.workspace) useWorkspaces.getState().updateWorkspace(r.workspace);
    } catch (e) {
      setBusy(false);
      if (isUnavailable(e)) {
        onUnavailable();
        onClose();
      } else setError(errorText(e));
      return;
    }
    try {
      if (chosen.length > 0) {
        const role = await ensureAuditorRole(workspaceId);
        if (role) for (const id of chosen) await toggleMemberRole(workspaceId, id, role, true);
      }
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
      return;
    }
    void qc.invalidateQueries({ queryKey: ['crr-log', workspaceId] });
    onClose();
  };
  const section = (title: string, body: string): ReactNode => (
    <section className="flex flex-col gap-0.5">
      <h3 className="text-body font-semibold">{title}</h3>
      <p className="text-body text-muted">{body}</p>
    </section>
  );
  return (
    <Modal
      open
      onClose={onClose}
      title={t('crr.enable.title')}
      medium
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button busy={busy} disabled={!ack} onClick={() => void submit()} data-testid="crr-enable-confirm">
            {t('crr.enable.confirm')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3" data-testid="crr-enable-dialog">
        {section(t('crr.enable.what'), t('crr.enable.whatText'))}
        {section(t('crr.enable.who'), t('crr.enable.whoText'))}
        {section(t('crr.enable.keep'), t('crr.enable.keepText', { audio, text }))}
        {section(t('crr.enable.external'), t('crr.enable.externalText'))}
        {section(t('crr.enable.notice'), t('crr.enable.noticeText'))}
        <section className="flex flex-col gap-1">
          <h3 className="text-body font-semibold">{t('crr.enable.auditors')}</h3>
          <p className="text-body text-muted">{t('crr.enable.auditorsText')}</p>
          <div className="flex flex-col" data-testid="crr-auditors">
            {chosen.map((id) => {
              const m = members?.[id];
              const n = m ? nameOf(m) || (m.user?.displayName ?? id) : id;
              return (
                <div key={id} className="flex min-h-9 items-center gap-2.5 py-1" data-testid="crr-auditor">
                  <Avatar userId={id} name={n} {...(m?.user?.avatarFileId ? { fileId: m.user.avatarFileId } : {})} size={24} />
                  <span className="min-w-0 flex-1 truncate text-body">{n}</span>
                  <IconButton label={t('access.remove', { name: n })} className="text-muted hover:text-danger" onClick={() => setChosen(chosen.filter((x) => x !== id))}>
                    <X className="size-4" />
                  </IconButton>
                </div>
              );
            })}
          </div>
          <div className="pt-1">
            <MemberPicker
              open={adding}
              onOpenChange={setAdding}
              groups={[{ id: 'members', label: '', items }]}
              onSelect={(it) => {
                setAdding(false);
                if (it.kind === 'member' && !chosen.includes(it.userId)) setChosen([...chosen, it.userId]);
              }}
              placeholder={t('picker.searchPeople')}
              label={t('crr.enable.addAuditor')}
              testId="crr-auditor-picker"
            >
              <Button variant="secondary" size="sm" data-testid="crr-auditor-add">
                <Plus className="size-3.5" aria-hidden /> {t('crr.enable.addAuditor')}
              </Button>
            </MemberPicker>
          </div>
        </section>
        <label htmlFor={ackId} className="flex items-start gap-2.5 rounded-[var(--radius-card)] bg-[var(--color-card)] px-3 py-2.5">
          <input
            id={ackId}
            type="checkbox"
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
            data-testid="crr-enable-ack"
            className="mt-0.5 size-[18px] shrink-0 cursor-pointer rounded-[4px] accent-[var(--color-accent-strong)]"
          />
          <span className="text-body">{t('crr.enable.ack')}</span>
        </label>
        {error ? (
          <p className="text-caption text-danger-text" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

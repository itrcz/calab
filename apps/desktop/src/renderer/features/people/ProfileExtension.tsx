import { WorkspaceRole } from '@calaba/protocol';
import { Check, Copy, Pencil, X } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { IconButton, Input, cx } from '../../components/ui';
import { t } from '../../i18n';
import { log } from '../../lib/log';
import { cleanNumber, numberValid } from '../../lib/sipPbx';
import { startCall } from '../../services/call';
import { myUserId } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { useWorkspaces } from '../../stores/workspaces';
import { useCanCall } from '../dm/canDm';
import { useMayManageTelephony } from '../telephony/access';
import { useNumberSave } from '../telephony/people/ExtensionEdit';

/*
 * «Внутренний номер» in a person's profile and card (ADR-0117, ADR-0137 §5, owner 27.10): while
 * telephony is on everyone sees the number — a tap calls the person inside the app (ADR-0034), «⧉»
 * copies it; the administrator (MANAGE_INTEGRATIONS) sets or changes it right there — the same
 * numbers API and the same save as «Телефония → Сотрудники» (CBF-314 R5): a taken number answers
 * 409 and the line says whose it is. A member sees their own read-only. Guests have no numbers.
 */

/** Whether the row shows for this person (the number, or the administrator may give one). */
export function useExtensionRow(workspaceId: string, userId: string, extension: string): boolean {
  const on = useWorkspaces((s) => !!s.byId[workspaceId]?.ws.sipEnabled);
  const guest = useWorkspaces((s) => s.byId[workspaceId]?.members[userId]?.role === WorkspaceRole.GUEST);
  const manage = useMayManageTelephony(workspaceId);
  return on && !guest && (extension !== '' || manage);
}

function copy(text: string): void {
  void navigator.clipboard.writeText(text).then(
    () => toast.success(t('people.contacts.copied')),
    (e: unknown) => {
      log.warn('copy extension', e);
      toast.error(t('people.contacts.copyFailed'));
    },
  );
}

export function ProfileExtension({ workspaceId, userId, extension }: { workspaceId: string; userId: string; extension: string }): ReactNode {
  const manage = useMayManageTelephony(workspaceId);
  const canCall = useCanCall(userId, workspaceId) && userId !== myUserId();
  const [editing, setEditing] = useState(false);
  if (editing) return <ExtensionEdit workspaceId={workspaceId} userId={userId} extension={extension} onDone={() => setEditing(false)} />;
  return (
    <span className="flex min-w-0 items-center gap-1.5" data-testid="profile-extension">
      {extension ? (
        canCall ? (
          <button
            type="button"
            onClick={() => void startCall(userId)}
            aria-label={t('tset.profile.call', { number: extension })}
            className="min-w-0 text-left text-accent-text tabular-nums hover:underline mobile:min-h-11"
            data-testid="profile-extension-call"
          >
            {extension}
          </button>
        ) : (
          <span className="selectable min-w-0 tabular-nums">{extension}</span>
        )
      ) : (
        <span className="text-muted">{t('tset.profile.none')}</span>
      )}
      {extension ? (
        <IconButton size="sm" label={t('people.contacts.copyWhat', { what: t('people.profile.extension') })} onClick={() => copy(extension)} className="-my-1 size-6">
          <Copy className="size-3.5" aria-hidden />
        </IconButton>
      ) : null}
      {manage ? (
        <IconButton size="sm" label={t(extension ? 'tset.profile.change' : 'tset.profile.assign')} onClick={() => setEditing(true)} className="-my-1 size-6" data-testid="profile-extension-edit">
          <Pencil className="size-3.5" aria-hidden />
        </IconButton>
      ) : null}
    </span>
  );
}

/**
 * The administrator's inline edit: digits (2–6), ✓ saves, × or Escape cancels; empty — the person
 * has no number (the number stays in the station, unassigned; always asked first,
 * naming the groups and menus that use it). The same save and the same refusal lines as the row of «Телефония → Сотрудники»
 * (telephony/people/ExtensionEdit, CBF-314 R5): «Номер 102 уже у: Вера Ким», «2–6 цифр». Saved,
 * the member's WORKSPACE_MEMBER_UPDATE brings the new number back here.
 */
function ExtensionEdit({ workspaceId, userId, extension, onDone }: { workspaceId: string; userId: string; extension: string; onDone: () => void }): ReactNode {
  const id = useId();
  const [value, setValue] = useState(extension);
  const save = useNumberSave(workspaceId, userId, () => {
    toast.success(t('pbx.saved'));
    onDone();
  });
  const ok = value === '' || numberValid(value);
  return (
    <span className="flex min-w-0 flex-col gap-1" data-testid="profile-extension-form">
      <form
        className="flex min-w-0 items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) save.save(value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onDone();
          }
        }}
      >
        <Input
          id={id}
          aria-label={t('people.profile.extension')}
          value={value}
          inputMode="numeric"
          placeholder={t('tset.profile.placeholder')}
          aria-invalid={save.err ? true : undefined}
          className={cx('w-24! tabular-nums mobile:h-11!')}
          onChange={(e) => {
            setValue(cleanNumber(e.target.value));
            save.clear();
          }}
          data-testid="profile-extension-input"
        />
        <IconButton type="submit" size="sm" label={t('pbx.save')} disabled={!ok || save.busy} className="mobile:size-11" data-testid="profile-extension-save">
          <Check className="size-4" aria-hidden />
        </IconButton>
        <IconButton size="sm" label={t('common.cancel')} onClick={onDone} className="mobile:size-11">
          <X className="size-4" aria-hidden />
        </IconButton>
      </form>
      {save.err ? (
        <span className="text-caption text-danger-text" role="alert" data-testid="profile-extension-error">
          {save.err}
        </span>
      ) : null}
    </span>
  );
}

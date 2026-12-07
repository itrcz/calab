import type { Role } from '@calaba/protocol';
import { Check } from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { PickerPanel } from '../../components/picker/Picker';
import type { PickerGroup } from '../../components/picker/pickerModel';
import { Button, Modal, cx } from '../../components/ui';
import { plural, t } from '../../i18n';
import { toast } from '../../stores/toasts';
import { useWorkspaces } from '../../stores/workspaces';
import { assignRoleToMany } from '../people/actions';
import { roleName } from '../people/MemberBits';
import { MemberPickRow } from '../people/MemberPicker';
import type { MemberPickItem } from '../people/memberPickItems';
import { nameOf } from '../people/members';

/**
 * «Назначить нескольким» (CBF-260): the member picker of the role card as a list with ticks —
 * a pick toggles the member, «Назначить (N)» gives the role to everyone ticked, one request per
 * member (features/people/actions assignRoleToMany: the server checks each as a single
 * assignment). Members I may not give the role to are listed greyed out (the caller decides,
 * the same rule as «Добавить участника»). All went through → the dialog closes with a toast;
 * otherwise the refused stay ticked under a list «Имя — причина», the others leave the list.
 */
export function RoleBulkAssignDialog({ workspaceId, role, items, onClose }: { workspaceId: string; role: Role; items: readonly MemberPickItem[]; onClose: () => void }): ReactNode {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<ReadonlyArray<{ userId: string; error: string }>>([]);
  const input = useRef<HTMLInputElement>(null);
  const groups = useMemo((): Array<PickerGroup<MemberPickItem>> => [{ id: 'members', label: '', items: [...items] }], [items]);
  const name = roleName(role);
  // Ticked members still in the list (one may have got the role elsewhere meanwhile).
  const chosen = items.filter((i) => picked.has(i.userId) && !i.disabled).map((i) => i.userId);

  const toggle = (item: MemberPickItem): void => {
    if (busy || item.disabled) return;
    setPicked((s) => {
      const n = new Set(s);
      if (!n.delete(item.userId)) n.add(item.userId);
      return n;
    });
  };
  const submit = async (): Promise<void> => {
    if (busy || chosen.length === 0) return;
    setBusy(true);
    setFailed([]);
    const res = await assignRoleToMany(workspaceId, role, chosen);
    setBusy(false);
    if (res.failed.length === 0) {
      toast.success(plural('roles.bulk.done', res.ok.length));
      onClose();
      return;
    }
    setPicked(new Set(res.failed.map((f) => f.userId)));
    setFailed(res.failed);
  };
  const memberName = (userId: string): string => {
    const m = useWorkspaces.getState().byId[workspaceId]?.members[userId];
    return (m && nameOf(m)) || userId;
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={t('roles.bulk.title', { name })}
      description={t('roles.bulk.hint')}
      initialFocus={input}
      fill
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button busy={busy} disabled={chosen.length === 0} onClick={() => void submit()} data-testid="role-bulk-submit">
            {t('roles.bulk.submit', { n: chosen.length })}
          </Button>
        </>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="role-bulk">
        {failed.length > 0 ? (
          <div role="alert" className="shrink-0 text-caption text-danger-text" data-testid="role-bulk-failed">
            <p className="font-medium">{plural('roles.bulk.failed', failed.length)}</p>
            <ul className="mt-1 flex flex-col gap-0.5">
              {failed.map((f) => (
                <li key={f.userId} className="truncate">
                  {memberName(f.userId)} — {f.error}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="-mx-2 flex min-h-0 flex-1 flex-col">
          <PickerPanel<MemberPickItem>
            groups={groups}
            onSelect={toggle}
            placeholder={t('picker.searchPeople')}
            label={t('roles.bulk.title', { name })}
            height={256}
            fill
            inputRef={input}
            autoFocus={false}
            testId="role-bulk-picker"
            renderItem={(item, active) => <MemberPickRow item={item} active={active} trailing={item.disabled ? null : <Tick on={picked.has(item.userId)} active={active} />} />}
          />
        </div>
      </div>
    </Modal>
  );
}

/** The tick of a row (a checkbox look; the row itself is the option). */
function Tick({ on, active }: { on: boolean; active: boolean }): ReactNode {
  return (
    <span
      className={cx(
        'grid size-[18px] shrink-0 place-items-center rounded-[4px] border',
        on ? (active ? 'border-accent-fg bg-accent-fg text-accent-strong' : 'border-transparent bg-accent-strong text-accent-fg') : active ? 'border-accent-fg' : 'border-[var(--color-label-tertiary)]',
      )}
      data-testid="role-bulk-tick"
      data-on={on ? '1' : '0'}
    >
      {on ? <Check className="size-3.5" strokeWidth={3} aria-hidden /> : null}
      {on ? <span className="sr-only">{t('roles.bulk.picked')}</span> : null}
    </span>
  );
}

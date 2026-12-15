import { SipExtensionKind, WorkspaceRole, type SipExtension, type WorkspaceMember } from '@calaba/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Hash, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react';
import { memo, useMemo, useState, type ReactNode } from 'react';
import { Avatar } from '../../../components/Avatar';
import { confirmAction } from '../../../components/Confirm';
import * as Dropdown from '../../../components/radix/dropdown-menu';
import { Button, IconButton, Modal, cx } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { describeError } from '../../../lib/api/errors';
import { api } from '../../../lib/api/endpoints';
import { extensionsKey } from '../../../lib/sipPbx';
import { reportPlanError } from '../../../services/plan';
import { toast } from '../../../stores/toasts';
import { memberName, useMemberName, useWorkspaces } from '../../../stores/workspaces';
import { memberItems } from '../../people/memberPickItems';
import { MemberPicker } from '../../people/MemberPicker';
import { GROUP_LABEL } from '../../shell/ColumnHeader';
import { menuBox, menuItem } from '../../shell/menu';
import { ExtensionForm, MemberLabel, NumberPill, PhoneItem, PhoneList } from '../settings/Exchange';
import { pushTelSettings } from '../settings/pages';
import { refreshNumbers } from './ExtensionEdit';
import { ADMIN_ROW_GRID } from './PeopleRow';
import { extConflictText } from './extensionSave';

/*
 * «Номера без сотрудника и боты» (ADR-0193, CBF-314 C4 R5; the administrator): the numbers that
 * are not a person's of «Сотрудники» — left by somebody who went or was unassigned («Не назначен»
 * · «Назначить» → MemberPicker) and the bots' numbers; a group's numbers live in «Входящие
 * звонки». «⋯»: «Изменить…» (the station's number form: number, who, description, «не набирается
 * из меню», «Снять с участника») · «Удалить номер»; «Добавить номер» under them (a bot's number,
 * or one to hand out later). Desktop: the foot of the list; phone: a screen of the settings stack.
 */

/** Not a group's, and not a person of the list: nobody, a bot, or somebody no longer here. */
export function isSpare(e: SipExtension, members: Readonly<Record<string, WorkspaceMember>> | undefined): boolean {
  if (e.kind === SipExtensionKind.GROUP) return false;
  if (!e.userId || e.kind === SipExtensionKind.BOT) return true;
  const m = members?.[e.userId];
  return !m?.user || m.user.isBot || m.role === WorkspaceRole.GUEST;
}

function useSpare(ws: string): { spare: SipExtension[]; all: SipExtension[] } | null {
  const q = useQuery({ queryKey: extensionsKey(ws), queryFn: () => api.sip.extensions(ws) });
  const members = useWorkspaces((s) => s.byId[ws]?.members);
  return useMemo(() => {
    if (!q.data) return null;
    const all = q.data.extensions;
    return { all, spare: all.filter((e) => isSpare(e, members)) };
  }, [q.data, members]);
}

function sub(e: SipExtension): string {
  return [e.description, e.externalBlocked ? t('tel.num.noMenuShort') : ''].filter(Boolean).join(' · ');
}

/** The desktop block at the foot of «Сотрудники». */
export function SpareNumbers({ ws }: { ws: string }): ReactNode {
  useLocale();
  const data = useSpare(ws);
  const [form, setForm] = useState<string | null>(null); // an extension id, 'new', or null
  if (!data) return null;
  const editing = form && form !== 'new' ? data.all.find((e) => e.id === form) : undefined;
  return (
    <section className="pb-2" aria-label={t('tel.num.spare')} data-testid="tel-spare">
      <div className="mt-1 flex h-7 items-end px-4 pb-1">
        <h3 className={cx('min-w-0 truncate', GROUP_LABEL)}>{t('tel.num.spare')}</h3>
      </div>
      {data.spare.length === 0 ? (
        <p className="px-4 py-2 text-caption text-muted" data-testid="tel-spare-empty">
          {t('tel.num.spareEmpty')}
        </p>
      ) : (
        <ul>
          {data.spare.map((e) => (
            <SpareRow key={e.id} ws={ws} id={e.id} number={e.number} userId={e.userId} bot={e.kind === SipExtensionKind.BOT} sub={sub(e)} all={data.all} onEdit={setForm} />
          ))}
        </ul>
      )}
      <div className="px-4 pt-1">
        <Button variant="ghost" size="sm" onClick={() => setForm('new')} data-testid="tel-spare-add">
          <Plus className="size-4" aria-hidden /> {t('pbx.ext.add')}
        </Button>
      </div>
      <Modal
        open={form !== null && (form === 'new' || !!editing)}
        onClose={() => setForm(null)}
        title={editing ? t('tel.num.editTitle', { number: editing.number }) : t('tel.num.addTitle')}
        medium
      >
        {form !== null ? <ExtensionForm key={form} workspaceId={ws} exts={data.all} {...(editing ? { ext: editing } : {})} onDone={() => setForm(null)} /> : null}
      </Modal>
    </section>
  );
}

const SpareRow = memo(function SpareRow({
  ws,
  id,
  number,
  userId,
  bot,
  sub: line,
  all,
  onEdit,
}: {
  ws: string;
  id: string;
  number: string;
  userId: string;
  bot: boolean;
  sub: string;
  all: SipExtension[];
  onEdit: (id: string) => void;
}): ReactNode {
  const name = useMemberName(ws, userId);
  const fileId = useWorkspaces((s) => (userId ? (s.byId[ws]?.members[userId]?.user?.avatarFileId ?? s.users[userId]?.avatarFileId ?? '') : ''));
  const qc = useQueryClient();
  const remove = (): void =>
    void confirmAction(t('pbx.ext.deleteTitle', { number }), t('pbx.ext.deleteText'), t('pbx.delete')).then((ok) => {
      if (!ok) return;
      api.sip.removeExtension(ws, id).then(
        () => refreshNumbers(ws, qc),
        (e: unknown) => {
          if (!reportPlanError(e, ws)) toast.error(describeError(e).text);
        },
      );
    });
  return (
    <li className={cx('group mx-2 grid h-11 items-center gap-3 rounded-[8px] px-2 hover:bg-row-hover', ADMIN_ROW_GRID)} data-testid="tel-spare-row" data-number={number}>
      {userId ? (
        <Avatar userId={userId} name={name} fileId={fileId || undefined} size={28} />
      ) : (
        <span className="grid size-7 place-items-center rounded-full bg-[var(--color-fill)] text-muted" aria-hidden>
          <Hash className="size-3.5" />
        </span>
      )}
      <span className={cx('flex min-w-0 items-center gap-1.5 text-body', userId ? 'font-medium text-fg' : 'text-muted')}>
        <span className="min-w-0 truncate" title={userId ? name : undefined}>
          {userId ? name : t('tel.num.unassigned')}
        </span>
        {bot ? <span className="shrink-0 rounded-full bg-[var(--color-fill)] px-1.5 text-caption font-normal text-muted">{t('tel.num.bot')}</span> : null}
      </span>
      {/* The same pill as a person's row: the numbers line up in one column. */}
      <span className="flex h-6 items-center justify-center rounded-full bg-[var(--color-fill)] text-caption font-medium tabular-nums text-fg" data-testid="tel-spare-number">
        {number}
      </span>
      <span className="min-w-0 truncate text-caption text-muted" title={line || undefined}>
        {line}
      </span>
      <span className="flex items-center gap-1">
        {userId ? null : <AssignButton ws={ws} id={id} number={number} all={all} />}
        <Dropdown.Root modal={false}>
          <Dropdown.Trigger asChild>
            <IconButton label={t('tel.num.more', { name: number })} className="data-[state=open]:bg-[var(--color-fill)]" data-testid="tel-spare-more">
              <MoreHorizontal className="size-4" aria-hidden />
            </IconButton>
          </Dropdown.Trigger>
          <Dropdown.Portal>
            <Dropdown.Content className={cx(menuBox, 'w-56')} align="end" sideOffset={4} collisionPadding={16} data-testid="tel-spare-menu">
              <Dropdown.Item className={menuItem} onSelect={() => onEdit(id)} data-testid="tel-spare-edit">
                <Pencil className="size-4" aria-hidden /> {t('tel.num.edit')}
              </Dropdown.Item>
              <Dropdown.Item className={cx(menuItem, 'text-danger-text')} onSelect={remove} data-testid="tel-spare-delete">
                <Trash2 className="size-4" aria-hidden /> {t('pbx.ext.delete')}
              </Dropdown.Item>
            </Dropdown.Content>
          </Dropdown.Portal>
        </Dropdown.Root>
      </span>
    </li>
  );
});

/** «Назначить» of a number without anybody: a person or a bot without a number of their own. */
function AssignButton({ ws, id, number, all }: { ws: string; id: string; number: string; all: SipExtension[] }): ReactNode {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const members = useWorkspaces((s) => s.byId[ws]?.members);
  const groups = useMemo(() => {
    const has = new Set(all.map((e) => e.userId).filter(Boolean));
    const free = Object.values(members ?? {}).filter((m) => m.user && m.role !== WorkspaceRole.GUEST && !has.has(m.user.id) && !m.extension);
    return [{ id: 'members', label: '', items: memberItems(free) }];
  }, [members, all]);
  return (
    <MemberPicker
      open={open}
      onOpenChange={setOpen}
      restoreFocus="keyboard"
      groups={groups}
      align="end"
      onSelect={(it) => {
        if (it.kind !== 'member') return;
        setOpen(false);
        api.sip.updateExtension(ws, id, { userId: it.userId }).then(
          () => refreshNumbers(ws, qc),
          (e: unknown) => {
            const text = extConflictText(e, number, all, (u) => memberName(ws, u));
            if (text) toast.error(text);
            else if (!reportPlanError(e, ws)) toast.error(describeError(e).text);
          },
        );
      }}
      placeholder={t('picker.searchPeople')}
      label={t('tel.num.assignTo', { number })}
      testId="tel-spare-picker"
    >
      <Button variant="secondary" size="sm" data-testid="tel-spare-assign">
        {t('tel.num.assign')}
      </Button>
    </MemberPicker>
  );
}

/** The phone's screen: the station's 56 px rows; a tap — the number's form screen (unassign, delete there). */
export function PhoneSpareList({ workspaceId, exts }: { workspaceId: string; exts: SipExtension[] }): ReactNode {
  useLocale();
  const members = useWorkspaces((s) => s.byId[workspaceId]?.members);
  const spare = useMemo(() => exts.filter((e) => isSpare(e, members)), [exts, members]);
  return (
    <PhoneList
      title={t('tel.num.spare')}
      footer={t('pbx.ext.footer')}
      empty={spare.length === 0 ? t('tel.num.spareEmpty') : null}
      emptyTestId="tel-spare-empty"
      testId="tel-spare"
      add={t('pbx.ext.add')}
      addTestId="tel-spare-add"
      onAdd={() => pushTelSettings('ext:new')}
    >
      {spare.map((e) => (
        <PhoneItem
          key={e.id}
          lead={<NumberPill number={e.number} />}
          title={e.userId ? <MemberLabel workspaceId={workspaceId} userId={e.userId} bot={e.kind === SipExtensionKind.BOT} /> : <span className="text-muted">{t('tel.num.unassigned')}</span>}
          sub={sub(e)}
          onOpen={() => pushTelSettings(`ext:${e.id}`)}
          testId="tel-spare-row"
        />
      ))}
    </PhoneList>
  );
}

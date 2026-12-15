import { SipExtensionKind, type ListSipExtensionsResponse, type SipExtension } from '@calaba/protocol';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Hash, ListX, Pencil, PhoneOff, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { confirmAction, promptAction } from '../../../components/Confirm';
import { Button, Input, Modal, cx } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { ApiError } from '../../../lib/api/client';
import { describeError } from '../../../lib/api/errors';
import { api } from '../../../lib/api/endpoints';
import { planHas } from '../../../lib/plan';
import { cleanNumber, extensionsKey, groupsKey, menusKey, numberValid } from '../../../lib/sipPbx';
import { reportPlanError } from '../../../services/plan';
import { useTelephonyUi } from '../../../stores/telephonyUi';
import { toast } from '../../../stores/toasts';
import { memberName, useWorkspaces } from '../../../stores/workspaces';
import { nameOf } from '../../people/members';
import { useMayManageTelephony } from '../access';
import { extConflictText, extSaveRequest, extUses } from './extensionSave';

/*
 * The administrator's internal numbers in «Сотрудники» (ADR-0193, CBF-314 C4 R5): the number
 * edited in the row (desktop) or a sheet (phone), the row menu's «Описание…» / «Не набирается из
 * голосового меню» / «Снять номер». The same numbers API as the profile (`POST / PATCH …/sip/
 * extensions`, MANAGE_INTEGRATIONS + the telephony plan on the server); nothing is shown before the
 * server says so — the new number comes back with the member's WORKSPACE_MEMBER_UPDATE.
 */

/** Who may give and change numbers here: MANAGE_INTEGRATIONS on a plan with telephony (the old «Внутренние номера» page's right). */
export function useMayEditNumbers(ws: string): boolean {
  const manage = useMayManageTelephony(ws);
  const plan = useWorkspaces((s) => planHas(s.byId[ws]?.ws.plan, 'telephony'));
  return manage && plan;
}

/** The numbers as the server has them now (the cache may be another admin's minute ago). */
export async function freshNumbers(ws: string, qc: QueryClient): Promise<ListSipExtensionsResponse> {
  const list = await api.sip.extensions(ws);
  qc.setQueryData(extensionsKey(ws), list);
  return list;
}

/** After any change: the three lists refer to each other (groups' members, menus' keys). */
export function refreshNumbers(ws: string, qc: QueryClient): void {
  for (const k of [extensionsKey(ws), groupsKey(ws), menusKey(ws)]) void qc.invalidateQueries({ queryKey: k });
}

const closeEdit = (): void => useTelephonyUi.getState().editExt(null);

function failed(ws: string, e: unknown): void {
  if (!reportPlanError(e, ws)) toast.error(describeError(e).text);
}

/** A person's own number (not a group's) in the loaded list. */
const mineOf = (list: readonly SipExtension[], userId: string): SipExtension | undefined => list.find((e) => e.userId === userId && e.kind !== SipExtensionKind.GROUP);

/**
 * «Снять номер» always asks (the menu item, and an emptied field + Enter — too easy to hit by
 * accident otherwise); when the number rings in a group or a menu leads to it, the question names
 * those places (the lists the admin's exchange already has, read if not yet). The number stays in
 * the station, unassigned.
 */
export async function confirmUnassign(ws: string, qc: QueryClient, ext: Pick<SipExtension, 'id' | 'number'>): Promise<boolean> {
  let places: string[];
  try {
    const [g, m] = await Promise.all([
      qc.query({ queryKey: groupsKey(ws), queryFn: () => api.sip.groups(ws), staleTime: 'static' }),
      qc.query({ queryKey: menusKey(ws), queryFn: () => api.sip.menus(ws), staleTime: 'static' }),
    ]);
    places = extUses(ext.id, g.groups, m.menus);
  } catch {
    // The lists did not load: ask anyway, without the places.
    places = [];
  }
  const text = places.length ? t('tel.num.unassignUsed', { places: places.join(', ') }) : t('tel.num.unassignText');
  return confirmAction(t('tel.num.unassignTitle', { number: ext.number }), text, t('tel.num.unassign'));
}

/**
 * Saving a typed number: `POST` a new one, `PATCH` another, empty — unassign (always asked first).
 * A refusal comes back as the line under the field, word for word by its code.
 */
export function useNumberSave(
  ws: string,
  userId: string,
  onSaved: () => void = closeEdit,
  /** The desktop row: the short «102 занят: Вера Ким» (extConflictText). */
  short = false,
): { save: (value: string) => void; busy: boolean; err: string | null; clear: () => void } {
  const qc = useQueryClient();
  const [err, setErr] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: async (value: string): Promise<boolean> => {
      const list = await freshNumbers(ws, qc);
      const req = extSaveRequest(mineOf(list.extensions, userId), value, userId);
      switch (req.kind) {
        case 'none':
          return true;
        case 'create':
          await api.sip.createExtension(ws, { number: req.number, userId: req.userId });
          return true;
        case 'update':
          await api.sip.updateExtension(ws, req.id, { number: req.number });
          return true;
        case 'unassign':
          if (!(await confirmUnassign(ws, qc, req))) return false;
          await api.sip.updateExtension(ws, req.id, { userId: '' });
          return true;
      }
    },
    onSuccess: (saved) => {
      if (!saved) return;
      refreshNumbers(ws, qc);
      onSaved();
    },
    onError: async (e, value) => {
      let list = qc.getQueryData<ListSipExtensionsResponse>(extensionsKey(ws))?.extensions ?? null;
      if (e instanceof ApiError && e.code === 'ERROR_CODE_SIP_EXTENSION_TAKEN' && e.field === 'number') {
        // Who took it: the list as the server has it now (somebody may have been faster).
        list = await freshNumbers(ws, qc).then(
          (l) => l.extensions,
          () => list,
        );
      }
      const text = extConflictText(e, value, list, (u) => memberName(ws, u), short);
      if (text) {
        setErr(text);
        return;
      }
      if (reportPlanError(e, ws)) return;
      setErr(describeError(e).text);
    },
  });
  return {
    save: (value) => {
      if (m.isPending) return;
      if (value !== '' && !numberValid(value)) {
        setErr(t('tel.num.digits'));
        return;
      }
      setErr(null);
      m.mutate(value);
    },
    busy: m.isPending,
    err,
    clear: () => setErr(null),
  };
}

/**
 * The number edited in a desktop row (CBF-314 C4): the field where the pill was (2–6 digits,
 * numeric), the hint or the server's refusal where the state was — the row keeps its 44 px. Enter
 * saves, Esc cancels (focus goes back to the pill); one row at a time (stores/telephonyUi extEdit).
 */
export function RowExtEdit({ ws, userId, name, ext }: { ws: string; userId: string; name: string; ext: string }): ReactNode {
  useLocale();
  const [value, setValue] = useState(ext);
  const s = useNumberSave(ws, userId, closeEdit, true);
  const ref = useRef<HTMLInputElement | null>(null);
  const msgId = useId();
  useEffect(() => {
    // A menu that opened the edit gives the focus back to its trigger as it closes: take it after.
    const id = requestAnimationFrame(() => ref.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <span className="relative col-span-2 flex min-w-0 items-center gap-3" data-testid="tel-person-ext-edit">
      <Input
        ref={ref}
        autoFocus
        value={value}
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        maxLength={6}
        // Read-only while saving, not disabled: a disabled field drops the focus to <body>, and the
        // Esc after a refusal would no longer reach the field (the row stayed in edit).
        readOnly={s.busy}
        aria-busy={s.busy || undefined}
        aria-label={t('tel.num.field', { name })}
        aria-invalid={s.err ? true : undefined}
        aria-describedby={msgId}
        className="h-6! w-16! shrink-0 px-2! text-center text-caption tabular-nums"
        onChange={(e) => {
          setValue(cleanNumber(e.target.value));
          s.clear();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            s.save(value);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            useTelephonyUi.getState().editExt(null);
          }
        }}
        data-testid="tel-person-ext-input"
      />
      {/* Two lines at most inside the 44 px row: a long holder's name stays readable. */}
      <span
        id={msgId}
        className={cx('line-clamp-2 min-w-0 text-caption leading-tight', s.err ? 'text-danger-text' : 'text-muted')}
        role={s.err ? 'alert' : undefined}
        title={s.err ?? undefined}
        data-testid={s.err ? 'tel-person-ext-error' : 'tel-person-ext-hint'}
      >
        {s.err ?? t('tel.num.hintEdit')}
      </span>
    </span>
  );
}

/**
 * The phone's number edit (CBF-314 C4 «Телефон»: long press → «Изменить номер»): a centred card —
 * the field 44 px, the hint or the refusal under it, «Отмена» / «Сохранить» full width.
 */
export function PhoneExtSheet({ ws }: { ws: string }): ReactNode {
  const userId = useTelephonyUi((s) => s.extEdit);
  if (!userId) return null;
  return <PhoneExtCard key={userId} ws={ws} userId={userId} />;
}

function PhoneExtCard({ ws, userId }: { ws: string; userId: string }): ReactNode {
  useLocale();
  const m = useWorkspaces((s) => s.byId[ws]?.members[userId]);
  const name = (m && nameOf(m)) || userId;
  const [value, setValue] = useState(m?.extension ?? '');
  const s = useNumberSave(ws, userId);
  const id = useId();
  const close = (): void => useTelephonyUi.getState().editExt(null);
  return (
    <Modal
      open
      onClose={close}
      title={name}
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => s.save(value)} busy={s.busy} data-testid="tel-ext-sheet-save">
            {t('pbx.save')}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-1.5"
        data-testid="tel-ext-sheet"
        onSubmit={(e) => {
          e.preventDefault();
          s.save(value);
        }}
      >
        <label htmlFor={id} className="text-caption font-medium text-muted">
          {t('people.profile.extension')}
        </label>
        <Input
          id={id}
          value={value}
          inputMode="numeric"
          autoComplete="off"
          maxLength={6}
          placeholder={t('tset.profile.placeholder')}
          aria-invalid={s.err ? true : undefined}
          className="tabular-nums"
          onChange={(e) => {
            setValue(cleanNumber(e.target.value));
            s.clear();
          }}
          data-testid="tel-ext-sheet-input"
        />
        <span className={cx('text-caption', s.err ? 'text-danger-text' : 'text-muted')} role={s.err ? 'alert' : undefined} data-testid={s.err ? 'tel-ext-sheet-error' : undefined}>
          {s.err ?? t('tel.num.digits')}
        </span>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- the row menu

export interface NumberAction {
  id: string;
  label: string;
  icon: LucideIcon;
  /** A checkbox item: its state. */
  checked?: boolean;
  danger?: boolean;
  run: () => void;
}

/** The person's own number of the loaded list, read only while a menu is open (a primitive key: no re-render on other numbers). */
function useMineKey(ws: string, userId: string, enabled: boolean): string | null {
  const q = useQuery({
    queryKey: extensionsKey(ws),
    queryFn: () => api.sip.extensions(ws),
    enabled,
    select: (d) => {
      const e = mineOf(d.extensions, userId);
      return e ? JSON.stringify([e.id, e.number, e.description, e.externalBlocked]) : '';
    },
  });
  return q.data ?? null;
}

/**
 * The admin's part of a person row's menu (right click / «⋯» / the phone's long press):
 * «Изменить номер» (or «Назначить номер»), and for a number — «Описание…», «Не набирается из
 * голосового меню» (ADR-0129), «Снять номер». Empty for anybody else.
 */
export function useNumberActions(ws: string, userId: string, admin: boolean): NumberAction[] {
  const qc = useQueryClient();
  const key = useMineKey(ws, userId, admin);
  if (!admin) return [];
  const [id, number, description, blocked] = key ? (JSON.parse(key) as [string, string, string, boolean]) : ['', '', '', false];
  const out: NumberAction[] = [{ id: 'edit', label: t(number ? 'tset.profile.change' : 'tset.profile.assign'), icon: number ? Pencil : Hash, run: () => useTelephonyUi.getState().editExt(userId) }];
  if (!id) return out;
  const patch = (init: { description?: string; externalBlocked?: boolean; userId?: string }): void => {
    api.sip.updateExtension(ws, id, init).then(
      () => refreshNumbers(ws, qc),
      (e: unknown) => failed(ws, e),
    );
  };
  out.push(
    {
      id: 'desc',
      label: t('tel.num.desc'),
      icon: Pencil,
      run: () =>
        void promptAction(t('tel.num.descTitle', { number }), t('tel.num.descText'), t('pbx.save'), { label: t('pbx.ext.description'), placeholder: t('pbx.ext.descriptionPlaceholder'), maxLength: 64, initial: description }, 'primary').then((v) => {
          if (v !== null && v.trim() !== description) patch({ description: v.trim() });
        }),
    },
    { id: 'noMenu', label: t('tel.num.noMenu'), icon: ListX, checked: blocked, run: () => patch({ externalBlocked: !blocked }) },
    {
      id: 'unassign',
      label: t('tel.num.unassign'),
      icon: PhoneOff,
      danger: true,
      run: () =>
        void confirmUnassign(ws, qc, { id, number }).then((ok) => {
          if (ok) patch({ userId: '' });
        }),
    },
  );
  return out;
}

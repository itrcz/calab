import { Check, MessageCircle, MoreHorizontal, Phone, UserRound, Volume2 } from 'lucide-react';
import { memo, useEffect, useRef, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import * as ContextMenu from '../../../components/radix/context-menu';
import * as Dropdown from '../../../components/radix/dropdown-menu';
import { Avatar } from '../../../components/Avatar';
import { IconButton, cx } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { haptics } from '../../../lib/haptics';
import { useRowSwipe } from '../../../lib/rowSwipe';
import { startCall } from '../../../services/call';
import { startDm } from '../../../services/dms';
import { useRooms } from '../../../stores/rooms';
import { useSwipeOpenMark } from '../../../stores/telContacts';
import { useTelephonyUi } from '../../../stores/telephonyUi';
import { useWorkspaces } from '../../../stores/workspaces';
import { useOnCall } from '../../call/CallBits';
import { useCanCall, useCanDm } from '../../dm/canDm';
import { openProfile } from '../../people/actions';
import { customStatusLine, nameOf } from '../../people/members';
import { menuBox, menuItem, menuSeparator } from '../../shell/menu';
import { RowExtEdit, useNumberActions, type NumberAction } from './ExtensionEdit';
import { personState, type PersonState } from './peopleList';

/**
 * A row of «Сотрудники» (ADR-0193, CBF-314 C4). Desktop 44 px: avatar 28 with presence · name ·
 * the internal number's pill (64, `tabular-nums`; none — «—») · the one state · «Написать» (hover /
 * focus) and the green handset, always visible. Phone 56 px: avatar 40 · name over «вн. 101 ·
 * state» · a round green call button 44 at the thumb. A click / tap on the row opens the profile
 * (a stray tap must not ring a colleague); the handset (Enter on the desktop row) is the app's own
 * one-to-one call (ADR-0034) — telephony rights play no part. Right click / long press: Позвонить ·
 * Написать · Профиль; the phone's left swipe: «Написать». My own row comes first, «Это вы», no
 * handset.
 *
 * The administrator (`admin`: MANAGE_INTEGRATIONS on a plan with telephony, CBF-314 R5): the pill
 * is a button — «＋ номер» without one — that turns into the number's field in place (desktop;
 * people/ExtensionEdit); «⋯» (hover / focus) and the menus add «Изменить номер» · «Описание…» ·
 * «Не набирается из голосового меню» · «Снять номер»; on the phone «Изменить номер» opens a sheet.
 *
 * Re-renders: memo by user id; the row subscribes to its own primitives (presence, on a call, the
 * voice room's id and name, the member, «this row is in edit») — a PRESENCE_UPDATE or an edit
 * re-renders exactly this row.
 */
export const PeopleRow = memo(function PeopleRow({ ws, userId, self, phone, admin = false }: { ws: string; userId: string; self: boolean; phone: boolean; admin?: boolean }): ReactNode {
  useLocale();
  const m = useWorkspaces((s) => s.byId[ws]?.members[userId]);
  const presence = useWorkspaces((s) => s.presences[userId]?.status);
  const onCall = useOnCall(userId);
  const roomId = useWorkspaces((s) => s.byId[ws]?.voice[userId]?.roomId ?? '');
  const roomName = useRooms((s) => (roomId ? (s.byId[roomId]?.name ?? '') : null));
  const canCall = useCanCall(userId, ws) && !self;
  const editing = useTelephonyUi((s) => admin && !phone && s.extEdit === userId);
  if (!m?.user) return null;
  const name = nameOf(m) || userId;
  const state = personState({
    self,
    onCall,
    roomName,
    status: customStatusLine(m.user),
    presence,
  });
  const props: RowProps = {
    ws,
    userId,
    name,
    ext: m.extension,
    fileId: m.user.avatarFileId,
    state,
    canCall,
    self,
    admin,
  };
  return phone ? <PhoneRow {...props} /> : <DesktopRow {...props} editing={editing} />;
});

interface RowProps {
  ws: string;
  userId: string;
  name: string;
  ext: string;
  fileId: string;
  state: PersonState;
  canCall: boolean;
  self: boolean;
  admin: boolean;
}

const call = (userId: string): void => {
  haptics.impact();
  void startCall(userId);
};

function stateText(s: PersonState): string {
  switch (s.kind) {
    case 'self':
      return t('tel.people.self');
    case 'call':
      return t('tel.people.onCall');
    case 'room':
      return t('tel.people.inRoom', { name: s.name });
    case 'status':
      return s.text;
    case 'presence':
      return t(`tel.people.${s.presence}`);
  }
}

/** The state with its icon (the icon stays when the text is cut). «На звонке» in green. */
function StateLine({ s, className }: { s: PersonState; className?: string }): ReactNode {
  const Icon = s.kind === 'call' ? Phone : s.kind === 'room' ? Volume2 : null;
  return (
    <span className={cx('flex min-w-0 items-center gap-1 text-caption', s.kind === 'call' ? 'text-[var(--color-green-text)]' : 'text-muted', className)} data-testid="tel-person-state" data-state={s.kind}>
      {Icon ? <Icon className="size-3.5 shrink-0" aria-hidden /> : null}
      <span className="min-w-0 truncate">{stateText(s)}</span>
    </span>
  );
}

/**
 * The administrator's desktop row (and «Номера без сотрудника и боты» under it — the pills line up):
 * «⋯» takes its 32 px from the name (≤ 208), not from the state — at 960 with the default column
 * the state keeps the 192 px a reader's row has.
 */
export const ADMIN_ROW_GRID = 'grid-cols-[28px_minmax(96px,208px)_64px_minmax(0,1fr)_auto]';

function DesktopRow(props: RowProps & { editing: boolean }): ReactNode {
  const { ws, userId, name, ext, fileId, state, canCall, self, admin, editing } = props;
  const canDm = useCanDm(ws, userId);
  const pill = useRef<HTMLButtonElement | null>(null);
  const wasEditing = useRef(editing);
  useEffect(() => {
    // The edit closed (Enter saved, Esc): the keyboard goes on from the pill.
    const active = document.activeElement;
    if (wasEditing.current && !editing && (!active || active === document.body)) pill.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    // Enter calls, Space opens the profile (the button's own click).
    if (e.key !== 'Enter' || !canCall) return;
    e.preventDefault();
    call(userId);
  };
  return (
    <PeopleMenu {...props}>
      <div
        className={cx(
          'group relative mx-2 grid h-11 items-center gap-3 rounded-[8px] px-2 hover:bg-row-hover',
          admin ? ADMIN_ROW_GRID : 'grid-cols-[28px_minmax(96px,240px)_64px_minmax(0,1fr)_auto]',
        )}
        data-testid="tel-person"
        data-user={userId}
        data-self={self || undefined}
        data-editing={editing || undefined}
      >
        <button type="button" className="absolute inset-0 rounded-[8px]" aria-label={t('tel.people.open', { name })} onClick={() => openProfile(ws, userId)} onKeyDown={onKeyDown} />
        <span className="pointer-events-none">
          <Avatar userId={userId} name={name} fileId={fileId || undefined} size={28} presence ring="var(--color-bg)" />
        </span>
        <span className="pointer-events-none min-w-0 truncate text-body font-medium text-fg" title={name}>
          {name}
        </span>
        {editing ? (
          <RowExtEdit ws={ws} userId={userId} name={name} ext={ext} />
        ) : (
          <>
            {admin ? <ExtPillButton pillRef={pill} userId={userId} name={name} ext={ext} /> : <ExtPill ext={ext} />}
            <StateLine s={state} className="pointer-events-none" />
          </>
        )}
        <span className="relative flex items-center gap-1">
          {/* In edit the «⋯» goes: its room is the refusal's («101 занят: Борис Петров»). */}
          {admin && !editing ? <NumberMore ws={ws} userId={userId} name={name} /> : null}
          {canDm ? (
            <IconButton
              label={t('tel.people.writeName', { name })}
              onClick={() => void startDm(userId)}
              className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 max-[1100px]:hidden"
              data-testid="tel-person-write"
            >
              <MessageCircle className="size-4" aria-hidden />
            </IconButton>
          ) : null}
          {canCall ? (
            <button
              type="button"
              onClick={() => call(userId)}
              aria-label={t('tel.people.callName', { name })}
              className="grid size-7 place-items-center rounded-full bg-ok-fill text-white transition-[filter] duration-[var(--motion-fast)] hover:brightness-110 active:brightness-90"
              data-testid="tel-person-call"
            >
              <Phone className="size-3.5" fill="currentColor" strokeWidth={1.5} aria-hidden />
            </button>
          ) : (
            <span className="size-7" aria-hidden />
          )}
        </span>
      </div>
    </PeopleMenu>
  );
}

/** The internal number as a pill (64 px, digits aligned); none — «—». */
function ExtPill({ ext }: { ext: string }): ReactNode {
  return (
    <span
      className={cx('pointer-events-none flex h-6 items-center justify-center rounded-full text-caption tabular-nums', ext ? 'bg-[var(--color-fill)] font-medium text-fg' : 'text-faint')}
      aria-label={ext ? t('tel.ext', { n: ext }) : t('tel.people.noExt')}
      data-testid="tel-person-ext"
    >
      {ext || '—'}
    </span>
  );
}

/** The administrator's pill: a button that opens the number's field in place; none — «＋ номер». */
function ExtPillButton({ pillRef, userId, name, ext }: { pillRef: Ref<HTMLButtonElement>; userId: string; name: string; ext: string }): ReactNode {
  return (
    <button
      ref={pillRef}
      type="button"
      onClick={() => useTelephonyUi.getState().editExt(userId)}
      // The name contains the visible text (WCAG 2.5.3): «Изменить номер 101: …», «Назначить номер: …» for «＋ номер».
      aria-label={ext ? t('tel.num.editName', { n: ext, name }) : t('tel.num.addName', { name })}
      className={cx(
        'relative flex h-6 items-center justify-center whitespace-nowrap rounded-full text-caption tabular-nums transition-colors duration-[var(--motion-fast)]',
        ext ? 'bg-[var(--color-fill)] font-medium text-fg hover:bg-[var(--color-fill-hover)]' : 'text-accent-text hover:bg-[var(--color-fill)]',
      )}
      data-testid="tel-person-ext"
    >
      {ext || t('tel.num.add')}
    </button>
  );
}

/** «⋯» of an administrator's row (hover / focus): the number's actions as a menu. */
function NumberMore({ ws, userId, name }: { ws: string; userId: string; name: string }): ReactNode {
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <IconButton label={t('tel.num.more', { name })} className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100" data-testid="tel-person-more">
          <MoreHorizontal className="size-4" aria-hidden />
        </IconButton>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={menuBox} align="end" sideOffset={4} collisionPadding={16} data-testid="tel-person-number-menu">
          <DropdownNumberItems ws={ws} userId={userId} />
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

function DropdownNumberItems({ ws, userId }: { ws: string; userId: string }): ReactNode {
  const actions = useNumberActions(ws, userId, true);
  return actions.map((a: NumberAction) =>
    a.checked !== undefined ? (
      <Dropdown.CheckboxItem key={a.id} className={menuItem} checked={a.checked} onCheckedChange={a.run} data-testid={`tel-person-num-${a.id}`}>
        <span className="grid size-4 shrink-0 place-items-center">
          <Dropdown.ItemIndicator>
            <Check className="size-4" aria-hidden />
          </Dropdown.ItemIndicator>
        </span>
        {a.label}
      </Dropdown.CheckboxItem>
    ) : (
      <Dropdown.Item key={a.id} className={cx(menuItem, a.danger && 'text-danger-text')} onSelect={a.run} data-testid={`tel-person-num-${a.id}`}>
        <a.icon className="size-4" aria-hidden /> {a.label}
      </Dropdown.Item>
    ),
  );
}

/** The administrator's number items at the foot of the row's context menu (desktop right click, phone long press). */
function ContextNumberItems({ ws, userId }: { ws: string; userId: string }): ReactNode {
  const actions = useNumberActions(ws, userId, true);
  return (
    <>
      <ContextMenu.Separator className={menuSeparator} />
      {actions.map((a: NumberAction) =>
        a.checked !== undefined ? (
          <ContextMenu.CheckboxItem key={a.id} className={menuItem} checked={a.checked} onCheckedChange={a.run} data-testid={`tel-person-num-${a.id}`}>
            <span className="grid size-4 shrink-0 place-items-center">
              <ContextMenu.ItemIndicator>
                <Check className="size-4" aria-hidden />
              </ContextMenu.ItemIndicator>
            </span>
            {a.label}
          </ContextMenu.CheckboxItem>
        ) : (
          <ContextMenu.Item key={a.id} className={cx(menuItem, a.danger && 'text-danger-text')} onSelect={a.run} data-testid={`tel-person-num-${a.id}`}>
            <a.icon className="size-4" aria-hidden /> {a.label}
          </ContextMenu.Item>
        ),
      )}
    </>
  );
}

function PhoneRow(props: RowProps): ReactNode {
  const { ws, userId, name, ext, fileId, state, canCall, self } = props;
  const canDm = useCanDm(ws, userId);
  const swipe = useRowSwipe(canDm, 1);
  const shifted = swipe.offset !== 0;
  useSwipeOpenMark(shifted);
  return (
    <div className="relative flex" {...swipe.handlers}>
      {shifted ? (
        <button
          type="button"
          className="absolute inset-y-0 right-0 flex flex-col items-center justify-center gap-0.5 overflow-hidden bg-accent-strong px-1 text-micro font-medium text-accent-fg"
          style={{ width: Math.min(-swipe.offset, swipe.width) }}
          onClick={() => {
            swipe.close();
            void startDm(userId);
          }}
          data-testid="tel-person-swipe-write"
        >
          <MessageCircle className="size-5" aria-hidden />
          {t('tel.people.write')}
        </button>
      ) : null}
      <PeopleMenu {...props}>
        <div
          className={cx(
            'relative flex h-14 min-w-0 flex-1 select-none items-center gap-3 bg-[var(--color-bg)] pl-3 active:bg-hover',
            swipe.dragging ? 'transition-colors' : 'transition-[margin,background-color] duration-[var(--motion-fast)]',
          )}
          style={shifted ? { marginRight: -swipe.offset } : undefined}
          data-testid="tel-person"
          data-user={userId}
          data-self={self || undefined}
        >
          <button type="button" className="absolute inset-0" aria-label={t('tel.people.open', { name })} onClick={() => (shifted ? swipe.close() : openProfile(ws, userId))} data-testid="tel-person-tap" />
          <span className="pointer-events-none">
            <Avatar userId={userId} name={name} fileId={fileId || undefined} size={40} presence ring="var(--color-bg)" />
          </span>
          <span className="pointer-events-none flex h-full min-w-0 flex-1 items-center gap-2 border-b border-line pr-3">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-list font-medium text-fg">{name}</span>
              <span className="flex min-w-0 items-center gap-1 text-caption text-muted">
                <span className="shrink-0 tabular-nums">{ext ? t('tel.ext', { n: ext }) : t('tel.people.noExt')}</span>
                <span className="shrink-0" aria-hidden>
                  ·
                </span>
                <StateLine s={state} />
              </span>
            </span>
            {canCall ? (
              <button
                type="button"
                onClick={() => call(userId)}
                aria-label={t('tel.people.callName', { name })}
                className="pointer-events-auto relative grid size-11 shrink-0 place-items-center rounded-full bg-ok-fill text-white active:brightness-90"
                data-testid="tel-person-call"
              >
                <Phone className="size-5" fill="currentColor" strokeWidth={1.5} aria-hidden />
              </button>
            ) : null}
          </span>
        </div>
      </PeopleMenu>
    </div>
  );
}

/**
 * Right click (desktop) / long press (phone, a centred card): Позвонить · Написать · Профиль; the
 * administrator's number items under a line.
 */
function PeopleMenu({ ws, userId, canCall, admin, children }: RowProps & { children: ReactNode }): ReactNode {
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={cx(menuBox, 'min-w-56')} data-testid="tel-person-menu">
          <MenuItems ws={ws} userId={userId} canCall={canCall} />
          {admin ? <ContextNumberItems ws={ws} userId={userId} /> : null}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

function MenuItems({ ws, userId, canCall }: { ws: string; userId: string; canCall: boolean }): ReactNode {
  const canDm = useCanDm(ws, userId);
  return (
    <>
      {canCall ? (
        <ContextMenu.Item className={menuItem} onSelect={() => call(userId)} data-testid="tel-person-menu-call">
          <Phone className="size-4" aria-hidden /> {t('tel.people.call')}
        </ContextMenu.Item>
      ) : null}
      {canDm ? (
        <ContextMenu.Item className={menuItem} onSelect={() => void startDm(userId)} data-testid="tel-person-menu-write">
          <MessageCircle className="size-4" aria-hidden /> {t('tel.people.write')}
        </ContextMenu.Item>
      ) : null}
      <ContextMenu.Item className={menuItem} onSelect={() => openProfile(ws, userId)} data-testid="tel-person-menu-profile">
        <UserRound className="size-4" aria-hidden /> {t('tel.people.profile')}
      </ContextMenu.Item>
    </>
  );
}

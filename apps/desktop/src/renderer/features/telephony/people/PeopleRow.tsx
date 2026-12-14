import { MessageCircle, Phone, UserRound, Volume2 } from 'lucide-react';
import { memo, type KeyboardEvent, type ReactNode } from 'react';
import * as ContextMenu from '../../../components/radix/context-menu';
import { Avatar } from '../../../components/Avatar';
import { IconButton, cx } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { haptics } from '../../../lib/haptics';
import { useRowSwipe } from '../../../lib/rowSwipe';
import { startCall } from '../../../services/call';
import { startDm } from '../../../services/dms';
import { useRooms } from '../../../stores/rooms';
import { useSwipeOpenMark } from '../../../stores/telContacts';
import { useWorkspaces } from '../../../stores/workspaces';
import { useOnCall } from '../../call/CallBits';
import { useCanCall, useCanDm } from '../../dm/canDm';
import { openProfile } from '../../people/actions';
import { customStatusLine, nameOf } from '../../people/members';
import { menuBox, menuItem } from '../../shell/menu';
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
 * Re-renders: memo by user id; the row subscribes to its own primitives (presence, on a call, the
 * voice room's id and name, the member) — a PRESENCE_UPDATE re-renders exactly this row.
 */
export const PeopleRow = memo(function PeopleRow({ ws, userId, self, phone }: { ws: string; userId: string; self: boolean; phone: boolean }): ReactNode {
  useLocale();
  const m = useWorkspaces((s) => s.byId[ws]?.members[userId]);
  const presence = useWorkspaces((s) => s.presences[userId]?.status);
  const onCall = useOnCall(userId);
  const roomId = useWorkspaces((s) => s.byId[ws]?.voice[userId]?.roomId ?? '');
  const roomName = useRooms((s) => (roomId ? (s.byId[roomId]?.name ?? '') : null));
  const canCall = useCanCall(userId, ws) && !self;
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
  };
  return phone ? <PhoneRow {...props} /> : <DesktopRow {...props} />;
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

function DesktopRow(props: RowProps): ReactNode {
  const { ws, userId, name, ext, fileId, state, canCall, self } = props;
  const canDm = useCanDm(ws, userId);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    // Enter calls, Space opens the profile (the button's own click).
    if (e.key !== 'Enter' || !canCall) return;
    e.preventDefault();
    call(userId);
  };
  return (
    <PeopleMenu {...props}>
      <div
        className="group relative mx-2 grid h-11 grid-cols-[28px_minmax(96px,240px)_64px_minmax(0,1fr)_auto] items-center gap-3 rounded-[8px] px-2 hover:bg-row-hover"
        data-testid="tel-person"
        data-user={userId}
        data-self={self || undefined}
      >
        <button type="button" className="absolute inset-0 rounded-[8px]" aria-label={t('tel.people.open', { name })} onClick={() => openProfile(ws, userId)} onKeyDown={onKeyDown} />
        <span className="pointer-events-none">
          <Avatar userId={userId} name={name} fileId={fileId || undefined} size={28} presence ring="var(--color-bg)" />
        </span>
        <span className="pointer-events-none min-w-0 truncate text-body font-medium text-fg" title={name}>
          {name}
        </span>
        <ExtPill ext={ext} />
        <StateLine s={state} className="pointer-events-none" />
        <span className="relative flex items-center gap-1">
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

/** Right click (desktop) / long press (phone, a centred card): Позвонить · Написать · Профиль. */
function PeopleMenu({ ws, userId, canCall, children }: RowProps & { children: ReactNode }): ReactNode {
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={cx(menuBox, 'w-56')} data-testid="tel-person-menu">
          <MenuItems ws={ws} userId={userId} canCall={canCall} />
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

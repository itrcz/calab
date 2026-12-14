import * as Dropdown from '../../../components/radix/dropdown-menu';
import { useQuery } from '@tanstack/react-query';
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Ellipsis, PhoneForwarded, PhoneOff, Phone, ScrollText } from 'lucide-react';
import { memo, useCallback, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Avatar, avatarColor } from '../../../components/Avatar';
import { Button, IconButton, cx } from '../../../components/ui';
import { plural, t, useLocale } from '../../../i18n';
import { api } from '../../../lib/api/endpoints';
import { workspaceInitials } from '../../../lib/initials';
import { usePageVisible } from '../../../lib/pageVisible';
import { formatPhone } from '../../../lib/sip';
import { activeCallsKey } from '../../../lib/sipPbx';
import type { ListSipActiveCallsResponse } from '@calaba/protocol';
import { useRooms } from '../../../stores/rooms';
import { useSession } from '../../../stores/session';
import { useWorkspaces } from '../../../stores/workspaces';
import { TransferPicker } from '../../call/PhoneTransfer';
import { menuBox, menuItem, menuSeparator } from '../../shell/menu';
import { formatDuration, useNow } from '../../shell/voiceFormat';
import { useMayManageTelephony, useMayReadAll } from '../access';
import { person } from '../texts';
import { hangupLive, openInJournal, transferLive } from './liveActions';
import { liveRights, liveRow, liveWho, memberOf, type LiveModel } from './liveGroups';

/**
 * A row of «Сейчас» (CBF-314 C3). Desktop 52 px: the party's circle with the direction · who (the
 * contact or the number; masked as the server sent it) · what happens («Ждут ответа»: the menu, or
 * whom it rings with their avatars; «Разговаривают»: ⇄ the colleague or the room) · the timer ·
 * «Перевести» (wide) and «⋯». Phone 64 px: who / what in two lines, the timer on the right; a tap
 * opens the card of actions. Only the server's actions (liveRights).
 *
 * Re-renders: memo by id; the row selects its own LiveModel from GET …/sip/calls (structurally
 * shared: another call's change leaves it alone); the timer is a leaf on the 1 s clock, none in a
 * hidden window; names are strings from the members' store.
 */

const NO_WHO = { name: '', sub: '' };

function useLiveModel(ws: string, id: string): LiveModel | null {
  const select = useCallback((d: ListSipActiveCallsResponse) => liveRow(d, id), [id]);
  return useQuery({ queryKey: activeCallsKey(ws), queryFn: ({ signal }) => api.sip.activeCalls(ws, signal), select }).data ?? null;
}

export const LiveRow = memo(function LiveRow({ id, ws, phone, wide }: { id: string; ws: string; phone: boolean; wide: boolean }): ReactNode {
  useLocale();
  const m = useLiveModel(ws, id);
  // Who: a string pair, re-read when a member is renamed (the employee whose phone it is).
  const who = useWorkspaces(useShallow(() => (m ? liveWho(m, (u) => person(ws, u), formatPhone, t('tel.hidden')) : NO_WHO)));
  if (!m) return null;
  return phone ? <PhoneRow m={m} ws={ws} name={who.name} /> : <DesktopRow m={m} ws={ws} name={who.name} sub={who.sub} wide={wide} />;
});

function DesktopRow({ m, ws, name, sub, wide }: { m: LiveModel; ws: string; name: string; sub: string; wide: boolean }): ReactNode {
  const r = useRights(m, ws);
  const [picker, setPicker] = useState(false);
  return (
    <div className="mx-2 flex h-[52px] items-center gap-3 rounded-[8px] px-2 hover:bg-row-hover" data-testid="tel-live-row" data-call={m.id} data-step={m.step}>
      <PartyCircle m={m} ws={ws} name={name} size={32} />
      <span className="flex w-[30%] min-w-0 max-w-[280px] shrink-0 flex-col justify-center gap-0.5">
        <span className="truncate text-body font-medium tabular-nums text-fg" data-testid="tel-live-who">
          {name}
        </span>
        {sub ? <span className="truncate text-caption leading-4 text-muted tabular-nums">{sub}</span> : null}
      </span>
      <LiveWhat m={m} ws={ws} avatars={wide} />
      <LiveDuration since={m.since} waiting={m.step === 'menu' || m.step === 'ringing'} />
      <span className="relative flex shrink-0 items-center gap-1">
        {r.transfer && wide ? (
          <TransferPicker callId={m.id} workspaceId={ws} open={picker} onOpenChange={setPicker} side="bottom" align="end" exclude={m.answeredBy} onTransfer={(to) => transferLive(ws, m.id, to)}>
            <Button variant="secondary" size="sm" data-testid="tel-live-transfer">
              <PhoneForwarded className="size-3.5" aria-hidden /> {t('tel.live.transfer')}
            </Button>
          </TransferPicker>
        ) : null}
        <RowMenu m={m} ws={ws} name={name} transferItem={r.transfer && !wide} onTransfer={() => setPicker(true)}>
          <IconButton label={t('tel.live.actions', { name })} className="data-[state=open]:bg-hover" data-testid="tel-live-more">
            <Ellipsis className="size-4" aria-hidden />
          </IconButton>
        </RowMenu>
        {r.transfer && !wide ? <TransferAnchor m={m} ws={ws} open={picker} onOpenChange={setPicker} /> : null}
      </span>
    </div>
  );
}

function PhoneRow({ m, ws, name }: { m: LiveModel; ws: string; name: string }): ReactNode {
  const r = useRights(m, ws);
  const [menu, setMenu] = useState(false);
  const [picker, setPicker] = useState(false);
  return (
    <div className="relative flex h-16 select-none items-center gap-3 pl-3 active:bg-hover" data-testid="tel-live-row" data-call={m.id} data-step={m.step}>
      <button type="button" className="absolute inset-0" aria-label={t('tel.live.actions', { name })} onClick={() => setMenu(true)} data-testid="tel-live-tap" />
      <PartyCircle m={m} ws={ws} name={name} size={40} />
      <span className="pointer-events-none flex h-full min-w-0 flex-1 items-center gap-2 border-b border-line pr-4">
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
          <span className="truncate text-list font-semibold leading-5 tabular-nums text-fg" data-testid="tel-live-who">
            {name}
          </span>
          <span className="truncate text-caption leading-4 text-muted">
            <WhatText m={m} ws={ws} />
          </span>
        </span>
        <LiveDuration since={m.since} waiting={m.step === 'menu' || m.step === 'ringing'} />
      </span>
      <RowMenu m={m} ws={ws} name={name} transferItem={r.transfer} onTransfer={() => setPicker(true)} open={menu} onOpenChange={setMenu}>
        <button type="button" tabIndex={-1} aria-hidden className="pointer-events-none absolute left-1/2 top-1/2 size-0 opacity-0" />
      </RowMenu>
      {r.transfer ? <TransferAnchor m={m} ws={ws} open={picker} onOpenChange={setPicker} /> : null}
    </div>
  );
}

function useRights(m: LiveModel, ws: string): { transfer: boolean; hangup: boolean; journal: boolean } {
  const me = useSession((s) => s.me?.user?.id ?? '');
  const manage = useMayManageTelephony(ws);
  const journals = useMayReadAll(ws);
  return liveRights(m, me, { manage, journals });
}

/** The transfer picker opened from a menu item: anchored on an invisible point at the row's end. */
function TransferAnchor({ m, ws, open, onOpenChange }: { m: LiveModel; ws: string; open: boolean; onOpenChange: (v: boolean) => void }): ReactNode {
  if (!open) return null;
  return (
    <TransferPicker callId={m.id} workspaceId={ws} open={open} onOpenChange={onOpenChange} side="bottom" align="end" exclude={m.answeredBy} onTransfer={(to) => transferLive(ws, m.id, to)}>
      <button type="button" tabIndex={-1} aria-hidden className="pointer-events-none absolute bottom-2 right-3 size-0 opacity-0" />
    </TransferPicker>
  );
}

/** «⋯» on the desktop (a trigger), the card of actions on the phone (opened by the row's tap). */
function RowMenu({
  m,
  ws,
  name,
  transferItem,
  onTransfer,
  open,
  onOpenChange,
  children,
}: {
  m: LiveModel;
  ws: string;
  name: string;
  transferItem: boolean;
  onTransfer: () => void;
  open?: boolean;
  onOpenChange?: (v: boolean) => void;
  children: ReactNode;
}): ReactNode {
  const r = useRights(m, ws);
  if (!r.journal && !r.hangup && !transferItem) return null;
  return (
    <Dropdown.Root modal={false} {...(open === undefined ? {} : { open, onOpenChange })}>
      <Dropdown.Trigger asChild>{children}</Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={cx(menuBox, 'w-60')} align="end" sideOffset={6} collisionPadding={16} data-testid="tel-live-menu">
          {r.journal ? (
            <Dropdown.Item className={menuItem} onSelect={() => openInJournal(m.id)} data-testid="tel-live-journal">
              <ScrollText className="size-4" aria-hidden /> {t('tel.live.openJournal')}
            </Dropdown.Item>
          ) : null}
          {transferItem ? (
            <Dropdown.Item className={menuItem} onSelect={onTransfer} data-testid="tel-live-transfer-item">
              <PhoneForwarded className="size-4" aria-hidden /> {t('tel.live.transfer')}
            </Dropdown.Item>
          ) : null}
          {r.hangup ? (
            <>
              {r.journal || transferItem ? <Dropdown.Separator className={menuSeparator} /> : null}
              <Dropdown.Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void hangupLive(ws, m, name)} data-testid="tel-live-hangup">
                <PhoneOff className="size-4" aria-hidden /> {t('tel.live.hangup')}
              </Dropdown.Item>
            </>
          ) : null}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** The party: the employee's avatar, the contact's initials, else a handset; the direction at the corner. */
function PartyCircle({ m, ws, name, size }: { m: LiveModel; ws: string; name: string; size: number }): ReactNode {
  const avatar = useWorkspaces((s) => (m.callerUserId ? (s.byId[ws]?.members[m.callerUserId]?.user?.avatarFileId ?? '') : ''));
  const badge = size >= 40 ? 16 : 14;
  const Dir = m.dir === 'in' ? ArrowDownLeft : ArrowUpRight;
  return (
    <span className="pointer-events-none relative shrink-0" style={{ width: size, height: size }}>
      {m.callerUserId ? (
        <Avatar userId={m.callerUserId} name={name} fileId={avatar || undefined} size={size} />
      ) : m.callerName ? (
        <span className="grid size-full place-items-center rounded-full font-semibold text-white" style={{ background: avatarColor(m.callerName), fontSize: Math.round(size * 0.36) }} aria-hidden>
          {workspaceInitials(m.callerName)}
        </span>
      ) : (
        <span className="grid size-full place-items-center rounded-full bg-[var(--color-fill)] text-muted" aria-hidden>
          <Phone style={{ width: size * 0.45, height: size * 0.45 }} strokeWidth={1.75} />
        </span>
      )}
      <span
        className="absolute -bottom-0.5 -right-0.5 grid place-items-center rounded-full border-2 border-[var(--color-bg)] bg-[var(--color-popover-solid)] text-fg"
        style={{ width: badge + 4, height: badge + 4 }}
        role="img"
        aria-label={t(m.dir === 'in' ? 'tel.dir.in' : 'tel.dir.out')}
        data-dir={m.dir}
      >
        <Dir style={{ width: badge - 4, height: badge - 4 }} strokeWidth={2.5} aria-hidden />
      </span>
    </span>
  );
}

/** What happens now, desktop: the text (it truncates first), the people's count or, wide, their avatars. */
function LiveWhat({ m, ws, avatars }: { m: LiveModel; ws: string; avatars: boolean }): ReactNode {
  const talking = m.step === 'connected' || m.step === 'dialing';
  const roomCall = m.dir === 'out' && !m.personal;
  const peer = talking && !roomCall ? memberOf(m) : '';
  const what = useWhat(m, ws, !avatars);
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body text-fg" data-testid="tel-live-what">
      {talking ? <ArrowLeftRight className="size-4 shrink-0 text-muted" aria-hidden /> : null}
      {peer ? <PersonAvatar ws={ws} userId={peer} size={20} /> : null}
      <span className="min-w-0 truncate">{what.text}</span>
      {what.extra ? <span className="shrink-0 text-muted">· {what.extra}</span> : null}
      {avatars && m.step === 'ringing' && m.ringing.length > 0 ? <Ringing ws={ws} ids={m.ringing} /> : null}
    </span>
  );
}

/** The phone's second line: the same words in one line. */
function WhatText({ m, ws }: { m: LiveModel; ws: string }): ReactNode {
  const what = useWhat(m, ws, true);
  return <>{what.extra ? `${what.text} · ${what.extra}` : what.text}</>;
}

/**
 * The words of what happens: «Слушает меню «…»» · «Звонит: Отдел продаж» (compact: «3 сотрудника»
 * as `extra`, in place of the avatars) · «Борис Петров» / «комната «…»» (`extra` «набирает…»).
 */
function useWhat(m: LiveModel, ws: string, compact: boolean): { text: string; extra: string } {
  const names = useWorkspaces(useShallow(() => m.ringing.map((u) => person(ws, u))));
  const peer = useWorkspaces(() => {
    const u = memberOf(m);
    return u ? person(ws, u) : '';
  });
  const room = useRooms((s) => (m.roomId ? (s.byId[m.roomId]?.name ?? '') : ''));
  switch (m.step) {
    case 'menu':
      return { text: m.stepName ? t('tel.live.menu', { name: m.stepName }) : t('tel.live.menuAny'), extra: '' };
    case 'ringing': {
      if (names.length === 0) return { text: m.stepName ? t('tel.live.rings', { name: m.stepName }) : t('tel.live.ringsNobody'), extra: '' };
      const text = t('tel.live.rings', { name: m.stepName || (names.length === 1 ? (names[0] ?? '') : names.join(', ')) });
      return { text, extra: compact && (m.stepName || names.length > 1) ? plural('tel.live.ringsPeople', names.length) : '' };
    }
    default: {
      const who = m.dir === 'out' && !m.personal ? (room ? t('tel.live.room', { name: room }) : t('tel.live.roomGone')) : peer || '—';
      return { text: who, extra: m.step === 'dialing' ? t('tel.live.dialing') : '' };
    }
  }
}

/** Up to four 20 px avatars of whom it rings, then «+N». */
function Ringing({ ws, ids }: { ws: string; ids: readonly string[] }): ReactNode {
  const shown = ids.slice(0, 4);
  return (
    <span className="flex shrink-0 items-center pl-1" data-testid="tel-live-ringing">
      {shown.map((u, i) => (
        <span key={u} className={cx('rounded-full ring-2 ring-[var(--color-bg)]', i > 0 && '-ml-1.5')}>
          <PersonAvatar ws={ws} userId={u} size={20} />
        </span>
      ))}
      {ids.length > shown.length ? <span className="ml-1 text-caption tabular-nums text-muted">+{ids.length - shown.length}</span> : null}
    </span>
  );
}

function PersonAvatar({ ws, userId, size }: { ws: string; userId: string; size: number }): ReactNode {
  const name = useWorkspaces(() => person(ws, userId));
  const file = useWorkspaces((s) => s.byId[ws]?.members[userId]?.user?.avatarFileId ?? '');
  return <Avatar userId={userId} name={name} fileId={file || undefined} size={size} />;
}

/**
 * How long: the wait (orange — somebody is waiting) or the talk; a leaf on the shared 1 s clock,
 * no clock in a hidden window (docs/14).
 */
function LiveDuration({ since, waiting }: { since: number; waiting: boolean }): ReactNode {
  const visible = usePageVisible();
  const now = useNow(visible ? 1000 : 0);
  return (
    <span className={cx('w-12 shrink-0 text-right text-caption font-medium tabular-nums', waiting ? 'text-[var(--color-warn-text)]' : 'text-[var(--color-green-text)]')} data-testid="tel-live-timer">
      {since ? formatDuration(Math.max(0, now - since)) : ''}
    </span>
  );
}

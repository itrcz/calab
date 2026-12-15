import * as ContextMenu from '../../components/radix/context-menu';
import { SipCallStatus, type SipJournalEntry, SipActiveStep } from '@calaba/protocol';
import { useQuery } from '@tanstack/react-query';
import { ArrowDownLeft, ArrowUpRight, Copy, Info, MessageCircle, Pause, Phone, PhoneMissed, Play, UserRound, UserRoundPlus } from 'lucide-react';
import { memo, useMemo, type ReactNode } from 'react';
import { create } from 'zustand';
import { Avatar, avatarColor } from '../../components/Avatar';
import { cx } from '../../components/ui';
import { t, useLocale } from '../../i18n';
import { api } from '../../lib/api/endpoints';
import { fmt, useTimeFormat } from '../../lib/format';
import { workspaceInitials } from '../../lib/initials';
import { usePageVisible } from '../../lib/pageVisible';
import { useRowSwipe } from '../../lib/rowSwipe';
import { activeCallsKey } from '../../lib/sipPbx';
import { useSipJournal } from '../../stores/sipJournal';
import { useTelephonyUi } from '../../stores/telephonyUi';
import { useSwipeOpenMark } from '../../stores/telContacts';
import { memberName, useWorkspaces } from '../../stores/workspaces';
import { useShallow } from 'zustand/react/shallow';
import { menuBox, menuItem } from '../shell/menu';
import { formatDuration, useNow } from '../shell/voiceFormat';
import { useMayWatchLive, usePlaceCalls } from './access';
import { callBack, copyNumber, internalPeer, openCallDetail, openOrAddContact, writeTo } from './actions';
import { gridTemplate, type JournalLayout } from './journalColumns';
import { playCallRecording, useRecordingPlaying } from './RecordingPlayer';
import { dur, employeeOf, liveParts, liveStateLabel, liveText, partyName, phoneLine, resultLabel, rowTime } from './texts';
import { directionOf, isLiveCall, numberOf, resultOf, startOf, type Result } from './timeline';
import { asEnum } from '../../lib/enums';

/**
 * A row of «Звонки» (CBF-314 C2, ADR-0193). Desktop — a table row of 40 px on the grid of
 * journalColumns (the header and every row share it, so the columns line up): ↙ / ↗ / the red
 * missed glyph · «Кто» (the name, a missed call in red, «· компания») · «Сотрудник» (who answered
 * or called, else where it rang) · «Когда» · «Ждал» · «Разговор» · «Итог» · ▶ of a recording I may
 * play (has_recording, R6) · the green handset, always visible. Under 628 px of the centre — the
 * two-line row of 52 px. A click opens the detail; ↑/↓ move the keyboard cursor (Recents). Phone —
 * 64 px: the party's circle with the direction badge, the name and the time with ⓘ on the first
 * line, the result first on the second («Пропущен · ждал 1:15», «Принят · Борис Петров · 6:24 ▶»,
 * «Вы · 2:03»); a tap calls back (iPhone
 * «Недавние») or, when it cannot, opens the detail; a left swipe offers «Контакт» · «Копировать», a
 * long press the row's menu.
 *
 * Re-renders: memo by id; the row subscribes to its own entry (a SIP_JOURNAL_ENTRY of another call
 * leaves it alone), to «am I selected / under the cursor» as booleans; a live call's timer and
 * step are leaves. `layout` changes only when the list's width crosses a threshold.
 */
const NO_PARTY = { name: '', company: '', number: '' };

/** The keyboard cursor of the desktop journal (↑/↓): a row reads only «is it me». */
export const useJournalCursor = create<{ id: string | null }>(() => ({ id: null }));

export const RecentsRow = memo(function RecentsRow({ id, ws, phone, layout = 'full' }: { id: string; ws: string; phone: boolean; layout?: JournalLayout }): ReactNode {
  useLocale();
  useTimeFormat();
  const e = useSipJournal((s) => s.entries[id]);
  // Names follow renames of members: a string, a re-render only when it changes.
  const party = useWorkspaces(useShallow(() => (e ? partyName(ws, e) : NO_PARTY)));
  if (!e) return null;
  if (phone) return <PhoneRow e={e} ws={ws} name={party.name} company={party.company} />;
  return layout === 'compact' ? <CompactRow e={e} ws={ws} name={party.name} company={party.company} /> : <TableRow e={e} ws={ws} name={party.name} company={party.company} layout={layout} />;
});

/** The row's look for «selected» (its detail is open) and «under the keyboard cursor». */
function useRowState(id: string): { selected: boolean; cursor: boolean } {
  const selected = useTelephonyUi((s) => s.detail === id);
  const cursor = useJournalCursor((s) => s.id === id);
  return { selected, cursor };
}

const rowClass = (selected: boolean, cursor: boolean): string => (selected ? 'bg-active' : cursor ? 'bg-hover' : 'hover:bg-row-hover');

/** The overlay that opens the detail (the whole row is the target; the handset sits above it). */
function RowButton({ id, name, company, at, selected }: { id: string; name: string; company: string; at: number; selected: boolean }): ReactNode {
  const full = at ? fmt.dateTime(new Date(at), 'short') : '';
  return (
    <button
      type="button"
      className="absolute inset-0 rounded-[8px]"
      aria-label={t('tel.openCall', { name })}
      aria-current={selected || undefined}
      // The long name and the full date (the cells are cut / short).
      title={[company ? `${name} · ${company}` : name, full].filter(Boolean).join('\n')}
      onClick={() => {
        useJournalCursor.setState({ id });
        openCallDetail(id);
      }}
      data-testid="tel-row-open"
    />
  );
}

function TableRow({ e, ws, name, company, layout }: { e: SipJournalEntry; ws: string; name: string; company: string; layout: JournalLayout }): ReactNode {
  const id = e.call?.id ?? '';
  const { selected, cursor } = useRowState(id);
  const live = isLiveCall(e.call?.status ?? SipCallStatus.UNSPECIFIED);
  const at = startOf(e);
  const result = resultOf(e);
  return (
    <RowMenu e={e} ws={ws}>
      <div
        className={cx('group relative mx-2 grid h-10 items-center rounded-[8px] px-2', rowClass(selected, cursor))}
        style={{ gridTemplateColumns: gridTemplate(layout) }}
        data-testid="tel-row"
        data-call={id}
        data-selected={selected || undefined}
        data-cursor={cursor || undefined}
        data-result={result}
      >
        <RowButton id={id} name={name} company={company} at={at} selected={selected} />
        <DirGlyph e={e} live={live} />
        <Who name={name} company={company} missed={e.missed} />
        <span className="pointer-events-none relative flex min-w-0 items-center gap-1.5 pr-3 text-body" data-testid="tel-row-employee">
          {live ? <LiveWho e={e} ws={ws} /> : <Employee e={e} ws={ws} />}
        </span>
        <span className="pointer-events-none relative truncate text-body tabular-nums text-muted" data-testid="tel-row-time">
          {at ? rowTime(at) : ''}
        </span>
        {layout === 'full' ? (
          <span className="pointer-events-none relative pr-3 text-right text-body tabular-nums text-muted" data-testid="tel-row-wait">
            {e.waitMs > 0 ? dur(e.waitMs) : '—'}
          </span>
        ) : null}
        <span className="pointer-events-none relative text-right text-body tabular-nums" data-testid="tel-row-talk">
          {live ? <LiveTimer since={at} className="text-body" /> : e.talkMs > 0 ? <span className="text-fg">{dur(e.talkMs)}</span> : <span className="text-muted">—</span>}
        </span>
        <span className={cx('pointer-events-none relative truncate pl-4 text-body', RESULT_TONE[result])} data-testid="tel-row-result">
          {live ? <LiveStateWord e={e} ws={ws} /> : resultLabel(result)}
        </span>
        {e.hasRecording ? <RecButton id={id} ws={ws} name={name} /> : <span aria-hidden />}
        <CallCell e={e} ws={ws} name={name} />
      </div>
    </RowMenu>
  );
}

/** Under 628 px of the centre: «Кто» over «Итог · Сотрудник», on the right «Разговор», «Когда», the handset. */
function CompactRow({ e, ws, name, company }: { e: SipJournalEntry; ws: string; name: string; company: string }): ReactNode {
  const id = e.call?.id ?? '';
  const { selected, cursor } = useRowState(id);
  const live = isLiveCall(e.call?.status ?? SipCallStatus.UNSPECIFIED);
  const at = startOf(e);
  const result = resultOf(e);
  const emp = useWorkspaces(() => employeeOf(ws, e).text);
  return (
    <RowMenu e={e} ws={ws}>
      <div className={cx('group relative mx-2 flex h-[52px] items-center gap-2 rounded-[8px] px-2', rowClass(selected, cursor))} data-testid="tel-row" data-call={id} data-selected={selected || undefined} data-cursor={cursor || undefined} data-result={result}>
        <RowButton id={id} name={name} company={company} at={at} selected={selected} />
        <DirGlyph e={e} live={live} />
        <span className="pointer-events-none relative flex min-w-0 flex-1 flex-col justify-center gap-0.5">
          <Who name={name} company={company} missed={e.missed} />
          <span className="truncate text-caption text-muted" data-testid="tel-row-outcome">
            {live ? (
              <LiveStep e={e} ws={ws} />
            ) : (
              <>
                <span className={RESULT_TONE[result]}>{resultLabel(result)}</span>
                {emp ? ` · ${emp}` : ''}
              </>
            )}
          </span>
        </span>
        <span className="pointer-events-none relative w-12 shrink-0 text-right text-body tabular-nums" data-testid="tel-row-talk">
          {live ? <LiveTimer since={at} className="text-body" /> : e.talkMs > 0 ? dur(e.talkMs) : <span className="text-muted">—</span>}
        </span>
        <span className="pointer-events-none relative w-14 shrink-0 truncate text-right text-caption tabular-nums text-muted" data-testid="tel-row-time">
          {at ? rowTime(at) : ''}
        </span>
        {e.hasRecording ? <RecButton id={id} ws={ws} name={name} /> : <span className="size-7 shrink-0" aria-hidden />}
        <CallCell e={e} ws={ws} name={name} />
      </div>
    </RowMenu>
  );
}

/**
 * ▶ of a recording I may play (SipJournalEntry.has_recording, CBF-314 R6): the detail opens and
 * plays it (one player for the app); ⏸ while it plays. Mounted only on rows with a recording; its
 * «playing» is a boolean leaf, so the player's ticks re-render no row.
 */
function RecButton({ id, ws, name, phone = false }: { id: string; ws: string; name: string; phone?: boolean }): ReactNode {
  const playing = useRecordingPlaying(id);
  const Icon = playing ? Pause : Play;
  return (
    <span className={cx('relative grid shrink-0 place-items-center', phone && 'pointer-events-auto')}>
      <button
        type="button"
        onClick={() => playCallRecording(ws, id, name)}
        aria-label={playing ? t('tel.recording.pause') : t('tel.recording.playOf', { name })}
        aria-pressed={playing}
        className={cx(
          'grid place-items-center rounded-full text-accent-text transition-colors duration-[var(--motion-fast)]',
          phone ? 'tap-hit size-5' : 'size-7 bg-[color-mix(in_srgb,var(--color-accent)_14%,transparent)] hover:bg-[color-mix(in_srgb,var(--color-accent)_24%,transparent)]',
        )}
        data-testid="tel-row-rec"
      >
        <Icon className={cx('size-3.5', !playing && 'ml-px')} fill="currentColor" strokeWidth={1.5} aria-hidden />
      </button>
    </span>
  );
}

/** The colour of «Итог»: a missed call reads red, a live one green; what did not happen is quiet. */
const RESULT_TONE: Record<Result, string> = {
  answered: 'text-fg',
  talked: 'text-fg',
  missed: 'font-medium text-danger-text',
  live: 'text-[var(--color-green-text)]',
  busy: 'text-muted',
  noAnswer: 'text-muted',
  failed: 'text-muted',
  refused: 'text-muted',
  test: 'text-muted',
};

/** ↙ inbound · ↗ outbound · the red missed glyph (16, named for a screen reader); a live call's in green. */
function DirGlyph({ e, live }: { e: SipJournalEntry; live: boolean }): ReactNode {
  const dir = directionOf(e);
  const Icon = dir === 'missed' ? PhoneMissed : dir === 'in' ? ArrowDownLeft : ArrowUpRight;
  return (
    <span className="pointer-events-none relative grid w-5 shrink-0 place-items-center" role="img" aria-label={t(dir === 'missed' ? 'tel.dir.missed' : dir === 'in' ? 'tel.dir.in' : 'tel.dir.out')} data-dir={dir}>
      <Icon className={cx('size-4', dir === 'missed' ? 'text-danger' : live ? 'text-[var(--color-green-text)]' : 'text-muted')} strokeWidth={dir === 'missed' ? 2 : 2.25} aria-hidden />
    </span>
  );
}

/** «Кто»: the name 14/500 (a missed call in red) and «· компания» muted; the company goes first when short of room. */
function Who({ name, company, missed }: { name: string; company: string; missed: boolean }): ReactNode {
  return (
    <span className="pointer-events-none relative flex min-w-0 items-baseline gap-1.5 pr-3">
      <span className={cx('min-w-0 shrink truncate text-body font-medium tabular-nums', missed ? 'text-danger-text' : 'text-fg')} data-testid="tel-row-name">
        {name}
      </span>
      {company ? <span className="min-w-[48px] flex-1 truncate text-body text-muted">· {company}</span> : null}
    </span>
  );
}

/** «Сотрудник»: the avatar 20 and the name of who answered / called («Вы»), else where it rang. */
function Employee({ e, ws }: { e: SipJournalEntry; ws: string }): ReactNode {
  const emp = useWorkspaces(useShallow(() => employeeOf(ws, e)));
  const avatar = useWorkspaces((s) => (emp.userId ? (s.byId[ws]?.members[emp.userId]?.user?.avatarFileId ?? '') : ''));
  if (!emp.text) return <span className="text-muted">—</span>;
  return (
    <>
      {emp.userId ? <Avatar userId={emp.userId} name={memberName(ws, emp.userId)} fileId={avatar || undefined} size={20} /> : null}
      <span className={cx('min-w-0 truncate', emp.userId ? 'text-fg' : 'text-muted')}>{emp.text}</span>
    </>
  );
}

/** The green handset, always visible (not on hover): an employee — the internal call; a number — with PLACE_CALLS. */
function CallCell({ e, ws, name }: { e: SipJournalEntry; ws: string; name: string }): ReactNode {
  const callable = useCallable(e, ws);
  if (!callable) return <span className="size-7" aria-hidden />;
  return (
    <span className="relative grid place-items-center">
      <button
        type="button"
        onClick={() => callBack(e, ws)}
        aria-label={t('tel.callName', { name })}
        className="grid size-7 place-items-center rounded-full bg-ok-fill text-white transition-[filter] duration-[var(--motion-fast)] hover:brightness-110 active:brightness-90"
        data-testid="tel-row-call"
      >
        <Phone className="size-3.5" fill="currentColor" strokeWidth={1.5} aria-hidden />
      </button>
    </span>
  );
}

/** The row can be called back (an employee I may call, or a number with PLACE_CALLS). */
function useCallable(e: SipJournalEntry, ws: string): boolean {
  const place = usePlaceCalls(ws);
  return !!internalPeer(e, ws) || (place && numberOf(e) !== '');
}

function PhoneRow({ e, ws, name, company }: { e: SipJournalEntry; ws: string; name: string; company: string }): ReactNode {
  const id = e.call?.id ?? '';
  // A left swipe: «Контакт» · «Копировать» (no delete: the journal is shared and serves as a record);
  // a hidden number: «Подробнее» only.
  const copy = numberOf(e) !== '';
  const swipe = useRowSwipe(true, copy ? 2 : 1);
  const shifted = swipe.offset !== 0;
  useSwipeOpenMark(shifted);
  const onTap = (): void => {
    if (shifted) {
      swipe.close();
      return;
    }
    // ADR-0137 §7: a tap calls back (iPhone «Недавние»); a number I cannot call yet opens the detail.
    if (!callBack(e, ws)) openCallDetail(id);
  };
  return (
    <div className="relative flex" {...swipe.handlers}>
      {shifted ? <SwipeActions e={e} width={Math.min(-swipe.offset, swipe.width)} close={swipe.close} copy={copy} /> : null}
      <RowMenu e={e} ws={ws}>
        <div
          className={cx('relative flex h-16 min-w-0 flex-1 select-none items-center gap-3 bg-[var(--color-bg)] pl-3 duration-[var(--motion-fast)] active:bg-hover', swipe.dragging ? 'transition-colors' : 'transition-[margin,background-color]')}
          style={shifted ? { marginRight: -swipe.offset } : undefined}
          data-testid="tel-row"
          data-call={id}
          data-result={resultOf(e)}
        >
          <button type="button" className="absolute inset-0" aria-label={t('tel.openCall', { name })} onClick={onTap} data-testid="tel-row-tap" />
          <PartyCircle e={e} ws={ws} name={name} size={40} ring="var(--color-bg)" />
          <span className="flex h-full min-w-0 flex-1 items-center gap-1 border-b border-line">
            <PhoneText e={e} ws={ws} name={name} company={company} />
            <button
              type="button"
              className="tap-hit relative grid size-11 shrink-0 place-items-center text-accent-text"
              aria-label={t('tel.info')}
              onClick={() => openCallDetail(id)}
              data-testid="tel-row-info"
            >
              <Info className="size-6" strokeWidth={1.75} aria-hidden />
            </button>
          </span>
        </div>
      </RowMenu>
    </div>
  );
}

/**
 * The phone row's text: the name (the company shrinks first, the time never) and the time on the
 * first line; the result first on the second. A long name never pushes the time out.
 */
function PhoneText({ e, ws, name, company }: { e: SipJournalEntry; ws: string; name: string; company: string }): ReactNode {
  const live = isLiveCall(e.call?.status ?? SipCallStatus.UNSPECIFIED);
  const at = startOf(e);
  // Names in the line follow renames (a string).
  const line = useWorkspaces(() => (live ? '' : phoneLine(ws, e)));
  return (
    <span className="pointer-events-none relative flex min-w-0 flex-1 flex-col justify-center gap-0.5">
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span className={cx('min-w-0 shrink truncate text-list font-semibold leading-5 tabular-nums', e.missed ? 'text-danger-text' : 'text-fg')} data-testid="tel-row-name">
          {name}
        </span>
        {company ? <span className="min-w-[48px] flex-1 truncate text-caption text-muted">· {company}</span> : <span className="flex-1" />}
        {live ? (
          <LiveTimer since={at} />
        ) : (
          <span className="shrink-0 text-caption tabular-nums text-muted" data-testid="tel-row-time">
            {at ? rowTime(at) : ''}
          </span>
        )}
      </span>
      <span className="flex min-w-0 items-center gap-1.5">
        <span className={cx('min-w-0 truncate text-caption leading-4', e.missed ? 'text-danger-text' : 'text-muted')} data-testid="tel-row-outcome">
          {live ? <LiveStep e={e} ws={ws} /> : line}
        </span>
        {e.hasRecording && !live ? <RecButton id={e.call?.id ?? ''} ws={ws} name={name} phone /> : null}
      </span>
    </span>
  );
}

/** How long a live call goes on: a leaf on the shared 1 s clock, no clock in a hidden window. */
function LiveTimer({ since, className = 'text-caption' }: { since: number; className?: string }): ReactNode {
  const visible = usePageVisible();
  const now = useNow(visible ? 1000 : 0);
  return (
    <span className={cx('pointer-events-none shrink-0 tabular-nums text-[var(--color-green-text)]', className)} data-testid="tel-row-timer">
      {since ? formatDuration(Math.max(0, now - since)) : ''}
    </span>
  );
}

/** A live call's step: the exchange's own (ADR-0128) for those who watch the live calls, else what the call says. */
function LiveStep({ e, ws }: { e: SipJournalEntry; ws: string }): ReactNode {
  return <>{liveText(ws, e, useLiveStep(e, ws))}</>;
}

/** The table's «Сотрудник» of a live call: who talks / dials / is rung (the avatar for one person), else the group. */
function LiveWho({ e, ws }: { e: SipJournalEntry; ws: string }): ReactNode {
  const step = useLiveStep(e, ws);
  const p = useWorkspaces(useShallow(() => liveParts(ws, e, step)));
  const avatar = useWorkspaces((s) => (p.userId ? (s.byId[ws]?.members[p.userId]?.user?.avatarFileId ?? '') : ''));
  if (!p.who) return <span className="text-muted">—</span>;
  return (
    <>
      {p.userId ? <Avatar userId={p.userId} name={memberName(ws, p.userId)} fileId={avatar || undefined} size={20} /> : null}
      <span className={cx('min-w-0 truncate', p.userId ? 'text-fg' : 'text-muted')}>
        {p.who}
      </span>
    </>
  );
}

/** The table's «Итог» of a live call: one green word — «Звонит» / «В меню» / «Разговор» / «Набирает». */
function LiveStateWord({ e, ws }: { e: SipJournalEntry; ws: string }): ReactNode {
  const step = useLiveStep(e, ws);
  return <>{liveStateLabel(liveParts(ws, e, step).state)}</>;
}

/** The exchange's step of a live call (ADR-0128 as amended by CBF-314 R3: who watches the live calls; the shared «Сейчас» query). */
function useLiveStep(e: SipJournalEntry, ws: string): { step: SipActiveStep; name: string } | null {
  const watches = useMayWatchLive(ws);
  const id = e.call?.id ?? '';
  const q = useQuery({
    queryKey: activeCallsKey(ws),
    queryFn: ({ signal }) => api.sip.activeCalls(ws, signal),
    enabled: watches,
    select: (d) => {
      const a = d.calls.find((c) => c.call?.id === id);
      return a ? `${a.step}|${a.stepName}` : '';
    },
  });
  const [step, name = ''] = (q.data ?? '').split('|');
  return useMemo(() => (step ? { step: asEnum(SipActiveStep, Number(step)), name } : null), [step, name]);
}

/** The party's circle: the employee's avatar, the contact's initials, or a handset; the direction badge at the corner. */
export function PartyCircle({ e, ws, name, size, ring, badge: withBadge = true }: { e: SipJournalEntry; ws: string; name: string; size: number; ring: string; badge?: boolean }): ReactNode {
  const avatar = useWorkspaces((s) => (e.memberUserId ? (s.byId[ws]?.members[e.memberUserId]?.user?.avatarFileId ?? '') : ''));
  const dir = directionOf(e);
  const badge = !withBadge || size >= 56 ? 0 : size >= 40 ? 16 : 14;
  const contact = !!e.contact && !!(e.contact.name || e.contact.company);
  return (
    <span className="pointer-events-none relative shrink-0" style={{ width: size, height: size }}>
      {e.memberUserId ? (
        <Avatar userId={e.memberUserId} name={name} fileId={avatar || undefined} size={size} />
      ) : contact ? (
        <span className="grid size-full place-items-center rounded-full font-semibold text-white" style={{ background: avatarColor(e.contact?.id || name), fontSize: Math.round(size * 0.36) }} aria-hidden>
          {workspaceInitials(name)}
        </span>
      ) : (
        <span className="grid size-full place-items-center rounded-full bg-[var(--color-fill)] text-muted" aria-hidden>
          <Phone style={{ width: size * 0.45, height: size * 0.45 }} strokeWidth={1.75} />
        </span>
      )}
      {badge ? (
        <span
          className={cx('absolute -bottom-0.5 -right-0.5 grid place-items-center rounded-full border-2', dir === 'missed' ? 'bg-danger-fill text-white' : 'bg-[var(--color-popover-solid)] text-fg')}
          style={{ width: badge + 4, height: badge + 4, borderColor: ring }}
          role="img"
          aria-label={t(dir === 'missed' ? 'tel.dir.missed' : dir === 'in' ? 'tel.dir.in' : 'tel.dir.out')}
          data-dir={dir}
        >
          {dir === 'missed' ? <PhoneMissed style={{ width: badge - 6, height: badge - 6 }} strokeWidth={2.25} aria-hidden /> : dir === 'in' ? <ArrowDownLeft style={{ width: badge - 4, height: badge - 4 }} strokeWidth={2.5} aria-hidden /> : <ArrowUpRight style={{ width: badge - 4, height: badge - 4 }} strokeWidth={2.5} aria-hidden />}
        </span>
      ) : null}
    </span>
  );
}

/** The row's menu: right click on the desktop, a long press on the phone (lib/phoneMenus: a centred card). */
function RowMenu({ e, ws, children }: { e: SipJournalEntry; ws: string; children: ReactNode }): ReactNode {
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={cx(menuBox, 'w-60')} data-testid="tel-row-menu">
          <RowMenuItems e={e} ws={ws} />
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

function RowMenuItems({ e, ws }: { e: SipJournalEntry; ws: string }): ReactNode {
  const id = e.call?.id ?? '';
  const callable = useCallable(e, ws);
  const hasContact = !!e.contact?.id;
  return (
    <>
      {callable ? (
        <ContextMenu.Item className={menuItem} onSelect={() => callBack(e, ws)} data-testid="tel-menu-call">
          <Phone className="size-4" aria-hidden /> {t('tel.call')}
        </ContextMenu.Item>
      ) : null}
      <ContextMenu.Item className={menuItem} onSelect={() => openCallDetail(id)} data-testid="tel-menu-details">
        <Info className="size-4" aria-hidden /> {t('tel.details')}
      </ContextMenu.Item>
      {numberOf(e) ? (
        <ContextMenu.Item className={menuItem} onSelect={() => openOrAddContact(e)} data-testid="tel-menu-contact">
          {hasContact ? <UserRound className="size-4" aria-hidden /> : <UserRoundPlus className="size-4" aria-hidden />} {hasContact ? t('telc.openContact') : t('telc.addContact')}
        </ContextMenu.Item>
      ) : null}
      {e.hasRecording ? (
        <ContextMenu.Item className={menuItem} onSelect={() => playCallRecording(ws, id, partyName(ws, e).name)} data-testid="tel-menu-recording">
          <Play className="size-4" aria-hidden /> {t('tel.recording.play')}
        </ContextMenu.Item>
      ) : null}
      {numberOf(e) ? (
        <ContextMenu.Item className={menuItem} onSelect={() => copyNumber(e)} data-testid="tel-menu-copy">
          <Copy className="size-4" aria-hidden /> {t('tel.copy')}
        </ContextMenu.Item>
      ) : null}
      {e.memberUserId ? (
        <ContextMenu.Item className={menuItem} onSelect={() => writeTo(e)}>
          <MessageCircle className="size-4" aria-hidden /> {t('tel.write')}
        </ContextMenu.Item>
      ) : null}
    </>
  );
}

/** The actions under a swiped row (88 px each, the whole height); mounted only while the row is open. */
function SwipeActions({ e, width, close, copy }: { e: SipJournalEntry; width: number; close: () => void; copy: boolean }): ReactNode {
  const action = 'flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 overflow-hidden px-1 text-center text-micro font-medium';
  return (
    <div className="absolute inset-y-0 right-0 flex overflow-hidden" style={{ width }} data-testid="tel-swipe">
      {copy ? (
        <button
          type="button"
          className={cx(action, 'bg-accent-strong text-accent-fg')}
          onClick={() => {
            close();
            openOrAddContact(e);
          }}
          data-testid="tel-swipe-contact"
        >
          {e.contact?.id ? <UserRound className="size-4 shrink-0" aria-hidden /> : <UserRoundPlus className="size-4 shrink-0" aria-hidden />}
          <span className="line-clamp-2">{t('telc.contactShort')}</span>
        </button>
      ) : (
        <button
          type="button"
          className={cx(action, 'bg-accent-strong text-accent-fg')}
          onClick={() => {
            close();
            openCallDetail(e.call?.id ?? '');
          }}
          data-testid="tel-swipe-details"
        >
          <Info className="size-4 shrink-0" aria-hidden />
          <span className="line-clamp-2">{t('tel.details')}</span>
        </button>
      )}
      {copy ? (
        <button
          type="button"
          className={cx(action, 'bg-[var(--color-fill-hover)] text-fg')}
          onClick={() => {
            close();
            copyNumber(e);
          }}
          data-testid="tel-swipe-copy"
        >
          <Copy className="size-4 shrink-0" aria-hidden />
          <span className="line-clamp-2">{t('tel.copyShort')}</span>
        </button>
      ) : null}
    </div>
  );
}

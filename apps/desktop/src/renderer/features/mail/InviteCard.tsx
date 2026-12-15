import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import type { CalendarEvent } from '@calaba/protocol';
import { CalendarCheck, CalendarDays, CalendarX, ChevronDown, MapPin, User, Users } from 'lucide-react';
import { memo, useEffect, useState, type ReactNode } from 'react';
import type { MailInvite } from '../../../shared/mail';
import { Button, cx } from '../../components/ui';
import { plural, t, useLocale } from '../../i18n';
import { formatShortWhen, formatWhen, utcOffsetLabel } from '../../lib/calendar/time';
import { isSafeHref } from '../../lib/markdown/parse';
import { openEventLink } from '../../services/calendar';
import { openContentLink } from '../../services/contentLink';
import { contextWorkspaceNow } from '../../stores/sections';
import { toast } from '../../stores/toasts';
import { addInviteToCalendar, findInviteEvent, inviteStateFor, updateInviteInCalendar } from './inviteCalendar';

/** Attendees shown before «N участников» folds the rest. */
const FOLD_AT = 4;

const personLabel = (a: MailInvite['attendees'][number]): string => `${a.name || a.email}${a.optional ? ` (${t('mbox.invite.optional')})` : ''}`;

const URL_RE = /https?:\/\/[^\s<>"]+/;

/**
 * The meeting card at the top of a message with a calendar part (CBF-203): title, when in the
 * reader's zone (computed from the invitation's TZID, Windows names included), place / link,
 * organizer, attendees (folded when many) and «Добавить в календарь» — «Уже в календаре» once the
 * UID is there. METHOD:CANCEL → «Встреча отменена», nothing changes in the calendar. Replies
 * (METHOD:REPLY) are not shown as a card.
 */
export const InviteCard = memo(function InviteCard({ invite }: { invite: MailInvite }): ReactNode {
  useLocale();
  const [open, setOpen] = useState(false);
  const cancelled = invite.cancelled;
  const when = formatWhen({ startsAt: timestampFromMs(invite.start), endsAt: timestampFromMs(invite.end), allDay: invite.allDay, tz: invite.allDay ? 'UTC' : invite.tz });
  const zone = invite.allDay ? '' : utcOffsetLabel(invite.start);
  const folded = invite.attendees.length > FOLD_AT;
  const link = URL_RE.exec(invite.location)?.[0];
  const safeLink = link && isSafeHref(link) ? link : undefined;
  return (
    <section
      className={cx('mx-4 mt-2 flex flex-col gap-2 rounded-[var(--radius-card)] border border-line bg-[var(--color-bg)] px-4 py-3', cancelled && 'opacity-90')}
      aria-label={cancelled ? t('mbox.invite.cancelled') : t('mbox.invite.title')}
      data-testid="mail-invite"
      data-state={cancelled ? 'cancelled' : 'invite'}
    >
      <div className="flex items-center gap-2 text-caption font-medium text-muted">
        {cancelled ? <CalendarX className="size-4 shrink-0 text-danger-text" aria-hidden /> : <CalendarDays className="size-4 shrink-0 text-accent-text" aria-hidden />}
        <span className={cancelled ? 'text-danger-text' : undefined}>{cancelled ? t('mbox.invite.cancelled') : t('mbox.invite.title')}</span>
      </div>
      <h3 className={cx('break-words text-title font-semibold text-fg', cancelled && 'line-through decoration-1')} data-testid="mail-invite-title">
        {invite.title || t('mbox.invite.untitled')}
      </h3>
      <p className="text-body text-fg" data-testid="mail-invite-when">
        {when}
        {zone ? <span className="ml-2 text-caption text-muted">{zone}</span> : null}
      </p>
      {invite.location ? (
        <p className="flex min-w-0 items-start gap-2 text-body text-fg" data-testid="mail-invite-where">
          <MapPin className="mt-0.5 size-4 shrink-0 text-muted" aria-label={t('mbox.invite.where')} />
          {safeLink ? (
            <button type="button" className="min-w-0 break-all text-left text-accent-text hover:underline" onClick={() => openContentLink(safeLink)}>
              {invite.location}
            </button>
          ) : (
            <span className="min-w-0 break-words">{invite.location}</span>
          )}
        </p>
      ) : null}
      {invite.organizer ? (
        <p className="flex min-w-0 items-center gap-2 text-body text-fg" data-testid="mail-invite-organizer">
          <User className="size-4 shrink-0 text-muted" aria-hidden />
          <span className="min-w-0 truncate" title={invite.organizer.email}>
            {t('mbox.invite.organizer', { name: invite.organizer.name || invite.organizer.email })}
          </span>
        </p>
      ) : null}
      {invite.attendees.length ? (
        <div className="flex min-w-0 flex-col gap-1" data-testid="mail-invite-attendees">
          {folded ? (
            <button type="button" className="flex items-center gap-2 text-left text-body text-fg hover:underline" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              <Users className="size-4 shrink-0 text-muted" aria-hidden />
              <span>{plural('mbox.invite.attendees', invite.attendees.length)}</span>
              <ChevronDown className={cx('size-3.5 text-muted', open && 'rotate-180')} aria-hidden />
            </button>
          ) : (
            <p className="flex min-w-0 items-start gap-2 text-body text-fg">
              <Users className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden />
              <span className="min-w-0 break-words">{invite.attendees.map(personLabel).join(', ')}</span>
            </p>
          )}
          {folded && open ? (
            <ul className="flex max-h-40 flex-col gap-0.5 overflow-y-auto pl-6 text-body text-fg">
              {invite.attendees.map((a, i) => (
                <li key={`${String(i)}:${a.email}`} className="min-w-0 truncate" title={a.email}>
                  {personLabel(a)}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {invite.repeats && !cancelled ? <p className="text-caption text-muted">{t('mbox.invite.repeats')}</p> : null}
      {cancelled ? null : <AddButton key={invite.uid} invite={invite} />}
    </section>
  );
});

type Lookup = { status: 'loading' } | { status: 'error' } | { status: 'done'; event: CalendarEvent | undefined };

function AddButton({ invite }: { invite: MailInvite }): ReactNode {
  const [lookup, setLookup] = useState<Lookup>({ status: 'loading' });
  const [busy, setBusy] = useState(false);
  // One lookup by the UID per opened invitation; the state is derived from it, never stored.
  useEffect(() => {
    const ac = new AbortController();
    void findInviteEvent(invite.uid, ac.signal).then(
      (event) => {
        if (!ac.signal.aborted) setLookup({ status: 'done', event });
      },
      () => {
        if (!ac.signal.aborted) setLookup({ status: 'error' });
      },
    );
    return () => ac.abort();
  }, [invite.uid]);
  if (lookup.status === 'loading') return <div className="h-7" aria-busy="true" aria-label={t('mbox.invite.checking')} data-testid="mail-invite-checking" />;
  const found = lookup.status === 'done' ? lookup.event : undefined;
  const state = lookup.status === 'error' ? 'add' : inviteStateFor(invite, found);
  // An attendee who may not edit the meeting cannot apply the change either.
  const shown = state === 'update' && !found?.canEdit ? 'already' : state;

  const run = async (): Promise<void> => {
    setBusy(true);
    try {
      // Ask again right before writing: a second window / device may have added it meanwhile.
      const current = await findInviteEvent(invite.uid);
      // Only «Обновить» changes a meeting that is there: «Добавить» pressed over a stale or failed
      // lookup shows what was found instead of overwriting it; one the user may not edit stays as is.
      if (current && (shown !== 'update' || !current.canEdit || inviteStateFor(invite, current) === 'already')) {
        setLookup({ status: 'done', event: current });
        return;
      }
      if (current) {
        const e = await updateInviteInCalendar(current.id, invite);
        setLookup({ status: 'done', event: e ?? current });
        toast.success(t('mbox.invite.updated'));
        return;
      }
      const ws = contextWorkspaceNow();
      if (!ws) {
        toast.fail(null, t('mbox.invite.failed'));
        return;
      }
      const e = await addInviteToCalendar(ws, invite);
      setLookup({ status: 'done', event: e });
      toast.success(t('mbox.invite.added'));
    } catch (e) {
      toast.fail(e, t('mbox.invite.failed'));
    } finally {
      setBusy(false);
    }
  };

  const status =
    found && shown !== 'add' ? (
      <button
        type="button"
        className="flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 text-left text-body text-muted hover:text-fg"
        title={t('mbox.invite.open')}
        onClick={() => openEventLink(found.id)}
        data-testid="mail-invite-added"
      >
        {/* The label keeps its icon and dot; the short date never ellipsizes: it wraps under the label. */}
        <span className="flex min-w-0 items-center gap-2">
          <CalendarCheck className="size-4 shrink-0" aria-hidden />
          <span className="font-medium text-fg">{shown === 'update' ? t('mbox.invite.changed') : t('mbox.invite.already')}</span>
          <span aria-hidden>·</span>
        </span>
        <span className="whitespace-nowrap text-accent-text hover:underline" data-testid="mail-invite-open">
          {formatShortWhen(found)}
        </span>
      </button>
    ) : null;
  if (shown === 'already') return status;
  return (
    <div className="flex flex-col items-start gap-2">
      {status}
      <Button variant="primary" size="sm" busy={busy} onClick={() => void run()} data-testid={shown === 'update' ? 'mail-invite-update' : 'mail-invite-add'}>
        {busy ? null : <CalendarDays className="size-3.5" aria-hidden />}
        {shown === 'update' ? t('mbox.invite.update') : t('mbox.invite.add')}
      </Button>
    </div>
  );
}

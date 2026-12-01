import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { CalendarCheck, CalendarDays, CalendarX, ChevronDown, MapPin, User, Users } from 'lucide-react';
import { memo, useEffect, useState, type ReactNode } from 'react';
import type { MailInvite } from '../../../shared/mail';
import { inviteAddState } from '../../../shared/invite';
import { Button, cx } from '../../components/ui';
import { plural, t, useLocale } from '../../i18n';
import { formatWhen, utcOffsetLabel } from '../../lib/calendar/time';
import { isSafeHref } from '../../lib/markdown/parse';
import { openEventLink } from '../../services/calendar';
import { openContentLink } from '../../services/contentLink';
import { contextWorkspaceNow } from '../../stores/sections';
import { toast } from '../../stores/toasts';
import { addInviteToCalendar, eventExists, recordedEvent } from './inviteCalendar';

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

function AddButton({ invite }: { invite: MailInvite }): ReactNode {
  const [recorded, setRecorded] = useState(() => recordedEvent(invite.uid));
  // undefined = not checked yet / could not tell; false = the recorded event is gone.
  const [exists, setExists] = useState<boolean | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!recorded) return;
    const ac = new AbortController();
    void eventExists(recorded, ac.signal).then((v) => {
      if (!ac.signal.aborted) setExists(v);
    });
    return () => ac.abort();
  }, [recorded]);
  const state = inviteAddState(recorded, exists);
  if (state === 'already' && recorded) {
    const id = recorded;
    return (
      <div className="flex items-center gap-2 text-body text-muted" data-testid="mail-invite-added">
        <CalendarCheck className="size-4 shrink-0" aria-hidden />
        <span>{t('mbox.invite.already')}</span>
        <span aria-hidden>·</span>
        <button type="button" className="text-accent-text hover:underline" onClick={() => openEventLink(id)} data-testid="mail-invite-open">
          {t('mbox.invite.open')}
        </button>
      </div>
    );
  }
  const add = async (): Promise<void> => {
    const ws = contextWorkspaceNow();
    if (!ws) {
      toast.fail(null, t('mbox.invite.failed'));
      return;
    }
    setBusy(true);
    try {
      const id = await addInviteToCalendar(ws, invite);
      setRecorded(id || undefined);
      setExists(true);
      toast.success(t('mbox.invite.added'));
    } catch (e) {
      toast.fail(e, t('mbox.invite.failed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <Button variant="primary" size="sm" busy={busy} onClick={() => void add()} data-testid="mail-invite-add">
        {busy ? null : <CalendarDays className="size-3.5" aria-hidden />}
        {t('mbox.invite.add')}
      </Button>
    </div>
  );
}

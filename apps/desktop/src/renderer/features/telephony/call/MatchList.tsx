import { Phone, Search } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { Avatar, avatarColor } from '../../../components/Avatar';
import { cx } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { workspaceInitials } from '../../../lib/initials';
import { dialChars } from '../../../lib/phoneNumber';
import { formatNumberInput, formatPhone } from '../../../lib/sip';
import { useWorkspaces } from '../../../stores/workspaces';
import { useOnCall } from '../../call/CallBits';
import { GROUP_LABEL } from '../../shell/ColumnHeader';
import type { CallMatch, CallMatches } from './callMatches';

/**
 * The matches under the «Позвонить» field (desktop: the popover, rows 40 px) and over the phone's
 * list (rows 56 px): «Сотрудники» (avatar with presence · name · «вн. 101» · «На звонке»),
 * «Контакты» (initials · name · company · number), then «Позвонить на …» / why not. The selected
 * row (↑/↓) is tinted; a press on a row never takes the focus from the field. Rows are memo and
 * subscribe to their own person (presence, on a call): typing re-renders only what changed.
 */
export function MatchList({
  id,
  matches,
  sel,
  phone,
  onPick,
  onHover,
  footer,
}: {
  id: string;
  matches: CallMatches;
  sel: number;
  phone: boolean;
  onPick: (m: CallMatch) => void;
  onHover?: (i: number) => void;
  /** The phone's last row («Искать «…» в звонках»). */
  footer?: ReactNode;
}): ReactNode {
  useLocale();
  const empty = !matches.people.length && !matches.contacts.length && !matches.number;
  let i = 0;
  const rows = (list: readonly CallMatch[]): ReactNode =>
    list.map((m) => {
      const at = i++;
      return <MatchRow key={m.id} m={m} index={at} selected={at === sel} phone={phone} onPick={onPick} onHover={onHover} listId={id} />;
    });
  const header = (text: string): ReactNode => (
    <li role="presentation" className={cx('flex items-end', phone ? 'h-9 px-4 pb-1.5' : 'h-7 px-3 pb-1')}>
      <span className={GROUP_LABEL}>{text}</span>
    </li>
  );
  const list = (
    <ul id={id} role="listbox" aria-label={t('tel.field.results')} className={cx('flex flex-col', phone ? 'pb-2' : 'p-1')} onMouseDown={(e) => e.preventDefault()} data-testid="tel-call-matches">
      {matches.people.length ? header(t('tel.field.people')) : null}
      {rows(matches.people)}
      {matches.contacts.length ? header(t('tel.field.contacts')) : null}
      {rows(matches.contacts)}
      {matches.number ? (
        <>
          {matches.people.length || matches.contacts.length ? <li role="presentation" className={cx('my-1 h-px bg-line', phone ? 'ml-16' : 'mx-2')} /> : null}
          {rows([matches.number])}
        </>
      ) : null}
      {empty && !footer ? (
        <li role="presentation" className={cx('flex items-center text-body text-muted', phone ? 'h-14 px-4' : 'h-10 px-3')} data-testid="tel-call-nothing">
          {t('tel.people.empty')}
        </li>
      ) : null}
    </ul>
  );
  // The footer («Искать в звонках») is an action, not an option: outside the listbox.
  return footer ? (
    <>
      {list}
      {footer}
    </>
  ) : (
    list
  );
}

const MatchRow = memo(function MatchRow({
  m,
  index,
  selected,
  phone,
  onPick,
  onHover,
  listId,
}: {
  m: CallMatch;
  index: number;
  selected: boolean;
  phone: boolean;
  onPick: (m: CallMatch) => void;
  onHover: ((i: number) => void) | undefined;
  listId: string;
}): ReactNode {
  const size = phone ? 40 : 24;
  return (
    <li
      id={`${listId}-${index}`}
      role="option"
      aria-selected={selected}
      aria-disabled={m.disabled || undefined}
      onClick={m.disabled ? undefined : () => onPick(m)}
      onMouseMove={onHover && !selected && !m.disabled ? () => onHover(index) : undefined}
      className={cx(
        'flex min-w-0 select-none items-center',
        phone ? 'gap-3 px-4 active:bg-hover' : 'gap-2.5 rounded-[var(--radius-row)] px-2',
        // The hint («Укажите номер с кодом страны…») wraps: the row grows instead of cutting the example.
        m.kind === 'number' && m.hint ? (phone ? 'min-h-14 py-2' : 'min-h-10 py-1.5') : phone ? 'h-14' : 'h-10',
        m.disabled ? 'cursor-default' : 'cursor-pointer',
        selected && !phone && 'bg-active',
      )}
      data-testid={`tel-match-${m.kind}`}
      data-selected={selected || undefined}
    >
      {m.kind === 'person' ? <PersonBody m={m} size={size} phone={phone} /> : m.kind === 'contact' ? <ContactBody m={m} size={size} phone={phone} /> : <NumberBody m={m} size={size} phone={phone} />}
    </li>
  );
});

function PersonBody({ m, size, phone }: { m: Extract<CallMatch, { kind: 'person' }>; size: number; phone: boolean }): ReactNode {
  const fileId = useWorkspaces((s) => s.users[m.userId]?.avatarFileId ?? '');
  const onCall = useOnCall(m.userId);
  return (
    <>
      <Avatar userId={m.userId} name={m.name} fileId={fileId || undefined} size={size} presence ring={phone ? 'var(--color-bg)' : 'var(--color-popover-solid)'} />
      <span className={cx('min-w-0 truncate text-fg', phone ? 'text-list font-medium' : 'text-body')}>{m.name}</span>
      {m.ext ? <span className="shrink-0 tabular-nums text-caption text-muted">{t('tel.ext', { n: m.ext })}</span> : null}
      <span className="min-w-0 flex-1" />
      {onCall ? (
        <span className="flex shrink-0 items-center gap-1 text-caption text-ok" data-testid="tel-match-oncall">
          <Phone className="size-3.5" aria-hidden />
          {t('tel.field.onCall')}
        </span>
      ) : null}
    </>
  );
}

function ContactBody({ m, size, phone }: { m: Extract<CallMatch, { kind: 'contact' }>; size: number; phone: boolean }): ReactNode {
  const title = m.name || m.company;
  return (
    <>
      <span className={cx('grid shrink-0 place-items-center rounded-full font-semibold text-white', m.disabled && 'opacity-50')} style={{ width: size, height: size, background: avatarColor(m.contactId), fontSize: Math.round(size * 0.38) }} aria-hidden>
        {workspaceInitials(title)}
      </span>
      <span className={cx('flex min-w-0 flex-1 items-baseline gap-1.5', m.disabled && 'opacity-60')}>
        <span className={cx('min-w-0 shrink truncate text-fg', phone ? 'text-list font-medium' : 'text-body')}>{title}</span>
        {m.name && m.company ? <span className="min-w-0 shrink-[2] truncate text-caption text-muted">{m.company}</span> : null}
      </span>
      <span className={cx('shrink-0 tabular-nums text-caption text-muted', m.disabled && 'opacity-60')}>{formatPhone(m.number)}</span>
    </>
  );
}

function NumberBody({ m, size, phone }: { m: Extract<CallMatch, { kind: 'number' }>; size: number; phone: boolean }): ReactNode {
  if (m.disabled) {
    return (
      <>
        <span className="grid shrink-0 place-items-center rounded-full bg-[var(--color-fill)] text-muted" style={{ width: size, height: size }} aria-hidden>
          <Phone className={phone ? 'size-5' : 'size-3.5'} aria-hidden />
        </span>
        <span className={cx('min-w-0 flex-1 text-caption text-muted', m.hint ? '' : 'truncate')} data-testid={m.hint ? 'tel-match-partial' : 'tel-match-no-place'}>
          {t(m.hint ? 'telc.err.number' : 'tel.field.noPlace')}
        </span>
      </>
    );
  }
  return (
    <>
      <span className="grid shrink-0 place-items-center rounded-full bg-ok-fill text-white" style={{ width: size, height: size }} aria-hidden>
        <Phone className={phone ? 'size-5' : 'size-3.5'} fill="currentColor" strokeWidth={1.5} aria-hidden />
      </span>
      <span className={cx('min-w-0 flex-1 truncate font-medium text-[var(--color-green-text)]', phone ? 'text-list' : 'text-body')}>{t('tel.field.callNumber', { number: formatNumberInput(dialChars(m.number)) })}</span>
    </>
  );
}

/** The phone's last row: the text as a journal search. */
export function SearchCallsRow({ q, onPick }: { q: string; onPick: () => void }): ReactNode {
  return (
    <div className="border-t border-line">
      <button type="button" onClick={onPick} className="flex h-14 w-full min-w-0 items-center gap-3 px-4 text-left text-list text-accent-text active:bg-hover" data-testid="tel-match-search-calls">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-[var(--color-fill)] text-muted" aria-hidden>
          <Search className="size-5" />
        </span>
        <span className="min-w-0 flex-1 truncate">{t('tel.field.searchCalls', { q })}</span>
      </button>
    </div>
  );
}

/** The refused call's line under the field (role=alert: said once by the screen reader). */
export function CallErrorLine({ id, text }: { id: string; text: string }): ReactNode {
  if (!text) return null;
  return (
    <p id={id} role="alert" className="px-1 pt-1.5 text-caption text-danger-text" data-testid="tel-call-error">
      {text}
    </p>
  );
}

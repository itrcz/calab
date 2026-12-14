import { PhoneMissed, PhoneOff, Radio, SearchX } from 'lucide-react';
import { forwardRef, memo, useCallback, useEffect, useMemo, type HTMLAttributes, type ReactNode } from 'react';
import { GroupedVirtuoso } from 'react-virtuoso';
import { Bar } from '../../components/Bar';
import { Button, Spinner, cx } from '../../components/ui';
import { t, useLocale } from '../../i18n';
import { usePageVisible } from '../../lib/pageVisible';
import { dropJournal, loadJournal, loadMoreJournal, markJournalSeen } from '../../services/sipJournal';
import { groupIds, liveKey, queryDigits, useSipJournal } from '../../stores/sipJournal';
import { myUserId } from '../../stores/session';
import { DEFAULT_FILTER, useTelephonyUi, type JournalFilter } from '../../stores/telephonyUi';
import { GROUP_LABEL } from '../shell/ColumnHeader';
import { DesktopFilters } from './RecentsFilters';
import { RecentsRow } from './RecentsRow';
import { dayHeader } from './texts';

/**
 * «Звонки» on the desktop (ADR-0137 §6, ADR-0193): the filters bar over the journal list.
 */
export function Recents({ workspaceId }: { workspaceId: string }): ReactNode {
  return (
    <section className="flex min-w-0 flex-1 flex-col" aria-label={t('tel.calls')} data-testid="tel-recents">
      <Bar className="pr-3">
        <DesktopFilters ws={workspaceId} />
      </Bar>
      <JournalList ws={workspaceId} phone={false} />
    </section>
  );
}

/** A changed search waits this long before the request (typing a number digit by digit). */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * The filters of «Сейчас» (ADR-0193; the board comes with R3 of CBF-314): today's calls of the
 * workspace (`VIEW_JOURNALS`), else mine — the live ones of them are the page.
 */
export const liveFilter = (all: boolean): JournalFilter => ({ ...DEFAULT_FILTER, scope: all ? 'all' : 'mine', period: 'today' });

/**
 * The journal list (desktop and phone): the first page when it opens and when the filters change,
 * the next ones near the end, «Сейчас» and the day headers sticky (28 px), the loading / empty /
 * error states. While on screen in a visible window it marks the missed calls as seen (the badge).
 * Unmounted — the loaded entries go (no updates for a list nobody sees).
 *
 * `live` (ADR-0193, the «Сейчас» page): the same list loaded with `live` filters shows only the
 * calls going on now, without headers. In «Звонки» the «Сейчас» group keeps only my own live
 * calls; the others' are in their day — the «Сейчас» page is where they are watched.
 */
export function JournalList({ ws, phone, header, live: liveFilters }: { ws: string; phone: boolean; header?: ReactNode; live?: JournalFilter }): ReactNode {
  useLocale();
  const journal = useTelephonyUi((s) => s.filter);
  const filter = liveFilters ?? journal;
  const qKey = filter.q.trim();
  const mode = liveFilters ? 'live' : 'calls';
  useEffect(() => {
    const f = (): JournalFilter => liveFilters ?? useTelephonyUi.getState().filter;
    if (!qKey) {
      loadJournal(ws, f());
      return;
    }
    const timer = window.setTimeout(() => loadJournal(ws, f()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
    // liveFilters: its fields are the deps (a new object per render of the page must not reload).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws, filter.segment, filter.direction, filter.scope, filter.period, qKey]);
  useEffect(() => () => dropJournal(), []);

  // «Звонки» looked at: the missed badge goes (ADR-0137 §1 sip_seen_at), also when a new one comes in meanwhile.
  const missed = useSipJournal((s) => (mode === 'calls' ? (s.missed[ws] ?? 0) : 0));
  const visible = usePageVisible();
  useEffect(() => {
    if (missed > 0 && visible) markJournalSeen(ws);
  }, [ws, missed, visible]);

  const status = useSipJournal((s) => s.list?.status ?? 'loading');
  const ids = useSipJournal((s) => s.list?.ids);
  const live = useSipJournal(liveKey);
  const more = useSipJournal((s) => !!s.list?.more);
  const groups = useMemo(() => {
    const entries = useSipJournal.getState().entries;
    const set = new Set(live ? live.split(',') : []);
    if (mode === 'live') return [{ key: 'now' as const, ids: (ids ?? []).filter((id) => set.has(id)) }].filter((g) => g.ids.length > 0);
    // «Звонки»: only my live calls stay on top; somebody else's goes into its day.
    const me = myUserId();
    const mine = new Set([...set].filter((id) => entries[id]?.parties.some((p) => p.userId === me)));
    return groupIds(ids ?? [], mine, entries);
  }, [ids, live, mode]);
  const flat = useMemo(() => groups.flatMap((g) => g.ids), [groups]);
  const counts = useMemo(() => groups.map((g) => g.ids.length), [groups]);
  // GroupedVirtuoso keys by the absolute index (group headers counted): a row keeps its fiber by
  // its call id when a call comes in above it, so memo rows are not re-rendered with another id.
  const keys = useMemo(() => groups.flatMap((g) => [`g:${g.key}`, ...g.ids]), [groups]);
  const endReached = useCallback(() => loadMoreJournal(), []);

  const empty = flat.length === 0;
  // «Сейчас»: the live calls are on the first page (today's, newest first) — no more pages, no skeleton flash of a long list.
  const body = useMemo(
    () => (status === 'error' ? <ErrorState ws={ws} filter={liveFilters} /> : status === 'loading' && empty ? <Skeleton phone={phone} /> : empty ? mode === 'live' ? <LiveEmpty /> : <EmptyState /> : null),
    [status, empty, phone, ws, mode, liveFilters],
  );

  // One scroller in every state: the phone's search pill lives in its header, so it must never
  // remount (the field would lose the focus while a search empties the list).
  const hasHeader = !!header;
  const components = useMemo(
    () => ({ Header: hasHeader ? HeaderSlot : undefined, EmptyPlaceholder: BodySlot, Footer: more ? MoreFooter : phone ? PhoneFooter : DesktopFooter, TopItemList: StickyTop }),
    [hasHeader, more, phone],
  );
  const context = useMemo<ListContext>(() => ({ header, body }), [header, body]);
  return (
    <GroupedVirtuoso<unknown, ListContext>
      className="scrollbar-none min-h-0 flex-1"
      data-testid="tel-list"
      context={context}
      groupCounts={body ? EMPTY : counts}
      groupContent={(i) => (mode === 'live' ? <div className="h-1" aria-hidden /> : <GroupHeader group={groups[i]?.key ?? 'now'} phone={phone} />)}
      itemContent={(i) => <RecentsRow id={flat[i] ?? ''} ws={ws} phone={phone} />}
      computeItemKey={(i) => keys[i] ?? i}
      endReached={mode === 'live' ? undefined : endReached}
      increaseViewportBy={{ top: 200, bottom: 400 }}
      components={components}
    />
  );
}

const EMPTY: number[] = [];

interface ListContext {
  header: ReactNode;
  body: ReactNode;
}

const HeaderSlot = ({ context }: { context?: ListContext }): ReactNode => <>{context?.header}</>;
const BodySlot = ({ context }: { context?: ListContext }): ReactNode => <>{context?.body}</>;

/** The sticky group header sits on the list's surface (an opaque strip, 28 px). */
const StickyTop = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(function StickyTop(props, ref) {
  return <div ref={ref} {...props} className={cx(props.className, 'z-[1]')} />;
});

/** Memo: a list change (a call in, a call ending) does not redraw the headers that stay. */
const GroupHeader = memo(function GroupHeader({ group, phone }: { group: 'now' | number; phone: boolean }): ReactNode {
  const text = group === 'now' ? t('tel.now') : dayHeader(group);
  return (
    <div className={cx('flex h-7 items-end bg-[var(--color-bg)] pb-1', phone ? 'px-4' : 'px-4')} data-testid="tel-group">
      <h3 className={cx('min-w-0 truncate', GROUP_LABEL)}>{text}</h3>
    </div>
  );
});

const MoreFooter = (): ReactNode => (
  <div className="grid h-12 place-items-center">
    <Spinner className="size-4" />
  </div>
);
// The phone's FAB «Набор» floats over the list's end: the last row stays above it (56 + 32, ADR-0137 §7).
const PhoneFooter = (): ReactNode => <div className="h-[88px]" />;
const DesktopFooter = (): ReactNode => <div className="h-3" />;

/** Six static rows while the first page loads (no endless shimmer: docs/08). */
function Skeleton({ phone }: { phone: boolean }): ReactNode {
  return (
    <div className="pt-1" role="status" aria-label={t('common.loading')} data-testid="tel-skeleton">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className={cx('flex items-center gap-3', phone ? 'h-16 px-3' : 'mx-2 h-[52px] px-2')} aria-hidden>
          <span className={cx('shrink-0 rounded-full bg-[var(--color-fill)]', phone ? 'size-10' : 'size-8')} />
          <span className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="h-3 rounded-full bg-[var(--color-fill)]" style={{ width: `${[52, 38, 64, 45, 58, 34][i]}%` }} />
            <span className="h-2.5 rounded-full bg-[var(--color-fill)] opacity-70" style={{ width: `${[70, 55, 48, 62, 40, 66][i]}%` }} />
          </span>
          <span className="h-2.5 w-10 shrink-0 rounded-full bg-[var(--color-fill)]" />
        </div>
      ))}
    </div>
  );
}

/** Nothing (yet), nothing missed, nothing found by the search. */
function EmptyState(): ReactNode {
  const segment = useTelephonyUi((s) => s.filter.segment);
  const q = useTelephonyUi((s) => s.filter.q.trim());
  const narrowed = useTelephonyUi((s) => s.filter.direction !== 'all' || s.filter.period !== 'any' || s.filter.scope.startsWith('user:'));
  const Icon = q ? SearchX : segment === 'missed' ? PhoneMissed : PhoneOff;
  const title = q ? t('tel.emptySearch', { q }) : segment === 'missed' ? t('tel.emptyMissed') : narrowed ? t('tel.emptyFiltered') : t('tel.empty');
  const hint = q ? (queryDigits(q) ? t('tel.emptySearchHint') : t('tel.emptySearchNames')) : segment === 'missed' ? t('tel.emptyMissedHint') : narrowed ? '' : t('tel.emptyHint');
  return (
    <div className="flex flex-col items-center gap-2 px-6 pb-8 pt-16 text-center" data-testid="tel-empty">
      <span className="grid size-14 place-items-center rounded-full bg-[var(--color-fill)] text-muted" aria-hidden>
        <Icon className="size-7" strokeWidth={1.5} />
      </span>
      <p className="mt-1 text-headline font-semibold text-fg">{title}</p>
      {hint ? <p className="max-w-xs text-body text-muted">{hint}</p> : null}
      {narrowed && !q ? (
        <Button variant="secondary" className="mt-2" onClick={() => useTelephonyUi.getState().resetFilter()} data-testid="tel-empty-reset">
          {t('tel.filters.reset')}
        </Button>
      ) : null}
    </div>
  );
}

/** «Сейчас» with nobody on the line: the place does not jump, the empty state answers «кто-нибудь говорит?». */
function LiveEmpty(): ReactNode {
  return (
    <div className="flex flex-col items-center gap-2 px-6 pb-8 pt-16 text-center" data-testid="tel-live-empty">
      <span className="grid size-14 place-items-center rounded-full bg-[var(--color-fill)] text-muted" aria-hidden>
        <Radio className="size-7" strokeWidth={1.5} />
      </span>
      <p className="mt-1 text-headline font-semibold text-fg">{t('tel.live.empty')}</p>
      <p className="max-w-xs text-body text-muted">{t('tel.live.emptyHint')}</p>
    </div>
  );
}

function ErrorState({ ws, filter }: { ws: string; filter: JournalFilter | undefined }): ReactNode {
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3" role="alert" data-testid="tel-error">
      <span className="text-body text-danger-text">{t('tel.loadFailed')}</span>
      <Button variant="secondary" size="sm" onClick={() => loadJournal(ws, filter ?? useTelephonyUi.getState().filter, true)}>
        {t('common.retry')}
      </Button>
    </div>
  );
}

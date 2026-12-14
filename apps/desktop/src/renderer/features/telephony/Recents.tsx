import { Phone, PhoneMissed, PhoneOff, Radio, SearchX } from 'lucide-react';
import { forwardRef, memo, useCallback, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import { GroupedVirtuoso, type GroupedVirtuosoHandle } from 'react-virtuoso';
import { Bar } from '../../components/Bar';
import { Button, Spinner, cx } from '../../components/ui';
import { t, useLocale } from '../../i18n';
import { usePageVisible } from '../../lib/pageVisible';
import { dropJournal, loadJournal, loadMoreJournal, markJournalSeen } from '../../services/sipJournal';
import { groupIds, liveKey, queryDigits, useSipJournal } from '../../stores/sipJournal';
import { myUserId } from '../../stores/session';
import { DEFAULT_FILTER, useTelephonyUi, type JournalFilter } from '../../stores/telephonyUi';
import { GROUP_LABEL } from '../shell/ColumnHeader';
import { callBack } from './actions';
import { gridTemplate, journalColumns, journalLayout, RIGHT_ALIGNED, stepCursor, type JournalColumn, type JournalLayout } from './journalColumns';
import { DesktopFilters, focusJournalSearch } from './RecentsFilters';
import { RecentsRow, useJournalCursor } from './RecentsRow';
import { dayHeader } from './texts';

/**
 * «Звонки» on the desktop (ADR-0137 §6, ADR-0193, CBF-314 C2): the filters bar over the journal
 * table. `floating` (a window under 1200 px): the call's detail takes the centre over the list —
 * the list stays mounted under it (its scroll position kept for «‹» / Esc) but inert.
 */
export function Recents({ workspaceId, floating = false }: { workspaceId: string; floating?: boolean }): ReactNode {
  const covered = useTelephonyUi((s) => floating && !!s.detail);
  return (
    <section className="flex min-w-0 flex-1 flex-col" aria-label={t('tel.calls')} data-testid="tel-recents" inert={covered || undefined}>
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
 * The list's layout by its own width (journalColumns): a state that changes only when the width
 * crosses a threshold — the rows re-render then, not on every pixel of a resize.
 */
function useJournalLayout(ref: RefObject<HTMLElement | null>, on: boolean): JournalLayout {
  const [layout, setLayout] = useState<JournalLayout>('noWait');
  useEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    const apply = (): void => setLayout(journalLayout(el.clientWidth));
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, on]);
  return layout;
}

/**
 * The journal list (desktop and phone): the first page when it opens and when the filters change,
 * the next ones near the end, «Сейчас» and the day headers sticky (28 px), the loading / empty /
 * error states. While on screen in a visible window it marks the missed calls as seen (the badge).
 * Unmounted — the loaded entries go (no updates for a list nobody sees).
 *
 * Desktop: a table — the header row over the scroller (the same grid as the rows), the layout by
 * the list's width; the keyboard: ↑/↓ move the cursor (the open detail follows it), Enter opens
 * the detail, ⌘Enter calls, «/» goes to the search (Esc closes the detail — CallDetailPanel).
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

  const box = useRef<HTMLDivElement>(null);
  const layout = useJournalLayout(box, !phone);
  const list = useRef<GroupedVirtuosoHandle>(null);
  useJournalKeys(ws, !phone, flat, list);

  const empty = flat.length === 0;
  // «Сейчас»: the live calls are on the first page (today's, newest first) — no more pages, no skeleton flash of a long list.
  const body = useMemo(
    () => (status === 'error' ? <ErrorState ws={ws} filter={liveFilters} /> : status === 'loading' && empty ? <Skeleton phone={phone} /> : empty ? mode === 'live' ? <LiveEmpty /> : <EmptyState phone={phone} /> : null),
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
    <div ref={box} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {!phone && layout !== 'compact' && !body ? <TableHeader layout={layout} /> : null}
      <GroupedVirtuoso<unknown, ListContext>
        ref={list}
        className="scrollbar-none min-h-0 flex-1"
        data-testid="tel-list"
        aria-label={phone ? undefined : t('tel.table')}
        context={context}
        groupCounts={body ? EMPTY : counts}
        groupContent={(i) => (mode === 'live' ? <div className="h-1" aria-hidden /> : <GroupHeader group={groups[i]?.key ?? 'now'} phone={phone} />)}
        itemContent={(i) => <RecentsRow id={flat[i] ?? ''} ws={ws} phone={phone} layout={layout} />}
        computeItemKey={(i) => keys[i] ?? i}
        endReached={mode === 'live' ? undefined : endReached}
        increaseViewportBy={{ top: 200, bottom: 400 }}
        components={components}
      />
    </div>
  );
}

const HEADER_KEY: Record<JournalColumn, Parameters<typeof t>[0]> = {
  dir: 'tel.col.dir',
  who: 'tel.col.who',
  employee: 'tel.col.employee',
  when: 'tel.col.when',
  wait: 'tel.col.wait',
  talk: 'tel.col.talk',
  result: 'tel.col.result',
  call: 'tel.col.call',
};

/**
 * The table's header (28 px, 12/500 muted) on the rows' grid, outside the scroller — it stays while
 * the day headers stick under it. The direction and the handset columns have no visible title.
 */
const TableHeader = memo(function TableHeader({ layout }: { layout: JournalLayout }): ReactNode {
  useLocale();
  return (
    <div className="mx-2 grid h-7 shrink-0 items-center border-b border-line px-2 text-caption font-medium text-muted" style={{ gridTemplateColumns: gridTemplate(layout) }} aria-hidden data-testid="tel-table-head">
      {journalColumns(layout).map((c) => (
        <span key={c} className={cx('min-w-0 truncate', RIGHT_ALIGNED.has(c) && 'text-right', c === 'result' && 'pl-4', c === 'wait' && 'pr-3')}>
          {c === 'dir' || c === 'call' ? '' : t(HEADER_KEY[c])}
        </span>
      ))}
    </div>
  );
});

/** Inputs, menus and dialogs keep their keys (the journal only takes the keyboard when nothing else wants it). */
function foreignTarget(e: KeyboardEvent): boolean {
  const el = e.target;
  if (el instanceof Element && el.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"], [role="listbox"]')) return true;
  return !!document.querySelector('[role="menu"],[role="dialog"]');
}

/**
 * The journal's keys (desktop): ↑/↓ move the cursor (from the open detail, else from the last
 * cursor) and the open detail follows it; Enter opens the cursor's detail, ⌘Enter calls it back,
 * «/» focuses the search. The cursor scrolls into view.
 */
function useJournalKeys(ws: string, on: boolean, ids: readonly string[], list: RefObject<GroupedVirtuosoHandle | null>): void {
  const idsRef = useRef(ids);
  useEffect(() => {
    idsRef.current = ids;
  }, [ids]);
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.altKey || foreignTarget(e)) return;
      const ui = useTelephonyUi.getState();
      const cur = useJournalCursor.getState().id ?? ui.detail;
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.metaKey && !e.ctrlKey) {
        const next = stepCursor(idsRef.current, cur, e.key === 'ArrowDown' ? 1 : -1);
        if (!next) return;
        e.preventDefault();
        useJournalCursor.setState({ id: next });
        if (ui.detail) ui.openDetail(next);
        const index = idsRef.current.indexOf(next);
        if (index >= 0) list.current?.scrollIntoView({ index });
        return;
      }
      if (e.key === 'Enter' && cur) {
        e.preventDefault();
        if (e.metaKey || e.ctrlKey) {
          const entry = useSipJournal.getState().entries[cur];
          if (entry) callBack(entry, ws);
        } else ui.openDetail(cur);
        return;
      }
      if (e.key === '/' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        focusJournalSearch();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ws, on, list]);
  // Leaving the list forgets the cursor.
  useEffect(() => () => useJournalCursor.setState({ id: null }), []);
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
        <div key={i} className={cx('flex items-center gap-3', phone ? 'h-16 px-3' : 'mx-2 h-10 px-2')} aria-hidden>
          <span className={cx('shrink-0 rounded-full bg-[var(--color-fill)]', phone ? 'size-10' : 'size-4')} />
          <span className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="h-3 rounded-full bg-[var(--color-fill)]" style={{ width: `${[52, 38, 64, 45, 58, 34][i]}%` }} />
            {phone ? <span className="h-2.5 rounded-full bg-[var(--color-fill)] opacity-70" style={{ width: `${[70, 55, 48, 62, 40, 66][i]}%` }} /> : null}
          </span>
          <span className="h-2.5 w-10 shrink-0 rounded-full bg-[var(--color-fill)]" />
        </div>
      ))}
    </div>
  );
}

/**
 * Nothing (yet), nothing missed, nothing found by the search. Desktop: «Позвонить» puts the focus
 * into the column's field; a search that looks like a number offers «Позвонить на …» (the field
 * with it).
 */
function EmptyState({ phone }: { phone: boolean }): ReactNode {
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
      {phone || narrowed || segment === 'missed' ? null : q ? (
        queryDigits(q).length >= 3 ? (
          <Button variant="secondary" className="mt-2" onClick={() => useTelephonyUi.getState().focusCall(q)} data-testid="tel-empty-call">
            <Phone className="size-3.5" aria-hidden /> {t('tel.field.callNumber', { number: q })}
          </Button>
        ) : null
      ) : (
        <Button className="mt-2" onClick={() => useTelephonyUi.getState().focusCall()} data-testid="tel-empty-call">
          <Phone className="size-3.5" aria-hidden /> {t('tel.call')}
        </Button>
      )}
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

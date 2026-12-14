import { useQuery } from '@tanstack/react-query';
import type { ListSipActiveCallsResponse } from '@calaba/protocol';
import { ChevronRight, Radio } from 'lucide-react';
import { memo, useEffect, type ReactNode } from 'react';
import { Bar } from '../../../components/Bar';
import { PhoneHeader } from '../../../components/PhoneHeader';
import { Button, Spinner, cx } from '../../../components/ui';
import { plural, t, useLocale } from '../../../i18n';
import { api } from '../../../lib/api/endpoints';
import { usePageVisible } from '../../../lib/pageVisible';
import { pushOnTab } from '../../../lib/phoneNav';
import { queryClient } from '../../../lib/queryClient';
import { activeCallsKey } from '../../../lib/sipPbx';
import { useMediaQuery } from '../../../lib/useMediaQuery';
import { MEMBERS_COLUMN_MIN, useUi } from '../../../stores/ui';
import { GROUP_LABEL, ROW_HOVER } from '../../shell/ColumnHeader';
import { useMayWatchLive } from '../access';
import { liveCount, liveIds, type LiveIds } from './liveGroups';
import { LiveRow } from './LiveRow';

/**
 * «Сейчас» — the board of live calls (CBF-314 C3; ADR-0128 as amended by R3: MANAGE_INTEGRATIONS or
 * VIEW_JOURNALS). The owner's question «кто сейчас с кем говорит, кто ждёт и сколько» at one
 * glance: «Ждут ответа» (a voice menu, people's phones ringing) over «Разговаривают», each oldest
 * first, a timer per row. One source — GET …/sip/calls, re-read on SIP_CALLS_CHANGED while it is
 * on screen (services/dispatch; a hidden window only marks it stale) — for the page, the column's
 * grey count and the phone's «Сейчас: N», so the count is exactly the rows. The empty state is
 * always there for those allowed: «кто-нибудь говорит?» has an answer.
 *
 * Live calls are few (the server returns ≤ 100), so the rows are a plain list, not virtualised;
 * the page re-renders only when the set or the order of calls changes, a row only for its call.
 */

const query = (ws: string) => ({ queryKey: activeCallsKey(ws), queryFn: ({ signal }: { signal: AbortSignal }) => api.sip.activeCalls(ws, signal) });

const selectIds = (d: ListSipActiveCallsResponse): LiveIds => liveIds(d.calls);

/** How many calls the board shows (null while not loaded): the column's count and the phone's row. */
export function useLiveCount(ws: string, enabled = true): number | null {
  const visible = usePageVisible();
  useEffect(() => {
    // SIP_CALLS_CHANGED in a hidden window only marks the list stale (services/dispatch): back on
    // screen, the board catches up at once (refetchOnWindowFocus is off app-wide).
    if (visible && enabled) void queryClient.refetchQueries({ queryKey: activeCallsKey(ws), type: 'active', stale: true });
  }, [visible, enabled, ws]);
  return useQuery({ ...query(ws), select: liveCount, enabled }).data ?? null;
}

/** Desktop: the page in the centre. */
export function LivePage({ workspaceId }: { workspaceId: string; floating?: boolean }): ReactNode {
  useLocale();
  // Wide enough for «Перевести» and the avatars of whom it rings; at 960 they go into «⋯» / «3 сотрудника».
  const wide = useMediaQuery(`(min-width: ${MEMBERS_COLUMN_MIN}px)`);
  const n = useLiveCount(workspaceId);
  return (
    <section className="flex min-w-0 flex-1 flex-col" aria-label={t('tel.now')} data-testid="tel-live">
      <Bar className="px-4">
        <h2 className="min-w-0 flex-1 truncate text-headline font-semibold">{t('tel.now')}</h2>
        {n ? (
          <span className="shrink-0 text-body tabular-nums text-muted" data-testid="tel-live-total">
            {plural('tel.live.calls', n)}
          </span>
        ) : null}
      </Bar>
      <div className="min-h-0 flex-1 overflow-y-auto pb-3">
        <LiveBoard ws={workspaceId} phone={false} wide={wide} />
      </div>
    </section>
  );
}

/** Phone: the screen pushed from «Звонки» → «Сейчас: N ›». */
export function PhoneLivePage({ ws }: { ws: string }): ReactNode {
  useLocale();
  const allowed = useMayWatchLive(ws);
  const n = useLiveCount(ws, allowed);
  return (
    <section className="mat-content flex min-h-0 flex-1 flex-col" data-testid="tel-live">
      <PhoneHeader title={t('tel.now')} subtitle={n ? plural('tel.live.calls', n) : undefined} />
      <div className="min-h-0 flex-1 overflow-y-auto pb-6">{allowed ? <LiveBoard ws={ws} phone wide={false} /> : null}</div>
    </section>
  );
}

/** The two groups (or the empty / loading / error state). */
function LiveBoard({ ws, phone, wide }: { ws: string; phone: boolean; wide: boolean }): ReactNode {
  const q = useQuery({ ...query(ws), select: selectIds });
  if (q.isPending) {
    return (
      <div className="grid h-24 place-items-center">
        <Spinner className="size-4" />
      </div>
    );
  }
  if (q.isError && !q.data) {
    return (
      <div className="flex items-center justify-between gap-3 px-4 py-3" role="alert" data-testid="tel-live-error">
        <span className="text-body text-danger-text">{t('tel.loadFailed')}</span>
        <Button variant="secondary" size="sm" onClick={() => void q.refetch()}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }
  const { waiting, talking } = q.data;
  if (waiting.length === 0 && talking.length === 0) return <LiveEmpty />;
  return (
    <div className={cx('flex flex-col', !phone && 'pt-1')}>
      {waiting.length ? <Group label={t('tel.live.waiting')} ids={waiting} ws={ws} phone={phone} wide={wide} kind="waiting" /> : null}
      {talking.length ? <Group label={t('tel.live.talkingNow')} ids={talking} ws={ws} phone={phone} wide={wide} kind="talking" /> : null}
    </div>
  );
}

const Group = memo(function Group({ label, ids, ws, phone, wide, kind }: { label: string; ids: readonly string[]; ws: string; phone: boolean; wide: boolean; kind: string }): ReactNode {
  return (
    <section aria-label={label} data-testid={`tel-live-group-${kind}`}>
      <div className="flex h-8 items-end px-4 pb-1">
        <h3 className={cx('min-w-0 truncate', GROUP_LABEL)}>{label}</h3>
      </div>
      <div className="flex flex-col">
        {ids.map((id) => (
          <LiveRow key={id} id={id} ws={ws} phone={phone} wide={wide} />
        ))}
      </div>
    </section>
  );
});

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

/**
 * The phone's way in: «Сейчас: 2 звонка ›» over the journal of «Звонки» — only for those allowed,
 * and always (also «Сейчас: 0 звонков»), so the place does not jump.
 */
export function PhoneLiveEntry({ ws }: { ws: string }): ReactNode {
  useLocale();
  const allowed = useMayWatchLive(ws);
  const n = useLiveCount(ws, allowed);
  if (!allowed) return null;
  return (
    <button
      type="button"
      onClick={() => useUi.getState().setPhone((nav) => pushOnTab(nav, 'telephony', { kind: 'telLive' }))}
      className={cx('mx-3 mb-2 flex h-11 w-[calc(100%-24px)] items-center gap-2.5 rounded-[10px] bg-hover px-3 text-left text-list text-fg', ROW_HOVER)}
      data-testid="tel-live-entry"
    >
      <Radio className={cx('size-5 shrink-0', n ? 'text-[var(--color-green-text)]' : 'text-muted')} strokeWidth={1.75} aria-hidden />
      <span className="min-w-0 flex-1 truncate">{t('tel.live.phoneRow', { count: plural('tel.live.calls', n ?? 0) })}</span>
      <ChevronRight className="size-5 shrink-0 text-muted" aria-hidden />
    </button>
  );
}

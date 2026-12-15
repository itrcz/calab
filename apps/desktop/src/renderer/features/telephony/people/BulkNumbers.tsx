import type { Department } from '@calaba/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Checkbox, Input, Modal, Segmented, Spinner, cx } from '../../../components/ui';
import { plural, t, useLocale, type MessageKey } from '../../../i18n';
import { describeError } from '../../../lib/api/errors';
import { api } from '../../../lib/api/endpoints';
import { cleanNumber, extensionsKey } from '../../../lib/sipPbx';
import { reportPlanError } from '../../../services/plan';
import { useSession } from '../../../stores/session';
import { useTelephonyUi } from '../../../stores/telephonyUi';
import { toast } from '../../../stores/toasts';
import { useWorkspaces } from '../../../stores/workspaces';
import { ALL_MEMBERS, groupByDepartment } from '../../people/departments';
import { nameOf } from '../../people/members';
import { bulkPlan, bulkSummary, retryPeople, runBulk, suggestStart, takenNumbers, withUnsent, type BulkFail, type BulkOutcome, type BulkPerson, type BulkRow } from './bulkPlan';
import { refreshNumbers } from './ExtensionEdit';
import { peopleItems } from './peopleList';

/*
 * «Раздать номера…» (ADR-0193, CBF-314 C4 R5; the administrator): «Начать с» · «Кому» (everyone
 * without a number, or by department) · the preview «Сотрудник → номер» (taken numbers skipped, the
 * list's order, any number editable) · «Назначить N номеров». Nothing is sent before that button;
 * then one `POST …/sip/extensions` at a time, ≥ 120 ms apart, with a progress bar — a refusal stays
 * in its row («уже занят», «уже есть номер») and the run goes on; an error that would refuse every
 * row (rights, the plan, the network) stops it. The total «Назначено N, пропущено M» and «Повторить
 * для M» (a new preview of just those). The same card on the phone (a centred card, rows 44 px).
 */

const GAP_MS = 120;
const NO_DEPARTMENTS: Department[] = [];

/** Mounted with «Сотрудники» for the administrator: the dialog while stores/telephonyUi `bulk` is on. */
export function BulkHost({ ws }: { ws: string }): ReactNode {
  const open = useTelephonyUi((s) => s.bulk);
  // «Сотрудники» left (another page, section or workspace): the dialog does not wait to reopen there.
  useEffect(() => () => useTelephonyUi.getState().openBulk(false), []);
  return open ? <BulkDialog ws={ws} /> : null;
}

type Run = { rows: BulkRow[]; outcomes: Array<BulkOutcome | undefined>; finished: boolean };

const sent = (run: Run): BulkOutcome[] => run.outcomes.filter((o): o is BulkOutcome => !!o);

function BulkDialog({ ws }: { ws: string }): ReactNode {
  const locale = useLocale();
  const qc = useQueryClient();
  const me = useSession((s) => s.me?.user?.id ?? '');
  const members = useWorkspaces((s) => s.byId[ws]?.members);
  const departments = useWorkspaces((s) => s.byId[ws]?.departments ?? NO_DEPARTMENTS);
  // The preview skips the numbers as the server has them now, not as cached a minute ago.
  const q = useQuery({ queryKey: extensionsKey(ws), queryFn: () => api.sip.extensions(ws), refetchOnMount: 'always' });
  const [run, setRun] = useState<Run | null>(null);
  // The preview: «Начать с» (null — the suggested one), «Кому», the typed numbers, a retry's people.
  const [startAt, setStartAt] = useState<string | null>(null);
  const [scope, setScope] = useState<'all' | 'depts'>('all');
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [overrides, setOverrides] = useState<ReadonlyMap<string, string>>(new Map());
  const [only, setOnly] = useState<ReadonlySet<string> | null>(null);
  const abort = useRef<AbortController | null>(null);
  // The dialog is gone (closed mid-run, or «Сотрудники» left): a run stops before its next request
  // and says what it did in a toast — the rows it reached are given for real.
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      abort.current?.abort();
    };
  }, []);
  const close = (): void => {
    abort.current?.abort();
    useTelephonyUi.getState().openBulk(false);
  };

  // Who has no number, in the list's order, with their department. A run freezes its rows: the
  // numbers given meanwhile come back as member updates and must not reshuffle it.
  const { people, sections, names } = useMemo(() => {
    const list = Object.values(members ?? {});
    const { sections: secs } = groupByDepartment(list, departments, locale);
    const deptOf = new Map<string, string>();
    for (const s of secs) for (const m of s.members) if (m.user) deptOf.set(m.user.id, s.id === ALL_MEMBERS ? '' : s.id);
    const out: BulkPerson[] = [];
    const nm = new Map<string, string>();
    for (const it of peopleItems(list, departments, locale, me)) {
      if (it.kind !== 'person') continue;
      const m = members?.[it.userId];
      if (!m?.user) continue;
      nm.set(it.userId, nameOf(m) || it.userId);
      if (!m.extension) out.push({ userId: it.userId, departmentId: deptOf.get(it.userId) ?? '' });
    }
    return { people: out, sections: secs.filter((s) => s.id !== ALL_MEMBERS).map((s) => ({ id: s.id, name: s.name })), names: nm };
  }, [members, departments, locale, me]);
  const taken = useMemo(() => takenNumbers(q.data?.extensions ?? [], Object.values(members ?? {}).map((m) => m.extension)), [q.data, members]);
  // The suggested «Начать с» is fixed once the list is read: numbers given meanwhile (a bot, another
  // admin) are skipped by the plan, but the start does not jump under the administrator's eyes.
  if (startAt === null && q.data) setStartAt(suggestStart(taken));
  const start = startAt ?? '';
  const pool = useMemo(() => (only ? people.filter((p) => only.has(p.userId)) : people), [people, only]);
  const chosen = useMemo(() => (scope === 'depts' ? new Set(sections.map((s) => s.id).filter((id) => !off.has(id))) : null), [scope, sections, off]);
  const rows = useMemo(() => bulkPlan({ people: pool, taken, start, departments: chosen, overrides }), [pool, taken, start, chosen, overrides]);
  const ready = rows.filter((r) => r.problem === null);
  const onNumber = useCallback(
    (userId: string, v: string) =>
      setOverrides((m) => {
        const next = new Map(m);
        next.set(userId, cleanNumber(v));
        return next;
      }),
    [],
  );

  const apply = async (list: BulkRow[]): Promise<void> => {
    const ctl = new AbortController();
    abort.current = ctl;
    let planShown = false;
    setRun({ rows: list, outcomes: list.map(() => undefined), finished: false });
    const out = await runBulk(list, (r) => api.sip.createExtension(ws, { number: r.number, userId: r.userId }), {
      gapMs: GAP_MS,
      signal: ctl.signal,
      describe: (e) => {
        // The plan's limit: its dialog once; the rows say why too.
        if (!planShown && reportPlanError(e, ws)) planShown = true;
        return describeError(e).text;
      },
      onResult: (o, i) =>
        setRun((p) => {
          if (!p) return p;
          const outcomes = p.outcomes.slice();
          outcomes[i] = o;
          return { ...p, outcomes };
        }),
    });
    refreshNumbers(ws, qc);
    if (gone.current) {
      // Closed mid-run: nothing on screen any more to say how far it got.
      const s = bulkSummary(withUnsent(list, out));
      if (out.length) toast.info(t('tel.num.result', { done: s.done, failed: s.failed }));
      return;
    }
    // Finished, or «Остановить»: the rows it never reached are «не отправлен» (and go into the retry).
    setRun((p) => (p ? { ...p, outcomes: withUnsent(p.rows, p.outcomes), finished: true } : p));
  };

  const done = run ? sent(run) : [];
  const summary = bulkSummary(done);
  const retry = run?.finished ? retryPeople(done) : null;
  const footer = !q.data ? undefined : run ? (
    run.finished ? (
      <>
        {retry && retry.size > 0 ? (
          <Button
            variant="secondary"
            onClick={() => {
              // A new preview of just the failed ones: their numbers planned anew (taken ones skipped).
              setOnly(retry);
              setOverrides(new Map());
              setScope('all');
              setRun(null);
            }}
            data-testid="tel-bulk-retry"
          >
            {t('tel.num.retry', { n: retry.size })}
          </Button>
        ) : null}
        <Button onClick={close} data-testid="tel-bulk-done">
          {t('tel.num.done')}
        </Button>
      </>
    ) : (
      <Button variant="secondary" onClick={() => abort.current?.abort()} data-testid="tel-bulk-stop">
        {t('tel.num.stop')}
      </Button>
    )
  ) : pool.length === 0 ? (
    <Button onClick={close}>{t('tel.num.done')}</Button>
  ) : (
    <>
      <Button variant="secondary" onClick={close}>
        {t('common.cancel')}
      </Button>
      <Button disabled={ready.length === 0} onClick={() => void apply(ready)} data-testid="tel-bulk-apply">
        {plural('tel.num.apply', ready.length)}
      </Button>
    </>
  );

  return (
    // The body takes the focus on open, not the close box (its tooltip would sit over the preview and eat the first Esc).
    <Modal open onClose={close} title={t('tel.num.bulkTitle')} medium initialFocus="body" {...(footer ? { footer } : {})}>
      <div className="flex flex-col gap-4 pb-1" data-testid="tel-bulk" data-phase={run ? (run.finished ? 'done' : 'run') : 'preview'}>
        {!q.data ? (
          <div className="grid place-items-center py-8">
            <Spinner />
          </div>
        ) : run ? (
          <>
            <div className="flex flex-col gap-1.5" data-testid="tel-bulk-progress">
              <div className="h-1 overflow-hidden rounded-full bg-[var(--color-fill)]" aria-hidden>
                <div className="h-full rounded-full bg-accent transition-[width] duration-[var(--motion-fast)]" style={{ width: `${Math.round((100 * done.length) / Math.max(1, run.rows.length))}%` }} />
              </div>
              <span className={cx('text-caption', run.finished ? 'font-medium text-fg' : 'text-muted')} role="status" data-testid="tel-bulk-summary">
                {run.finished ? t('tel.num.result', { done: summary.done, failed: summary.failed }) : t('tel.num.applying', { done: done.length, total: run.rows.length })}
              </span>
            </div>
            <RunRows run={run} names={names} />
          </>
        ) : pool.length === 0 ? (
          <p className="py-2 text-body text-muted" data-testid="tel-bulk-nobody">
            {t('tel.num.nobody')}
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
              <label className="flex flex-col gap-1">
                <span className="text-caption font-medium text-muted">{t('tel.num.start')}</span>
                <Input
                  value={start}
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={6}
                  className="w-24! tabular-nums"
                  onChange={(e) => setStartAt(cleanNumber(e.target.value))}
                  aria-invalid={start.length < 2 ? true : undefined}
                  data-testid="tel-bulk-start"
                />
              </label>
              <div className="flex min-w-0 flex-col gap-1">
                <span className="text-caption font-medium text-muted">{t('tel.num.to')}</span>
                {sections.length > 1 && !only ? (
                  <Segmented
                    value={scope}
                    onChange={setScope}
                    label={t('tel.num.to')}
                    options={[
                      { value: 'all', label: t('tel.num.toAll', { n: pool.length }) },
                      { value: 'depts', label: t('tel.num.toDepts') },
                    ]}
                    testId="tel-bulk-scope"
                  />
                ) : (
                  <span className="flex h-7 items-center text-body mobile:min-h-11">{t('tel.num.toAll', { n: pool.length })}</span>
                )}
              </div>
            </div>
            {scope === 'depts' ? (
              <div className="flex flex-wrap gap-x-4 gap-y-1" data-testid="tel-bulk-depts">
                {sections.map((s) => {
                  const n = pool.filter((p) => p.departmentId === s.id).length;
                  return (
                    <Checkbox
                      key={s.id || 'none'}
                      checked={!off.has(s.id) && n > 0}
                      disabled={n === 0}
                      onChange={(on) =>
                        setOff((d) => {
                          const next = new Set(d);
                          if (on) next.delete(s.id);
                          else next.add(s.id);
                          return next;
                        })
                      }
                      label={`${s.name || t('tel.people.noDept')} (${n})`}
                    />
                  );
                })}
              </div>
            ) : null}
            <div className="flex flex-col">
              <div className="flex h-7 items-center gap-3 border-b border-line text-caption font-medium text-muted" aria-hidden>
                <span className="min-w-0 flex-1">{t('tel.num.colPerson')}</span>
                <span className="w-20 shrink-0">{t('tel.num.colNumber')}</span>
                <span className="w-28 shrink-0 mobile:hidden" />
              </div>
              <ul data-testid="tel-bulk-rows">
                {rows.map((r) => (
                  <PreviewRow
                    key={r.userId}
                    userId={r.userId}
                    name={names.get(r.userId) ?? r.userId}
                    number={r.number}
                    problem={r.problem}
                    onNumber={onNumber}
                  />
                ))}
              </ul>
            </div>
            <p className="text-caption text-faint">{t('tel.num.note')}</p>
          </>
        )}
      </div>
    </Modal>
  );
}

const PROBLEM: Record<NonNullable<BulkRow['problem']>, MessageKey> = {
  invalid: 'tel.num.digits',
  taken: 'tel.num.err.taken',
  duplicate: 'tel.num.err.duplicate',
  exhausted: 'tel.num.err.exhausted',
};

const PreviewRow = memo(function PreviewRow({ userId, name, number, problem, onNumber }: { userId: string; name: string; number: string; problem: BulkRow['problem']; onNumber: (userId: string, v: string) => void }): ReactNode {
  return (
    <li className="flex min-h-9 items-center gap-3 border-b border-[var(--color-card-line)] py-1 last:border-b-0 mobile:min-h-11" data-testid="tel-bulk-row" data-user={userId}>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body" title={name}>
          {name}
        </span>
        {/* Phone: the problem under the name, the field keeps its place. */}
        {problem ? <span className="hidden truncate text-caption text-danger-text mobile:block">{t(PROBLEM[problem])}</span> : null}
      </span>
      <Input
        value={number}
        inputMode="numeric"
        autoComplete="off"
        maxLength={6}
        aria-label={t('tel.num.field', { name })}
        aria-invalid={problem ? true : undefined}
        className="w-20! shrink-0 tabular-nums"
        onChange={(e) => onNumber(userId, e.target.value)}
        data-testid="tel-bulk-number"
      />
      <span className={cx('w-28 shrink-0 truncate text-caption mobile:hidden', problem ? 'text-danger-text' : 'text-muted')} data-testid="tel-bulk-problem">
        {problem ? t(PROBLEM[problem]) : ''}
      </span>
    </li>
  );
});

const FAIL: Record<Exclude<BulkFail, 'other'>, MessageKey> = {
  numberTaken: 'tel.num.err.taken',
  hasNumber: 'tel.num.err.hasNumber',
  invalid: 'tel.num.digits',
  notSent: 'tel.num.err.notSent',
};

/** The frozen rows of a run: each says what the server answered — nothing before it did. */
function RunRows({ run, names }: { run: Run; names: ReadonlyMap<string, string> }): ReactNode {
  return (
    <ul data-testid="tel-bulk-rows">
      {run.rows.map((r, i) => {
        const o = run.outcomes[i];
        const text = !o ? '…' : o.ok ? t('tel.num.ok') : o.reason === 'other' ? o.text : t(FAIL[o.reason]);
        return (
          <li
            key={r.userId}
            className="flex min-h-9 items-center gap-3 border-b border-[var(--color-card-line)] py-1 last:border-b-0 mobile:min-h-11"
            data-testid="tel-bulk-row"
            data-user={r.userId}
            data-state={!o ? 'pending' : o.ok ? 'ok' : 'failed'}
          >
            <span className="min-w-0 flex-1 truncate text-body">{names.get(r.userId) ?? r.userId}</span>
            <span className="w-14 shrink-0 text-body tabular-nums">{r.number}</span>
            <span className={cx('flex w-36 shrink-0 items-center gap-1 text-caption mobile:w-28', !o ? 'text-faint' : o.ok ? 'text-[var(--color-green-text)]' : 'text-danger-text')} title={text} data-testid="tel-bulk-status">
              {o?.ok ? <Check className="size-3.5 shrink-0" aria-hidden /> : null}
              <span className="min-w-0 truncate">{text}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

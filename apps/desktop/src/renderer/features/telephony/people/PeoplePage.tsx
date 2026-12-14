import type { Department } from '@calaba/protocol';
import { Hash, Search, SearchX } from 'lucide-react';
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Virtuoso } from 'react-virtuoso';
import { Bar } from '../../../components/Bar';
import { Button, Input, cx } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { useSession } from '../../../stores/session';
import { useTelephonyUi } from '../../../stores/telephonyUi';
import { useWorkspaces } from '../../../stores/workspaces';
import { GROUP_LABEL } from '../../shell/ColumnHeader';
import { BulkHost } from './BulkNumbers';
import { PhoneExtSheet, useMayEditNumbers } from './ExtensionEdit';
import { peopleItems, peopleKey, type PeopleItem } from './peopleList';
import { PeopleRow } from './PeopleRow';
import { SpareNumbers } from './SpareNumbers';

/**
 * «Телефония → Сотрудники» on the desktop (ADR-0193, CBF-314 C4): the `Bar` with the title, the
 * search «Имя или внутренний номер» and — for the administrator (CBF-314 R5) — «Раздать номера…»,
 * then everyone — me first, by department when there are any — in a virtual list of 44 px rows
 * (people/PeopleRow; the administrator edits a number in its row) and, at its foot, «Номера без
 * сотрудника и боты» (people/SpareNumbers).
 */
export function PeoplePage({ workspaceId }: { workspaceId: string; floating: boolean }): ReactNode {
  useLocale();
  const [q, setQ] = useState('');
  const admin = useMayEditNumbers(workspaceId);
  return (
    <section className="flex min-w-0 flex-1 flex-col" aria-label={t('tel.people')} data-testid="tel-people">
      <Bar className="gap-3 px-4">
        <h2 className="min-w-0 shrink-0 truncate text-headline font-semibold">{t('tel.people')}</h2>
        <div className="ml-auto w-64 min-w-32 shrink">
          <Input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onClear={() => setQ('')}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && q) {
                e.stopPropagation();
                setQ('');
              }
            }}
            icon={<Search aria-hidden />}
            placeholder={t('tel.people.search')}
            aria-label={t('tel.people.search')}
            autoComplete="off"
            spellCheck={false}
            data-testid="tel-people-search"
          />
        </div>
        {admin ? (
          <Button variant="secondary" size="sm" className="shrink-0" onClick={() => useTelephonyUi.getState().openBulk(true)} data-testid="tel-people-bulk">
            {t('tel.num.bulk')}
          </Button>
        ) : null}
      </Bar>
      <PeopleList ws={workspaceId} phone={false} q={q} />
    </section>
  );
}

const NO_DEPARTMENTS: Department[] = [];

interface ListContext {
  header: ReactNode;
  ws: string;
  admin: boolean;
  phone: boolean;
  searching: boolean;
}

/**
 * The list itself (desktop and the phone's «Сотрудники» segment). Re-renders only when somebody
 * comes, goes, is renamed, gets another number or department (one string key) or the search
 * changes — never on presence, voice, a call or a number's edit: those are each row's own
 * subscriptions. The administrator's parts (the hint with no numbers yet, the spare numbers at the
 * foot, the bulk dialog, the phone's number sheet) subscribe on their own.
 */
export function PeopleList({ ws, phone, q = '', header }: { ws: string; phone: boolean; q?: string; header?: ReactNode }): ReactNode {
  const locale = useLocale();
  const me = useSession((s) => s.me?.user?.id ?? '');
  const key = useWorkspaces((s) => peopleKey(s.byId[ws]?.members));
  const departments = useWorkspaces((s) => s.byId[ws]?.departments ?? NO_DEPARTMENTS);
  const admin = useMayEditNumbers(ws);
  // A row left in edit does not reopen (and grab the focus) on the next visit.
  useEffect(() => () => useTelephonyUi.getState().editExt(null), []);
  // Nobody has a number yet: the administrator's hint over the list (a boolean — flips once).
  const noNumbers = useWorkspaces((s) => admin && !Object.values(s.byId[ws]?.members ?? {}).some((m) => !!m.extension));
  const items = useMemo(
    () => peopleItems(Object.values(useWorkspaces.getState().byId[ws]?.members ?? {}), departments, locale, me, q),
    // key: the members' list as one string (the record itself changes on presence-free updates only, but read it fresh)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ws, key, departments, locale, me, q],
  );
  const hint = noNumbers && !q;
  const head = useMemo(
    () =>
      header || hint ? (
        <>
          {header}
          {hint ? <NumbersHint /> : null}
        </>
      ) : null,
    [header, hint],
  );
  const hasHeader = !!head;
  const components = useMemo(() => ({ Header: hasHeader ? HeaderSlot : undefined, Footer: ListFooter, EmptyPlaceholder: Empty }), [hasHeader]);
  const context = useMemo<ListContext>(() => ({ header: head, ws, admin, phone, searching: !!q.trim() }), [head, ws, admin, phone, q]);
  return (
    <>
      <Virtuoso<PeopleItem, ListContext>
        className="scrollbar-none min-h-0 flex-1"
        data={items}
        context={context}
        computeItemKey={(_, it) => it.id}
        itemContent={(_, it) => (it.kind === 'header' ? <SectionHeader name={it.name} phone={phone} /> : <PeopleRow ws={ws} userId={it.userId} self={it.self} phone={phone} admin={admin} />)}
        increaseViewportBy={{ top: 200, bottom: 400 }}
        components={components}
        data-testid="tel-people-list"
      />
      {admin ? <BulkHost ws={ws} /> : null}
      {admin && phone ? <PhoneExtSheet ws={ws} /> : null}
    </>
  );
}

const HeaderSlot = ({ context }: { context?: ListContext }): ReactNode => <>{context?.header}</>;

/**
 * The list's foot: the desktop administrator's «Номера без сотрудника и боты» (not while searching
 * people); the phone's «Сотрудники» has no FAB (PhoneTelephony) — a little air under the last row.
 */
const ListFooter = ({ context }: { context?: ListContext }): ReactNode =>
  context?.admin && !context.phone && !context.searching ? (
    <div className="pt-2">
      <SpareNumbers ws={context.ws} />
      <div className="h-3" />
    </div>
  ) : (
    <div className={context?.phone ? 'h-4' : 'h-3'} />
  );

/** «Раздайте сотрудникам короткие номера…» + «Раздать номера…» (the administrator, nobody has a number yet). */
function NumbersHint(): ReactNode {
  return (
    <div className="mx-3 mb-1 mt-2 flex items-center gap-3 rounded-[var(--radius-card)] bg-[var(--color-fill)] px-3 py-2.5 mobile:flex-col mobile:items-stretch" data-testid="tel-people-hint">
      <span className="flex min-w-0 flex-1 items-start gap-2.5">
        <Hash className="mt-0.5 size-4 shrink-0 text-accent-text" aria-hidden />
        <span className="min-w-0 text-body">{t('tel.num.hint')}</span>
      </span>
      <Button size="sm" className="shrink-0" onClick={() => useTelephonyUi.getState().openBulk(true)} data-testid="tel-people-hint-bulk">
        {t('tel.num.bulk')}
      </Button>
    </div>
  );
}

const SectionHeader = memo(function SectionHeader({ name, phone }: { name: string; phone: boolean }): ReactNode {
  return (
    <div className={cx('flex items-end', phone ? 'h-11 px-4 pb-1.5' : 'mt-1 h-7 px-4 pb-1')} data-testid="tel-people-group">
      <h3 className={cx('min-w-0 truncate', GROUP_LABEL)}>{name || t('tel.people.noDept')}</h3>
    </div>
  );
});

function Empty(): ReactNode {
  return (
    <div className="flex flex-col items-center gap-2 px-6 pb-8 pt-16 text-center" data-testid="tel-people-empty">
      <span className="grid size-14 place-items-center rounded-full bg-[var(--color-fill)] text-muted" aria-hidden>
        <SearchX className="size-7" strokeWidth={1.5} />
      </span>
      <p className="mt-1 text-headline font-semibold text-fg">{t('tel.people.empty')}</p>
    </div>
  );
}

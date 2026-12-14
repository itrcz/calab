import type { Department } from '@calaba/protocol';
import { Search, SearchX } from 'lucide-react';
import { memo, useMemo, useState, type ReactNode } from 'react';
import { Virtuoso } from 'react-virtuoso';
import { Bar } from '../../../components/Bar';
import { Input, cx } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { useSession } from '../../../stores/session';
import { useWorkspaces } from '../../../stores/workspaces';
import { GROUP_LABEL } from '../../shell/ColumnHeader';
import { peopleItems, peopleKey, type PeopleItem } from './peopleList';
import { PeopleRow } from './PeopleRow';

/**
 * «Телефония → Сотрудники» on the desktop (ADR-0193, CBF-314 C4): the `Bar` with the title and the
 * search «Имя или внутренний номер», then everyone — me first, by department when there are any —
 * in a virtual list of 44 px rows (people/PeopleRow). The admin's number editing in the row and
 * «Раздать номера…» come with CBF-314 R5.
 */
export function PeoplePage({ workspaceId }: { workspaceId: string; floating: boolean }): ReactNode {
  useLocale();
  const [q, setQ] = useState('');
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
      </Bar>
      <PeopleList ws={workspaceId} phone={false} q={q} />
    </section>
  );
}

const NO_DEPARTMENTS: Department[] = [];

/**
 * The list itself (desktop and the phone's «Сотрудники» segment). Re-renders only when somebody
 * comes, goes, is renamed, gets another number or department (one string key) or the search
 * changes — never on presence, voice or a call: those are each row's own subscriptions.
 */
export function PeopleList({ ws, phone, q = '', header }: { ws: string; phone: boolean; q?: string; header?: ReactNode }): ReactNode {
  const locale = useLocale();
  const me = useSession((s) => s.me?.user?.id ?? '');
  const key = useWorkspaces((s) => peopleKey(s.byId[ws]?.members));
  const departments = useWorkspaces((s) => s.byId[ws]?.departments ?? NO_DEPARTMENTS);
  const items = useMemo(
    () => peopleItems(Object.values(useWorkspaces.getState().byId[ws]?.members ?? {}), departments, locale, me, q),
    // key: the members' list as one string (the record itself changes on presence-free updates only, but read it fresh)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ws, key, departments, locale, me, q],
  );
  const hasHeader = !!header;
  const components = useMemo(() => ({ Header: hasHeader ? HeaderSlot : undefined, Footer: phone ? PhoneFooter : DesktopFooter, EmptyPlaceholder: Empty }), [hasHeader, phone]);
  const context = useMemo(() => ({ header }), [header]);
  return (
    <Virtuoso<PeopleItem, { header: ReactNode }>
      className="scrollbar-none min-h-0 flex-1"
      data={items}
      context={context}
      computeItemKey={(_, it) => it.id}
      itemContent={(_, it) => (it.kind === 'header' ? <SectionHeader name={it.name} phone={phone} /> : <PeopleRow ws={ws} userId={it.userId} self={it.self} phone={phone} />)}
      increaseViewportBy={{ top: 200, bottom: 400 }}
      components={components}
      data-testid="tel-people-list"
    />
  );
}

const HeaderSlot = ({ context }: { context?: { header: ReactNode } }): ReactNode => <>{context?.header}</>;
// The phone's FAB «Набор» floats over the list's end: the last row stays above it (56 + 32).
const PhoneFooter = (): ReactNode => <div className="h-[88px]" />;
const DesktopFooter = (): ReactNode => <div className="h-3" />;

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

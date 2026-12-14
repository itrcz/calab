import * as Dropdown from '../../components/radix/dropdown-menu';
import { WorkspaceRole } from '@calaba/protocol';
import { Check, ChevronDown, Ellipsis, ListFilter, Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { Button, IconButton, Input, Modal, Segmented, Switch, cx } from '../../components/ui';
import { t, useLocale } from '../../i18n';
import { haptics } from '../../lib/haptics';
import { menuBox, menuItem, menuLabel, menuSeparator } from '../shell/menu';
import { MemberPicker } from '../people/MemberPicker';
import { memberItems } from '../people/memberPickItems';
import { activeChips, useTelephonyUi, type Direction, type JournalFilter, type Period, type Scope } from '../../stores/telephonyUi';
import { memberName, useWorkspaces } from '../../stores/workspaces';
import { useMayReadAll } from './access';
import { JOURNAL_BAR_SEARCH_MIN } from './journalColumns';

/*
 * The filters of «Звонки» (ADR-0137 §6–§7, CBF-314 C2). Desktop — one bar: the chips «Все ·
 * Пропущенные · Входящие · Исходящие · С записью» (one of them; R6), then the set employee / period as chips with ×;
 * on the right «Мои | Все звонки» (VIEW_JOURNALS), the search pill (under 820 px of the bar — its
 * icon, the field opens on a click or «/») and «⋯»: «Сотрудник…» (VIEW_JOURNALS), «Период»,
 * «Сбросить фильтры». Phone — chips under the search (PhoneTelephony): «Все» · «Пропущенные» ·
 * «Мои ▾» (VIEW_JOURNALS) · the funnel (a centred card: «С записью», direction, period), the set
 * ones as chips with ×. The chips map onto segment + direction — one `filter` of the request.
 */

const DIRECTIONS: Direction[] = ['all', 'in', 'out'];
const PERIODS: Period[] = ['any', 'today', 'yesterday', 'week', 'month'];

const dirLabel = (d: Direction): string => t(d === 'in' ? 'tel.dir.in' : d === 'out' ? 'tel.dir.out' : 'tel.dir.all');
const periodLabel = (p: Period): string => t(`tel.period.${p}`);

/** «Мои» / «Все звонки» / the employee's name. */
function useScopeLabel(ws: string, scope: Scope): string {
  return useWorkspaces(() => (scope === 'mine' ? t('tel.scope.mine') : scope === 'all' ? t('tel.scope.all') : memberName(ws, scope.slice(5))));
}

export const setFilter = (patch: Partial<JournalFilter>): void => useTelephonyUi.getState().setFilter(patch);

/** The desktop chips: one kind of calls — the segment and the direction of the same request. */
type Kind = 'all' | 'missed' | 'in' | 'out' | 'recorded';
const KINDS: Kind[] = ['all', 'missed', 'in', 'out', 'recorded'];
const kindOf = (f: JournalFilter): Kind => (f.segment !== 'all' ? f.segment : f.direction);
const KIND_PATCH: Record<Kind, Partial<JournalFilter>> = {
  all: { segment: 'all', direction: 'all' },
  missed: { segment: 'missed', direction: 'all' },
  in: { segment: 'all', direction: 'in' },
  out: { segment: 'all', direction: 'out' },
  recorded: { segment: 'recorded', direction: 'all' },
};
const kindLabel = (k: Kind): string => (k === 'missed' ? t('tel.seg.missed') : k === 'recorded' ? t('tel.seg.recorded') : k === 'all' ? t('tel.seg.all') : dirLabel(k));

/**
 * A filter pill (desktop 28 px, phone 36 px with a 44 px target): `on` — the accent tint; `remove` —
 * a set filter, its × clears it (the whole pill is the target).
 */
function Pill({ on, phone, onClick, children, testId, label, role, remove = false }: { on: boolean; phone: boolean; onClick: () => void; children: ReactNode; testId: string; label?: string; role?: 'radio'; remove?: boolean }): ReactNode {
  return (
    <button
      type="button"
      role={role}
      aria-checked={role === 'radio' ? on : undefined}
      aria-label={label}
      onClick={() => {
        if (phone) haptics.select();
        onClick();
      }}
      className={cx(
        'flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full font-medium transition-colors duration-[var(--motion-fast)]',
        phone ? 'tap-hit h-9 px-3 text-control' : 'h-7 px-2.5 text-control',
        remove && (phone ? 'max-w-[220px] pr-2' : 'max-w-[200px] pr-1.5'),
        on ? 'bg-[color-mix(in_srgb,var(--color-accent)_16%,transparent)] text-accent-text' : 'bg-hover text-fg hover:bg-[var(--color-fill)]',
      )}
      data-testid={testId}
    >
      {remove ? <span className="min-w-0 truncate">{children}</span> : children}
      {remove ? <X className={cx('shrink-0', phone ? 'size-4' : 'size-3.5')} aria-hidden /> : null}
    </button>
  );
}

let focusSearch: (() => void) | null = null;
/** «/» in the journal: the search pill (opened first when folded). */
export const focusJournalSearch = (): void => focusSearch?.();

/** The desktop bar's controls (inside `<Bar>`: every control 28 px). */
export function DesktopFilters({ ws }: { ws: string }): ReactNode {
  useLocale();
  const kind = useTelephonyUi((s) => kindOf(s.filter));
  const scope = useTelephonyUi((s) => s.filter.scope);
  const period = useTelephonyUi((s) => s.filter.period);
  const q = useTelephonyUi((s) => s.filter.q);
  const all = useMayReadAll(ws);
  const scopeLabel = useScopeLabel(ws, scope);
  const [picking, setPicking] = useState(false);

  // The bar's width decides whether the search is a field or its icon (the chips keep their room).
  const box = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const apply = (): void => setNarrow(el.clientWidth < JOURNAL_BAR_SEARCH_MIN);
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    focusSearch = () => {
      setOpen(true);
      requestAnimationFrame(() => input.current?.focus());
    };
    return () => {
      focusSearch = null;
    };
  }, []);
  const field = !narrow || open || !!q;

  return (
    <div ref={box} className="flex min-w-0 flex-1 items-center gap-2 px-3" data-testid="tel-filters">
      <div className="scrollbar-none flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        <div role="radiogroup" aria-label={t('tel.seg.label')} className="flex shrink-0 items-center gap-1" data-testid="tel-kinds">
          {KINDS.map((k) => (
            <Pill key={k} role="radio" on={kind === k} phone={false} onClick={() => setFilter(KIND_PATCH[k])} testId={`tel-chip-kind-${k}`}>
              {kindLabel(k)}
            </Pill>
          ))}
        </div>
        {scope.startsWith('user:') ? (
          <Pill on remove phone={false} onClick={() => setFilter({ scope: 'all' })} label={t('tel.chip.remove', { name: scopeLabel })} testId="tel-chip-scope">
            {scopeLabel}
          </Pill>
        ) : null}
        {period !== 'any' ? (
          <Pill on remove phone={false} onClick={() => setFilter({ period: 'any' })} label={t('tel.chip.remove', { name: periodLabel(period) })} testId="tel-chip-period">
            {periodLabel(period)}
          </Pill>
        ) : null}
      </div>
      {all ? (
        <Segmented
          value={scope === 'mine' ? 'mine' : 'all'}
          onChange={(v) => setFilter({ scope: v })}
          label={t('tel.scope.label')}
          options={[
            { value: 'mine', label: t('tel.scope.mine') },
            { value: 'all', label: t('tel.scope.all') },
          ]}
          testId="tel-scope"
        />
      ) : null}
      {field ? (
        <SearchField
          className={narrow ? 'w-44 shrink-0' : 'w-56 min-w-36 shrink'}
          inputRef={input}
          onBlur={() => {
            if (!useTelephonyUi.getState().filter.q) setOpen(false);
          }}
        />
      ) : (
        <IconButton label={t('tel.search')} shortcut="/" onClick={() => focusJournalSearch()} data-testid="tel-search-open">
          <Search className="size-4" aria-hidden />
        </IconButton>
      )}
      <span className="relative flex">
        <Dropdown.Root modal={false}>
          <Dropdown.Trigger asChild>
            <IconButton label={t('tel.filters.more')} className="data-[state=open]:bg-hover" data-testid="tel-more">
              <Ellipsis className="size-4" aria-hidden />
            </IconButton>
          </Dropdown.Trigger>
          <Dropdown.Portal>
            <Dropdown.Content className={cx(menuBox, 'w-56')} sideOffset={4} align="end" collisionPadding={16} data-testid="tel-more-menu">
              {all ? (
                <>
                  <Dropdown.Item className={menuItem} onSelect={() => setPicking(true)} data-testid="tel-scope-user">
                    <span className="min-w-0 flex-1 truncate">{t('tel.filters.employee')}</span>
                    {scope.startsWith('user:') ? <Check className="size-4 shrink-0" aria-hidden /> : null}
                  </Dropdown.Item>
                  <Dropdown.Separator className={menuSeparator} />
                </>
              ) : null}
              <Dropdown.Label className={menuLabel}>{t('tel.period.label')}</Dropdown.Label>
              <Dropdown.RadioGroup value={period} onValueChange={(v) => setFilter({ period: v as Period })}>
                {PERIODS.map((p) => (
                  <Dropdown.RadioItem key={p} value={p} className={menuItem} data-testid={`tel-period-${p}`}>
                    <span className="min-w-0 flex-1 truncate">{periodLabel(p)}</span>
                    {p === period ? <Check className="size-4 shrink-0" aria-hidden /> : null}
                  </Dropdown.RadioItem>
                ))}
              </Dropdown.RadioGroup>
              <Dropdown.Separator className={menuSeparator} />
              <Dropdown.Item className={menuItem} onSelect={() => useTelephonyUi.getState().resetFilter()} data-testid="tel-filters-reset">
                {t('tel.filters.reset')}
              </Dropdown.Item>
            </Dropdown.Content>
          </Dropdown.Portal>
        </Dropdown.Root>
        {all ? <EmployeePicker ws={ws} open={picking} onOpenChange={setPicking} /> : null}
      </span>
    </div>
  );
}

function ScopeItems({ scope, onPick }: { scope: Scope; onPick: () => void }): ReactNode {
  const item = (v: 'mine' | 'all', text: string): ReactNode => (
    <Dropdown.Item key={v} className={menuItem} onSelect={() => setFilter({ scope: v })} data-testid={`tel-scope-${v}`}>
      <span className="min-w-0 flex-1 truncate">{text}</span>
      {scope === v ? <Check className="size-4 shrink-0" aria-hidden /> : null}
    </Dropdown.Item>
  );
  return (
    <>
      {item('mine', t('tel.scope.mine'))}
      {item('all', t('tel.scope.all'))}
      <Dropdown.Item className={menuItem} onSelect={onPick} data-testid="tel-scope-user">
        <span className="min-w-0 flex-1 truncate">{t('tel.scope.user')}</span>
        {scope.startsWith('user:') ? <Check className="size-4 shrink-0" aria-hidden /> : null}
      </Dropdown.Item>
    </>
  );
}

/** «Сотрудник…»: the members of the workspace (no guests, no bots). The anchor sits under its trigger. */
function EmployeePicker({ ws, open, onOpenChange }: { ws: string; open: boolean; onOpenChange: (o: boolean) => void }): ReactNode {
  const members = useWorkspaces((s) => s.byId[ws]?.members);
  const roles = useWorkspaces((s) => s.byId[ws]?.roles);
  const groups = useMemo(() => {
    if (!open || !members) return [];
    const list = Object.values(members).filter((m) => m.role !== WorkspaceRole.GUEST && !m.user?.isBot);
    return [{ id: 'members', label: '', items: memberItems(list, { roles: roles ?? [] }) }];
  }, [open, members, roles]);
  return (
    <MemberPicker
      open={open}
      onOpenChange={onOpenChange}
      groups={groups}
      onSelect={(it) => {
        if (it.kind === 'member') setFilter({ scope: `user:${it.userId}` });
        onOpenChange(false);
      }}
      placeholder={t('picker.searchPeople')}
      label={t('tel.scope.user')}
      testId="tel-scope-picker"
    >
      <span aria-hidden className="pointer-events-none absolute bottom-0 right-0 size-px" />
    </MemberPicker>
  );
}

/** The search pill: digits of a number, names and companies of contacts. */
export function SearchField({ className, phone = false, trailing, inputRef, onBlur }: { className?: string; phone?: boolean; trailing?: ReactNode; inputRef?: Ref<HTMLInputElement>; onBlur?: () => void }): ReactNode {
  const q = useTelephonyUi((s) => s.filter.q);
  return (
    <div className={cx('relative flex min-w-0 items-center', className)}>
      <Input
        ref={inputRef}
        type="search"
        inputMode="search"
        value={q}
        onChange={(e) => setFilter({ q: e.target.value })}
        onBlur={onBlur}
        onKeyDown={(e) => {
          // Esc in the field: out of it (the list takes the keys again), the text stays.
          if (e.key === 'Escape' && !phone) {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
        placeholder={t('tel.search')}
        aria-label={t('tel.search')}
        icon={<Search aria-hidden />}
        className={cx(phone && 'bg-hover shadow-none border-transparent', trailing ? 'pr-12' : q ? 'pr-8' : undefined)}
        data-testid="tel-search"
      />
      {q && !trailing ? (
        <button type="button" className="tap-hit absolute right-1 grid size-6 place-items-center rounded-full text-muted hover:text-fg" aria-label={t('tel.searchClear')} onClick={() => setFilter({ q: '' })}>
          <X className="size-3.5" aria-hidden />
        </button>
      ) : null}
      {trailing ? <span className="absolute right-0 flex items-center">{trailing}</span> : null}
    </div>
  );
}

// ---------------------------------------------------------------- phone

type PhoneChip = 'recorded' | 'direction' | 'period';
/** The phone's set filters (the scope is on «Мои ▾» itself, not a chip). */
const phoneChips = (f: JournalFilter): PhoneChip[] => activeChips(f).filter((c): c is PhoneChip => c !== 'scope');
const phoneChipLabel = (c: PhoneChip, f: JournalFilter): string => (c === 'recorded' ? t('tel.seg.recorded') : c === 'direction' ? dirLabel(f.direction) : periodLabel(f.period));
const PHONE_CHIP_CLEAR: Record<PhoneChip, Partial<JournalFilter>> = { recorded: { segment: 'all' }, direction: { direction: 'all' }, period: { period: 'any' } };

/**
 * The phone's chips of «Звонки» (CBF-314 C2 «Телефон») under the search, scrolling
 * sideways when they do not fit: «Все» · «Пропущенные» (one of them; no count — the journal on
 * screen marks the missed calls seen, the tab's badge carries it, ADR-0193) · «Мои ▾»
 * (VIEW_JOURNALS: Мои / Все звонки / Сотрудник…). The funnel stays fixed beside them (FilterButton).
 */
export function PhoneCallsChips({ ws }: { ws: string }): ReactNode {
  useLocale();
  const segment = useTelephonyUi((s) => s.filter.segment);
  const all = useMayReadAll(ws);
  return (
    <div className="scrollbar-none flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1.5 pl-3 pr-1" data-testid="tel-chips-row">
      <div role="radiogroup" aria-label={t('tel.seg.label')} className="flex shrink-0 items-center gap-1.5">
        <Pill role="radio" phone on={segment === 'all'} onClick={() => setFilter({ segment: 'all' })} testId="tel-chip-seg-all">
          {t('tel.seg.all')}
        </Pill>
        <Pill role="radio" phone on={segment === 'missed'} onClick={() => setFilter({ segment: 'missed' })} testId="tel-chip-seg-missed">
          {t('tel.seg.missed')}
        </Pill>
      </div>
      {all ? <PhoneScopeChip ws={ws} /> : null}
    </div>
  );
}

/**
 * The set direction and period as chips with × under the chips row: always seen, never pushed out
 * of a row that scrolls sideways.
 */
export function PhoneSetChips(): ReactNode {
  useLocale();
  const f = useTelephonyUi((s) => s.filter);
  const set = phoneChips(f);
  if (!set.length) return null;
  return (
    <ul className="scrollbar-none flex shrink-0 gap-2 overflow-x-auto px-3 pb-2" aria-label={t('tel.filters')} data-testid="tel-chips">
      {set.map((c) => (
        <li key={c} className="flex shrink-0">
          <Pill on remove phone onClick={() => setFilter(PHONE_CHIP_CLEAR[c])} label={t('tel.chip.remove', { name: phoneChipLabel(c, f) })} testId={`tel-chip-${c}`}>
            {phoneChipLabel(c, f)}
          </Pill>
        </li>
      ))}
    </ul>
  );
}

/** «Мои ▾» on the phone: Мои / Все звонки / Сотрудник… (a centred card, lib/phoneMenus). */
function PhoneScopeChip({ ws }: { ws: string }): ReactNode {
  const scope = useTelephonyUi((s) => s.filter.scope);
  const label = useScopeLabel(ws, scope);
  const [picking, setPicking] = useState(false);
  return (
    <span className="relative flex shrink-0">
      <Dropdown.Root modal={false}>
        <Dropdown.Trigger asChild>
          <button
            type="button"
            aria-label={`${t('tel.scope.label')}: ${label}`}
            className={cx(
              'tap-hit flex h-9 max-w-[200px] shrink-0 items-center gap-1 rounded-full pl-3.5 pr-2.5 text-control font-medium',
              scope !== 'mine' ? 'bg-[color-mix(in_srgb,var(--color-accent)_16%,transparent)] text-accent-text' : 'bg-hover text-fg',
            )}
            data-testid="tel-chip-scope"
          >
            <span className="min-w-0 truncate">{label}</span>
            <ChevronDown className="size-4 shrink-0 opacity-70" aria-hidden />
          </button>
        </Dropdown.Trigger>
        <Dropdown.Portal>
          <Dropdown.Content className={cx(menuBox, 'w-60')} sideOffset={4} align="start" collisionPadding={16}>
            <Dropdown.Label className={menuLabel}>{t('tel.scope.label')}</Dropdown.Label>
            <ScopeItems scope={scope} onPick={() => setPicking(true)} />
          </Dropdown.Content>
        </Dropdown.Portal>
      </Dropdown.Root>
      <EmployeePicker ws={ws} open={picking} onOpenChange={setPicking} />
    </span>
  );
}

/** The funnel: the card with «С записью», the direction and the period (the count of those set). */
export function FilterButton({ onOpen }: { onOpen: () => void }): ReactNode {
  const count = useTelephonyUi((s) => phoneChips(s.filter).length);
  return (
    <IconButton tip={false} label={count ? t('tel.filtersOn', { n: count }) : t('tel.filters')} onClick={onOpen} className={cx('size-11 shrink-0 rounded-full', count ? 'text-accent-text' : 'text-muted')} data-testid="tel-filter-open">
      <ListFilter className="size-5" aria-hidden />
    </IconButton>
  );
}

/**
 * The centred card of the phone's filters: «С записью» (one filter of the request with «Пропущенные»
 * and the direction: it takes the place of either), direction, period; «Сбросить» at the bottom.
 */
export function FilterCard({ open, onClose }: { ws: string; open: boolean; onClose: () => void }): ReactNode {
  const f = useTelephonyUi((s) => s.filter);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('tel.filters')}
      footer={
        <div className="flex w-full flex-col gap-2">
          <Button onClick={onClose} className="w-full" data-testid="tel-filter-done">
            {t('tel.filters.done')}
          </Button>
          <Button
            variant="secondary"
            className="w-full"
            disabled={phoneChips(f).length === 0}
            onClick={() => {
              setFilter({ segment: f.segment === 'recorded' ? 'all' : f.segment, direction: 'all', period: 'any' });
              haptics.select();
            }}
            data-testid="tel-filter-reset"
          >
            {t('tel.filters.reset')}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4" data-testid="tel-filter-card">
        <div className="rounded-[var(--radius-card)] bg-[var(--color-card)] px-3" data-testid="tel-filter-recorded">
          <Switch checked={f.segment === 'recorded'} onChange={(on) => setFilter({ segment: on ? 'recorded' : 'all', direction: 'all' })} label={t('tel.filters.recorded')} />
        </div>
        {f.segment === 'all' ? <Radio label={t('tel.dir.label')} value={f.direction} options={DIRECTIONS.map((d) => ({ value: d, label: dirLabel(d) }))} onChange={(v) => setFilter({ direction: v })} /> : null}
        <Radio label={t('tel.period.label')} value={f.period} options={PERIODS.map((p) => ({ value: p, label: periodLabel(p) }))} onChange={(v) => setFilter({ period: v })} />
      </div>
    </Modal>
  );
}

/** A radio group of the card: rows 44 px, the check on the right (iOS settings). */
function Radio<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void }): ReactNode {
  return (
    <fieldset className="flex flex-col">
      <legend className="pb-1 text-caption font-semibold text-muted">{label}</legend>
      <div role="radiogroup" aria-label={label} className="flex flex-col overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-card)]">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={o.value === value}
            onClick={() => {
              if (o.value !== value) haptics.select();
              onChange(o.value);
            }}
            className="flex min-h-11 items-center gap-2 border-b border-[var(--color-card-line)] px-3 text-left text-list last:border-b-0"
          >
            <span className="min-w-0 flex-1 truncate">{o.label}</span>
            {o.value === value ? <Check className="size-5 shrink-0 text-accent-text" aria-hidden /> : null}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

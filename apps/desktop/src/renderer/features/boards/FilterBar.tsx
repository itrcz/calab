import * as Dropdown from '../../components/radix/dropdown-menu';
import * as Popover from '../../components/radix/popover';
import { TaskField, TaskOp, WorkspaceRole, type Board, type Task, type WorkspaceMember } from '@calaba/protocol';
import { ArrowLeft, Check, ChevronDown, CircleSlash, Link2, Plus, Rocket, UserX, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Avatar } from '../../components/Avatar';
import { PickerPanel } from '../../components/picker/Picker';
import { PICKER_DEBOUNCE_MS, type PickerGroup } from '../../components/picker/pickerModel';
import { Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { FORMER, addCond, countConds, quickOn, removeCond, resolveDay, setCond, toggleQuick, toggleValue, type Cond, type FilterState } from '../../lib/boards/filter';
import { estimateName, fieldOff, scaleValues } from '../../lib/boards/features';
import { APPROVAL_VALUES, DATE_PRESETS, FILTER_FIELDS, RELATION_VALUES, fieldDef, fieldInScope, opLabel, opNeedsValue, type FieldDef, type FieldScope } from '../../lib/boards/filterFields';
import { releaseLabel, releasesOf, type ReleaseItem } from '../../lib/boards/releases';
import { fitLabels } from '../../lib/boards/labelsFit';
import { sortedProjects } from '../../lib/boards/projects';
import { ProjectIcon } from './ProjectIcon';
import { autoFocusAllowed } from '../../lib/mobile';
import { useBoards, workspaceBoards } from '../../stores/boards';
import { prefsOf, useBoardsUi } from '../../stores/boardsUi';
import { useWorkspaces } from '../../stores/workspaces';
import { nameOf } from '../people/members';
import { menuBox, menuItem } from '../shell/menu';
import type { Choice } from './menus';
import { useToday } from './menus';
import { useMatchCtx } from './useBoardView';
import { Dot, PRIORITIES, PRIORITY_LABEL, PriorityIcon, STATUS_TYPES, STATUS_TYPE_LABEL, STATUS_TYPE_TOKEN, StatusIcon, formatDue } from './visuals';

/**
 * The universal filter (ADR-0042 §3/§5, owner: «фильтры разные обязательно нужны, можно как-то
 * универсально»; Linear «Add Filter»): «Фильтр» (F) opens the field list with a search, a field
 * opens its values (checkboxes, presets, text); applied conditions are chips «Поле · операция ·
 * значения» — a click on the operation switches it, on the values re-opens them, × removes;
 * «все условия / любое», «Ждут моего согласования» as a toggle at the top. Built from the field
 * registry (lib/boards/filterFields.ts): a new field needs no code here unless it is a new kind.
 */
export function useFilter(boardId: string): [FilterState, (f: FilterState) => void] {
  const filter = useBoardsUi((s) => prefsOf(s, boardId).filter);
  const set = (f: FilterState): void => useBoardsUi.getState().setPrefs(boardId, { filter: f });
  return [filter, set];
}

// ------------------------------------------------------------------ values of a field

const NO_BOARDS: string[] = [];

interface ValueChoice extends Choice {
  value: string;
  /** Picking it sets this op too (EMPTY «Без исполнителя», presets). */
  op?: TaskOp;
}

function useValueChoices(def: FieldDef, board: Board | undefined, workspaceId: string, cond: Cond | null, noMe: boolean): ValueChoice[] {
  const members = useWorkspaces((s) => s.byId[workspaceId]?.members);
  const today = useToday();
  // «Доска» (ADR-0139): the workspace's boards, as primitives (id, emoji, name).
  const boards = useBoards(useShallow((s) => (def.kind === 'board' ? workspaceBoards(s.boards, workspaceId).map((b) => `${b.id}\u0000${b.emoji || '📋'}\u0000${b.name}`) : NO_BOARDS)));
  // «Родитель» (CBF-230): the board's loaded tasks, as primitives (id, "KEY title").
  const tasks = useBoards(useShallow((s) => (def.kind === 'task' ? taskLabels(boardTasks(s.tasks, board?.id)) : NO_BOARDS)));
  return useMemo(() => choicesOf(def, board, members, today, noMe, boards, tasks, cond), [def, board, members, today, noMe, boards, tasks, cond]);
}

/** Task rows as the «Родитель» picker knows them: "id\0KEY title" (the key first: it sorts and searches well). */
function taskLabels(list: readonly Task[]): string[] {
  return list.map((t) => `${t.id}\u0000${t.key} ${t.title}`);
}

/**
 * The values of one field; `cond` fills the checkboxes of an edited condition (`null` = none
 * checked, the search over all values). Pure.
 */
function choicesOf(def: FieldDef, board: Board | undefined, members: Record<string, WorkspaceMember> | undefined, today: string, noMe: boolean, boards: readonly string[], tasks: readonly string[], cond: Cond | null = null): ValueChoice[] {
  const on = (v: string): boolean => !!cond?.values.includes(v);
  const c = (value: string, label: string, icon?: ReactNode, op?: TaskOp): ValueChoice => ({ id: `${op ?? ''}:${value}`, value, label, search: [label], ...(icon ? { icon } : {}), checked: op !== undefined ? cond?.op === op : on(value), ...(op !== undefined ? { op } : {}) });
  switch (def.kind) {
    case 'status':
      return [...(board?.statuses ?? [])].sort((a, b) => a.position - b.position).map((s) => c(s.id, s.name, <StatusIcon type={s.type} color={s.color} icon={s.icon} />));
    case 'board':
      return boards.map((x) => {
        const [id = '', emoji = '', name = ''] = x.split('\u0000');
        return c(id, name, <span className="text-[14px] leading-none">{emoji}</span>);
      });
    case 'statusType':
      return STATUS_TYPES.map((ty) => c(STATUS_TYPE_TOKEN[ty] ?? '', t(STATUS_TYPE_LABEL[ty] ?? 'boards.type.unstarted'), <StatusIcon type={ty} color={0x8e8e93} />));
    case 'user': {
      const list = Object.values(members ?? {}).filter((m) => m.user && m.role !== WorkspaceRole.GUEST);
      const people = list
        .sort((a, b) => nameOf(a).localeCompare(nameOf(b)))
        .map((m) => c(m.user?.id ?? '', nameOf(m), <Avatar userId={m.user?.id ?? ''} name={nameOf(m)} {...(m.user?.avatarFileId ? { fileId: m.user.avatarFileId } : {})} size={20} />));
      const extra = def.field === TaskField.ASSIGNEE || def.field === TaskField.LEAD ? [c('', t('boards.noAssignee'), <CircleSlash className="size-4 text-muted" />, TaskOp.EMPTY)] : [];
      // ADR-0097 §4: what to hand out after someone left.
      if (def.field === TaskField.ASSIGNEE) extra.push(c(FORMER, t('former.filterValue'), <UserX className="size-4 text-muted" />));
      return [...(noMe ? [] : [c('me', t('boards.me'))]), ...extra, ...people];
    }
    case 'priority':
      return PRIORITIES.map((p) => c(String(p), t(PRIORITY_LABEL[p] ?? 'boards.prio.none'), <PriorityIcon priority={p} />));
    case 'label':
      return [c('', t('boards.noLabels'), <CircleSlash className="size-4 text-muted" />, TaskOp.EMPTY), ...[...(board?.labels ?? [])].sort((a, b) => a.position - b.position).map((l) => c(l.id, l.name, <Dot color={l.color} />))];
    case 'milestone':
      return [c('', t('boards.noMilestone'), <CircleSlash className="size-4 text-muted" />, TaskOp.EMPTY), ...(board?.milestones ?? []).map((m) => c(m.id, m.name))];
    case 'project':
      return [c('', t('boards.noProject'), <CircleSlash className="size-4 text-muted" />, TaskOp.EMPTY), ...sortedProjects(board?.projects).map((p) => c(p.id, p.name, <ProjectIcon status={p.status} />))];
    case 'release':
      return [c('', t('boards.noRelease'), <CircleSlash className="size-4 text-muted" />, TaskOp.EMPTY), ...boardReleases(board?.id).map((r) => c(r.id, releaseLabel(r), <Rocket className="size-4 text-muted" />))];
    case 'relation':
      // «Есть связи» / «Без связей»: the server knows RELATION EMPTY / NOT_EMPTY.
      return [...RELATION_VALUES.map((r) => c(r, t(`boards.rel.${r}` as 'boards.rel.blocks'))), c('', t('boards.rel.any'), <Link2 className="size-4 text-muted" />, TaskOp.NOT_EMPTY), c('', t('boards.rel.none'), <CircleSlash className="size-4 text-muted" />, TaskOp.EMPTY)];
    case 'task': {
      // «Родитель»: a task of the board.
      const parents = tasks.map((x) => {
        const [id = '', label = ''] = x.split('\u0000');
        return c(id, label);
      });
      return [c('', t('boards.hasParent'), undefined, TaskOp.NOT_EMPTY), c('', t('boards.noParent'), undefined, TaskOp.EMPTY), ...parents];
    }
    case 'number':
      return [...scaleValues(board?.estimateScale).map((n) => c(String(n), `> ${estimateName(n, board?.estimateScale)}`, undefined, TaskOp.GT)), c('', t('boards.noEstimate'), undefined, TaskOp.EMPTY)];
    case 'bool':
      return [c('true', t('boards.yes')), c('false', t('boards.no'))];
    case 'approval':
      return APPROVAL_VALUES.map((a) => c(a.value, t(a.label)));
    case 'date':
      return [
        c('today', t('boards.date.overdue'), undefined, TaskOp.BEFORE),
        c('week_end', t('boards.date.dueThisWeek'), undefined, TaskOp.BEFORE),
        c('+7d', t('boards.date.next7'), undefined, TaskOp.BEFORE),
        c('month_end', t('boards.date.dueThisMonth'), undefined, TaskOp.BEFORE),
        c('today', t('boards.date.fromToday'), undefined, TaskOp.AFTER),
        c('', t('boards.date.none'), undefined, TaskOp.EMPTY),
        c('', t('boards.date.any'), undefined, TaskOp.NOT_EMPTY),
      ].map((x, i) => ({ ...x, id: `${i}` }));
    case 'datetime':
      // Instants go to the server as from / to: relative presets are frozen to dates at pick time.
      return DATE_PRESETS.filter((p) => p.value.startsWith('-')).map((p, i) => ({ ...c(resolveDay(p.value, today), t(p.label), undefined, TaskOp.AFTER), id: `d${i}` }));
    default:
      return [];
  }
}

/** The releases the board's loaded tasks know (board task #101), newest first; read when a menu or a chip renders. */
function boardReleases(boardId: string | undefined): ReleaseItem[] {
  if (!boardId) return [];
  const tasks = useBoards.getState().tasks;
  return releasesOf(Object.values(tasks).filter((x) => x.boardId === boardId));
}

/** The board's loaded, not archived tasks, by number: the «Родитель» values and the counter base. */
function boardTasks(tasks: Record<string, Task> | null | undefined, boardId: string | undefined): Task[] {
  if (!tasks || !boardId) return [];
  return Object.values(tasks).filter((x) => x.boardId === boardId && !x.archivedAt).sort((a, b) => a.number - b.number);
}

/** The values list of one field; `onChange` receives the edited condition. */
function ValuePanel({ def, board, workspaceId, cond, onChange, onBack, noMe = false }: { def: FieldDef; board: Board | undefined; workspaceId: string; cond: Cond | null; onChange: (c: Cond) => void; onBack?: () => void; noMe?: boolean }): ReactNode {
  const choices = useValueChoices(def, board, workspaceId, cond, noMe);
  const [text, setText] = useState(cond?.field === TaskField.TEXT ? (cond.values[0] ?? '') : '');
  const input = useRef<HTMLInputElement>(null);
  const base: Cond = cond ?? { field: def.field, op: def.op, values: [] };
  if (def.kind === 'text') {
    return (
      <div className="flex flex-col gap-2 p-1">
        {onBack ? <BackRow def={def} onBack={onBack} /> : null}
        <input
          ref={input}
          autoFocus={autoFocusAllowed()}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter' && text.trim()) onChange({ ...base, op: TaskOp.CONTAINS, values: [text.trim()] });
          }}
          placeholder={t('boards.textPlaceholder')}
          className="selectable h-8 w-full rounded-[var(--radius-control)] border border-line bg-elev px-2.5 text-body outline-none focus-visible:border-accent"
          data-testid="filter-text"
        />
      </div>
    );
  }
  const groups: Array<PickerGroup<ValueChoice>> = [{ id: 'v', label: '', items: choices }];
  return (
    <div className="flex min-h-0 flex-col gap-1">
      {onBack ? <BackRow def={def} onBack={onBack} /> : null}
      <PickerPanel<ValueChoice>
        groups={groups}
        placeholder={t(def.label)}
        label={t(def.label)}
        height={300}
        onSelect={(c) => {
          if (c.op !== undefined) {
            onChange({ ...base, op: c.op, values: c.value ? [c.value] : [] });
            return;
          }
          // A plain value: back to the field's default op after an EMPTY / NOT_EMPTY choice.
          const op = opNeedsValue(base.op) ? base.op : def.op;
          onChange(toggleValue({ ...base, op, values: opNeedsValue(base.op) ? base.values : [] }, c.value));
        }}
        renderItem={(c, active) => (
          <>
            {c.icon ? <span className="grid size-5 shrink-0 place-items-center">{c.icon}</span> : null}
            <span className="min-w-0 flex-1 truncate">{c.label}</span>
            <span className={cx('grid size-4 shrink-0 place-items-center rounded-[4px] border', c.checked ? 'border-transparent bg-accent-strong text-accent-fg' : active ? 'border-current' : 'border-[var(--color-fill-hover)]')}>
              {c.checked ? <Check className="size-3" aria-hidden /> : null}
            </span>
          </>
        )}
        testId="filter-values"
      />
    </div>
  );
}

function BackRow({ def, onBack }: { def: FieldDef; onBack: () => void }): ReactNode {
  const Icon = def.icon;
  return (
    <button type="button" onClick={onBack} className="flex h-7 items-center gap-2 rounded-[var(--radius-row)] px-1.5 text-caption font-medium text-muted hover:bg-hover hover:text-fg">
      <ArrowLeft className="size-3.5" aria-hidden />
      <Icon className="size-3.5" aria-hidden />
      {t(def.label)}
    </button>
  );
}

// ------------------------------------------------------------------ «Фильтр» button

interface FieldChoice extends Choice {
  def: FieldDef;
}

/** A hit of the «Добавить фильтр» search over all values (CBF-230): `count` = loaded board tasks passing it. */
interface ValueHit extends FieldChoice {
  value: string;
  /** Picking it sets this op too (EMPTY «Без связей», GT, date presets). */
  op?: TaskOp;
  count: number;
}

/**
 * «+ Условие» (F, CBF-263 ADR-0185): the work row's entry into the universal filter — the field
 * list, then the chosen field's values. A quiet pill; `labelClassName` hides the label in a narrow
 * header (`hidden @[560px]:inline`) while the phone keeps it (`inline`).
 */
export function AddCondition({ boardId, workspaceId, lockedField, labelClassName }: { boardId: string; workspaceId: string; lockedField?: TaskField | undefined; labelClassName: string }): ReactNode {
  const open = useBoardsUi((s) => s.filterOpen);
  const setOpen = useBoardsUi((s) => s.setFilterOpen);
  const board = useBoards((s) => s.boards[boardId]);
  const [filter, setFilter] = useFilter(boardId);
  return (
    <FilterPopover board={board} workspaceId={workspaceId} filter={filter} setFilter={setFilter} open={open} setOpen={setOpen} label={t('boards.filter')} approval scope="board" lockedField={lockedField}>
      <Tip label={t('boards.addCondition')} shortcut="F">
        <Popover.Trigger asChild>
          <button
            type="button"
            aria-label={t('boards.addCondition')}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-control text-muted hover:bg-hover hover:text-fg data-[state=open]:bg-active data-[state=open]:text-fg"
            data-testid="filter-button"
          >
            <Plus className="size-3.5" aria-hidden />
            <span className={labelClassName}>{t('boards.addCondition')}</span>
          </button>
        </Popover.Trigger>
      </Tip>
    </FilterPopover>
  );
}

/** The small count dot on a header icon whose menu has something applied. */
export function CountBadge({ n }: { n: number }): ReactNode {
  if (n <= 0) return null;
  return (
    <span className="pointer-events-none absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent-strong px-1 text-[10px] font-semibold leading-none text-accent-fg" data-testid="filter-count">
      {n}
    </span>
  );
}

/**
 * The field list → values popover over any filter value (the board's filter, a rule's «Если»
 * block, ADR-0060 §6). A query in «Добавить фильтр» searches all values of all fields at once,
 * each with its counter; picking a value applies it (CBF-230). `children` holds the
 * `Popover.Trigger`. `noMe`: no «Я» among people (a rule has no viewer).
 */
export function FilterPopover({
  board,
  workspaceId,
  filter,
  setFilter,
  open,
  setOpen,
  label,
  noMe = false,
  approval = false,
  scope = 'rule',
  lockedField,
  children,
}: {
  board: Board | undefined;
  workspaceId: string;
  filter: FilterState;
  setFilter: (f: FilterState) => void;
  open: boolean;
  setOpen: (v: boolean) => void;
  label: string;
  noMe?: boolean;
  /** The board's «Ждут моего согласования» toggle above the field list. */
  approval?: boolean;
  /** Which fields are offered (lib/boards/filterFields.ts `fieldInScope`); across boards `board` is the one chosen board, if any. */
  scope?: FieldScope;
  /** A condition on this field is already fixed by the screen (the project screen's «Проект»): the field is not offered. */
  lockedField?: TaskField | undefined;
  children: ReactNode;
}): ReactNode {
  const [field, setField] = useState<TaskField | null>(null);
  const [index, setIndex] = useState<number>(-1);
  const input = useRef<HTMLInputElement>(null);
  // Fields of a disabled board feature are not offered (ADR-0058 §3).
  const disabled = board?.disabledFeatures;
  const fields = useMemo((): Array<PickerGroup<FieldChoice>> => {
    const Icon = (d: FieldDef): ReactNode => <d.icon className="size-4 text-muted" aria-hidden />;
    const one = scope !== 'search' || !!board;
    return [{ id: 'f', label: '', items: FILTER_FIELDS.filter((d) => fieldInScope(d, scope, one) && !fieldOff(disabled, d.field) && d.field !== lockedField).map((d) => ({ id: String(d.field), def: d, label: t(d.label), search: [t(d.label)], icon: Icon(d) })) }];
  }, [disabled, scope, board, lockedField]);
  const def = field !== null ? fieldDef(field) : undefined;
  const cond = index >= 0 ? (filter.conds[index] ?? null) : null;
  const change = (c: Cond): void => {
    if (index >= 0) setFilter(setCond(filter, index, c));
    else {
      const next = addCond(filter, c.field, c.values);
      setFilter(setCond(next, next.conds.length - 1, c));
      setIndex(next.conds.length - 1);
    }
  };
  // The search over all values (CBF-230): a settled query turns the field list into matched values
  // with a counter over the board's loaded tasks; picking one applies it at once. The flag follows
  // the picker's own debounce, so the switch never flashes the whole value list under an old query.
  const [text, setText] = useState('');
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    const next = text.trim() !== '';
    const timer = window.setTimeout(() => setSearching(next), next ? PICKER_DEBOUNCE_MS : 0);
    return () => window.clearTimeout(timer);
  }, [text]);
  const resetSearch = (): void => {
    setText('');
    setSearching(false);
  };
  const members = useWorkspaces((s) => s.byId[workspaceId]?.members);
  const today = useToday();
  // The tasks map itself (a stable reference); the board's slice is derived in a memo.
  const taskMap = useBoards((s) => (searching ? s.tasks : null));
  const boardTaskList = useMemo(() => (taskMap ? boardTasks(taskMap, board?.id) : null), [taskMap, board]);
  const boardChoices = useBoards(useShallow((s) => (searching ? workspaceBoards(s.boards, workspaceId).map((b) => `${b.id}\u0000${b.emoji || '📋'}\u0000${b.name}`) : NO_BOARDS)));
  const ctx = useMatchCtx(board?.id ?? '');
  const valueGroups = useMemo((): Array<PickerGroup<ValueHit>> => {
    if (!searching || !board) return [];
    const list = boardTaskList ?? [];
    const flat = FILTER_FIELDS.filter((d) => fieldInScope(d, scope, true) && !fieldOff(disabled, d.field) && d.kind !== 'text' && d.field !== lockedField).flatMap((d) =>
      choicesOf(d, board, members, today, noMe, boardChoices, taskLabels(list)).map((ch) => ({ d, ch })),
    );
    const counts = countConds(list, flat.map(({ d, ch }) => ({ field: d.field, op: ch.op ?? d.op, values: ch.value ? [ch.value] : [] })), ctx);
    return FILTER_FIELDS.filter((d) => flat.some(({ d: fd }) => fd === d)).map((d) => ({
      id: String(d.field),
      label: t(d.label),
      items: flat.flatMap(({ d: fd, ch }, i) => (fd === d ? [{ ...ch, def: d, value: ch.value, ...(ch.op !== undefined ? { op: ch.op } : {}), count: counts[i] ?? 0 }] : [])),
    }));
  }, [searching, board, boardTaskList, members, today, noMe, scope, disabled, boardChoices, ctx, lockedField]);
  /** Picking a hit applies it at once: a value joins (or starts) its field's condition, an op choice sets the op; picking it again removes the condition. */
  const pick = (hit: ValueHit): void => {
    const idx = filter.conds.reduce((acc, c, i) => (c.field === hit.def.field ? i : acc), -1);
    const cur = idx >= 0 ? (filter.conds[idx] ?? null) : null;
    if (hit.op !== undefined) {
      const values = hit.value ? [hit.value] : [];
      const on = !!cur && cur.op === hit.op && (hit.value === '' || cur.values.includes(hit.value));
      if (on && idx >= 0) setFilter(removeCond(filter, idx));
      else if (idx >= 0) setFilter(setCond(filter, idx, { field: hit.def.field, op: hit.op, values }));
      else {
        const next = addCond(filter, hit.def.field, values);
        setFilter(setCond(next, next.conds.length - 1, { field: hit.def.field, op: hit.op, values }));
      }
      return;
    }
    if (cur && opNeedsValue(cur.op)) setFilter(setCond(filter, idx, toggleValue(cur, hit.value)));
    // A plain value after an EMPTY / NOT_EMPTY pick switches that condition back to the field's
    // default op (as the value panel does) instead of stacking a contradictory second condition.
    else if (cur && idx >= 0) setFilter(setCond(filter, idx, { ...cur, op: hit.def.op, values: [hit.value] }));
    else setFilter(addCond(filter, hit.def.field, [hit.value]));
  };
  const on = (hit: ValueHit): boolean =>
    filter.conds.some((x) => x.field === hit.def.field && (hit.op !== undefined ? x.op === hit.op && (hit.value === '' || x.values.includes(hit.value)) : x.values.includes(hit.value)));
  return (
    <Popover.Root
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) {
          setField(null);
          setIndex(-1);
          resetSearch();
        }
      }}
      modal={false}
    >
      {children}
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            if (autoFocusAllowed()) input.current?.focus();
          }}
          onKeyDown={(e) => e.stopPropagation()}
          aria-label={label}
          className="mat-popover anim-in z-[var(--z-modal-popover)] flex w-[280px] flex-col rounded-[var(--radius-card)] p-1.5"
          style={{ maxHeight: 'var(--radix-popover-content-available-height)' }}
          data-testid="filter-menu"
        >
          {def ? (
            <ValuePanel
              def={def}
              board={board}
              workspaceId={workspaceId}
              cond={cond}
              onChange={change}
              noMe={noMe}
              onBack={() => {
                setField(null);
                setIndex(-1);
                resetSearch();
              }}
            />
          ) : (
            <>
              {approval && !fieldOff(disabled, TaskField.APPROVER_PENDING) ? (
                <button
                  type="button"
                  aria-pressed={quickOn(filter, 'approval')}
                  onClick={() => setFilter(toggleQuick(filter, 'approval'))}
                  className="mb-1 flex h-8 items-center gap-2 rounded-[var(--radius-row)] px-2 text-left text-body hover:bg-hover"
                  data-testid="filter-approval"
                >
                  <span className="min-w-0 flex-1 truncate">{t('boards.quick.approval')}</span>
                  <span className={cx('grid size-4 shrink-0 place-items-center rounded-[4px] border', quickOn(filter, 'approval') ? 'border-transparent bg-accent-strong text-accent-fg' : 'border-[var(--color-fill-hover)]')}>
                    {quickOn(filter, 'approval') ? <Check className="size-3" aria-hidden /> : null}
                  </span>
                </button>
              ) : null}
            <PickerPanel<FieldChoice | ValueHit>
              groups={searching && valueGroups.length > 0 ? valueGroups : fields}
              inputRef={input}
              autoFocus={false}
              placeholder={t('boards.addFilter')}
              label={label}
              height={360}
              alwaysHeaders
              onInput={setText}
              onSelect={(c) => {
                if ('value' in c) {
                  pick(c);
                  return;
                }
                setField(c.def.field);
                setIndex(-1);
                resetSearch();
              }}
              renderItem={(c) =>
                'value' in c ? (
                  <>
                    {c.icon ? <span className="grid size-5 shrink-0 place-items-center">{c.icon}</span> : null}
                    <span className="min-w-0 flex-1 truncate">{c.label}</span>
                    <span className="shrink-0 text-caption tabular-nums text-muted">{c.count}</span>
                    <span className={cx('grid size-4 shrink-0 place-items-center rounded-[4px] border', on(c) ? 'border-transparent bg-accent-strong text-accent-fg' : 'border-[var(--color-fill-hover)]')}>{on(c) ? <Check className="size-3" aria-hidden /> : null}</span>
                  </>
                ) : (
                  <>
                    <span className="grid size-5 shrink-0 place-items-center">{c.icon}</span>
                    <span className="min-w-0 flex-1 truncate">{c.label}</span>
                  </>
                )
              }
              testId="filter-fields"
            />
            </>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

// ------------------------------------------------------------------ chips

function valueText(c: Cond, board: Board | undefined, workspaceId: string, today: string): string {
  const def = fieldDef(c.field);
  if (!def || !opNeedsValue(c.op)) return '';
  const name = (v: string): string => {
    switch (def.kind) {
      case 'board':
        return useBoards.getState().boards[v]?.name ?? '?';
      case 'status':
        return board?.statuses.find((s) => s.id === v)?.name ?? '?';
      case 'statusType': {
        const ty = STATUS_TYPES.find((x) => STATUS_TYPE_TOKEN[x] === v);
        return ty ? t(STATUS_TYPE_LABEL[ty] ?? 'boards.type.unstarted') : v;
      }
      case 'user': {
        if (v === 'me') return t('boards.me');
        if (v === FORMER) return t('former.filterValue');
        const m = useWorkspaces.getState().byId[workspaceId]?.members[v];
        return m ? nameOf(m) : '?';
      }
      case 'priority':
        return t(PRIORITY_LABEL[Number(v)] ?? 'boards.prio.none');
      case 'label':
        return board?.labels.find((l) => l.id === v)?.name ?? '?';
      case 'milestone':
        return board?.milestones.find((m) => m.id === v)?.name ?? '?';
      case 'project':
        return board?.projects.find((p) => p.id === v)?.name ?? '?';
      case 'release': {
        const r = boardReleases(board?.id).find((x) => x.id === v);
        return r ? releaseLabel(r) : '?';
      }
      case 'relation':
        return t(`boards.rel.${v}` as 'boards.rel.blocks');
      case 'task': {
        const p = useBoards.getState().tasks[v];
        return p ? `${p.key} ${p.title}` : v;
      }
      case 'bool':
        return v === 'true' ? t('boards.yes') : t('boards.no');
      case 'approval': {
        const a = APPROVAL_VALUES.find((x) => x.value === v);
        return a ? t(a.label) : v;
      }
      case 'date':
      case 'datetime': {
        const preset = DATE_PRESETS.find((p) => p.value === v);
        return preset ? t(preset.label) : formatDue(resolveDay(v, today), today);
      }
      default:
        return v;
    }
  };
  const vals = c.values.filter((v) => v !== '');
  if (vals.length > 2) return t('boards.nValues', { first: name(vals[0] ?? ''), n: vals.length - 1 });
  return vals.map(name).join(', ');
}

/** The applied conditions, «все / любое», quick chips, «Сбросить» — the phone's own band under its filter row. */
export function FilterChips({ boardId, workspaceId, lockedField, hideField }: { boardId: string; workspaceId: string; lockedField?: TaskField | undefined; hideField?: TaskField | undefined }): ReactNode {
  const [filter, setFilter] = useFilter(boardId);
  const board = useBoards((s) => s.boards[boardId]);
  if (!filter.conds.some((c) => c.field !== hideField)) return null;
  // Its own band under the header hairline: even 8 px above and below, a hairline under it.
  return <ConditionChips board={board} workspaceId={workspaceId} filter={filter} setFilter={setFilter} className="shrink-0 border-b border-line px-4 py-2" lockedField={lockedField} hideField={hideField} />;
}

/**
 * The board's work row (CBF-263, ADR-0185): the condition chips live here with «+ Условие» (F)
 * right after them, «Все условия / Любое» and «Сбросить» follow; `children` (the «Отображение»
 * button) is pushed to the right end. The row always shows — an empty board offers «+ Условие» —
 * and wraps when the conditions need more than one line.
 */
export function FilterRow({ boardId, workspaceId, lockedField, children }: { boardId: string; workspaceId: string; lockedField?: TaskField | undefined; children?: ReactNode }): ReactNode {
  const board = useBoards((s) => s.boards[boardId]);
  const [filter, setFilter] = useFilter(boardId);
  return (
    <ConditionChips
      board={board}
      workspaceId={workspaceId}
      filter={filter}
      setFilter={setFilter}
      lockedField={lockedField}
      collapse
      className="min-h-10 shrink-0 items-center border-b border-line px-4 py-1.5"
      add={<AddCondition boardId={boardId} workspaceId={workspaceId} lockedField={lockedField} labelClassName="hidden @[560px]:inline" />}
    >
      {children ? <span className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5">{children}</span> : null}
    </ConditionChips>
  );
}

/** Condition chips of any filter value (the board's, a rule's «Если» block); `children` after them. */
export function ConditionChips({
  board,
  workspaceId,
  filter,
  setFilter,
  className,
  noMe = false,
  reset = true,
  lockedField,
  hideField,
  add,
  collapse = false,
  children,
}: {
  board: Board | undefined;
  workspaceId: string;
  filter: FilterState;
  setFilter: (f: FilterState) => void;
  className?: string;
  noMe?: boolean;
  /** Its own «Сбросить» (the task search has one for all its conditions). */
  reset?: boolean;
  /** A condition on this field is fixed by the screen (the project screen's «Проект»): its chip is not editable. */
  lockedField?: TaskField | undefined;
  /** A condition on this field is not drawn at all (the project screen's «Проект»: the title names it). */
  hideField?: TaskField | undefined;
  /** Right after the chips (the work row's «+ Условие», CBF-263); `null` keeps the plain band. */
  add?: ReactNode;
  /** One line that never wraps (the board's work row, CBF-269): the chips that do not fit fold into an «Ещё N» chip. */
  collapse?: boolean;
  children?: ReactNode;
}): ReactNode {
  const today = useToday();
  const anyButton = filter.conds.filter((c) => c.field !== hideField).length > 1 ? (
    <button
      type="button"
      onClick={() => setFilter({ ...filter, any: !filter.any })}
      className="h-6 rounded-full px-2 text-caption text-muted hover:bg-hover hover:text-fg"
      data-testid="filter-any"
      title={t('boards.anyHint')}
    >
      {filter.any ? t('boards.anyCond') : t('boards.allConds')}
    </button>
  ) : null;
  const resetButton = reset && filter.conds.some((c) => c.field !== lockedField && c.field !== hideField) ? (
    <button type="button" onClick={() => setFilter({ conds: filter.conds.filter((c) => c.field === lockedField), any: false })} className="h-6 rounded-full px-2 text-caption text-muted hover:bg-hover hover:text-fg" data-testid="filter-reset">
      {t('common.reset')}
    </button>
  ) : null;
  // The fit pass (CBF-269), after LabelsOverflow's measuring: every chip stays in the DOM (the
  // hidden ones out of the flow, invisible and inert, still measurable), the «Ещё N» probe holds
  // its worst-case width, the right end (`add`, «все / любое», «Сбросить», `children`) is a tail
  // the fit reserves, and `fitLabels` (rows: 1) decides the split — the same math as label pills.
  const shown = filter.conds.map((c, i) => ({ cond: c, i })).filter(({ cond }) => cond.field !== hideField);
  const fitKey = (c: Cond): string => `${c.field}|${c.op}|${valueText(c, board, workspaceId, today)}`;
  const row = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(shown.length);
  const run = useCallback((): void => {
    const root = row.current;
    if (!root) return;
    const widths: number[] = [];
    let group = 0;
    let tail = 0;
    for (const el of Array.from(root.children) as HTMLElement[]) {
      const w = el.getBoundingClientRect().width;
      if (el.dataset.fitKey !== undefined) widths.push(w);
      else if (el.dataset.overflowProbe !== undefined) group = w;
      else if (el.dataset.overflowTail !== undefined) tail = w;
    }
    if (widths.length !== shown.length) return;
    const style = getComputedStyle(root);
    const max = root.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const next = fitLabels({ widths, group, tail, max, gap: 6, rows: 1 });
    setVisible((cur) => (cur === next ? cur : next));
  }, [shown]);
  const sig = shown.map(({ cond }) => fitKey(cond)).join('\u0001');
  useLayoutEffect(() => {
    if (!collapse) return;
    run();
  }, [collapse, run, sig]);
  useLayoutEffect(() => {
    if (!collapse) return;
    const root = row.current;
    if (!root) return;
    const ro = new ResizeObserver(() => run());
    ro.observe(root);
    return () => ro.disconnect();
  }, [collapse, run]);

  if (!collapse) {
    return (
      <div className={cx('flex min-w-0 flex-wrap items-center gap-1.5', className)} data-testid="filter-chips">
        {filter.conds.map((c, i) =>
          c.field === hideField ? null : (
            <FilterChip key={i} cond={c} board={board} workspaceId={workspaceId} noMe={noMe} text={valueText(c, board, workspaceId, today)} locked={c.field === lockedField} onChange={(n) => setFilter(setCond(filter, i, n))} onRemove={() => setFilter(removeCond(filter, i))} />
          ),
        )}
        {add}
        {anyButton}
        {resetButton}
        {children}
      </div>
    );
  }
  const n = Math.min(visible, shown.length);
  const hidden = shown.slice(n);
  const chip = (entry: { cond: Cond; i: number }, fixed: boolean): ReactNode => (
    <FilterChip key={entry.i} cond={entry.cond} board={board} workspaceId={workspaceId} noMe={noMe} text={valueText(entry.cond, board, workspaceId, today)} locked={entry.cond.field === lockedField} fitKey={fitKey(entry.cond)} fixed={fixed} onChange={(x) => setFilter(setCond(filter, entry.i, x))} onRemove={() => setFilter(removeCond(filter, entry.i))} />
  );
  return (
    <div ref={row} className={cx('relative flex min-w-0 items-center gap-1.5 overflow-hidden', className)} data-testid="filter-chips">
      {shown.slice(0, n).map((entry) => chip(entry, true))}
      {hidden.length ? (
        <Popover.Root modal={false}>
          <Popover.Trigger asChild>
            <button type="button" className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line px-2 text-caption text-muted hover:bg-hover hover:text-fg data-[state=open]:bg-active data-[state=open]:text-fg" data-testid="filter-more">
              {t('boards.moreConds', { n: hidden.length })}
              <ChevronDown className="size-3" aria-hidden />
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content align="start" sideOffset={4} collisionPadding={8} onKeyDown={(e) => e.stopPropagation()} className="mat-popover anim-in z-[var(--z-modal-popover)] flex w-[320px] flex-col items-start gap-1 rounded-[var(--radius-card)] p-1.5" data-testid="filter-more-popover">
              {hidden.map((entry) => chip(entry, false))}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      ) : null}
      <span data-overflow-tail="" className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5">
        {add}
        {anyButton}
        {resetButton}
        {children}
      </span>
      {/* The hidden chips stay measurable: out of the flow, invisible, inert. */}
      {hidden.map((entry) => (
        <span key={`off-${entry.i}`} data-fit-key={fitKey(entry.cond)} inert={true} aria-hidden className="pointer-events-none invisible absolute left-0 top-0">
          {chip(entry, false)}
        </span>
      ))}
      {/* The «Ещё N» chip's worst-case width for the fit pass: never visible, only measured. */}
      {shown.length > 1 ? (
        <span data-overflow-probe="" aria-hidden className="pointer-events-none invisible absolute left-0 top-0 inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line px-2 text-caption">
          {t('boards.moreConds', { n: Math.max(shown.length - 1, 1) })}
          <ChevronDown className="size-3" />
        </span>
      ) : null}
    </div>
  );
}



function FilterChip({ cond, board, workspaceId, text, locked = false, fitKey, fixed = false, onChange, onRemove, noMe }: { cond: Cond; board: Board | undefined; workspaceId: string; text: string; locked?: boolean; fitKey?: string; fixed?: boolean; onChange: (c: Cond) => void; onRemove: () => void; noMe: boolean }): ReactNode {
  const def = fieldDef(cond.field);
  const [open, setOpen] = useState(false);
  if (!def) return null;
  const Icon = def.icon;
  const seg = 'inline-flex h-6 items-center gap-1 px-2 hover:bg-hover';
  // A condition on a disabled feature still filters (the server counts it as is, ADR-0058 §3).
  const off = fieldOff(board?.disabledFeatures, cond.field);
  if (locked) {
    // Fixed by the screen (the project screen's «Проект», ADR-0184 §B): plain text, not edited here.
    return (
      <span className={cx('inline-flex h-6 max-w-full items-center overflow-hidden rounded-full border border-line text-caption text-fg', fixed && 'shrink-0')} data-fit-key={fitKey} data-testid="filter-chip" data-locked="true">
        <span className="inline-flex h-6 items-center gap-1 pl-2 pr-1.5 text-muted">
          <Icon className="size-3.5" aria-hidden />
          {t(def.label)}
        </span>
        <span className="inline-flex h-6 min-w-0 items-center border-l border-line px-2 font-medium">
          <span className="truncate">{text || t('boards.chooseValue')}</span>
        </span>
      </span>
    );
  }
  return (
    <span className={cx('inline-flex h-6 max-w-full items-center overflow-hidden rounded-full border text-caption text-fg', fixed && 'shrink-0', off ? 'border-dashed border-line' : 'border-line')} title={off ? t('boards.feat.chipOffHint') : undefined} data-fit-key={fitKey} data-testid="filter-chip" data-off={off || undefined}>
      <span className="inline-flex h-6 items-center gap-1 pl-2 pr-1.5 text-muted">
        <Icon className="size-3.5" aria-hidden />
        {t(def.label)}
        {off ? <span className="text-faint">· {t('boards.feat.chipOff')}</span> : null}
      </span>
      <Dropdown.Root modal={false}>
        <Dropdown.Trigger asChild>
          <button type="button" className={cx(seg, 'border-l border-line text-muted')} data-testid="filter-chip-op">
            {t(opLabel(cond.op, cond.values.length))}
          </button>
        </Dropdown.Trigger>
        <Dropdown.Portal>
          <Dropdown.Content className={cx(menuBox, 'w-48')} sideOffset={4} align="start">
            {def.ops.map((op) => (
              <Dropdown.Item key={op} className={menuItem} onSelect={() => onChange({ ...cond, op, values: opNeedsValue(op) ? cond.values : [] })}>
                {cond.op === op ? <Check className="size-3.5" aria-hidden /> : <span className="size-3.5" />}
                {t(opLabel(op, cond.values.length))}
              </Dropdown.Item>
            ))}
          </Dropdown.Content>
        </Dropdown.Portal>
      </Dropdown.Root>
      {opNeedsValue(cond.op) ? (
        <Popover.Root open={open} onOpenChange={setOpen} modal={false}>
          <Popover.Trigger asChild>
            <button type="button" className={cx(seg, 'min-w-0 border-l border-line font-medium')} data-testid="filter-chip-values">
              <span className="truncate">{text || t('boards.chooseValue')}</span>
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content align="start" sideOffset={4} collisionPadding={8} onKeyDown={(e) => e.stopPropagation()} className="mat-popover anim-in z-[var(--z-modal-popover)] flex w-[280px] flex-col rounded-[var(--radius-card)] p-1.5">
              <ValuePanel def={def} board={board} workspaceId={workspaceId} cond={cond} onChange={onChange} noMe={noMe} />
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      ) : null}
      <button type="button" onClick={onRemove} aria-label={t('boards.removeFilter')} className="grid h-6 w-6 place-items-center border-l border-line text-muted hover:bg-hover hover:text-fg" data-testid="filter-chip-remove">
        <X className="size-3" aria-hidden />
      </button>
    </span>
  );
}

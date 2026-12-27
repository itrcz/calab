import { isRecentCompletion, statusShown, taskShown } from '../../lib/boards/completion';
import { rowPropOn, rowPropsMask } from '../../lib/boards/rowProps';
import { BoardFeature, TaskPriority, type Board, type Task, BoardStatusType } from '@calaba/protocol';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { dayKey } from '../../lib/calendar/time';
import { fmt } from '../../lib/format';
import { Archive, CalendarClock, Check, ChevronDown, ChevronRight, CircleSlash, Plus, Rocket, Tag, Triangle, UserRound, X } from 'lucide-react';
import { memo, useCallback, useMemo, useRef, type MouseEvent, type ReactNode } from 'react';
import { GroupedVirtuoso, type GroupedVirtuosoHandle } from 'react-virtuoso';
import { useShallow } from 'zustand/react/shallow';
import { Button, Tip, cx } from '../../components/ui';
import { plural, t } from '../../i18n';
import { addAssignee, draftsOf, toggleAssignee } from '../../lib/boards/assignees';
import { matchTask, type MatchCtx } from '../../lib/boards/filter';
import type { BoardsData } from '../../lib/boards/reducers';
import { latestRelease, releaseLabel, releasesOf } from '../../lib/boards/releases';
import { sortedProjects } from '../../lib/boards/projects';
import { ProjectGroupLabel } from './ProjectIcon';
import { bulkArchive, bulkUpdate, pickStatus, setAssignees, updateTask } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { prefsOf, subtasksShown, useBoardsUi, type BoardPrefs, type GroupBy } from '../../stores/boardsUi';
import { myUserId } from '../../stores/session';
import { memberName } from '../../stores/workspaces';
import { AssigneeStack } from './AssigneeStack';
import { LabelsOverflow, stopClick, type LabelItem } from './LabelsOverflow';
import { AssigneeMenu, DateMenu, LabelMenu, MemberAvatar, PriorityMenu, StatusMenu, useToday } from './menus';
import { StatusSpansTip } from './StatusSpansTip';
import { doneType, hasBit, mayArchiveTask, mayEditTask, sortedStatuses, CREATE_TASKS, MANAGE_BOARD } from './model';
import { ApprovalTag } from './Approvals';
import { PointsBadge } from './PointsBadge';
import { featureOn, groupOn, sortOn } from '../../lib/boards/features';
import { useTaskAux } from '../../lib/newTab';
import { tabClick } from './TaskTabs';
import { ChecklistBadge, MilestoneBadge, TaskContextMenu, useBlockedStatuses } from './TaskCard';
import { useDisabledFeatures, useMatchCtx } from './useBoardView';
import { useBoardScoped, useTaskPerms } from './useTaskPerms';
import { UnreadDot } from './UnreadDot';
import { UpdatedAge } from './UpdatedAge';
import { Dot, PRIORITY_LABEL, PriorityIcon, StatusIcon, SubtaskRing, formatDue, isOverdue } from './visuals';

/**
 * Fixed meta columns of a row (right-aligned, an empty cell when the value is absent) so approvals,
 * checklist, age, date and assignees line up across rows. Narrow windows drop the low-priority ones
 * (no wrapping); the phone layout has its own flow (auto width, empty cells hidden).
 * `order-1` puts them after the content-sized items (board, milestone, subtasks, labels), which then
 * take their room from the title and never push a column (CBF-351).
 */
const COL = 'order-1 flex shrink-0 items-center justify-end mobile:order-none mobile:w-auto mobile:justify-start mobile:empty:hidden';
const COL_APPROVALS = cx(COL, 'w-[52px]');
const COL_CHECKLIST = cx(COL, 'w-[48px] min-[769px]:max-[1000px]:hidden');
const COL_ESTIMATE = cx(COL, 'w-[40px] text-caption tabular-nums text-muted');
const COL_UPDATED = cx(COL, 'w-[40px] text-micro min-[769px]:max-[1100px]:hidden');
const COL_CREATED = cx(COL, 'w-[64px] text-caption tabular-nums text-faint');
const COL_CREATOR = cx(COL, 'w-[28px]');
const COL_DUE = cx(COL, 'w-[76px]');

/** All default row properties on (lib/boards/rowProps.ts) — the rows outside a board view. */
const DEFAULT_MASK = rowPropsMask(undefined);
// Fixed width and right-aligned on the phone too: the circles' right edge does not depend on how many there are (#92).
const COL_ASSIGNEE = 'flex w-[52px] shrink-0 items-center justify-end order-last mobile:order-none';

/**
 * A row of the flat list: a group header (`key` = `<grouping>:<group>`, what `prefs.collapsed`
 * holds; `count` — matching tasks, `rows` — rows shown incl. context parents; `create` — what its
 * «+» presets) or a task. `depth` 1 = a subtask under its parent right above (`last`: the parent's
 * last child, the tree connector ends there); `context` = a parent that does not match itself,
 * shown dimmed above its matching subtasks.
 */
export type Item =
  | { kind: 'group'; key: string; label: ReactNode; count: number; rows: number; points: number; collapsed: boolean; create: GroupCreate }
  | { kind: 'sub'; key: string; label: ReactNode; count: number }
  | { kind: 'row'; id: string; depth: number; last: boolean; cont: readonly boolean[]; context: boolean };

export type Row = Extract<Item, { kind: 'row' }>;

/** What a group's «+» presets in «Новая задача». */
export interface GroupCreate {
  statusId?: string;
  priority?: TaskPriority;
}

/** How subtasks nest (`nestRows`; the list's «Вложенные подзадачи» without 'flat'). */
export interface NestCtx {
  mode: 'all' | 'matching';
  /** A loaded task of the board (a context parent). */
  byId: (id: string) => Task | undefined;
  /** 'all': every loaded subtask of a parent, sorted. */
  kidsOf: (id: string) => readonly Task[];
  /** 'all': ids of every task the list shows (a subtask whose parent is among them stays under it). */
  shown: ReadonlySet<string>;
}

const NO_NEST: NestCtx = { mode: 'matching', byId: () => undefined, kidsOf: () => [], shown: new Set() };
const EMPTY_CONT: readonly boolean[] = [];

/**
 * A group's rows with subtasks under their parents, any depth (ADR-0042). `list` — the group's
 * matching tasks, sorted (parents and each parent's children keep the sort). A subtask whose
 * nearest shown ancestor is in the group nests under it, one step per parent link between them
 * (hidden middle levels keep their steps, drawn as blank columns). One whose ancestor is not
 * shown, but is a loaded task of the board, gets that ancestor above it as a dimmed context row
 * (not counted); otherwise it stays top-level. 'all': a shown parent shows every subtask of its
 * own (any status / filter), and a subtask whose ancestor the list shows elsewhere is left to it.
 *
 * `cont` — the connector columns left of a row: one boolean per ancestor level above it, whether
 * that ancestor's branch continues below (a vertical line runs through this row).
 */
export function nestRows(list: readonly Task[], nest: NestCtx = NO_NEST): Row[] {
  const ids = new Set(list.map((x) => x.id));
  // Matching kids of a shown task: parent id → { task, lift } (lift = parent links from the
  // subtask up to that parent).
  const kids = new Map<string, Array<{ task: Task; lift: number }>>();
  const addKid = (parentId: string, x: Task, lift: number): void => {
    const k = kids.get(parentId);
    if (k) k.push({ task: x, lift });
    else kids.set(parentId, [{ task: x, lift }]);
  };
  const top: Array<{ task: Task; context: boolean }> = [];
  const contexts = new Set<string>();
  for (const x of list) {
    if (!x.parentId) {
      top.push({ task: x, context: false });
      continue;
    }
    // Walk up: the nearest shown ancestor nests the subtask; a loaded one outside the group
    // becomes its context row; neither — the subtask stays top-level. The walked set caps the
    // walk even if the loaded parent links ever form a cycle (corrupt or racing data).
    let cur = x.parentId;
    let lift = 1;
    const walked = new Set<string>([x.id]);
    for (;;) {
      if (ids.has(cur)) {
        addKid(cur, x, lift);
        break;
      }
      if (nest.mode === 'all' && nest.shown.has(cur)) break;
      const p = nest.byId(cur);
      if (!p || walked.has(cur)) {
        top.push({ task: x, context: false });
        break;
      }
      walked.add(cur);
      if (!p.parentId) {
        if (!contexts.has(p.id)) {
          contexts.add(p.id);
          top.push({ task: p, context: true });
        }
        addKid(p.id, x, lift);
        break;
      }
      cur = p.parentId;
      lift++;
    }
  }
  const out: Row[] = [];
  const emit = (id: string, depth: number, last: boolean, cont: readonly boolean[], context: boolean): void => {
    out.push({ kind: 'row', id, depth, last, cont, context });
    const every = nest.mode === 'all' && !context ? nest.kidsOf(id) : [];
    const own = every.length ? every.map((task) => ({ task, lift: 1 })) : (kids.get(id) ?? []);
    own.forEach((c, i) => {
      const isLast = i === own.length - 1;
      // The parent's own branch continues below when it is not the last of its siblings; hidden
      // middle levels (lift > 1) draw no verticals.
      const step: boolean[] = depth >= 1 ? [!last] : [];
      for (let j = 0; j < c.lift - 1; j++) step.push(false);
      emit(c.task.id, depth + c.lift, isLast, [...cont, ...step], false);
    });
  };
  for (const { task, context } of top) {
    emit(task.id, 0, false, [], context);
  }
  return out;
}

/** The «Фокус» grouping: the groups in order; 'active' = STARTED + UNSTARTED. */
export type FocusGroup = 'urgent' | 'active' | 'backlog' | 'done';

/** A task's «Фокус» group: urgent wins over its status only while the task is open. */
export function focusOf(type: BoardStatusType | undefined, priority: TaskPriority, urgentOn: boolean): FocusGroup {
  if (doneType(type)) return 'done';
  if (urgentOn && priority === TaskPriority.URGENT) return 'urgent';
  return type === BoardStatusType.BACKLOG ? 'backlog' : 'active';
}

/** «Фокус» order inside a group (the sort pref is off for it): started, then unstarted, then priority, then board order. */
function focusSort(list: Task[], typeOf: Map<string, BoardStatusType>, statusOrder: Map<string, number>): Task[] {
  const rank = (x: Task): number => (typeOf.get(x.statusId) === BoardStatusType.STARTED ? 0 : 1);
  return [...list].sort(
    (a, b) => rank(a) - rank(b) || (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9) || (statusOrder.get(a.statusId) ?? 0) - (statusOrder.get(b.statusId) ?? 0) || a.position - b.position || (a.id < b.id ? -1 : 1),
  );
}

const PRIORITY_ORDER: Record<number, number> = { [TaskPriority.URGENT]: 0, [TaskPriority.HIGH]: 1, [TaskPriority.MEDIUM]: 2, [TaskPriority.LOW]: 3, [TaskPriority.NONE]: 4 };
const ms = (x: Task['updatedAt']): number => (x ? timestampMs(x) : 0);
const completedMs = (x: Task): number => (x.completedAt ? timestampMs(x.completedAt) : 0);

/** Sorting inside a group (ADR-0042 §5: обновлено / срок / приоритет / ключ; manual = board order). */
export function sortTasks(list: Task[], sort: BoardPrefs['sort'], statusOrder: Map<string, number>): Task[] {
  const out = [...list];
  switch (sort) {
    case 'updated':
      return out.sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt));
    case 'due':
      return out.sort((a, b) => (a.dueOn || '9999').localeCompare(b.dueOn || '9999') || a.position - b.position);
    case 'priority':
      return out.sort((a, b) => (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9) || a.position - b.position);
    case 'key':
      return out.sort((a, b) => a.number - b.number);
    default:
      return out.sort((a, b) => (statusOrder.get(a.statusId) ?? 0) - (statusOrder.get(b.statusId) ?? 0) || a.position - b.position || (a.id < b.id ? -1 : 1));
  }
}

/**
 * The list's flat rows: group headers + task rows (pure, for the virtual list, ↑↓ and the task
 * view's order). `visible` — the tasks after the filter and completion; `pool` — every loaded task
 * of the board (context parents, «Все» subtasks; omitted = none).
 */
/** The groups of a grouping (pure): each group's label, sorted tasks and what its «+» presets. */
function groupsOf(
  tasks: Task[],
  b: Board,
  grouping: GroupBy,
  workspaceId: string,
  typeOf: Map<string, BoardStatusType>,
  order: Map<string, number>,
  sorted: (list: Task[]) => Task[],
): Array<{ key: string; label: ReactNode; tasks: Task[]; create: GroupCreate }> {
  const statuses = sortedStatuses(b);
  const groups: Array<{ key: string; label: ReactNode; tasks: Task[]; create: GroupCreate }> = [];
  const push = (key: string, label: ReactNode, list: Task[], create: GroupCreate = {}): void => {
    if (list.length) groups.push({ key, label, tasks: sorted(list), create });
  };
  switch (grouping) {
    case 'status':
      for (const s of statuses)
        push(
          s.id,
          <>
            <StatusIcon type={s.type} color={s.color} icon={s.icon} /> {s.name}
          </>,
          tasks.filter((x) => x.statusId === s.id),
          { statusId: s.id },
        );
      break;
    case 'focus': {
      const urgentOn = featureOn(b.disabledFeatures, BoardFeature.PRIORITY);
      const of = (x: Task): FocusGroup => focusOf(typeOf.get(x.statusId), x.priority, urgentOn);
      // The glyph of the board's first status of a type (its colour / icon), else the type's.
      const icon = (type: BoardStatusType): ReactNode => {
        const st = statuses.find((s) => s.type === type);
        return <StatusIcon type={type} color={st?.color ?? 0} icon={st?.icon} />;
      };
      push(
        'urgent',
        <>
          <PriorityIcon priority={TaskPriority.URGENT} /> {t('boards.focus.urgent')}
        </>,
        tasks.filter((x) => of(x) === 'urgent'),
        { priority: TaskPriority.URGENT },
      );
      push(
        'active',
        <>
          {icon(BoardStatusType.STARTED)} {t('boards.focus.active')}
        </>,
        tasks.filter((x) => of(x) === 'active'),
      );
      const backlog = statuses.find((s) => s.type === BoardStatusType.BACKLOG);
      push(
        'backlog',
        <>
          {icon(BoardStatusType.BACKLOG)} {t('boards.focus.backlog')}
        </>,
        tasks.filter((x) => of(x) === 'backlog'),
        backlog ? { statusId: backlog.id } : {},
      );
      push(
        'done',
        <>
          {icon(BoardStatusType.COMPLETED)} {t('boards.focus.done')}
        </>,
        tasks.filter((x) => of(x) === 'done'),
      );
      break;
    }
    case 'assignee': {
      const leads = new Map<string, Task[]>();
      for (const x of tasks) {
        const k = x.assignees[0]?.userId ?? '';
        leads.set(k, [...(leads.get(k) ?? []), x]);
      }
      for (const [k, list] of [...leads].sort((a, b) => (a[0] ? memberName(workspaceId, a[0]) : '￿').localeCompare(b[0] ? memberName(workspaceId, b[0]) : '￿')))
        push(
          k || 'none',
          k ? (
            <>
              <MemberAvatar workspaceId={workspaceId} userId={k} size={18} /> {memberName(workspaceId, k)}
            </>
          ) : (
            <>
              <UserRound className="size-4" aria-hidden /> {t('boards.noAssignee')}
            </>
          ),
          list,
        );
      break;
    }
    case 'priority':
      for (const p of [TaskPriority.URGENT, TaskPriority.HIGH, TaskPriority.MEDIUM, TaskPriority.LOW, TaskPriority.NONE])
        push(
          String(p),
          <>
            <PriorityIcon priority={p} /> {t(PRIORITY_LABEL[p] ?? 'boards.prio.none')}
          </>,
          tasks.filter((x) => x.priority === p),
          { priority: p },
        );
      break;
    case 'label': {
      const labels = [...b.labels].sort((a, c) => a.position - c.position);
      const first = (x: Task): string => labels.find((l) => x.labelIds.includes(l.id))?.id ?? '';
      for (const l of labels)
        push(
          l.id,
          <>
            <Dot color={l.color} /> {l.name}
          </>,
          tasks.filter((x) => first(x) === l.id),
        );
      push(
        'none',
        <>
          <Tag className="size-4" aria-hidden /> {t('boards.noLabels')}
        </>,
        tasks.filter((x) => !first(x)),
      );
      break;
    }
    case 'milestone':
      for (const m of [...b.milestones].sort((a, c) => a.position - c.position)) push(m.id, m.name, tasks.filter((x) => x.milestoneId === m.id));
      push(
        'none',
        <>
          <CircleSlash className="size-4" aria-hidden /> {t('boards.noMilestone')}
        </>,
        tasks.filter((x) => !x.milestoneId || !b.milestones.some((m) => m.id === x.milestoneId)),
      );
      break;
    case 'project': {
      // ADR-0175: by the board's order of projects; a task whose project is gone counts as none.
      const list = sortedProjects(b.projects);
      for (const p of list) push(p.id, <ProjectGroupLabel name={p.name} status={p.status} />, tasks.filter((x) => x.projectId === p.id));
      push(
        'none',
        <>
          <CircleSlash className="size-4" aria-hidden /> {t('boards.noProject')}
        </>,
        tasks.filter((x) => !x.projectId || !list.some((p) => p.id === x.projectId)),
      );
      break;
    }
    case 'release': {
      // Board task #101: by the task's newest release (any environment), newest releases first.
      const latest = new Map(tasks.map((x) => [x.id, latestRelease(x)?.releaseId ?? ''] as const));
      for (const r of releasesOf(tasks, true))
        push(
          r.id,
          <>
            <Rocket className="size-4" aria-hidden /> {releaseLabel(r)}
          </>,
          tasks.filter((x) => latest.get(x.id) === r.id),
        );
      push(
        'none',
        <>
          <CircleSlash className="size-4" aria-hidden /> {t('boards.noRelease')}
        </>,
        tasks.filter((x) => !latest.get(x.id)),
      );
      break;
    }
    default:
      push('all', t('boards.allTasks'), tasks);
  }
  return groups;
}

/**
 * The list's flat rows: group headers, the «Подгруппировка» sub-headers and task rows (pure, for
 * the virtual list, ↑↓ and the task view's order). `visible` — the tasks after the filter and
 * completion; `pool` — every loaded task of the board (context parents, «Все» subtasks; = none).
 */
export function listItems(visible: Task[], b: Board, prefs: BoardPrefs, workspaceId: string, pool: readonly Task[] = []): Item[] {
  const statuses = sortedStatuses(b);
  const order = new Map(statuses.map((s, i) => [s.id, i]));
  const typeOf = new Map(statuses.map((s) => [s.id, s.type]));
  const grouping = groupOn(prefs.groupBy, b.disabledFeatures) ? prefs.groupBy : 'status';
  // A grouping / sort by a feature the board switched off falls back (ADR-0058 §3; prefs kept);
  // «Фокус» has its own order; the sort pref does not apply. «Завершённые по давности» (CBF-229):
  // done tasks sink below the active in their leaf, newest completed first.
  const sort = sortOn(prefs.sort, b.disabledFeatures) ? prefs.sort : 'manual';
  const doneIds = new Set(statuses.filter((st) => doneType(st.type)).map((st) => st.id));
  const sink = prefs.doneRecent !== false && doneIds.size > 0;
  const sorted = (list: Task[]): Task[] => {
    const base = grouping === 'focus' ? focusSort(list, typeOf, order) : sortTasks(list, sort, order);
    if (!sink) return base;
    const done = base.filter((x) => doneIds.has(x.statusId)).sort((a, c) => completedMs(c) - completedMs(a));
    return [...base.filter((x) => !doneIds.has(x.statusId)), ...done];
  };
  // «Показывать подзадачи» off: no subtask rows. SUBTASKS off (ADR-0058 §3): flat rows, prefs ignored.
  const subOn = featureOn(b.disabledFeatures, BoardFeature.SUBTASKS);
  const showSubs = !subOn || subtasksShown(prefs);
  const mode = subOn && showSubs ? (prefs.nesting ?? 'matching') : 'flat';
  const tasks = showSubs ? visible : visible.filter((x) => !x.parentId);
  const groups = groupsOf(tasks, b, grouping, workspaceId, typeOf, order, sorted);
  // «Подгруппировка» (CBF-229): a second grouping inside each group — needs a primary group, its
  // own field (not the groupBy itself) and a feature the board has not switched off.
  const subBy =
    grouping !== 'none' && prefs.subGroup && prefs.subGroup !== 'none' && prefs.subGroup !== grouping && groupOn(prefs.subGroup, b.disabledFeatures)
      ? prefs.subGroup
      : null;
  let nest: NestCtx | null = null;
  if (mode !== 'flat') {
    const byId = new Map<string, Task>();
    const kids = new Map<string, Task[]>();
    for (const x of pool) {
      if (x.boardId !== b.id) continue;
      byId.set(x.id, x);
      if (mode === 'all' && x.parentId) kids.set(x.parentId, [...(kids.get(x.parentId) ?? []), x]);
    }
    for (const [k, list] of kids) kids.set(k, sorted(list));
    nest = { mode, byId: (id) => byId.get(id), kidsOf: (id) => kids.get(id) ?? [], shown: new Set(tasks.map((x) => x.id)) };
  }
  const out: Item[] = [];
  const collapsed = new Set(prefs.collapsed ?? []);
  const leafRows = (list: readonly Task[]): Row[] =>
    nest ? nestRows(list, nest) : list.map((x) => ({ kind: 'row', id: x.id, depth: 0, last: false, cont: EMPTY_CONT, context: false }));
  for (const g of groups) {
    // ADR-0171: the group's story points (0 with ESTIMATE off: the header shows none).
    const points = featureOn(b.disabledFeatures, BoardFeature.ESTIMATE) ? g.tasks.reduce((n, x) => n + x.estimate, 0) : 0;
    const key = `${grouping}:${g.key}`;
    const shut = collapsed.has(key);
    const rows: Row[] = subBy ? [] : leafRows(g.tasks);
    out.push({ kind: 'group', key, label: g.label, count: g.tasks.length, rows: subBy ? g.tasks.length : rows.length, points, collapsed: shut, create: g.create });
    if (shut) continue;
    if (subBy)
      for (const sg of groupsOf(g.tasks, b, subBy, workspaceId, typeOf, order, sorted)) {
        // A lighter header inside the group (not pinned, not foldable on its own), with its count.
        out.push({ kind: 'sub', key: `${key}\u0000${subBy}:${sg.key}`, label: sg.label, count: sg.tasks.length });
        out.push(...leafRows(sg.tasks));
      }
    else out.push(...rows);
  }
  return out;
}

/**
 * The task ids the list's rows step through (↑↓, Shift ranges, the task view's order), in visual
 * order. A context parent is a stop only where the list does not also show the task as a real row
 * (else ↑↓ would loop between the two copies), and only once.
 */
export function navIds(items: readonly Item[]): string[] {
  const real = new Set<string>();
  for (const x of items) if (x.kind === 'row' && !x.context) real.add(x.id);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of items) {
    if (x.kind !== 'row' || (x.context && real.has(x.id)) || seen.has(x.id)) continue;
    seen.add(x.id);
    out.push(x.id);
  }
  return out;
}

/** Every loaded task of the board (any status, no filter): context parents and «Все» subtasks. */
export function boardPool(s: Pick<BoardsData, 'columns' | 'tasks'>, b: Board): Task[] {
  const out: Task[] = [];
  for (const st of b.statuses)
    for (const id of s.columns[b.id]?.[st.id] ?? []) {
      const x = s.tasks[id];
      if (x) out.push(x);
    }
  return out;
}

/** Ids of the rows as the list shows them (keyboard navigation, Shift-click ranges). */
export function useListIds(boardId: string, workspaceId: string): { items: Item[]; ids: string[] } {
  const prefs = useBoardsUi((s) => prefsOf(s, boardId));
  const ctx = useMatchCtx(boardId);
  const board = useBoards((s) => s.boards[boardId]);
  // A primitive «shape» of what grouping / sorting reads: a title edit (TASK_UPDATE) leaves it —
  // and the list — as they were; only the row of that task re-renders.
  const shape = useBoards((s) => {
    const b = s.boards[boardId];
    if (!b) return '';
    let out = '';
    for (const x of visibleOf(s, b, prefs, ctx)) out += `${x.id}|${x.parentId}|${x.statusId}|${x.position}|${x.priority}|${x.assignees[0]?.userId ?? ''}|${x.labelIds.join('.')}|${x.milestoneId}|${x.projectId}|${x.releases.map((r) => r.releaseId).join('.')}|${x.dueOn}|${prefs.sort === 'updated' ? ms(x.updatedAt) : ''};`;
    // Nesting also reads the rest of the board: context parents (present or not) and, for «Все»,
    // every subtask's parent and order.
    if (prefs.subtasks !== false && prefs.nesting !== 'flat') {
      out += '#';
      for (const x of boardPool(s, b)) out += prefs.nesting === 'all' && x.parentId ? `${x.id}>${x.parentId}|${x.statusId}|${x.position}|${x.priority}|${x.dueOn}|${prefs.sort === 'updated' ? ms(x.updatedAt) : ''};` : `${x.id};`;
    }
    return out;
  });
  const items = useMemo(
    () => {
      const s = useBoards.getState();
      return board ? listItems(visibleOf(s, board, prefs, ctx), board, prefs, workspaceId, boardPool(s, board)) : [];
    },
    // `shape` stands for the tasks read through getState().
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shape, board, prefs, workspaceId, ctx],
  );
  const ids = useMemo(() => navIds(items), [items]);
  return { items, ids };
}

function visibleOf(s: ReturnType<typeof useBoards.getState>, b: Board, prefs: BoardPrefs, ctx: MatchCtx): Task[] {
  const out: Task[] = [];
  // «Завершённые за день / неделю / месяц» (CBF-229): a done status lets its tasks through the
  // status gate, the window is each task's to pass (by `completedAt`).
  const recent = isRecentCompletion(prefs.completion);
  for (const st of b.statuses) {
    if (!statusShown(prefs.completion, st.type)) continue;
    const window = recent && doneType(st.type);
    for (const id of s.columns[b.id]?.[st.id] ?? []) {
      const x = s.tasks[id];
      if (x && (!window || taskShown(prefs.completion, x)) && matchTask(x, prefs.filter, ctx)) out.push(x);
    }
  }
  return out;
}

/**
 * The list view (ADR-0042 §5): rows grouped (status by default), sorted, edited in place (status,
 * priority, assignee, due date, labels right in the row), multi-selection (X, Shift / ⌘-click) with
 * the bulk actions bar. Virtualized; rows are memo and select their own task.
 */
export function ListView({ boardId, workspaceId }: { boardId: string; workspaceId: string }): ReactNode {
  const { items, ids } = useListIds(boardId, workspaceId);
  const selectedCount = useBoardsUi((s) => Object.keys(s.selected).length);
  // The row's display properties («Отображение» → «Свойства строки») as a bitmask: a primitive,
  // so a toggle re-renders the memo rows without new objects per row.
  const props = useBoardsUi((s) => prefsOf(s, boardId).props);
  const mask = rowPropsMask(props);
  // ADR-0059: no bulk actions on a board seen only through its cards.
  const scoped = useBoardScoped(boardId);
  const onRowClick = useCallback(
    (id: string, e: MouseEvent) => {
      const ui = useBoardsUi.getState();
      if (e.shiftKey && ui.focused) {
        const a = ids.indexOf(ui.focused);
        const b = ids.indexOf(id);
        if (a >= 0 && b >= 0) {
          const sel: Record<string, true> = { ...ui.selected };
          for (const x of ids.slice(Math.min(a, b), Math.max(a, b) + 1)) sel[x] = true;
          ui.setSelected(sel);
          return;
        }
      }
      if (tabClick(id, e, workspaceId, boardId)) return;
      if (e.metaKey || e.ctrlKey) {
        ui.toggleSelected(id);
        ui.setFocused(id);
        return;
      }
      ui.clearSelection();
      ui.setFocused(id);
      ui.openTask(id);
    },
    [ids, workspaceId, boardId],
  );
  // GroupedVirtuoso pins the header of the group in view (a `sticky` class inside a plain Virtuoso
  // item does nothing: each item is its own box). Its flat index (headers included) is `items`'.
  // Keys: a task may show in two groups (a context parent), so a row's key is its group's + its id.
  const { groups, counts, rows, keys } = useMemo(() => {
    const g: Array<Extract<Item, { kind: 'group' }>> = [];
    const c: number[] = [];
    const r: Array<Row | Extract<Item, { kind: 'sub' }>> = [];
    const k: string[] = [];
    let group = '';
    for (const x of items) {
      if (x.kind === 'group') {
        g.push(x);
        c.push(0);
        group = x.key;
        k.push(`g:${x.key}`);
      } else if (x.kind === 'sub') {
        // A sub-group header rides as a row of its group (GroupedVirtuoso pins only group headers).
        r.push(x);
        c[c.length - 1] = (c[c.length - 1] ?? 0) + 1;
        k.push(`s:${x.key}`);
      } else {
        r.push(x);
        c[c.length - 1] = (c[c.length - 1] ?? 0) + 1;
        k.push(`${group}/${x.id}`);
      }
    }
    return { groups: g, counts: c, rows: r, keys: k };
  }, [items]);
  const list = useRef<GroupedVirtuosoHandle>(null);
  // Folding the pinned header (its rows scrolled under it): first bring the header back to the top,
  // so the folded group stays in view instead of the list jumping to a later group.
  const onToggle = useCallback(
    (index: number, key: string, header: HTMLElement | null) => {
      const pinned = !!header?.closest('[data-testid=virtuoso-top-item-list]');
      const folding = !(prefsOf(useBoardsUi.getState(), boardId).collapsed ?? []).includes(key);
      if (!pinned || !folding) {
        toggleGroup(boardId, key);
        return;
      }
      const first = counts.slice(0, index).reduce((n, c) => n + c, 0);
      list.current?.scrollToIndex({ index: first, align: 'start', offset: -(header?.offsetHeight ?? 0) });
      requestAnimationFrame(() => toggleGroup(boardId, key));
    },
    [boardId, counts],
  );
  if (items.length === 0) return <EmptyBoard />;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-testid="list-view">
      <GroupedVirtuoso
        ref={list}
        className="scrollbar-thin"
        style={{ flex: 1 }}
        groupCounts={counts}
        computeItemKey={(i) => keys[i] ?? i}
        increaseViewportBy={400}
        groupContent={(i) => {
          const g = groups[i];
          return g ? (
            <GroupHeader boardId={boardId} index={i} onToggle={onToggle} groupKey={g.key} label={g.label} count={g.count} rows={g.rows} points={g.points} collapsed={g.collapsed} statusId={g.create.statusId ?? ''} priority={g.create.priority} />
          ) : null;
        }}
        itemContent={(i) => {
          const x = rows[i];
          if (!x) return null;
          if (x.kind === 'sub')
            return (
              <div className="flex h-8 items-center gap-2 border-b border-line bg-[var(--color-bg)] pl-8 pr-4 text-control text-muted" data-testid="list-subgroup">
                <ChevronRight className="size-3.5 shrink-0 text-faint" aria-hidden />
                {x.label}
                <span className="text-caption tabular-nums text-faint">{x.count}</span>
              </div>
            );
          return <ListRow id={x.id} depth={x.depth} cont={x.cont} last={x.last} context={x.context} boardId={boardId} workspaceId={workspaceId} onClick={onRowClick} selecting={selectedCount > 0} mask={mask} />;
        }}
      />
      {selectedCount > 0 && !scoped ? <BulkBar boardId={boardId} workspaceId={workspaceId} /> : null}
    </div>
  );
}

/** Collapses / expands a list group of the board (`prefs.collapsed`, per board, remembered). */
export function toggleGroup(boardId: string, key: string): void {
  const ui = useBoardsUi.getState();
  const cur = prefsOf(ui, boardId).collapsed ?? [];
  ui.setPrefs(boardId, { collapsed: cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key] });
}

/**
 * A list group's header, pinned while its rows scroll: a full-width rounded bar on the
 * `fill` plate — chevron (a click anywhere on the name folds the group, remembered per board and
 * grouping), icon + name, count («5 / 6» when context parents add rows), points; «+» on the right
 * opens «Новая задача» with the group's status / priority. `priority` undefined = none.
 */
export const GroupHeader = memo(function GroupHeader({
  boardId,
  index,
  onToggle,
  groupKey,
  label,
  count,
  rows,
  points,
  collapsed,
  statusId,
  priority,
}: {
  boardId: string;
  index: number;
  onToggle: (index: number, key: string, header: HTMLElement | null) => void;
  groupKey: string;
  label: ReactNode;
  count: number;
  rows: number;
  points: number;
  collapsed: boolean;
  statusId: string;
  priority: TaskPriority | undefined;
}): ReactNode {
  const canCreate = useBoards((s) => hasBit(s.boards[boardId]?.permissions, CREATE_TASKS));
  const create = (): void =>
    useBoardsUi.getState().openCreate({ boardId, ...(statusId ? { statusId } : {}), ...(priority !== undefined ? { priority } : {}) });
  return (
    <div className="bg-[var(--color-bg)] px-2 pb-px pt-1" data-testid="list-group" data-group={groupKey} data-collapsed={collapsed || undefined}>
      <div className="flex h-8 items-center gap-1 rounded-[var(--radius-row)] bg-[color-mix(in_srgb,var(--color-fill)_60%,transparent)] pr-1 text-control font-semibold">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={(e) => onToggle(index, groupKey, e.currentTarget.closest<HTMLElement>('[data-testid=list-group]'))}
          className="group/gh flex h-8 min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-row)] pl-2 pr-2 text-left"
          data-testid="list-group-toggle"
        >
          <ChevronDown className={cx('size-3.5 shrink-0 text-muted transition-transform duration-150 group-hover/gh:text-fg motion-reduce:transition-none', collapsed && '-rotate-90')} aria-hidden />
          <span className="flex min-w-0 items-center gap-2 truncate">{label}</span>
          <span className="shrink-0 text-caption font-normal tabular-nums text-muted" data-testid="list-group-count">
            {/* «5 / 6»: context parents (or «Все» subtasks) add rows; a subtask shown under a parent elsewhere does not */}
            {rows > count ? `${count} / ${rows}` : count}
          </span>
          {points ? <PointsBadge n={points} /> : null}
        </button>
        {canCreate ? (
          <Tip label={t('boards.newTask')}>
            <button type="button" onClick={create} aria-label={t('boards.newTask')} className="tap-hit grid size-6 shrink-0 place-items-center rounded-[var(--radius-icon)] text-muted hover:bg-hover hover:text-fg" data-testid="list-group-add">
              <Plus className="size-4" aria-hidden />
            </button>
          </Tip>
        ) : null}
      </div>
    </div>
  );
});

export function EmptyBoard(): ReactNode {
  return <div className="grid flex-1 place-items-center p-8 text-center text-body text-muted" data-testid="board-empty">{t('boards.empty')}</div>;
}

const NO_LABELS: readonly LabelItem[] = [];

/**
 * A list row. `depth` 1: a subtask under the parent above — the status and title step right and a
 * tree connector (├ / └ for the `last` one) runs from the parent's status glyph. `context`: a parent
 * shown only for its matching subtasks — dimmed, opens as usual.
 */
export const ListRow = memo(function ListRow({
  id,
  boardId,
  boardLabel,
  workspaceId,
  onClick,
  selecting,
  depth = 0,
  cont = EMPTY_CONT,
  last = false,
  context = false,
  mask = DEFAULT_MASK,
}: {
  id: string;
  boardId: string;
  boardLabel?: string;
  workspaceId: string;
  onClick: (id: string, e: MouseEvent) => void;
  selecting: boolean;
  depth?: number;
  /** The connector columns above this row's level: whether each ancestor branch continues below. */
  cont?: readonly boolean[];
  last?: boolean;
  context?: boolean;
  /** The row's display properties as a bitmask (lib/boards/rowProps.ts). */
  mask?: number;
}): ReactNode {
  const task = useBoards((s) => s.tasks[id]);
  const perms = useTaskPerms(task);
  const scoped = useBoardScoped(boardId);
  const status = useBoards((s) => (task ? s.boards[boardId]?.statuses.find((x) => x.id === task.statusId) : undefined));
  const labels = useBoards((s) => s.boards[boardId]?.labels);
  const labelIds = task?.labelIds;
  const mine = useMemo(() => (labelIds ? (labels ?? []).filter((l) => labelIds.includes(l.id)) : NO_LABELS), [labels, labelIds]);
  const blocked = useBlockedStatuses(task, boardId);
  const selected = useBoardsUi((s) => !!s.selected[id]);
  const focused = useBoardsUi((s) => s.focused === id || s.taskId === id);
  const menu = useBoardsUi((s) => (s.menu?.taskId === id && !s.taskId ? s.menu.kind : null));
  const disabled = useDisabledFeatures(boardId);
  const today = useToday();
  const me = myUserId();
  const aux = useTaskAux(task?.key);
  if (!task) return null;
  const on = (f: BoardFeature): boolean => featureOn(disabled, f);
  const canEdit = mayEditTask(task, perms, me);
  const manage = !scoped && hasBit(perms, MANAGE_BOARD); // ADR-0108: may move past an incomplete approval
  const done = doneType(status?.type);
  const stop = (e: MouseEvent): void => e.stopPropagation();
  const req = (k: string): { open?: boolean; onOpenChange?: (v: boolean) => void } => (menu === k ? { open: true, onOpenChange: (v) => !v && useBoardsUi.getState().closeMenu() } : {});
  // The status menu is store-driven on a click too (CBF-252): the «время в статусе» tip steps
  // aside for it, and the click and the S hotkey share one path.
  const statusReq = { open: menu === 'status', onOpenChange: (v: boolean) => (v ? useBoardsUi.getState().openMenu(id, 'status') : useBoardsUi.getState().closeMenu()) };
  const names = task.assignees.map((a) => memberName(workspaceId, a.userId)).join(', ');
  const assigneeTip = names ? t('boards.tip.assignees', { names }) : t('boards.tip.noAssignee');
  const dueTip = task.dueOn ? t(isOverdue(task.dueOn, today, done) ? 'boards.tip.dueOverdue' : 'boards.tip.due', { date: formatDue(task.dueOn, today) }) : t('boards.f.dueOn');
  const createdAt = task.createdAt ? timestampMs(task.createdAt) : 0;
  const cell = 'grid shrink-0 place-items-center rounded-[var(--radius-icon)] hover:bg-hover disabled:hover:bg-transparent';
  return (
    <TaskContextMenu
      task={task}
      canEdit={canEdit}
      canArchive={mayArchiveTask(task, perms, me)}
      manage={false}
      markReq={menu === 'markSub' ? { open: true, onOpenChange: (v) => !v && useBoardsUi.getState().closeMenu() } : null}
    >
      <div
        data-selected={selected || undefined}
        data-testid="list-row"
        data-task={id}
        data-key={task.key}
        data-depth={depth || undefined}
        data-context={context || undefined}
        onClick={(e) => onClick(id, e)}
        {...aux}
        className={cx(
          'group/row flex h-9 cursor-default items-center gap-2 border-b border-line pl-2 pr-3 text-control mobile:h-auto mobile:select-none mobile:min-h-14 mobile:flex-wrap mobile:content-center mobile:gap-y-0 mobile:py-2',
          // The tree connector reaches past its flex line on the phone; the row's edges cut it.
          depth > 0 && 'mobile:[overflow-y:clip]',
          // A context parent: its whole content dimmed; the row's hover / selection stay full.
          context && '[&>*:not([role=checkbox])]:opacity-50 hover:[&>*:not([role=checkbox])]:opacity-75',
          selected ? 'bg-[color-mix(in_srgb,var(--color-accent)_14%,transparent)]' : focused ? 'bg-active' : 'hover:bg-[color-mix(in_srgb,var(--color-fill)_50%,transparent)]',
        )}
      >
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          aria-label={t('boards.select')}
          onClick={(e) => {
            stop(e);
            useBoardsUi.getState().toggleSelected(id);
          }}
          className={cx('tap-hit grid size-4 shrink-0 place-items-center rounded-[4px] border', selected ? 'border-transparent bg-accent-strong text-accent-fg' : 'border-[var(--color-fill-hover)]', !selected && !selecting && 'opacity-0 group-hover/row:opacity-100 mobile:hidden')}
          data-testid="row-select"
        >
          {selected ? <Check className="size-3" aria-hidden /> : null}
        </button>
        {on(BoardFeature.PRIORITY) && rowPropOn(mask, 'priority') ? (
          <PriorityMenu value={task.priority} onPick={(p) => p !== task.priority && void updateTask(id, { priority: p })} {...req('priority')}>
            <button type="button" onClick={stop} disabled={!canEdit} className={cx(cell, 'size-6')} aria-label={t('boards.f.priority')}>
              <PriorityIcon priority={task.priority} />
            </button>
          </PriorityMenu>
        ) : null}
        {rowPropOn(mask, 'key') ? <span className="w-[64px] shrink-0 truncate text-caption tabular-nums text-muted mobile:hidden">{task.key}</span> : null}
        {depth > 1
          ? Array.from({ length: depth - 1 }, (_, j) =>
              cont[j] ? (
                // An ancestor's branch continues below: its vertical runs through this row (the
                // same column metrics as the elbow below).
                <span key={j} className="relative w-5 shrink-0 self-stretch mobile:w-7" aria-hidden>
                  <span className="absolute left-3 top-0 bottom-0 w-px bg-[var(--color-fill-hover)] mobile:-top-16 mobile:-bottom-16 mobile:left-[22px]" />
                </span>
              ) : (
                <span key={j} className="w-5 shrink-0 mobile:w-7" aria-hidden />
              ),
            )
          : null}
        {depth ? (
          // The elbow from the parent's status glyph (12 px into this 20 px step; 22 px on the
          // phone, where the status button is 44 px wide) down, then right. On the phone the row wraps
          // into lines: the vertical runs past this line to the row's edges (clipped by the row).
          <span className="relative w-5 shrink-0 self-stretch mobile:w-7" aria-hidden data-testid="row-tree">
            <span className={cx('absolute left-3 top-0 w-px bg-[var(--color-fill-hover)] mobile:-top-16 mobile:left-[22px]', last ? 'bottom-1/2' : 'bottom-0 mobile:-bottom-16')} />
            <span className="absolute left-3 top-1/2 h-px w-2 bg-[var(--color-fill-hover)] mobile:left-[22px] mobile:w-3.5" />
          </span>
        ) : null}
        {rowPropOn(mask, 'status') ? (
        <StatusSpansTip taskId={id}>
          <StatusMenu boardId={boardId} value={task.statusId} blocked={blocked} overridable={manage} onPick={(s) => void pickStatus(id, s, manage)} {...statusReq}>
            <button type="button" onClick={stop} disabled={!canEdit} className={cx(cell, 'size-6')} aria-label={t('boards.f.status')} data-testid="row-status">
              <StatusIcon type={status?.type ?? BoardStatusType.UNSPECIFIED} color={status?.color ?? 0} icon={status?.icon} />
            </button>
          </StatusMenu>
        </StatusSpansTip>
        ) : null}
        <UnreadDot id={id} />
        <span className={cx('min-w-0 flex-1 truncate mobile:line-clamp-2 mobile:whitespace-normal mobile:text-body mobile:[overflow-wrap:anywhere]', done ? 'text-muted' : 'text-fg')}>{task.title}</span>
        {/* Placed here for the phone (end of the title line); `order-last` keeps it rightmost on desktop. */}
        {rowPropOn(mask, 'assignee') ? (
        <Tip label={assigneeTip}>
        <span className={COL_ASSIGNEE}>
        <AssigneeMenu
          workspaceId={workspaceId}
          boardId={boardId}
          value={task.assignees.map((a) => a.userId)}
          onToggle={(u) => void setAssignees(id, toggleAssignee(draftsOf(task.assignees), u))}
          onNone={() => void setAssignees(id, [])}
          align="end"
          {...req('assignee')}
        >
          <button type="button" onClick={stop} disabled={!canEdit} className="flex h-6 min-w-6 shrink-0 items-center justify-end rounded-[var(--radius-icon)] px-0.5 disabled:pointer-events-none" aria-label={t('boards.f.assignee')}>
            {task.assignees.length ? <AssigneeStack workspaceId={workspaceId} assignees={task.assignees} /> : <UserRound className="size-4 text-faint" aria-hidden />}
          </button>
        </AssigneeMenu>
        </span>
        </Tip>
        ) : null}
        {/* phone: the meta (badges, date) wraps under the title, aligned with it */}
        <span className="hidden h-0 basis-full mobile:block" aria-hidden />
        {/* a subtask's meta steps right with its title (36 px: the connector + gap), clear of the connector */}
        <span className={cx('hidden shrink-0 mobile:block', depth ? 'w-[92px]' : 'w-[56px]')} aria-hidden />
        {boardLabel ? (
          <span className="max-w-[150px] shrink truncate text-micro text-muted" data-testid="row-board">
            {boardLabel}
          </span>
        ) : null}
        {on(BoardFeature.APPROVALS) && rowPropOn(mask, 'approvals') ? <ApprovalTag id={id} compact slot={COL_APPROVALS} /> : null}
        {on(BoardFeature.CHECKLISTS) && rowPropOn(mask, 'checklist') ? <ChecklistBadge id={id} slot={COL_CHECKLIST} /> : null}
        {on(BoardFeature.MILESTONES) && rowPropOn(mask, 'milestone') ? <MilestoneBadge id={id} /> : null}
        {on(BoardFeature.ESTIMATE) && rowPropOn(mask, 'estimate') ? (
          <span className={COL_ESTIMATE}>
            {task.estimate ? (
              <Tip label={t('boards.f.estimate')}>
                <span className="inline-flex items-center gap-0.5" data-testid="row-estimate">
                  <Triangle className="size-3" aria-hidden />
                  {task.estimate}
                </span>
              </Tip>
            ) : null}
          </span>
        ) : null}
        {on(BoardFeature.SUBTASKS) && task.subtaskCount > 0 ? (
          // Before the labels: ring + «done/total».
          <Tip label={t('boards.subtaskProgress', { done: String(task.subtaskDone), total: String(task.subtaskCount) })}>
            <span className="inline-flex h-5 shrink-0 items-center gap-1 px-1 text-micro tabular-nums text-muted" data-testid="row-subtasks">
              <SubtaskRing done={task.subtaskDone} total={task.subtaskCount} />
              {task.subtaskDone}/{task.subtaskCount}
            </span>
          </Tip>
        ) : null}
        {on(BoardFeature.LABELS) && rowPropOn(mask, 'labels') && (mine.length || menu === 'label') ? (
          canEdit ? (
            <LabelMenu
              boardId={boardId}
              value={task.labelIds}
              canCreate={hasBit(perms, CREATE_TASKS) && !scoped}
              onToggle={(l) => void updateTask(id, { labelIds: task.labelIds.includes(l) ? task.labelIds.filter((x) => x !== l) : [...task.labelIds, l] })}
              align="end"
              {...req('label')}
            >
              <LabelsOverflow labels={mine} rows={1} interactive onClick={stopClick} className="max-w-[min(40%,9rem)] shrink mobile:hidden" />
            </LabelMenu>
          ) : (
            <LabelsOverflow labels={mine} rows={1} onClick={stopClick} className="max-w-[min(40%,9rem)] shrink mobile:hidden" />
          )
        ) : null}
        {rowPropOn(mask, 'updated') ? <UpdatedAge id={id} slot={COL_UPDATED} /> : null}
        {rowPropOn(mask, 'created') ? (
          <span className={COL_CREATED}>
            {createdAt ? (
              <Tip label={t('boards.tip.created', { when: fmt.dateTime(new Date(createdAt), 'short') })}>
                <span data-testid="row-created">{formatDue(dayKey(createdAt), today)}</span>
              </Tip>
            ) : null}
          </span>
        ) : null}
        {rowPropOn(mask, 'creator') ? (
          <span className={COL_CREATOR}>
            <Tip label={memberName(workspaceId, task.createdBy)}>
              <MemberAvatar workspaceId={workspaceId} userId={task.createdBy} size={18} />
            </Tip>
          </span>
        ) : null}
        {on(BoardFeature.DUE_DATE) && rowPropOn(mask, 'due') ? (
          <Tip label={dueTip}>
          <span className={COL_DUE}>
          <DateMenu value={task.dueOn} onPick={(d) => void updateTask(id, { dueOn: d })} title={t('boards.f.dueOn')} align="end" {...req('due')}>
            <button
              type="button"
              onClick={stop}
              disabled={!canEdit}
              className={cx('inline-flex h-6 items-center justify-end gap-1 rounded-[var(--radius-icon)] px-1 text-caption tabular-nums hover:bg-hover disabled:pointer-events-none mobile:justify-start', isOverdue(task.dueOn, today, done) ? 'text-danger-text' : 'text-muted', !task.dueOn && 'opacity-0 group-hover/row:opacity-100 mobile:hidden')}
              aria-label={t('boards.f.dueOn')}
            >
              <CalendarClock className="size-3 shrink-0" aria-hidden />
              {task.dueOn ? formatDue(task.dueOn, today) : ''}
            </button>
          </DateMenu>
          </span>
          </Tip>
        ) : null}
      </div>
    </TaskContextMenu>
  );
});

/** Actions on the selected tasks (ADR-0042 §5: статус, исполнитель, лейбл, архив). */
function BulkBar({ boardId, workspaceId }: { boardId: string; workspaceId: string }): ReactNode {
  const sel = useBoardsUi(useShallow((s) => Object.keys(s.selected)));
  const clear = useBoardsUi((s) => s.clearSelection);
  const me = myUserId();
  const btn = 'inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-control text-fg hover:bg-hover data-[state=open]:bg-active';
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center px-4" data-testid="bulk-bar">
      <div className="mat-popover pointer-events-auto flex max-w-full items-center gap-1 overflow-x-auto rounded-full px-2 py-1 shadow-[var(--shadow-popover)]">
        <span className="whitespace-nowrap px-2 text-control font-medium tabular-nums">{plural('boards.selectedN', sel.length)}</span>
        <StatusMenu boardId={boardId} value="" onPick={(statusId) => void bulkUpdate(sel, { statusId })}>
          <button type="button" className={btn} data-testid="bulk-status">
            {t('boards.f.status')} <ChevronDown className="size-3.5" aria-hidden />
          </button>
        </StatusMenu>
        <PriorityMenu value={-1 as unknown as TaskPriority} onPick={(priority) => void bulkUpdate(sel, { priority })}>
          <button type="button" className={btn}>
            {t('boards.f.priority')} <ChevronDown className="size-3.5" aria-hidden />
          </button>
        </PriorityMenu>
        <AssigneeMenu
          workspaceId={workspaceId}
          boardId={boardId}
          value={[]}
          onToggle={(u) => {
            const s = useBoards.getState();
            for (const id of sel) {
              const x = s.tasks[id];
              if (x) void setAssignees(id, addAssignee(draftsOf(x.assignees), u));
            }
          }}
          onNone={() => sel.forEach((id) => void setAssignees(id, []))}
        >
          <button type="button" className={btn}>
            {t('boards.f.assignee')} <ChevronDown className="size-3.5" aria-hidden />
          </button>
        </AssigneeMenu>
        <LabelMenu
          boardId={boardId}
          value={[]}
          canCreate={false}
          onToggle={(l) => {
            const s = useBoards.getState();
            for (const id of sel) {
              const x = s.tasks[id];
              if (x && !x.labelIds.includes(l)) void updateTask(id, { labelIds: [...x.labelIds, l] });
            }
          }}
        >
          <button type="button" className={btn}>
            {t('boards.f.label')} <ChevronDown className="size-3.5" aria-hidden />
          </button>
        </LabelMenu>
        <Button
          variant="ghost"
          className="text-danger-text"
          onClick={() => {
            const s = useBoards.getState();
            const p = s.boards[boardId]?.permissions;
            void bulkArchive(sel.filter((id) => {
              const x = s.tasks[id];
              return !!x && mayArchiveTask(x, p, me);
            }));
            clear();
          }}
        >
          <Archive className="size-3.5" aria-hidden /> {t('boards.archive')}
        </Button>
        <button type="button" aria-label={t('boards.clearSelection')} onClick={clear} className="grid size-7 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg">
          <X className="size-4" aria-hidden />
        </button>
      </div>
    </div>
  );
}

export type { MatchCtx };

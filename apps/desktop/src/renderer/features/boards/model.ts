import { BoardStatusType, Permission, type Board, type BoardStatus, type Task } from '@calaba/protocol';
import { isDone, matchTask, type FilterState, type MatchCtx } from '../../lib/boards/filter';
import { taskAuthor } from '../../lib/boards/access';
import { byPosition } from '../../lib/boards/position';
import type { BoardsData } from '../../lib/boards/reducers';
import type { BoardPrefs } from '../../stores/boardsUi';
import { isRecentCompletion, statusShown, taskShown } from '../../lib/boards/completion';
import type { Tri } from '../../lib/permissions';

/**
 * What the board views show (ADR-0042 §5): permissions of the viewer (Board.permissions, the
 * server's bits — the client only hides UI), the visible columns and the tasks of each after the
 * filter and «Показывать завершённые». Pure: used inside store selectors (useShallow over id lists).
 */
export const VIEW_BOARD = BigInt(Permission.VIEW_BOARD);
export const CREATE_TASKS = BigInt(Permission.CREATE_TASKS);
export const EDIT_TASKS = BigInt(Permission.EDIT_TASKS);
export const MANAGE_BOARD = BigInt(Permission.MANAGE_BOARD);

export const hasBit = (perms: bigint | undefined, bit: bigint): boolean => ((perms ?? 0n) & bit) === bit;

/** CBF-73: statuses, labels and milestones of a board are EDIT_TASKS' («Править любые задачи»). */
export const mayEditBoardItems = (perms: bigint | undefined): boolean => hasBit(perms, EDIT_TASKS);

/** The board-settings sections of statuses, labels and milestones (EDIT_TASKS); the rest is MANAGE_BOARD's. */
const ITEM_SETTINGS_TABS: readonly string[] = ['statuses', 'labels', 'milestones'];

/**
 * Whether the viewer sees a board-settings section (the server decides; this only hides). CBF-266:
 * «Доступ» is every viewer's — read-only without MANAGE_BOARD (mayManageAccess).
 */
export function settingsTabShown(id: string, perms: bigint | undefined): boolean {
  if (id === 'access') return true;
  return ITEM_SETTINGS_TABS.includes(id) ? mayEditBoardItems(perms) : hasBit(perms, MANAGE_BOARD);
}

/** CBF-266: whether «Доступ» is editable (MANAGE_BOARD); everyone else who sees the board reads it. */
export const mayManageAccess = (perms: bigint | undefined): boolean => hasBit(perms, MANAGE_BOARD);

/** Where «Настройки доски» opens: «Основное» for a manager, «Статусы» for an editor only; null — no entry. */
export function settingsEntryTab(perms: bigint | undefined): 'general' | 'statuses' | null {
  return hasBit(perms, MANAGE_BOARD) ? 'general' : mayEditBoardItems(perms) ? 'statuses' : null;
}

/**
 * Why edit controls are locked (tooltip of a disabled «Добавить»): an archived task; a card seen
 * only as its watcher / approver (`cardOnly`: a task-scoped board, no CREATE_TASKS on the card) —
 * there neither authorship nor «Править любые задачи» counts without «Видеть доску» (ADR-0115,
 * CBF-51); otherwise no right to edit it.
 */
export function editLockKey(archived: boolean, cardOnly = false): 'boards.err.archivedTask' | 'boards.needEditRight' | 'boards.needEditRightCard' {
  if (archived) return 'boards.err.archivedTask';
  return cardOnly ? 'boards.needEditRightCard' : 'boards.needEditRight';
}

/**
 * Whether a board override leaves its target without «Видеть доску» (ADR-0115): a deny, or neutral
 * on a private board unless a role override of the person allows it there (`viaRole`).
 */
export function lacksView(view: Tri, isPrivate: boolean, viaRole: boolean): boolean {
  return view === 'deny' || (view === 'inherit' && isPrivate && !viaRole);
}

/**
 * The note under a bit's row in «Доступ» (CBF-51): without «Видеть доску» «Создавать задачи» ✓ is
 * create-only, and «Править любые задачи» / «Управлять доской» ✓ do nothing — the server drops them.
 */
export function accessRowNote(bit: bigint, value: Tri, noView: boolean): 'boards.perm.createOnly' | 'boards.perm.needsView' | null {
  if (!noView || value !== 'allow') return null;
  if (bit === CREATE_TASKS) return 'boards.perm.createOnly';
  return bit === EDIT_TASKS || bit === MANAGE_BOARD ? 'boards.perm.needsView' : null;
}

/**
 * CREATE_TASKS edits tasks one authored (taskAuthor: oneself or one's bot, ADR-0151) or is assigned
 * to; EDIT_TASKS any (boards.proto).
 */
export function mayEditTask(t: Pick<Task, 'createdBy' | 'assignees' | 'archivedAt'>, perms: bigint | undefined, me: string): boolean {
  if (t.archivedAt) return false;
  if (hasBit(perms, EDIT_TASKS)) return true;
  return hasBit(perms, CREATE_TASKS) && (taskAuthor(t, me) || t.assignees.some((a) => a.userId === me));
}

/** EDIT_TASKS, or the author (taskAuthor) with CREATE_TASKS — the server's rule for both archive and restore. */
export function mayRestoreTask(t: Pick<Task, 'createdBy'>, perms: bigint | undefined, me: string): boolean {
  return hasBit(perms, EDIT_TASKS) || (hasBit(perms, CREATE_TASKS) && taskAuthor(t, me));
}

export function mayArchiveTask(t: Pick<Task, 'createdBy' | 'archivedAt'>, perms: bigint | undefined, me: string): boolean {
  return !t.archivedAt && mayRestoreTask(t, perms, me);
}

/**
 * «Превратить в проект» (ADR-0175 §7): a live top-level task (with or without subtasks — the server
 * converts both; a task-scoped viewer is excluded by the caller), on a board with the projects
 * feature, for a MANAGE_BOARD viewer. The server decides; this only hides the item.
 */
export function mayConvertToProject(t: Pick<Task, 'parentId' | 'archivedAt'>, perms: bigint | undefined, projectsOn: boolean): boolean {
  return projectsOn && !t.parentId && !t.archivedAt && hasBit(perms, MANAGE_BOARD);
}

export const sortedStatuses = (b: Pick<Board, 'statuses'> | undefined): BoardStatus[] => [...(b?.statuses ?? [])].sort((x, y) => x.position - y.position);

export const doneType = (type: BoardStatusType | undefined): boolean => type === BoardStatusType.COMPLETED || type === BoardStatusType.CANCELLED;

export function statusMap(b: Pick<Board, 'statuses'> | undefined): Record<string, BoardStatus> {
  const out: Record<string, BoardStatus> = {};
  for (const s of b?.statuses ?? []) out[s.id] = s;
  return out;
}

/** The kanban's columns: shown (in order) and hidden (the «Скрытые» strip: hidden by hand or by the completion filter). */
export function columnsOf(b: Board | undefined, prefs: Pick<BoardPrefs, 'hidden' | 'completion'>): { shown: BoardStatus[]; hidden: BoardStatus[] } {
  const shown: BoardStatus[] = [];
  const hidden: BoardStatus[] = [];
  for (const s of sortedStatuses(b)) {
    if (prefs.hidden.includes(s.id) || !statusShown(prefs.completion, s.type)) hidden.push(s);
    else shown.push(s);
  }
  return { shown, hidden };
}

const EMPTY: readonly string[] = [];

/**
 * A status column as the kanban shows it (ids in board order); `noSubs`: subtask cards are not
 * drawn (CBF-277: the kanban keeps them inside the parent card); `parents` — the parents shown
 * for a matching subtask's sake even though they do not match themselves.
 */
export function visibleColumn(s: BoardsData, boardId: string, statusId: string, filter: FilterState, ctx: MatchCtx, noSubs = false, parents?: readonly string[]): readonly string[] {
  const ids = s.columns[boardId]?.[statusId] ?? EMPTY;
  if (filter.conds.length === 0 && !noSubs) return ids;
  return ids.filter((id) => {
    const t = s.tasks[id];
    if (!t || (noSubs && t.parentId)) return false;
    return matchTask(t, filter, ctx) || (!t.parentId && parents?.includes(id) === true);
  });
}

/**
 * The task ids of a status column as the kanban shows them (before the sort): the filter, the
 * subtask switch and, for a done column, the «Завершённые за день / неделю / месяц» window (CBF-229).
 */
export function columnTaskIds(s: BoardsData, boardId: string, status: Pick<BoardStatus, 'id' | 'type'>, prefs: Pick<BoardPrefs, 'filter' | 'completion'>, ctx: MatchCtx, noSubs: boolean, parents?: readonly string[]): readonly string[] {
  const list = visibleColumn(s, boardId, status.id, prefs.filter, ctx, noSubs, parents);
  if (!isRecentCompletion(prefs.completion) || !doneType(status.type)) return list;
  const now = Date.now();
  return list.filter((id) => {
    const x = s.tasks[id];
    return !!x && taskShown(prefs.completion, x, now);
  });
}

/**
 * «Скрывать пустые столбцы» (CBF-236): the columns the kanban renders. `shown` is the columns
 * the viewer has not hidden by hand (those stay hidden whatever this does), `filled` the ids among them
 * that hold a task. Off: all of `shown`. On: the filled ones, in order; while a card is dragged the empty
 * ones are appended after them (the columns already on screen do not move under the pointer), so a card
 * can be dropped into an empty status. Nothing filled at all: every column, the board's normal look.
 */
export function kanbanColumns(shown: readonly BoardStatus[], filled: ReadonlySet<string>, hideEmpty: boolean, dragging: boolean): readonly BoardStatus[] {
  if (!hideEmpty) return shown;
  const full = shown.filter((s) => filled.has(s.id));
  if (full.length === 0) return shown;
  return dragging ? [...full, ...shown.filter((s) => !filled.has(s.id))] : full;
}

const NO_PARENTS: readonly string[] = [];

/**
 * Parents whose loaded subtask matches the filter (CBF-277): the kanban keeps such a parent on
 * the board even though the parent itself does not match — the subtask lives in the parent's
 * expanded list and is highlighted there. Empty without a filter; the subtask may sit in any
 * column (a hidden one included — the parent's list shows its subtasks regardless). Sorted, so a
 * store selector (useShallow) keeps the array stable while nothing moved.
 */
export function matchingParents(s: BoardsData, boardId: string, filter: FilterState, ctx: MatchCtx): readonly string[] {
  if (filter.conds.length === 0) return NO_PARENTS;
  const out = new Set<string>();
  for (const ids of Object.values(s.columns[boardId] ?? {})) {
    for (const id of ids) {
      const t = s.tasks[id];
      if (t?.parentId && matchTask(t, filter, ctx)) out.add(t.parentId);
    }
  }
  return out.size ? [...out].sort() : NO_PARENTS;
}

/**
 * The loaded subtasks of a parent (any status, board order) — the parent card's expanded list
 * (CBF-277). Pure: used inside a store selector (useShallow over the id list).
 */
export function subtaskIdsOf(s: BoardsData, boardId: string, parentId: string): readonly string[] {
  const out: string[] = [];
  for (const st of sortedStatuses(s.boards[boardId])) {
    for (const id of s.columns[boardId]?.[st.id] ?? EMPTY) {
      if (s.tasks[id]?.parentId === parentId) out.push(id);
    }
  }
  return out;
}

/** Every visible task of the board (list view, keyboard navigation), status by status. */
export function visibleTasks(s: BoardsData, b: Board, prefs: Pick<BoardPrefs, 'filter' | 'completion'>, ctx: MatchCtx): Task[] {
  const out: Task[] = [];
  // «Завершённые за день / неделю / месяц»: the done statuses pass the status gate, the tasks the window.
  const recent = isRecentCompletion(prefs.completion);
  for (const st of sortedStatuses(b)) {
    if (!statusShown(prefs.completion, st.type)) continue;
    const window = recent && doneType(st.type);
    for (const id of s.columns[b.id]?.[st.id] ?? EMPTY) {
      const t = s.tasks[id];
      if (t && (!window || taskShown(prefs.completion, t)) && matchTask(t, prefs.filter, ctx)) out.push(t);
    }
  }
  return out;
}

export { byPosition, isDone };

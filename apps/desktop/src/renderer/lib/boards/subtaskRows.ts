import { BoardStatusType, TaskPriority, type Board, type BoardStatus, type Task } from '@calaba/protocol';

/**
 * Pure bits of the task page's «Подзадачи» section: the row
 * ordering of its menu (Manual keeps the parent's position order) and the status the hover
 * checkbox moves a row to. Kept out of the component for tests (lib/boards style).
 */

export type SubtaskSort = 'manual' | 'status' | 'priority' | 'title';

export const SUBTASK_SORTS: readonly SubtaskSort[] = ['manual', 'status', 'priority', 'title'];

const PRIORITY_RANK: Readonly<Record<TaskPriority, number>> = {
  [TaskPriority.URGENT]: 0,
  [TaskPriority.HIGH]: 1,
  [TaskPriority.MEDIUM]: 2,
  [TaskPriority.LOW]: 3,
  [TaskPriority.NONE]: 4,
};

const statusPos = (boards: Readonly<Record<string, Board | undefined>>, t: Task): number => boards[t.boardId]?.statuses.find((s) => s.id === t.statusId)?.position ?? 0;

/**
 * Order the section's rows: `manual` is the parent's position order as loaded; the rest re-sort
 * by the field, index breaking ties. Rows not in the store yet fall to the end in their places —
 * they are dropped from the answer and appear when the gateway delivers them.
 */
export function sortSubtasks(rows: readonly (Task | undefined)[], boards: Readonly<Record<string, Board | undefined>>, sort: SubtaskSort): string[] {
  const withIdx = rows.map((t, i) => ({ t, i }));
  if (sort !== 'manual') {
    withIdx.sort((a, b) => {
      const x = a.t;
      const y = b.t;
      if (!x || !y) return x ? -1 : y ? 1 : a.i - b.i;
      const d = sort === 'title' ? x.title.localeCompare(y.title, undefined, { sensitivity: 'base', numeric: true }) : sort === 'priority' ? PRIORITY_RANK[x.priority] - PRIORITY_RANK[y.priority] : statusPos(boards, x) - statusPos(boards, y);
      return d !== 0 ? d : a.i - b.i;
    });
  }
  return withIdx.flatMap(({ t }) => (t ? [t.id] : []));
}

/**
 * The status the row's hover checkbox moves the subtask to: completing goes to the board's first
 * COMPLETED status, reopening to its first UNSTARTED one, else BACKLOG, else the first. Undefined
 * when the board has nowhere to go — the checkbox then does nothing.
 */
export function checkboxStatus(statuses: readonly BoardStatus[], done: boolean): string | undefined {
  const sorted = [...statuses].sort((a, b) => a.position - b.position);
  const first = (...types: BoardStatusType[]): BoardStatus | undefined => sorted.find((s) => types.includes(s.type));
  return done ? (first(BoardStatusType.UNSTARTED, BoardStatusType.BACKLOG) ?? sorted[0])?.id : first(BoardStatusType.COMPLETED)?.id;
}

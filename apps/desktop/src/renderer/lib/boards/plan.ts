import { BoardStatusType, type Board, type Task } from '@calaba/protocol';

/**
 * «Оценка и срок до начала работы» (ADR-0171) on the client: the mirror of the server's plan gate,
 * for the UI only (the server answers 409 PLAN_REQUIRED). A top-level task entering a STARTED
 * status from another type needs an estimate and a due date; moves within STARTED, to other
 * types and of subtasks are free. Pure.
 */
export type PlanField = 'estimate' | 'dueOn';

export function planMissing(
  task: Pick<Task, 'parentId' | 'statusId' | 'estimate' | 'dueOn'>,
  board: Pick<Board, 'planRequired' | 'statuses'> | undefined,
  toStatusId: string,
  next: Partial<Pick<Task, 'estimate' | 'dueOn'>> = {},
): PlanField | null {
  if (!board?.planRequired || task.parentId || toStatusId === task.statusId) return null;
  const typeOf = (id: string): BoardStatusType | undefined => board.statuses.find((s) => s.id === id)?.type;
  if (typeOf(toStatusId) !== BoardStatusType.STARTED || typeOf(task.statusId) === BoardStatusType.STARTED) return null;
  if (!(next.estimate ?? task.estimate)) return 'estimate';
  if (!(next.dueOn ?? task.dueOn)) return 'dueOn';
  return null;
}

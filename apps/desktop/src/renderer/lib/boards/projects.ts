import { BoardProjectStatus, type BoardProject, type BoardProjectProgress } from '@calaba/protocol';
import type { MessageKey } from '../../i18n';

/**
 * Board projects (ADR-0175): a group of a board's tasks with a lifecycle. Pure helpers for the
 * «Проекты» dialog, the pickers and the list grouping.
 */

/** The lifecycle in order (as in Linear); UNSPECIFIED is never sent. */
export const PROJECT_STATUSES: readonly BoardProjectStatus[] = [
  BoardProjectStatus.BACKLOG,
  BoardProjectStatus.PLANNED,
  BoardProjectStatus.STARTED,
  BoardProjectStatus.COMPLETED,
  BoardProjectStatus.CANCELLED,
];

export const PROJECT_STATUS_LABEL: Record<BoardProjectStatus, MessageKey> = {
  [BoardProjectStatus.UNSPECIFIED]: 'projects.status.backlog',
  [BoardProjectStatus.BACKLOG]: 'projects.status.backlog',
  [BoardProjectStatus.PLANNED]: 'projects.status.planned',
  [BoardProjectStatus.STARTED]: 'projects.status.started',
  [BoardProjectStatus.COMPLETED]: 'projects.status.completed',
  [BoardProjectStatus.CANCELLED]: 'projects.status.cancelled',
};

/** The status's label key; an unknown value (a newer server) reads as backlog. */
export const projectStatusLabel = (s: BoardProjectStatus): MessageKey => (PROJECT_STATUS_LABEL as Partial<Record<number, MessageKey>>)[s] ?? 'projects.status.backlog';

/** A finished project (completed / cancelled): dimmed in lists, its target date never overdue. */
export const projectClosed = (s: BoardProjectStatus): boolean => s === BoardProjectStatus.COMPLETED || s === BoardProjectStatus.CANCELLED;

export interface ProjectProgress {
  /** Completed tasks. */
  done: number;
  /** Tasks that count: all but the cancelled ones. */
  total: number;
  /** 0..100, rounded down (100 only when everything counted is done); 0 when nothing counts. */
  percent: number;
}

/**
 * Progress of a project (ADR-0175 §5): completed / (all − cancelled). No tasks, or only
 * cancelled ones, is 0 of 0 — 0 %, not a division by zero.
 */
export function projectProgress(p: Pick<BoardProjectProgress, 'backlog' | 'unstarted' | 'started' | 'completed' | 'cancelled'> | undefined): ProjectProgress {
  if (!p) return { done: 0, total: 0, percent: 0 };
  const total = p.backlog + p.unstarted + p.started + p.completed;
  const done = p.completed;
  return { done, total, percent: total > 0 ? Math.floor((done * 100) / total) : 0 };
}

/** Projects by position (the board's order), a new array. */
export function sortedProjects<P extends Pick<BoardProject, 'position'>>(list: readonly P[] | undefined): P[] {
  return [...(list ?? [])].sort((a, b) => a.position - b.position);
}

/**
 * The editor's dates check: both are optional; the target may not be before the start (the
 * server answers 422 targetOn). "YYYY-MM-DD" strings compare as dates.
 */
export const datesValid = (startOn: string, targetOn: string): boolean => !startOn || !targetOn || targetOn >= startOn;

/**
 * The «Проекты» dialog's rows: the live list of the board (BOARD_UPDATE keeps it current) with
 * description and progress of the last GET laid over by id — a project created after that GET
 * shows without them until the next one.
 */
export function withDetails(live: readonly BoardProject[] | undefined, details: readonly BoardProject[] | null | undefined): BoardProject[] {
  const byId = new Map((details ?? []).map((p) => [p.id, p] as const));
  return sortedProjects(live).map((p) => {
    const d = byId.get(p.id);
    return d ? { ...p, description: d.description, ...(d.progress ? { progress: d.progress } : {}) } : p;
  });
}

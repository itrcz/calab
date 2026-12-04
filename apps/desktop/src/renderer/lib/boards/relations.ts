import { TaskRelationKind, type LockedTask, type Task } from '@calaba/protocol';

/**
 * Pure bits of the task's «Связи» section (CBF-248, ADR-0182): which group a relation falls in
 * and how its row is drawn. A related task the viewer can open is a plain row (`open`); one they
 * cannot is `locked` — with its key, title and status when its board shares them
 * (TaskResponse.locked_related), or a bare «Задача без доступа» when it does not (`stub`
 * undefined), so a relation never leaves an empty group header. Before the full task answer
 * arrives (`loaded` false) an unknown side is not drawn yet.
 */

export type RelationGroup = 'blocks' | 'blocked' | 'relates' | 'duplicates';

export type RelationRow =
  | { other: string; kind: TaskRelationKind; view: 'open' }
  | { other: string; kind: TaskRelationKind; view: 'locked'; stub: LockedTask | undefined };

export function relationGroup(task: Pick<Task, 'id'>, r: { taskId: string; kind: TaskRelationKind }): RelationGroup {
  if (r.kind === TaskRelationKind.BLOCKS) return r.taskId === task.id ? 'blocks' : 'blocked';
  return r.kind === TaskRelationKind.RELATES ? 'relates' : 'duplicates';
}

export function relationRows(
  task: Pick<Task, 'id' | 'relations'>,
  known: ReadonlySet<string>,
  locked: Readonly<Record<string, LockedTask>>,
  loaded: boolean,
): Record<RelationGroup, RelationRow[]> {
  const g: Record<RelationGroup, RelationRow[]> = { blocks: [], blocked: [], relates: [], duplicates: [] };
  for (const r of task.relations) {
    const other = r.taskId === task.id ? r.relatedId : r.taskId;
    const group = g[relationGroup(task, r)];
    if (known.has(other)) group.push({ other, kind: r.kind, view: 'open' });
    else if (locked[other] || loaded) group.push({ other, kind: r.kind, view: 'locked', stub: locked[other] });
  }
  return g;
}

/** The remove call of a row: a blocker the viewer cannot open is removed from this task's side. */
export function removeArgs(task: Pick<Task, 'id'>, group: RelationGroup, row: RelationRow): [string, string] {
  return group === 'blocked' && row.view === 'open' ? [row.other, task.id] : [task.id, row.other];
}

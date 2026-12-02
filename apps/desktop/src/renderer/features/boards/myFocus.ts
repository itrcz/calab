import { BoardStatusType, type Task } from '@calaba/protocol';
import { focusOf, type FocusGroup } from './ListView';

/**
 * «Мои задачи» grouped by «Фокус» (CBF-232): Срочные → Активные → Бэклог (→
 * Завершённые when the completion shows done tasks). One level: each task by its own board's status
 * type (wave 1's `focusOf` — not duplicated). Pure, for unit tests.
 */
export interface MyFocusGroup {
  key: FocusGroup;
  tasks: Task[];
}

/** The groups in their order, only the non-empty ones. `typeOf` — the task's status type, `urgentOn` — its board has PRIORITY (both its own board's). */
export function myFocusGroups(list: readonly Task[], typeOf: (x: Task) => BoardStatusType | undefined, urgentOn: (x: Task) => boolean): MyFocusGroup[] {
  const buckets = new Map<FocusGroup, Task[]>();
  for (const x of list) {
    const k = focusOf(typeOf(x), x.priority, urgentOn(x));
    const b = buckets.get(k);
    if (b) b.push(x);
    else buckets.set(k, [x]);
  }
  const order: FocusGroup[] = ['urgent', 'active', 'backlog', 'done'];
  return order.flatMap((key) => {
    const tasks = buckets.get(key);
    return tasks ? [{ key, tasks }] : [];
  });
}

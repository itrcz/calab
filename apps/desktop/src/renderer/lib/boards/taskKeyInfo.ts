import { create } from 'zustand';
import { boardsApi } from '../../services/boardsApi';
import { MAX_TASK_KEYS } from './taskKeys';

/**
 * Which task keys of a task's texts I may open (CBF-311, ADR-0194): asked of the server in one
 * request per task view and tick (`ensureTaskKeys`), however many keys the description and the
 * comments draw — the server knows the access, the client never guesses. A key that is no task
 * or a task I do not see is `none` and stays plain text. Answers are kept for a minute per
 * workspace (keys are unique in a workspace).
 */
export type TaskKeyInfo =
  | { state: 'task'; id: string; boardId: string; title: string }
  | { state: 'none' | 'loading' };

interface Entry {
  v: TaskKeyInfo;
  at: number;
}

interface TaskKeysState {
  byWs: Readonly<Record<string, Readonly<Record<string, Entry>>>>;
  setMany: (ws: string, vs: ReadonlyArray<[string, TaskKeyInfo]>) => void;
}

export const useTaskKeyInfo = create<TaskKeysState>()((set) => ({
  byWs: {},
  setMany: (ws, vs) =>
    set((s) => {
      const now = Date.now();
      const next = { ...(s.byWs[ws] ?? {}) };
      for (const [k, v] of vs) next[k] = { v, at: now };
      return { byWs: { ...s.byWs, [ws]: next } };
    }),
}));

const TTL_MS = 60_000;
/** taskId → [workspace, keys]: the keys asked through that task this tick. */
const pending = new Map<string, { ws: string; keys: Set<string> }>();
let scheduled = false;

function flush(): void {
  scheduled = false;
  for (const [taskId, { ws, keys }] of pending) {
    pending.delete(taskId);
    const known = useTaskKeyInfo.getState().byWs[ws] ?? {};
    const ask = [...keys].filter((k) => {
      const e = known[k];
      return !e || (e.v.state !== 'loading' && Date.now() - e.at > TTL_MS);
    });
    for (let i = 0; i < ask.length; i += MAX_TASK_KEYS) {
      const part = ask.slice(i, i + MAX_TASK_KEYS);
      useTaskKeyInfo.getState().setMany(ws, part.map((k) => [k, { state: 'loading' }]));
      boardsApi.tasks
        .keys(taskId, part)
        .then((r) => {
          const got = new Map(r.tasks.map((x) => [x.key, x]));
          useTaskKeyInfo.getState().setMany(
            ws,
            part.map((k): [string, TaskKeyInfo] => {
              const x = got.get(k);
              return [k, x ? { state: 'task', id: x.id, boardId: x.boardId, title: x.title } : { state: 'none' }];
            }),
          );
        })
        .catch(() => {
          // Plain text until the next mount after the TTL tries again.
          useTaskKeyInfo.getState().setMany(ws, part.map((k) => [k, { state: 'none' }]));
        });
    }
  }
}

/** Resolve `keys` (normalised, «DEV-12») of task `taskId`'s texts in workspace `ws`, batched per tick. */
export function ensureTaskKeys(taskId: string, ws: string, keys: readonly string[]): void {
  if (!taskId || !ws || !keys.length) return;
  let p = pending.get(taskId);
  if (!p) {
    p = { ws, keys: new Set() };
    pending.set(taskId, p);
  }
  for (const k of keys) p.keys.add(k);
  if (!scheduled) {
    scheduled = true;
    queueMicrotask(flush);
  }
}

/** For tests. */
export function resetTaskKeyInfo(): void {
  pending.clear();
  useTaskKeyInfo.setState({ byWs: {} });
}

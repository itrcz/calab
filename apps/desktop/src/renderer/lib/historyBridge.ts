import { boardsPath, isManagedPath } from './boards/address';
import type { Loc } from './navHistory';

/**
 * The browser history entry of a place (web, ADR-0179): `history.state.calabLoc = { i, loc }`.
 * `i` is the entry's position among ours in this tab (0 = the page's first entry), `loc` the place
 * (lib/navHistory.ts). Pure: services/historyBridge.ts writes and reads them.
 */
export const STATE_KEY = 'calabLoc';

export interface Entry {
  i: number;
  loc: Loc;
}

const KINDS = new Set<string>(['room', 'cal', 'board', 'task', 'disk', 'wiki', 'canvas', 'tel', 'app', 'mail', 'file']);

/** `history.state` with our entry set; other keys (webPush, the phone's `calabNav`) are kept. */
export function withEntry(state: unknown, e: Entry): Record<string, unknown> {
  const base = state && typeof state === 'object' && !Array.isArray(state) ? (state as Record<string, unknown>) : {};
  return { ...base, [STATE_KEY]: { i: e.i, loc: e.loc } };
}

/**
 * Our entry in `history.state`, or null — a foreign or wiped state (a link landing's `replaceState(null)`),
 * or a malformed one: the state survives reloads and releases, so it is checked, not trusted.
 */
export function readEntry(state: unknown): Entry | null {
  if (!state || typeof state !== 'object') return null;
  const raw = (state as Record<string, unknown>)[STATE_KEY];
  if (!raw || typeof raw !== 'object') return null;
  const { i, loc } = raw as { i?: unknown; loc?: unknown };
  if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || !loc || typeof loc !== 'object') return null;
  const l = loc as Record<string, unknown>;
  if (typeof l['kind'] !== 'string' || !KINDS.has(l['kind'])) return null;
  if (l['kind'] === 'mail') {
    if (!l['box'] || typeof l['box'] !== 'object' || typeof l['boxKey'] !== 'string') return null;
  } else if (typeof l['ws'] !== 'string' || !l['ws']) return null;
  if ((l['kind'] === 'board' || l['kind'] === 'task') && typeof l['board'] !== 'string') return null;
  if (l['kind'] === 'task' && typeof l['task'] !== 'string') return null;
  return { i, loc: loc as Loc };
}

/**
 * The address of an entry: only where the app already owns the address bar (`/`, `/b/…`, `/t/…`) —
 * a board is `/b/<id>`, a task `/t/<KEY-N>` (the links «Копировать ссылку» gives), anything else `/`.
 * Null = keep the current address (a wiki, meeting, invite or admin address is never rewritten).
 */
export function entryPath(loc: Loc, pathname: string, taskKey: string | undefined): string | null {
  if (!isManagedPath(pathname)) return null;
  if (loc.kind === 'task') return boardsPath({ active: true, boardId: loc.board, taskKey });
  if (loc.kind === 'board') return boardsPath({ active: true, boardId: loc.board, taskKey: undefined });
  return '/';
}

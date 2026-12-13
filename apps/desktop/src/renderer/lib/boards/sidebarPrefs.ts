/**
 * My settings of the boards column's items (ADR-0180), pure: how each item shows («Всегда»,
 * «Когда есть счётчик», «Не показывать») and my order of the items. They live in UserSettings —
 * `board_sidebar_hidden` («Не показывать»), `board_sidebar_counted` («Когда есть счётчик») and
 * `board_sidebar_order` — the same on every device.
 *
 * Item keys: `my_tasks`, `search:<id>` (the top items), `favorites`, `projects`, `boards` (the
 * boards without a category), `cat:<id>`, `hidden`, `archive` (the bins, always last). Folders are
 * not items (CBF-265: they live inside «Избранное», without settings), and a stored `folder:<id>`
 * key of the old column groups reads as stale and drops on the next write.
 * The visibility keys are shared by every workspace (a category / search id is unique);
 * the order keys carry the workspace (`<workspace id>/<key>`): «Избранное» may stand first in one
 * workspace and last in another.
 */

export type ShowMode = 'always' | 'count' | 'never';

/** How an item shows: «Не показывать» wins over «Когда есть счётчик». */
export function showMode(key: string, hidden: readonly string[], counted: readonly string[]): ShowMode {
  if (hidden.includes(key)) return 'never';
  if (counted.includes(key)) return 'count';
  return 'always';
}

/** Both lists after choosing `mode` for `key` (an item is in at most one of them). */
export function withMode(key: string, mode: ShowMode, hidden: readonly string[], counted: readonly string[]): { hidden: string[]; counted: string[] } {
  const h = hidden.filter((k) => k !== key);
  const c = counted.filter((k) => k !== key);
  if (mode === 'never') h.push(key);
  if (mode === 'count') c.push(key);
  return { hidden: h, counted: c };
}

/** Whether an item is in the column now: «Всегда» — yes; «Когда есть счётчик» — while its count is above 0. */
export function isShown(mode: ShowMode, count: number): boolean {
  return mode === 'always' || (mode === 'count' && count > 0);
}

/** The order key of an item in a workspace. */
export const orderKey = (workspaceId: string, key: string): string => `${workspaceId}/${key}`;

/**
 * The items of one zone (`keys`, in their shared order) in my order: the ones I placed by my order,
 * every other one right after the item that precedes it in the shared order (a new category shows
 * up next to its shared neighbour, not at the end).
 */
export function applyOrder(keys: readonly string[], order: readonly string[], workspaceId: string): string[] {
  const prefix = `${workspaceId}/`;
  const rank = new Map<string, number>();
  order.forEach((k, i) => {
    if (k.startsWith(prefix)) rank.set(k.slice(prefix.length), i);
  });
  const out = keys.filter((k) => rank.has(k)).sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
  if (out.length === keys.length) return out;
  keys.forEach((k, i) => {
    if (rank.has(k)) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const p = out.indexOf(keys[j] ?? '');
      if (p >= 0) {
        at = p + 1;
        break;
      }
    }
    out.splice(at, 0, k);
  });
  return out;
}

/** The stored order with a workspace's zones replaced by `zones` (each in its new order); other workspaces stay. */
export function saveOrder(order: readonly string[], workspaceId: string, zones: ReadonlyArray<readonly string[]>): string[] {
  return [...clearOrder(order, workspaceId), ...zones.flat().map((k) => orderKey(workspaceId, k))];
}

/** The stored order without a workspace's items (its shared order back). */
export function clearOrder(order: readonly string[], workspaceId: string): string[] {
  const prefix = `${workspaceId}/`;
  return order.filter((k) => !k.startsWith(prefix));
}

/** `list` with `key` moved to `index` (among the others); unknown key → unchanged. */
export function moveKey(list: readonly string[], key: string, index: number): string[] {
  const at = list.indexOf(key);
  if (at < 0) return [...list];
  const rest = list.filter((k) => k !== key);
  rest.splice(Math.max(0, Math.min(index, rest.length)), 0, key);
  return rest;
}

/** One step up (-1) or down (1) within `list`; null at the edge or for an unknown key. */
export function stepKey(list: readonly string[], key: string, dir: -1 | 1): string[] | null {
  const at = list.indexOf(key);
  if (at < 0 || at + dir < 0 || at + dir >= list.length) return null;
  return moveKey(list, key, at + dir);
}

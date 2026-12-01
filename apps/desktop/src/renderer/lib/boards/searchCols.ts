/**
 * The task-search table's resizable columns (CBF-221). «Название» is the flexible column; the
 * others have a width in px. «Ключ» has none until the user drags it: then it fits its longest
 * key (the table measures it). Widths live in localStorage per user (a missing or broken value
 * means defaults).
 */

export type ResizableCol = 'key' | 'status' | 'board' | 'assignee' | 'updated';
export type ColWidths = Partial<Record<ResizableCol, number>>;

export const COL_NAMES: readonly ResizableCol[] = ['key', 'status', 'board', 'assignee', 'updated'];

/** Defaults of the columns that have one («Ключ» is fitted to its content instead). */
export const COL_DEFAULT: Record<Exclude<ResizableCol, 'key'>, number> = { status: 120, board: 132, assignee: 92, updated: 76 };

export const COL_MIN: Record<ResizableCol, number> = { key: 40, status: 72, board: 72, assignee: 48, updated: 56 };
export const COL_MAX: Record<ResizableCol, number> = { key: 240, status: 360, board: 360, assignee: 240, updated: 200 };

export function clampCol(col: ResizableCol, w: number): number {
  return Math.round(Math.max(COL_MIN[col], Math.min(COL_MAX[col], w)));
}

/** A stored value → the widths: unknown columns and non-finite numbers are dropped, the rest clamped. */
export function parseCols(raw: string | null): ColWidths {
  if (!raw) return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: ColWidths = {};
  for (const c of COL_NAMES) {
    const w = (v as Record<string, unknown>)[c];
    if (typeof w === 'number' && Number.isFinite(w)) out[c] = clampCol(c, w);
  }
  return out;
}

const storageKey = (userId: string): string => `calaba.taskSearchCols.${userId || 'anon'}`;

export function loadCols(userId: string): ColWidths {
  try {
    return parseCols(localStorage.getItem(storageKey(userId)));
  } catch {
    return {};
  }
}

export function saveCols(userId: string, cols: ColWidths): void {
  try {
    if (Object.keys(cols).length) localStorage.setItem(storageKey(userId), JSON.stringify(cols));
    else localStorage.removeItem(storageKey(userId));
  } catch {
    /* private mode / blocked storage: the widths last until the dialog closes */
  }
}

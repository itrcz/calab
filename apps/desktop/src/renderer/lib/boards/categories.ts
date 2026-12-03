import type { Board, BoardCategory } from '@calaba/protocol';
import type { Layout, RoomPlacement } from '../roomOrder';

/**
 * The boards list with categories (ADR-0058 §1, «как у комнат»): the top level («без категории»)
 * first, then the categories by position, each an ordered list of board ids. The drag & drop
 * planning of lib/roomOrder.ts works on the same `Layout` (ids are board ids). Pure.
 */

const byPos = <T extends { position: number; id: string }>(a: T, b: T): number => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Containers of the live boards. A board in an unknown category (its BOARD_CATEGORY_CREATE
 * not here yet, or deleted) goes to the top level. Categories without boards are listed too
 * (`showEmpty`: people who arrange them need a place to drop into); others hide them — a name
 * could hint at a closed board.
 */
export function boardLayout(boards: readonly Pick<Board, 'id' | 'position' | 'categoryId' | 'name'>[], categories: readonly BoardCategory[], showEmpty: boolean): Layout {
  const cats = [...categories].sort(byPos);
  const known = new Set(cats.map((c) => c.id));
  const top: string[] = [];
  const by = new Map<string, string[]>();
  const sorted = [...boards].sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
  for (const b of sorted) {
    if (b.categoryId && known.has(b.categoryId)) {
      const list = by.get(b.categoryId) ?? [];
      list.push(b.id);
      by.set(b.categoryId, list);
    } else top.push(b.id);
  }
  const out: Layout = [{ categoryId: null, rooms: top }];
  for (const c of cats) {
    const list = by.get(c.id) ?? [];
    if (list.length || showEmpty) out.push({ categoryId: c.id, rooms: list });
  }
  return out;
}

/**
 * The layout as row tokens for one `useShallow` selector: `h:<category>` for a header, `b:<board>`
 * for a row (the top level has no header). Collapsed categories keep only `keep` (the open board).
 */
export function layoutTokens(layout: Layout, collapsed: Readonly<Record<string, true>>, keep: string): string[] {
  const out: string[] = [];
  for (const c of layout) {
    if (c.categoryId) out.push(`h:${c.categoryId}`);
    const shut = !!c.categoryId && !!collapsed[c.categoryId];
    for (const id of c.rooms) if (!shut || id === keep) out.push(`b:${id}`);
  }
  return out;
}

type SidebarBoard = Pick<Board, 'id' | 'position' | 'categoryId' | 'name' | 'favorite' | 'favoritePosition' | 'hidden'>;

/** My starred boards in my order (ADR-0180): by favoritePosition, then id. A hidden board is never a favourite here. */
export function favoriteOrder<T extends Pick<Board, 'id' | 'favorite' | 'favoritePosition' | 'hidden'>>(boards: readonly T[]): T[] {
  return boards.filter((b) => b.favorite && !b.hidden).sort((a, b) => a.favoritePosition - b.favoritePosition || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface SidebarOptions {
  /** Categories without boards are listed (CREATE_BOARDS: a place to drop into). */
  showEmpty: boolean;
  collapsedCats: Readonly<Record<string, true>>;
  /** «Избранное» collapsed. */
  favShut: boolean;
  /** «Доски» collapsed. */
  allShut: boolean;
  /** «Скрытые» open. */
  hiddenOpen: boolean;
  /** The open board: stays in place in a collapsed section and while hidden, until I leave it. */
  keep: string;
}

/**
 * The boards sidebar as row tokens for one `useShallow` selector (ADR-0180), top to bottom:
 * - `F` «Избранное» header (only when something is starred), `f:<board>` its rows in my order;
 * - `A` «Доски» header, then the shared layout without my hidden boards — `h:<category>` /
 *   `b:<board>` (layoutTokens); `e` when every board is hidden;
 * - `H:<n>` «Скрытые · n» (n > 0), `x:<board>` its rows while open.
 * Collapsed «Избранное» shows no rows; collapsed «Доски» keeps only the open board and drops «Скрытые».
 */
export function sidebarTokens(boards: readonly SidebarBoard[], categories: readonly BoardCategory[], o: SidebarOptions): string[] {
  const out: string[] = [];
  const favs = favoriteOrder(boards);
  if (favs.length) {
    out.push('F');
    if (!o.favShut) for (const b of favs) out.push(`f:${b.id}`);
  }
  out.push('A');
  const shown = boards.filter((b) => !b.hidden || b.id === o.keep);
  const hidden = boards.filter((b) => b.hidden);
  if (o.allShut) {
    if (shown.some((b) => b.id === o.keep)) out.push(`b:${o.keep}`);
    return out;
  }
  out.push(...layoutTokens(boardLayout(shown, categories, o.showEmpty), o.collapsedCats, o.keep));
  if (hidden.length && !shown.length) out.push('e');
  if (hidden.length) {
    out.push(`H:${hidden.length}`);
    if (o.hiddenOpen) for (const id of boardLayout(hidden, categories, false).flatMap((c) => c.rooms)) out.push(`x:${id}`);
  }
  return out;
}

/** The wire shape of SetBoardOrderRequest.boards from room-order placements. */
export function boardPlacements(plan: readonly RoomPlacement[]): Array<{ boardId: string; categoryId: string; position: number }> {
  return plan.map((p) => ({ boardId: p.roomId, categoryId: p.categoryId, position: p.position }));
}

import type { Board, BoardCategory, BoardFavoriteFolder } from '@calaba/protocol';
import { favLayout } from './favorites';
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

/** A top-level folder's container key in a personal `Layout` (category ids and null are the others). */
export const folderKey = (id: string): string => `f:${id}`;

type PlacedBoard = Pick<Board, 'id' | 'position' | 'categoryId' | 'name' | 'placement'>;

/**
 * My own column (ADR-0180): the shared layout with my placements over it. Containers: the boards
 * without a category (null), the shared categories by position (empty ones with `showEmpty`), then
 * my top-level folders by position (`f:<id>`, empty ones too — a place to drop into). A board I
 * placed sits in its group at its place; a placement into a category or folder that is gone falls
 * back to the shared layout (the server deletes such rows); every other board follows the shared
 * layout. Within a group: by place (mine or the shared one), then name.
 */
export function personalLayout(boards: readonly PlacedBoard[], categories: readonly BoardCategory[], folders: readonly Pick<BoardFavoriteFolder, 'id' | 'position'>[], showEmpty: boolean): Layout {
  const cats = [...categories].sort(byPos);
  const fs = [...folders].sort(byPos);
  const known = new Set(cats.map((c) => c.id));
  const knownF = new Set(fs.map((f) => f.id));
  const shared = (b: PlacedBoard): string | null => (b.categoryId && known.has(b.categoryId) ? b.categoryId : null);
  const place = (b: PlacedBoard): { key: string | null; pos: number } => {
    const p = b.placement;
    if (!p) return { key: shared(b), pos: b.position };
    if (p.folderId) return knownF.has(p.folderId) ? { key: folderKey(p.folderId), pos: p.position } : { key: shared(b), pos: b.position };
    if (p.categoryId) return known.has(p.categoryId) ? { key: p.categoryId, pos: p.position } : { key: shared(b), pos: b.position };
    return { key: null, pos: p.position };
  };
  const by = new Map<string | null, Array<{ id: string; name: string; pos: number }>>();
  for (const b of boards) {
    const { key, pos } = place(b);
    by.set(key, [...(by.get(key) ?? []), { id: b.id, name: b.name, pos }]);
  }
  const ids = (key: string | null): string[] => (by.get(key) ?? []).sort((a, b) => a.pos - b.pos || a.name.localeCompare(b.name)).map((x) => x.id);
  const out: Layout = [{ categoryId: null, rooms: ids(null) }];
  for (const c of cats) {
    const list = ids(c.id);
    if (list.length || showEmpty) out.push({ categoryId: c.id, rooms: list });
  }
  for (const f of fs) out.push({ categoryId: folderKey(f.id), rooms: ids(folderKey(f.id)) });
  return out;
}

/** The wire shape of SetBoardPlacementsRequest.boards: every board of the touched groups at its new place. */
export function placementPlan(next: Layout, touched: ReadonlySet<string | null>): Array<{ boardId: string; categoryId: string; folderId: string; position: number }> {
  const out: Array<{ boardId: string; categoryId: string; folderId: string; position: number }> = [];
  for (const c of next) {
    if (!touched.has(c.categoryId)) continue;
    const folderId = c.categoryId?.startsWith('f:') ? c.categoryId.slice(2) : '';
    const categoryId = c.categoryId && !folderId ? c.categoryId : '';
    c.rooms.forEach((boardId, position) => out.push({ boardId, categoryId, folderId, position }));
  }
  return out;
}

type SidebarBoard = PlacedBoard & Pick<Board, 'favorite' | 'favoritePosition' | 'favoriteFolderId' | 'hidden'>;

export interface SidebarOptions {
  /** Categories without boards are listed (CREATE_BOARDS: a place to drop into). */
  showEmpty: boolean;
  collapsedCats: Readonly<Record<string, true>>;
  /** boardsUi.sidebarSections: `fav:` / `all:` / `folder:<id>` collapsed, `hidden:` open (keys with the workspace). */
  sections: Readonly<Record<string, true>>;
  workspaceId: string;
  /** Items moved into «Ещё» (UserSettings.board_sidebar_hidden): `favorites`, `boards`, `hidden`, `cat:<id>`, `folder:<id>`. */
  hiddenKeys: readonly string[];
  /** A new folder of «Избранное» is being named: the section shows (even empty) with the name field last. */
  draft: boolean;
  /** «Изменить общий порядок» (ADR-0180): the shared layout without my placements, folders and «Избранное». */
  sharedEdit: boolean;
  /** The open board: stays in place in a collapsed group and while hidden, until I leave it. */
  keep: string;
}

/**
 * The boards sidebar as row tokens for one `useShallow` selector (ADR-0180), top to bottom:
 * - `F` «Избранное» header (once something is starred or a folder of it exists), then its root
 *   items in my order: `d:<folder>` a folder header with `g:<board>` its boards, `f:<board>` a root
 *   board; `n` the new folder's name field;
 * - the groups, all peers: `U` the boards without a category, `h:<category>` each shared category,
 *   `t:<folder>` each top-level folder of mine — each followed by `b:<board>` rows (my own
 *   placement over the shared layout); `e` when every board is hidden;
 * - `H:<n>` «Скрытые · n» (n > 0), `x:<board>` its rows while open.
 * A collapsed group keeps only the open board; a group moved into «Ещё» is not drawn at all.
 */
export function sidebarTokens(boards: readonly SidebarBoard[], categories: readonly BoardCategory[], folders: readonly Pick<BoardFavoriteFolder, 'id' | 'position' | 'topLevel'>[], o: SidebarOptions): string[] {
  const out: string[] = [];
  const sec = (k: string): boolean => !!o.sections[`${k}:${o.workspaceId}`];
  const hid = (k: string): boolean => o.hiddenKeys.includes(k);
  const favFolders = folders.filter((f) => !f.topLevel);
  const topFolders = folders.filter((f) => f.topLevel);
  if (!o.sharedEdit && !hid('favorites')) {
    const items = favLayout(boards, favFolders);
    if (items.length || o.draft) {
      out.push('F');
      if (!sec('fav')) {
        for (const it of items) {
          if (it.kind === 'board') out.push(`f:${it.id}`);
          else {
            out.push(`d:${it.id}`);
            const shut = !!o.sections[`folder:${it.id}`];
            for (const id of it.boards) if (!shut || id === o.keep) out.push(`g:${id}`);
          }
        }
        if (o.draft) out.push('n');
      }
    }
  }
  const shown = boards.filter((b) => !b.hidden || b.id === o.keep);
  const hidden = boards.filter((b) => b.hidden);
  const layout = o.sharedEdit ? boardLayout(shown, categories, o.showEmpty) : personalLayout(shown, categories, topFolders, o.showEmpty);
  for (const c of layout) {
    const key = c.categoryId;
    const folder = key?.startsWith('f:') ? key.slice(2) : null;
    if (key === null) {
      if (hid('boards') || !c.rooms.length) continue;
      out.push('U');
    } else if (folder) {
      if (hid(`folder:${folder}`)) continue;
      out.push(`t:${folder}`);
    } else {
      if (hid(`cat:${key}`)) continue;
      out.push(`h:${key}`);
    }
    const shut = key === null ? sec('all') : folder ? !!o.sections[`folder:${folder}`] : !!o.collapsedCats[key];
    for (const id of c.rooms) if (!shut || id === o.keep) out.push(`b:${id}`);
  }
  if (hidden.length && !shown.length) out.push('e');
  if (hidden.length && !hid('hidden')) {
    out.push(`H:${hidden.length}`);
    if (sec('hidden')) for (const id of boardLayout(hidden, categories, false).flatMap((c) => c.rooms)) out.push(`x:${id}`);
  }
  return out;
}

/** The wire shape of SetBoardOrderRequest.boards from room-order placements. */
export function boardPlacements(plan: readonly RoomPlacement[]): Array<{ boardId: string; categoryId: string; position: number }> {
  return plan.map((p) => ({ boardId: p.roomId, categoryId: p.categoryId, position: p.position }));
}

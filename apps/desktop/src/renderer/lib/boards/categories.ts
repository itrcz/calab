import type { Board, BoardCategory, BoardFavoriteFolder } from '@calaba/protocol';
import { favLayout, type FavItem } from './favorites';
import { applyOrder } from './sidebarPrefs';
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

type SidebarBoard = PlacedBoard & Pick<Board, 'favorite' | 'favoritePosition' | 'favoriteFolderId' | 'hidden' | 'myOpenTasks' | 'projects'>;

/** The groups of the column in their shared order (ADR-0180, ADR-0184): «Избранное», «Проекты», the boards without a category, the categories, my top-level folders. */
export function groupKeys(categories: readonly Pick<BoardCategory, 'id' | 'position'>[], folders: readonly Pick<BoardFavoriteFolder, 'id' | 'position' | 'topLevel'>[]): string[] {
  return [
    'favorites',
    'projects',
    'boards',
    ...[...categories].sort(byPos).map((c) => `cat:${c.id}`),
    ...folders
      .filter((f) => f.topLevel)
      .sort(byPos)
      .map((f) => `folder:${f.id}`),
  ];
}

/**
 * The count of each group of my column (ADR-0180, «Когда есть счётчик»): my open tasks on its
 * boards (the number the rows show) — `favorites` over my starred boards, `boards`, `cat:<id>`,
 * `folder:<id>` over the boards in that group of my own layout. Hidden boards count nowhere.
 */
export function groupCounts(boards: readonly SidebarBoard[], categories: readonly BoardCategory[], folders: readonly Pick<BoardFavoriteFolder, 'id' | 'position' | 'topLevel'>[]): Map<string, number> {
  const shown = boards.filter((b) => !b.hidden);
  const mine = new Map(shown.map((b) => [b.id, b.myOpenTasks]));
  const out = new Map<string, number>([['favorites', shown.reduce((n, b) => n + (b.favorite ? b.myOpenTasks : 0), 0)]]);
  for (const c of personalLayout(shown, categories, folders.filter((f) => f.topLevel), true)) {
    const key = c.categoryId === null ? 'boards' : c.categoryId.startsWith('f:') ? `folder:${c.categoryId.slice(2)}` : `cat:${c.categoryId}`;
    out.set(key, c.rooms.reduce((n, id) => n + (mine.get(id) ?? 0), 0));
  }
  return out;
}

export interface SidebarOptions {
  /** Categories without boards are listed (CREATE_BOARDS: a place to drop into). */
  showEmpty: boolean;
  collapsedCats: Readonly<Record<string, true>>;
  /** boardsUi.sidebarSections: `fav:` / `all:` / `folder:<id>` collapsed, `hidden:` open (keys with the workspace). */
  sections: Readonly<Record<string, true>>;
  workspaceId: string;
  /** «Не показывать» (UserSettings.board_sidebar_hidden): `favorites`, `boards`, `hidden`, `cat:<id>`, `folder:<id>`. */
  hiddenKeys: readonly string[];
  /** «Когда есть счётчик» (UserSettings.board_sidebar_counted): such a group is drawn only while its count is above 0. */
  countedKeys: readonly string[];
  /** My order of the column's items (UserSettings.board_sidebar_order, lib/boards/sidebarPrefs). */
  order: readonly string[];
  /** My «Проекты» group of the workspace (ADR-0184 + addendum): root pins and my folders with their pins, in my order. */
  projectItems: readonly FavItem[];
  /** A new folder of «Избранное» is being named: the section shows (even empty) with the name field last. */
  draft: boolean;
  /** A new folder of «Проекты» is being named: the group shows (even empty) with the name field last. */
  projectDraft?: boolean;
  /** «Изменить общий порядок» (ADR-0180): the shared layout and order without my placements, folders and «Избранное». */
  sharedEdit: boolean;
  /**
   * The open board: a collapsed group (or the collapsed «Скрытые») still shows its row, so the
   * highlight stays in sight — only while the board is in sight nowhere else, and once (CBF-255:
   * an open starred board was drawn again under its collapsed group). A hidden board lives only in
   * «Скрытые».
   */
  keep: string;
}

/**
 * The boards sidebar as row tokens for one `useShallow` selector (ADR-0180, ADR-0184), top to bottom:
 * - the groups, all peers, in my order (the shared one: «Избранное», «Проекты», the boards without
 *   a category, the categories, my top-level folders):
 *   - `F` «Избранное» header (once something is starred or a folder of it exists), then its root
 *     items in my order: `d:<folder>` a folder header with `g:<board>` its boards, `f:<board>` a
 *     root board; `n` the new folder's name field;
 *   - `P` «Проекты» header, then its root items in my order: `p:<project>` a root pin,
 *     `k:<folder>` a folder of mine with `i:<project>` its pins; `m` the new folder's name field;
 *     the section stands while any visible board has a project (or I have a pin or a folder),
 *     with the `Q` hint row («Открыть проекты…») while nothing is pinned and there is no folder;
 *   - `U` the boards without a category, `h:<category>` a shared category, `t:<folder>` a
 *     top-level folder of mine — each followed by `b:<board>` rows (my own placement over the
 *     shared layout);
 * - `e` when every board is hidden;
 * - `H:<n>` «Скрытые · n» (n > 0), `x:<board>` its rows while open.
 * A collapsed group keeps only the open board (a collapsed «Проекты» — the open project); a group
 * set to «Не показывать», or to «Когда есть счётчик» with nothing to count, is not drawn at all. A
 * starred board is in «Избранное» and in its group — the only board drawn twice.
 */
export function sidebarTokens(boards: readonly SidebarBoard[], categories: readonly BoardCategory[], folders: readonly Pick<BoardFavoriteFolder, 'id' | 'position' | 'topLevel'>[], o: SidebarOptions): string[] {
  const sec = (k: string): boolean => !!o.sections[`${k}:${o.workspaceId}`];
  const counts = o.countedKeys.length ? groupCounts(boards, categories, folders) : null;
  const off = (k: string): boolean => o.hiddenKeys.includes(k) || (!!counts && o.countedKeys.includes(k) && !counts.get(k));
  const favFolders = folders.filter((f) => !f.topLevel);
  const topFolders = folders.filter((f) => f.topLevel);
  const blocks = new Map<string, string[]>();
  if (!o.sharedEdit && !off('favorites')) {
    const items = favLayout(boards, favFolders);
    if (items.length || o.draft) {
      const out = ['F'];
      if (!sec('fav')) {
        for (const it of items) {
          if (it.kind === 'board') out.push(`f:${it.id}`);
          else {
            out.push(`d:${it.id}`);
            const shut = !!o.sections[`folder:${it.id}`];
            for (const id of it.boards) if (!shut) out.push(`g:${id}`);
            else if (id === o.keep) out.push(`${KEPT}g:${id}`);
          }
        }
        if (o.draft) out.push('n');
      }
      blocks.set('favorites', out);
    }
  }
  const shown = boards.filter((b) => !b.hidden);
  const hidden = boards.filter((b) => b.hidden);
  // «Проекты» (ADR-0184 + the addendum 2026-12-06): the section stands whenever the workspace has
  // a project at all (the entrances were impossible to find) — with my pins in my order, only the
  // ones still on a board I see (a deleted project, or one of an archived board, is not drawn; the
  // pin itself stays), and with the «Закрепить проект…» hint row while nothing is pinned.
  // My folders of the group (the addendum) repeat the folders of «Избранное»: a folder header,
  // its pins under it unless it is collapsed (then only the open project stays).
  if (!o.sharedEdit && !off('projects')) {
    const known = new Set(boards.flatMap((b) => b.projects.map((p) => p.id)));
    const folders = o.projectItems.filter((it) => it.kind === 'folder');
    const pins = o.projectItems.flatMap((it) => (it.kind === 'board' ? [it.id] : it.boards)).filter((id) => known.has(id));
    if (pins.length || folders.length || known.size || o.projectDraft) {
      const out = ['P'];
      const shut = sec('projects');
      for (const it of o.projectItems) {
        if (it.kind === 'board') {
          if (!known.has(it.id)) continue;
          if (!shut) out.push(`p:${it.id}`);
          else if (it.id === o.keep) out.push(`${KEPT}p:${it.id}`);
          continue;
        }
        const closed = shut || !!o.sections[`folder:${it.id}`];
        if (!shut) out.push(`k:${it.id}`);
        for (const id of it.boards) {
          if (!known.has(id)) continue;
          if (!closed) out.push(`i:${id}`);
          else if (id === o.keep) out.push(`${KEPT}${shut ? 'p' : 'i'}:${id}`);
        }
      }
      if (!shut && o.projectDraft) out.push('m');
      if (!pins.length && !folders.length && !shut && !o.projectDraft) out.push('Q');
      blocks.set('projects', out);
    }
  }
  const layout = o.sharedEdit ? boardLayout(shown, categories, o.showEmpty) : personalLayout(shown, categories, topFolders, o.showEmpty);
  for (const c of layout) {
    const key = c.categoryId;
    const folder = key?.startsWith('f:') ? key.slice(2) : null;
    const item = key === null ? 'boards' : folder ? `folder:${folder}` : `cat:${key}`;
    if (off(item) || (key === null && !c.rooms.length)) continue;
    const out = [key === null ? 'U' : folder ? `t:${folder}` : `h:${key}`];
    const shut = key === null ? sec('all') : folder ? !!o.sections[`folder:${folder}`] : !!o.collapsedCats[key];
    for (const id of c.rooms) if (!shut) out.push(`b:${id}`);
    else if (id === o.keep) out.push(`${KEPT}b:${id}`);
    blocks.set(item, out);
  }
  const keys = groupKeys(categories, folders);
  const out = (o.sharedEdit ? keys : applyOrder(keys, o.order, o.workspaceId)).flatMap((k) => blocks.get(k) ?? []);
  if (hidden.length && !shown.length) out.push('e');
  if (hidden.length && !o.hiddenKeys.includes('hidden')) {
    out.push(`H:${hidden.length}`);
    const open = sec('hidden');
    for (const id of boardLayout(hidden, categories, false).flatMap((c) => c.rooms)) if (open) out.push(`x:${id}`);
    else if (id === o.keep) out.push(`${KEPT}x:${id}`);
  }
  return keepOnce(out, o.keep);
}

/** Marks a row a collapsed group holds only for the open board (sidebarTokens, `keep`). */
const KEPT = '~';

/**
 * The open board in sight exactly once: drawn in an open group or «Избранное» — the collapsed
 * groups drop it; else the first collapsed group holding it keeps it, the others drop it.
 */
function keepOnce(tokens: string[], keep: string): string[] {
  if (!keep) return tokens;
  const row = (t: string): boolean => /^[bfgxpi]:/.test(t) && t.slice(2) === keep;
  let seen = tokens.some(row);
  return tokens.flatMap((t) => {
    if (!t.startsWith(KEPT)) return [t];
    if (seen) return [];
    seen = true;
    return [t.slice(KEPT.length)];
  });
}

/** The wire shape of SetBoardOrderRequest.boards from room-order placements. */
export function boardPlacements(plan: readonly RoomPlacement[]): Array<{ boardId: string; categoryId: string; position: number }> {
  return plan.map((p) => ({ boardId: p.roomId, categoryId: p.categoryId, position: p.position }));
}

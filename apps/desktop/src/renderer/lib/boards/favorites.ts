import type { Board, BoardFavoriteFolder } from '@calaba/protocol';

/**
 * A person's own «Избранное» of the boards column (ADR-0180): starred boards at the section root
 * or in the person's folders. The root's items — folders and root boards — share one order
 * (Board.favoritePosition / BoardFavoriteFolder.position, a folder first on a tie, as the server
 * merges them); a folder's boards are ordered by favoritePosition inside it. The «Проекты» group
 * (ADR-0184 addendum) has the same shape: its `board` items are pinned projects. Pure.
 */
export type FavItem = { kind: 'board'; id: string } | { kind: 'folder'; id: string; boards: string[] };

type FavBoard = Pick<Board, 'id' | 'favorite' | 'favoritePosition' | 'favoriteFolderId' | 'hidden'>;
type Folder = Pick<BoardFavoriteFolder, 'id' | 'position'>;

const byPos = <T extends { id: string }>(pos: (x: T) => number) => (a: T, b: T): number => pos(a) - pos(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A stored place of an item of a section: its folder ('' = the root) and position there. */
export interface SectionRow {
  id: string;
  folderId: string;
  position: number;
}

/**
 * A section's items in order (the server's mergeLayout): the folders by position and the root
 * items merged with them by position (a folder first on a tie), each folder's items by position.
 * An item in an unknown folder (not here yet) counts as a root item. Shared by «Избранное»
 * (ADR-0180) and the «Проекты» group (ADR-0184 addendum).
 */
export function sectionLayout(rows: readonly SectionRow[], folders: readonly Pick<BoardFavoriteFolder, 'id' | 'position'>[]): FavItem[] {
  const fs = [...folders].sort(byPos((f) => f.position));
  const known = new Set(fs.map((f) => f.id));
  const sorted = [...rows].sort(byPos((r) => r.position));
  const inside = new Map<string, string[]>();
  const roots: SectionRow[] = [];
  for (const r of sorted) {
    if (r.folderId && known.has(r.folderId)) inside.set(r.folderId, [...(inside.get(r.folderId) ?? []), r.id]);
    else roots.push(r);
  }
  const out: FavItem[] = [];
  let i = 0;
  for (const f of fs) {
    for (; i < roots.length && (roots[i] as SectionRow).position < f.position; i++) out.push({ kind: 'board', id: (roots[i] as SectionRow).id });
    out.push({ kind: 'folder', id: f.id, boards: inside.get(f.id) ?? [] });
  }
  for (; i < roots.length; i++) out.push({ kind: 'board', id: (roots[i] as SectionRow).id });
  return out;
}

/**
 * The section's items in order. A star in an unknown folder (not here yet) counts as a root board.
 */
export function favLayout(boards: readonly FavBoard[], folders: readonly Folder[]): FavItem[] {
  const rows = boards.filter((b) => b.favorite && !b.hidden).map((b) => ({ id: b.id, folderId: b.favoriteFolderId, position: b.favoritePosition }));
  return sectionLayout(rows, folders);
}

/** Every starred board of the layout, in reading order. */
export function favBoardIds(items: readonly FavItem[]): string[] {
  return items.flatMap((it) => (it.kind === 'board' ? [it.id] : it.boards));
}

/** Where a drop puts the dragged thing: a folder (null = the root) and the index there (after removing it). */
export interface FavSpot {
  folder: string | null;
  index: number;
}

/** The layout with a board (starred or not yet) or a folder moved to `to`. A folder only moves among the root items. */
export function favMove(items: readonly FavItem[], what: { board: string } | { folder: string }, to: FavSpot): FavItem[] {
  if ('folder' in what) {
    const at = items.findIndex((it) => it.kind === 'folder' && it.id === what.folder);
    if (at < 0) return [...items];
    const moved = items[at] as FavItem;
    const rest = items.filter((_, i) => i !== at);
    rest.splice(Math.max(0, Math.min(to.index, rest.length)), 0, moved);
    return rest;
  }
  const id = what.board;
  const rest: FavItem[] = [];
  for (const it of items) {
    if (it.kind === 'board') {
      if (it.id !== id) rest.push(it);
    } else rest.push({ ...it, boards: it.boards.filter((b) => b !== id) });
  }
  if (to.folder) {
    return rest.map((it) => {
      if (it.kind !== 'folder' || it.id !== to.folder) return it;
      const boards = [...it.boards];
      boards.splice(Math.max(0, Math.min(to.index, boards.length)), 0, id);
      return { ...it, boards };
    });
  }
  rest.splice(Math.max(0, Math.min(to.index, rest.length)), 0, { kind: 'board', id });
  return rest;
}

/**
 * The layout with a board starred (CBF-265): it joins at the end of the root, out of any folder —
 * a star does not remember an old folder. The one place «put it in favorites» comes from (the star
 * toggle, «В избранное», a drop on the section).
 */
export function favStarOn(items: readonly FavItem[], id: string): FavItem[] {
  if (items.some((it) => it.kind === 'board' && it.id === id)) return [...items];
  return favMove(items, { board: id }, { folder: null, index: items.filter((it) => it.id !== id).length });
}

/** The layout without a board (the star went, CBF-265): out of its folder or the root, everywhere. */
export function favStarOff(items: readonly FavItem[], id: string): FavItem[] {
  return items.flatMap((it): FavItem[] => (it.kind === 'board' ? (it.id === id ? [] : [it]) : it.boards.includes(id) ? [{ ...it, boards: it.boards.filter((b) => b !== id) }] : [it]));
}

/** The layout without a folder: its boards go to the end of the root in their order (as the server does). */
export function favWithoutFolder(items: readonly FavItem[], folder: string): FavItem[] {
  const gone = items.find((it): it is Extract<FavItem, { kind: 'folder' }> => it.kind === 'folder' && it.id === folder);
  return [...items.filter((it) => it !== gone), ...(gone?.boards ?? []).map((id): FavItem => ({ kind: 'board', id }))];
}

/** The same layout? (No request for a drop that changes nothing.) */
export function sameFav(a: readonly FavItem[], b: readonly FavItem[]): boolean {
  return a.length === b.length && a.every((x, i) => {
    const y = b[i] as FavItem;
    return x.kind === y.kind && x.id === y.id && (x.kind === 'board' || (y.kind === 'folder' && x.boards.length === y.boards.length && x.boards.every((id, j) => id === y.boards[j])));
  });
}

/** The wire shape of SetBoardProjectFavoritesRequest.items (the «Проекты» group: an item's id is a project). */
export function projWire(items: readonly FavItem[]): Array<{ projectId: string } | { folderId: string; projectIds: string[] }> {
  return items.map((it) => (it.kind === 'board' ? { projectId: it.id } : { folderId: it.id, projectIds: [...it.boards] }));
}

/** The wire shape of SetBoardFavoritesRequest.items. */
export function favWire(items: readonly FavItem[]): Array<{ boardId: string } | { folderId: string; boardIds: string[] }> {
  return items.map((it) => (it.kind === 'board' ? { boardId: it.id } : { folderId: it.id, boardIds: [...it.boards] }));
}

/**
 * The places the layout gives (what the server stores and sends): root items by index, a
 * folder's boards by index inside it.
 */
export function favPlacements(items: readonly FavItem[]): { folders: Map<string, number>; boards: Map<string, { folderId: string; position: number }> } {
  const folders = new Map<string, number>();
  const boards = new Map<string, { folderId: string; position: number }>();
  items.forEach((it, i) => {
    if (it.kind === 'board') boards.set(it.id, { folderId: '', position: i });
    else {
      folders.set(it.id, i);
      it.boards.forEach((b, j) => boards.set(b, { folderId: it.id, position: j }));
    }
  });
  return { folders, boards };
}

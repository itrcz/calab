import { describe, expect, it } from 'vitest';
import { favBoardIds, favLayout, favMove, favPlacements, favStarOff, favStarOn, favWire, favWithoutFolder, projWire, sameFav, sectionLayout, type FavItem } from './favorites';

const b = (id: string, favoritePosition: number, favoriteFolderId = '', more: { favorite?: boolean; hidden?: boolean } = {}) => ({ id, favorite: true, hidden: false, favoritePosition, favoriteFolderId, ...more });

describe('«Избранное» with folders (ADR-0180)', () => {
  const items: FavItem[] = [
    { kind: 'board', id: 'a' },
    { kind: 'folder', id: 'f1', boards: ['c', 'b'] },
    { kind: 'board', id: 'd' },
    { kind: 'folder', id: 'f2', boards: [] },
  ];

  it('merges folders and root boards by position (a folder first on a tie); an unknown folder counts as the root', () => {
    const boards = [b('a', 0), b('b', 1, 'f1'), b('c', 0, 'f1'), b('d', 2), b('x', 9, 'gone', { favorite: false }), b('h', 0, '', { hidden: true })];
    expect(favLayout(boards, [{ id: 'f2', position: 3 }, { id: 'f1', position: 1 }])).toEqual(items);
    expect(favLayout([b('a', 1), b('z', 0, 'nope')], [{ id: 'f', position: 1 }])).toEqual([{ kind: 'board', id: 'z' }, { kind: 'folder', id: 'f', boards: [] }, { kind: 'board', id: 'a' }]);
    expect(favBoardIds(items)).toEqual(['a', 'c', 'b', 'd']);
  });

  it('moves boards into, out of and between folders, and stars a new one in place', () => {
    expect(favMove(items, { board: 'a' }, { folder: 'f2', index: 0 })).toEqual([items[1], items[2], { kind: 'folder', id: 'f2', boards: ['a'] }]);
    expect(favMove(items, { board: 'b' }, { folder: null, index: 0 })).toEqual([{ kind: 'board', id: 'b' }, items[0], { kind: 'folder', id: 'f1', boards: ['c'] }, items[2], items[3]]);
    expect(favMove(items, { board: 'c' }, { folder: 'f1', index: 1 })[1]).toEqual({ kind: 'folder', id: 'f1', boards: ['b', 'c'] });
    expect(favMove(items, { board: 'new' }, { folder: 'f1', index: 99 })[1]).toEqual({ kind: 'folder', id: 'f1', boards: ['c', 'b', 'new'] });
  });

  it('moves a folder among the root items only', () => {
    expect(favMove(items, { folder: 'f2' }, { folder: null, index: 0 }).map((x) => x.id)).toEqual(['f2', 'a', 'f1', 'd']);
    expect(sameFav(favMove(items, { folder: 'f1' }, { folder: null, index: 1 }), items)).toBe(true);
  });

  it('a deleted folder leaves its boards at the end of the root', () => {
    expect(favWithoutFolder(items, 'f1').map((x) => x.id)).toEqual(['a', 'd', 'f2', 'c', 'b']);
  });

  it('a star joins at the end of the root, out of any folder; the starred keep their place (CBF-265)', () => {
    // A new star: the end of the root.
    expect(favStarOn(items, 'new').map((x) => x.id)).toEqual(['a', 'f1', 'd', 'f2', 'new']);
    // A board of a folder: out of it, to the end of the root.
    expect(favStarOn(items, 'b').map((x) => x.id)).toEqual(['a', 'f1', 'd', 'f2', 'b']);
    expect(favStarOn(items, 'b')).toEqual([{ kind: 'board', id: 'a' }, { kind: 'folder', id: 'f1', boards: ['c'] }, { kind: 'board', id: 'd' }, { kind: 'folder', id: 'f2', boards: [] }, { kind: 'board', id: 'b' }]);
    // Starring an already starred board again changes nothing.
    expect(sameFav(favStarOn(items, 'a'), items)).toBe(true);
  });

  it('an unstar removes the board from its folder or the root, everywhere (CBF-265)', () => {
    // Out of a folder: the folder keeps its others.
    expect(favStarOff(items, 'c')).toEqual([items[0], { kind: 'folder', id: 'f1', boards: ['b'] }, items[2], items[3]]);
    // Out of the root.
    expect(favStarOff(items, 'd')).toEqual([items[0], items[1], items[3]]);
    // An unknown board changes nothing.
    expect(sameFav(favStarOff(items, 'nope'), items)).toBe(true);
  });

  it('places and the wire shape follow the server', () => {
    const p = favPlacements(items);
    expect([...p.folders]).toEqual([['f1', 1], ['f2', 3]]);
    expect(p.boards.get('d')).toEqual({ folderId: '', position: 2 });
    expect(p.boards.get('b')).toEqual({ folderId: 'f1', position: 1 });
    expect(favWire(items)).toEqual([{ boardId: 'a' }, { folderId: 'f1', boardIds: ['c', 'b'] }, { boardId: 'd' }, { folderId: 'f2', boardIds: [] }]);
  });
});

describe('«Проекты» with folders (ADR-0184 addendum)', () => {
  it('merges root pins and folders by position, a folder first on a tie; an unknown folder counts as the root', () => {
    const rows = [
      { id: 'p1', folderId: '', position: 0 },
      { id: 'p2', folderId: 'k1', position: 1 },
      { id: 'p3', folderId: 'k1', position: 0 },
      { id: 'p4', folderId: '', position: 1 },
      { id: 'p5', folderId: 'gone', position: 3 },
    ];
    expect(sectionLayout(rows, [{ id: 'k1', position: 1 }])).toEqual([
      { kind: 'board', id: 'p1' },
      { kind: 'folder', id: 'k1', boards: ['p3', 'p2'] },
      { kind: 'board', id: 'p4' },
      { kind: 'board', id: 'p5' },
    ]);
  });

  it('the wire names projects', () => {
    expect(projWire([{ kind: 'board', id: 'p1' }, { kind: 'folder', id: 'k1', boards: ['p2'] }])).toEqual([{ projectId: 'p1' }, { folderId: 'k1', projectIds: ['p2'] }]);
  });
});

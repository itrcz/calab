import { create } from '@bufbuild/protobuf';
import { BoardCategorySchema, BoardSchema } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { planRoomMove } from '../roomOrder';
import { boardLayout, boardPlacements, layoutTokens, sidebarTokens } from './categories';

const board = (id: string, position: number, categoryId = '') => create(BoardSchema, { id, position, categoryId, name: id, workspaceId: 'w' });
const cat = (id: string, position: number) => create(BoardCategorySchema, { id, position, name: id, workspaceId: 'w' });

describe('board categories in the list (ADR-0058 §1)', () => {
  const boards = [board('a', 0), board('b', 1, 'c2'), board('c', 0, 'c2'), board('d', 0, 'gone')];
  const cats = [cat('c2', 1), cat('c1', 0)];

  it('top level first, then categories by position; unknown category → top level', () => {
    expect(boardLayout(boards, cats, true)).toEqual([
      { categoryId: null, rooms: ['a', 'd'] },
      { categoryId: 'c1', rooms: [] },
      { categoryId: 'c2', rooms: ['c', 'b'] },
    ]);
  });

  it('hides empty categories from people who do not arrange them', () => {
    expect(boardLayout(boards, cats, false).map((c) => c.categoryId)).toEqual([null, 'c2']);
  });

  it('tokens: headers and rows; a collapsed category keeps only the open board', () => {
    const layout = boardLayout(boards, cats, true);
    expect(layoutTokens(layout, {}, '')).toEqual(['b:a', 'b:d', 'h:c1', 'h:c2', 'b:c', 'b:b']);
    expect(layoutTokens(layout, { c2: true }, 'b')).toEqual(['b:a', 'b:d', 'h:c1', 'h:c2', 'b:b']);
  });

  it('a drag into a category plans the changed placements of the touched containers only', () => {
    const layout = boardLayout(boards, cats, true);
    const placed = Object.fromEntries(boards.map((b) => [b.id, { id: b.id, position: b.position, categoryId: b.categoryId }]));
    const plan = boardPlacements(planRoomMove(layout, placed, 'a', { categoryId: 'c1', index: 0 }));
    // «d» renumbers (its stored category is unknown), «a» lands in c1; c2 is untouched.
    expect(plan).toEqual([
      { boardId: 'd', categoryId: '', position: 0 },
      { boardId: 'a', categoryId: 'c1', position: 0 },
    ]);
  });
});

describe('the boards sidebar sections (ADR-0180)', () => {
  const b = (id: string, position: number, more: { categoryId?: string; favorite?: boolean; favoritePosition?: number; favoriteFolderId?: string; hidden?: boolean } = {}) =>
    ({ id, position, name: id, categoryId: '', favorite: false, favoritePosition: 0, favoriteFolderId: '', hidden: false, ...more });
  const cats = [cat('c1', 0)];
  const base = { showEmpty: false, collapsedCats: {}, sections: {}, workspaceId: 'w', hideFav: false, hideAll: false, hideHidden: false, draft: false, keep: '' };
  const tok = (list: ReturnType<typeof b>[], c: typeof cats, o: Partial<typeof base> = {}, folders: Array<{ id: string; position: number }> = []) =>
    sidebarTokens(list, c, folders, { ...base, ...o });

  it('nothing starred or hidden: «Доски» only', () => {
    expect(tok([b('a', 0), b('m', 1, { categoryId: 'c1' })], cats)).toEqual(['A', 'b:a', 'h:c1', 'b:m']);
  });

  it('«Избранное» in my order, the starred boards stay in «Доски» too', () => {
    const list = [b('a', 0, { favorite: true, favoritePosition: 5 }), b('b', 1), b('c', 2, { favorite: true, favoritePosition: 1 })];
    expect(tok(list, [])).toEqual(['F', 'f:c', 'f:a', 'A', 'b:a', 'b:b', 'b:c']);
    // Collapsed: the header only.
    expect(tok(list, [], { sections: { 'fav:w': true } })).toEqual(['F', 'A', 'b:a', 'b:b', 'b:c']);
  });

  it('folders share the root order with root boards; a collapsed folder keeps only the open board; the draft goes last', () => {
    const list = [
      b('a', 0, { favorite: true, favoritePosition: 0 }),
      b('b', 1, { favorite: true, favoritePosition: 1, favoriteFolderId: 'f1' }),
      b('c', 2, { favorite: true, favoritePosition: 0, favoriteFolderId: 'f1' }),
      b('d', 3, { favorite: true, favoritePosition: 2 }),
    ];
    const folders = [{ id: 'f1', position: 1 }, { id: 'f2', position: 3 }];
    expect(tok(list, [], {}, folders).slice(0, 7)).toEqual(['F', 'f:a', 'd:f1', 'g:c', 'g:b', 'f:d', 'd:f2']);
    expect(tok(list, [], { sections: { 'folder:f1': true }, keep: 'b' }, folders).slice(0, 6)).toEqual(['F', 'f:a', 'd:f1', 'g:b', 'f:d', 'd:f2']);
    expect(tok([], [], { draft: true })).toEqual(['F', 'n', 'A']);
    // An empty folder alone keeps the section.
    expect(tok([], [], {}, [{ id: 'f1', position: 0 }])).toEqual(['F', 'd:f1', 'A']);
  });

  it('sections moved into «Ещё» are not drawn', () => {
    const list = [b('a', 0, { favorite: true }), b('h', 1, { hidden: true })];
    expect(tok(list, [], { hideFav: true })).toEqual(['A', 'b:a', 'H:1']);
    expect(tok(list, [], { hideAll: true })).toEqual(['F', 'f:a']);
    expect(tok(list, [], { hideHidden: true })).toEqual(['F', 'f:a', 'A', 'b:a']);
  });

  it('hidden boards leave «Доски» for a collapsed «Скрытые · n»; the open one stays in place', () => {
    const list = [b('a', 0), b('b', 1, { hidden: true }), b('m', 2, { categoryId: 'c1', hidden: true })];
    expect(tok(list, cats)).toEqual(['A', 'b:a', 'H:2']);
    expect(tok(list, cats, { sections: { 'hidden:w': true } })).toEqual(['A', 'b:a', 'H:2', 'x:b', 'x:m']);
    expect(tok(list, cats, { keep: 'b' })).toEqual(['A', 'b:a', 'b:b', 'H:2']);
    // A hidden board is never in «Избранное».
    expect(tok([b('a', 0, { favorite: true, hidden: true })], [])).toEqual(['A', 'e', 'H:1']);
  });

  it('every board hidden: a hint; collapsed «Доски»: only the open board, no «Скрытые»', () => {
    expect(tok([b('a', 0, { hidden: true })], [])).toEqual(['A', 'e', 'H:1']);
    const list = [b('a', 0), b('b', 1), b('c', 2, { hidden: true })];
    expect(tok(list, [], { sections: { 'all:w': true } })).toEqual(['A']);
    expect(tok(list, [], { sections: { 'all:w': true }, keep: 'b' })).toEqual(['A', 'b:b']);
  });
});

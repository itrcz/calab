import { create } from '@bufbuild/protobuf';
import { BoardCategorySchema, BoardSchema } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { moveRoom, planRoomMove } from '../roomOrder';
import type { FavItem } from './favorites';
import { boardLayout, boardPlacements, folderKey, groupCounts, groupKeys, layoutTokens, personalLayout, placementPlan, sidebarTokens } from './categories';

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

describe('the boards sidebar groups (ADR-0180)', () => {
  type P = { categoryId: string; folderId: string; position: number };
  const b = (id: string, position: number, more: { categoryId?: string; favorite?: boolean; favoritePosition?: number; favoriteFolderId?: string; hidden?: boolean; placement?: P; myOpenTasks?: number; projects?: Array<{ id: string }> } = {}) =>
    ({ id, position, name: id, categoryId: '', favorite: false, favoritePosition: 0, favoriteFolderId: '', hidden: false, myOpenTasks: 0, projects: [], ...more }) as Parameters<typeof sidebarTokens>[0][number];
  const cats = [cat('c1', 0)];
  const base = { showEmpty: false, collapsedCats: {}, sections: {}, workspaceId: 'w', hiddenKeys: [] as string[], countedKeys: [] as string[], order: [] as string[], draft: false, sharedEdit: false, projectItems: [] as FavItem[], projectDraft: false, keep: '' };
  type F = { id: string; position: number; topLevel?: boolean };
  const pins = (...ids: string[]): FavItem[] => ids.map((id) => ({ kind: 'board', id }));
  const tok = (list: ReturnType<typeof b>[], c: typeof cats, o: Partial<typeof base> = {}, folders: F[] = []) =>
    sidebarTokens(list, c, folders.map((f) => ({ topLevel: false, ...f })), { ...base, ...o });

  it('the boards without a category are a group like every category', () => {
    expect(tok([b('a', 0), b('m', 1, { categoryId: 'c1' })], cats)).toEqual(['U', 'b:a', 'h:c1', 'b:m']);
    // No boards without a category: no header for them.
    expect(tok([b('m', 1, { categoryId: 'c1' })], cats)).toEqual(['h:c1', 'b:m']);
  });

  it('«Избранное» in my order, the starred boards stay in their groups too', () => {
    const list = [b('a', 0, { favorite: true, favoritePosition: 5 }), b('b', 1), b('c', 2, { favorite: true, favoritePosition: 1 })];
    expect(tok(list, [])).toEqual(['F', 'f:c', 'f:a', 'U', 'b:a', 'b:b', 'b:c']);
    expect(tok(list, [], { sections: { 'fav:w': true } })).toEqual(['F', 'U', 'b:a', 'b:b', 'b:c']);
  });

  it('«Проекты» after «Избранное»: my pins in my order, only the ones still on a board I see (ADR-0184)', () => {
    const list = [b('a', 0, { projects: [{ id: 'p1' }, { id: 'p2' }] }), b('m', 1, { categoryId: 'c1', projects: [{ id: 'p3' }] })];
    // Nothing pinned, but the workspace has projects: the group stands with the hint row (addendum 2026-12-06).
    expect(tok(list, cats)).toEqual(['P', 'Q', 'U', 'b:a', 'h:c1', 'b:m']);
    // No projects anywhere and nothing pinned: no group at all.
    expect(tok([b('a', 0), b('m', 1, { categoryId: 'c1' })], cats)).toEqual(['U', 'b:a', 'h:c1', 'b:m']);
    // My order over the boards' projects; a pin of a project no board lists is not drawn.
    expect(tok(list, cats, { projectItems: pins('p3', 'gone', 'p1') })).toEqual(['P', 'p:p3', 'p:p1', 'U', 'b:a', 'h:c1', 'b:m']);
    // Collapsed: the open project's row alone; «Не показывать»: no group.
    expect(tok(list, cats, { projectItems: pins('p3', 'p1'), sections: { 'projects:w': true }, keep: 'p1' })).toEqual(['P', 'p:p1', 'U', 'b:a', 'h:c1', 'b:m']);
    // Collapsed with nothing pinned: the hint folds away with the rows.
    expect(tok(list, cats, { sections: { 'projects:w': true } })).toEqual(['P', 'U', 'b:a', 'h:c1', 'b:m']);
    expect(tok(list, cats, { projectItems: pins('p1'), hiddenKeys: ['projects'] })).toEqual(['U', 'b:a', 'h:c1', 'b:m']);
    // The kept pin follows the viewer, not the last project (CBF-263 round 3): the project closed
    // or another board opened — `keep` moves off the project, no pin row stays under the header.
    expect(tok(list, cats, { projectItems: pins('p3', 'p1'), sections: { 'projects:w': true }, keep: 'a' })).toEqual(['P', 'U', 'b:a', 'h:c1', 'b:m']);
    expect(tok(list, cats, { projectItems: pins('p3', 'p1'), sections: { 'projects:w': true }, keep: '' })).toEqual(['P', 'U', 'b:a', 'h:c1', 'b:m']);
    // …and the row reappears exactly once when that project is open again.
    expect(tok(list, cats, { projectItems: pins('p3', 'p1'), sections: { 'projects:w': true }, keep: 'p3' })).toEqual(['P', 'p:p3', 'U', 'b:a', 'h:c1', 'b:m']);
    // The shared layout edit shows the shared layout only.
    expect(tok(list, cats, { projectItems: pins('p1'), sharedEdit: true })).toEqual(['U', 'b:a', 'h:c1', 'b:m']);
  });

  it('folders of «Проекты» repeat the folders of «Избранное» (ADR-0184 addendum)', () => {
    const list = [b('a', 0, { projects: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }] })];
    const items: FavItem[] = [{ kind: 'board', id: 'p1' }, { kind: 'folder', id: 'k1', boards: ['p2', 'gone', 'p3'] }, { kind: 'folder', id: 'k2', boards: [] }];
    // Folders and root pins in one order; a pin of a project no board lists is not drawn; an empty folder stands.
    expect(tok(list, [], { projectItems: items })).toEqual(['P', 'p:p1', 'k:k1', 'i:p2', 'i:p3', 'k:k2', 'U', 'b:a']);
    // A collapsed folder keeps only the open project.
    expect(tok(list, [], { projectItems: items, sections: { 'folder:k1': true }, keep: 'p3' })).toEqual(['P', 'p:p1', 'k:k1', 'i:p3', 'k:k2', 'U', 'b:a']);
    // The collapsed group keeps the open project of a folder as a plain row.
    expect(tok(list, [], { projectItems: items, sections: { 'projects:w': true }, keep: 'p3' })).toEqual(['P', 'p:p3', 'U', 'b:a']);
    // A folder alone: no hint row; the new folder's field goes last.
    expect(tok(list, [], { projectItems: [{ kind: 'folder', id: 'k1', boards: [] }] })).toEqual(['P', 'k:k1', 'U', 'b:a']);
    expect(tok(list, [], { projectDraft: true })).toEqual(['P', 'm', 'U', 'b:a']);
  });

  it('folders of «Избранное» share the root order; a collapsed folder keeps only the open board; the draft goes last', () => {
    const list = [
      b('a', 0, { favorite: true, favoritePosition: 0 }),
      b('b', 1, { favorite: true, favoritePosition: 1, favoriteFolderId: 'f1' }),
      b('c', 2, { favorite: true, favoritePosition: 0, favoriteFolderId: 'f1' }),
      b('d', 3, { favorite: true, favoritePosition: 2 }),
    ];
    const folders = [{ id: 'f1', position: 1 }, { id: 'f2', position: 3 }];
    expect(tok(list, [], {}, folders).slice(0, 7)).toEqual(['F', 'f:a', 'd:f1', 'g:c', 'g:b', 'f:d', 'd:f2']);
    expect(tok(list, [], { sections: { 'folder:f1': true, 'all:w': true }, keep: 'b' }, folders).slice(0, 6)).toEqual(['F', 'f:a', 'd:f1', 'g:b', 'f:d', 'd:f2']);
    expect(tok([], [], { draft: true })).toEqual(['F', 'n']);
    expect(tok([], [], {}, [{ id: 'f1', position: 0 }])).toEqual(['F', 'd:f1']);
  });

  it('a group moved into «Ещё» disappears with its header; the others stay (C2)', () => {
    const list = [b('a', 0, { favorite: true }), b('m', 1, { categoryId: 'c1' }), b('h', 2, { hidden: true }), b('t', 3, { placement: { categoryId: '', folderId: 't1', position: 0 } })];
    const top = [{ id: 't1', position: 0, topLevel: true }];
    expect(tok(list, cats, {}, top)).toEqual(['F', 'f:a', 'U', 'b:a', 'h:c1', 'b:m', 't:t1', 'b:t', 'H:1']);
    expect(tok(list, cats, { hiddenKeys: ['boards'] }, top)).toEqual(['F', 'f:a', 'h:c1', 'b:m', 't:t1', 'b:t', 'H:1']);
    expect(tok(list, cats, { hiddenKeys: ['favorites', 'cat:c1', 'folder:t1', 'hidden'] }, top)).toEqual(['U', 'b:a']);
  });

  it('collapsing the boards without a category folds only them', () => {
    const list = [b('a', 0), b('b', 1), b('m', 2, { categoryId: 'c1' })];
    expect(tok(list, cats, { sections: { 'all:w': true } })).toEqual(['U', 'h:c1', 'b:m']);
    expect(tok(list, cats, { sections: { 'all:w': true }, keep: 'b' })).toEqual(['U', 'b:b', 'h:c1', 'b:m']);
  });

  it('«Скрытые · n» starts collapsed; open shows its rows (C4)', () => {
    const list = [b('a', 0), b('b', 1, { hidden: true }), b('m', 2, { categoryId: 'c1', hidden: true })];
    expect(tok(list, cats)).toEqual(['U', 'b:a', 'H:2']);
    expect(tok(list, cats, { sections: { 'hidden:w': true } })).toEqual(['U', 'b:a', 'H:2', 'x:b', 'x:m']);
    expect(tok([b('a', 0, { favorite: true, hidden: true })], [])).toEqual(['e', 'H:1']);
  });

  it('a hidden board, open or not, lives only in «Скрытые»: never twice (the owner hit the open one in place)', () => {
    const list = [b('a', 0), b('b', 1, { hidden: true }), b('m', 2, { categoryId: 'c1', hidden: true })];
    // Collapsed «Скрытые»: the open hidden board alone under its header, highlighted there.
    expect(tok(list, cats, { keep: 'b' })).toEqual(['U', 'b:a', 'H:2', 'x:b']);
    // Open «Скрытые»: once, in its place.
    expect(tok(list, cats, { keep: 'b', sections: { 'hidden:w': true } })).toEqual(['U', 'b:a', 'H:2', 'x:b', 'x:m']);
    // «Скрытые» set to «Не показывать»: nowhere (reached from «Ещё»).
    expect(tok(list, cats, { keep: 'b', hiddenKeys: ['hidden'] })).toEqual(['U', 'b:a']);
    // No board appears twice except a starred one (once in «Избранное», once in its group).
    const all = [b('s', 0, { favorite: true }), b('h', 1, { hidden: true }), b('c', 2, { categoryId: 'c1' })];
    for (const keep of ['s', 'h', 'c']) {
      for (const sections of [{}, { 'fav:w': true, 'all:w': true, 'hidden:w': true }, { 'hidden:w': true }]) {
        const rows = tok(all, cats, { keep, sections, collapsedCats: { c1: true } }).filter((x) => /^[bfgx]:/.test(x)).map((x) => x.slice(2));
        const twice = rows.filter((id, i) => rows.indexOf(id) !== i);
        expect(twice.every((id) => id === 's')).toBe(true);
      }
    }
  });

  it('the open board is in sight once: an open «Избранное» holds it, the collapsed groups do not (CBF-255)', () => {
    const list = [b('a', 0, { favorite: true }), b('d', 1, { favorite: true, favoriteFolderId: 'f1' }), b('m', 2, { categoryId: 'c1' })];
    const folders = [{ id: 'f1', position: 1 }];
    // «Без категории» collapsed, «Избранное» open: «a» only there.
    expect(tok(list, cats, { keep: 'a', sections: { 'all:w': true } }, folders)).toEqual(['F', 'f:a', 'd:f1', 'g:d', 'U', 'h:c1', 'b:m']);
    // «Избранное» collapsed too: «a» stays under «Без категории».
    expect(tok(list, cats, { keep: 'a', sections: { 'all:w': true, 'fav:w': true } }, folders)).toEqual(['F', 'U', 'b:a', 'h:c1', 'b:m']);
    // Its folder and its group both collapsed: once, in the first of them.
    expect(tok(list, cats, { keep: 'd', sections: { 'all:w': true, 'folder:f1': true } }, folders)).toEqual(['F', 'f:a', 'd:f1', 'g:d', 'U', 'h:c1', 'b:m']);
    // Its folder collapsed, its group open: in the group only.
    expect(tok(list, cats, { keep: 'd', sections: { 'folder:f1': true } }, folders)).toEqual(['F', 'f:a', 'd:f1', 'U', 'b:a', 'b:d', 'h:c1', 'b:m']);
  });

  it('my order of the groups; a new group stays next to its shared neighbour; edit mode keeps the shared order', () => {
    const list = [b('a', 0, { favorite: true }), b('m', 1, { categoryId: 'c1' }), b('n', 2, { categoryId: 'c2' })];
    const two = [cat('c1', 0), cat('c2', 1)];
    expect(tok(list, two)).toEqual(['F', 'f:a', 'U', 'b:a', 'h:c1', 'b:m', 'h:c2', 'b:n']);
    const order = ['w/cat:c2', 'w/boards', 'w/favorites', 'other/cat:c1'];
    // c1 is not in my order: right after «Без категории», its shared predecessor.
    expect(tok(list, two, { order })).toEqual(['h:c2', 'b:n', 'U', 'b:a', 'h:c1', 'b:m', 'F', 'f:a']);
    expect(tok(list, two, { order, sharedEdit: true })).toEqual(['U', 'b:a', 'h:c1', 'b:m', 'h:c2', 'b:n']);
  });

  it('«Когда есть счётчик»: a group shows only while my open tasks on its boards are above 0', () => {
    const list = [b('a', 0, { favorite: true }), b('m', 1, { categoryId: 'c1' }), b('h', 2, { categoryId: 'c1', hidden: true, myOpenTasks: 4 })];
    const counted = ['favorites', 'cat:c1', 'boards'];
    expect(tok(list, cats, { countedKeys: counted })).toEqual(['H:1']);
    const busy = [b('a', 0, { favorite: true, myOpenTasks: 2 }), b('m', 1, { categoryId: 'c1', myOpenTasks: 1 })];
    expect(tok(busy, cats, { countedKeys: counted })).toEqual(['F', 'f:a', 'U', 'b:a', 'h:c1', 'b:m']);
    expect(groupCounts(busy, cats, [{ id: 't', position: 0, topLevel: true }])).toEqual(
      new Map([
        ['favorites', 2],
        ['boards', 2],
        ['cat:c1', 1],
        ['folder:t', 0],
      ]),
    );
    expect(groupKeys(cats, [{ id: 't', position: 0, topLevel: true }, { id: 'f', position: 0, topLevel: false }])).toEqual(['favorites', 'projects', 'boards', 'cat:c1', 'folder:t']);
  });

  it('my placement wins over the shared layout; «Изменить общий порядок» shows the shared one', () => {
    const list = [b('a', 0), b('b', 1), b('m', 0, { categoryId: 'c1', placement: { categoryId: '', folderId: '', position: 5 } }), b('n', 1, { categoryId: 'c1' }), b('x', 2, { placement: { categoryId: 'c1', folderId: '', position: 0 } })];
    expect(tok(list, cats)).toEqual(['U', 'b:a', 'b:b', 'b:m', 'h:c1', 'b:x', 'b:n']);
    expect(tok(list, cats, { sharedEdit: true })).toEqual(['U', 'b:a', 'b:b', 'b:x', 'h:c1', 'b:m', 'b:n']);
    // Edit mode: no «Избранное», no folders of mine.
    expect(tok([b('a', 0, { favorite: true })], [], { sharedEdit: true }, [{ id: 't', position: 0, topLevel: true }])).toEqual(['U', 'b:a']);
  });
});

describe('my placements (ADR-0180)', () => {
  it('a placement into a category or folder that is gone falls back to the shared layout', () => {
    const list = [
      { ...board('a', 0), placement: { categoryId: 'gone', folderId: '', position: 0 } },
      { ...board('b', 1, 'c1'), placement: { categoryId: '', folderId: 'f9', position: 0 } },
      { ...board('c', 2), placement: { categoryId: '', folderId: 'f1', position: 0 } },
    ] as unknown as Parameters<typeof personalLayout>[0];
    expect(personalLayout(list, [cat('c1', 0)], [{ id: 'f1', position: 0 }], false)).toEqual([
      { categoryId: null, rooms: ['a'] },
      { categoryId: 'c1', rooms: ['b'] },
      { categoryId: folderKey('f1'), rooms: ['c'] },
    ]);
  });

  it('a drop writes every board of the touched groups at its new place (one request)', () => {
    const layout = [
      { categoryId: null, rooms: ['a', 'b'] },
      { categoryId: 'c1', rooms: ['m'] },
      { categoryId: folderKey('f1'), rooms: [] },
    ];
    const next = moveRoom(layout, 'a', { categoryId: folderKey('f1'), index: 0 });
    expect(placementPlan(next, new Set([null, folderKey('f1')]))).toEqual([
      { boardId: 'b', categoryId: '', folderId: '', position: 0 },
      { boardId: 'a', categoryId: '', folderId: 'f1', position: 0 },
    ]);
    const into = moveRoom(layout, 'b', { categoryId: 'c1', index: 0 });
    expect(placementPlan(into, new Set([null, 'c1']))).toEqual([
      { boardId: 'a', categoryId: '', folderId: '', position: 0 },
      { boardId: 'b', categoryId: 'c1', folderId: '', position: 0 },
      { boardId: 'm', categoryId: 'c1', folderId: '', position: 1 },
    ]);
  });
});

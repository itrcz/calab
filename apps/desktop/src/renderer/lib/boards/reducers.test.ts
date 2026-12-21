import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { BoardFavoriteFolderSchema, BoardPlacementSchema, BoardProjectSchema, BoardSchema, TaskActivitySchema, TaskSchema, type Board, type Task } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { EMPTY_DATA, appendActivity, knowArchived, removeTask, setBoardTasks, setFavorite, setFavoriteLayout, setHidden, setPlacements, upsertBoard, upsertTask, type BoardsData } from './reducers';

const task = (id: string, statusId: string, position: number, p: MessageInitShape<typeof TaskSchema> = {}): Task =>
  create(TaskSchema, { id, boardId: 'b1', workspaceId: 'w1', statusId, position, key: `CAL-${id}`, title: id, roomId: `r-${id}`, ...p });

function loaded(): BoardsData {
  return { ...EMPTY_DATA, ...setBoardTasks(EMPTY_DATA, 'b1', [task('a', 's1', 1024), task('b', 's1', 2048), task('c', 's2', 1024)]) };
}

describe('task attachments (GET /tasks/{id} only)', () => {
  const file = { id: 'f1', name: 'Отображение.docx' };
  it('a count-only update keeps the loaded files; a smaller count or a full answer wins', () => {
    const full = task('a', 's1', 1, { attachments: [file], attachmentCount: 1 });
    let d: BoardsData = { ...EMPTY_DATA, ...setBoardTasks(EMPTY_DATA, 'b1', [full]) };
    d = { ...d, ...upsertTask(d, task('a', 's1', 1, { attachmentCount: 1, title: 'x' })) };
    expect(d.tasks['a']?.attachments.map((f) => f.id)).toEqual(['f1']);
    d = { ...d, ...upsertTask(d, task('a', 's1', 1, { attachmentCount: 0 })) };
    expect(d.tasks['a']?.attachments).toEqual([]);
  });
  it('CBF-160: a board list arriving after the full card keeps the files while the count matches', () => {
    const f2 = { id: 'f2', name: 'b.pdf' };
    const full = task('a', 's1', 1, { attachments: [file, f2], attachmentCount: 2 });
    let d: BoardsData = { ...EMPTY_DATA, ...setBoardTasks(EMPTY_DATA, 'b1', [full]) };
    d = { ...d, ...setBoardTasks(d, 'b1', [task('a', 's1', 1, { attachmentCount: 2 })]) };
    expect(d.tasks['a']?.attachments.map((f) => f.id)).toEqual(['f1', 'f2']);
    // A diverged count is not papered over with the stale set: the card is re-fetched (count > 0, no files).
    d = { ...d, ...setBoardTasks(d, 'b1', [task('a', 's1', 1, { attachmentCount: 1 })]) };
    expect(d.tasks['a']?.attachments).toEqual([]);
    expect(d.tasks['a']?.attachmentCount).toBe(1);
  });
});

describe('board reducers', () => {
  it('a known archived task survives its board load / resync, in no column; a restored one returns (CBF-336)', () => {
    const arch = task('z', 's1', 512, { archivedAt: timestampFromMs(1000) });
    let d: BoardsData = { ...EMPTY_DATA, ...knowArchived(EMPTY_DATA, arch) };
    d = { ...d, ...setBoardTasks(d, 'b1', [task('a', 's1', 1024)]) };
    expect(d.tasks['z']).toBe(arch);
    expect(d.columns['b1']).toEqual({ s1: ['a'] });
    d = { ...d, ...setBoardTasks(d, 'b1', [task('a', 's1', 1024), task('z', 's1', 512)]) };
    expect(d.tasks['z']?.archivedAt).toBeUndefined();
    expect(d.columns['b1']).toEqual({ s1: ['z', 'a'] });
  });

  it('builds ordered columns and the room → task map', () => {
    const d = loaded();
    expect(d.columns['b1']).toEqual({ s1: ['a', 'b'], s2: ['c'] });
    expect(d.roomTask['r-a']).toBe('a');
  });

  it('a title change replaces one task and keeps every column by reference', () => {
    const d = loaded();
    const next = { ...d, ...upsertTask(d, { ...(d.tasks['a'] as Task), title: 'renamed' }) };
    expect(next.columns).toBe(d.columns);
    expect(next.tasks['b']).toBe(d.tasks['b']);
    expect(next.tasks['a']?.title).toBe('renamed');
  });

  it('a move re-sorts only the touched columns', () => {
    const d = loaded();
    const moved = { ...d, ...upsertTask(d, { ...(d.tasks['b'] as Task), position: 512 }) };
    expect(moved.columns['b1']?.['s1']).toEqual(['b', 'a']);
    expect(moved.columns['b1']?.['s2']).toBe(d.columns['b1']?.['s2']);
    const across = { ...d, ...upsertTask(d, { ...(d.tasks['a'] as Task), statusId: 's2', position: 2048 }) };
    expect(across.columns['b1']).toEqual({ s1: ['b'], s2: ['c', 'a'] });
  });

  it('archived / deleted tasks leave the columns; viewer state survives broadcasts', () => {
    const d = loaded();
    const arch = { ...d, ...upsertTask(d, { ...(d.tasks['a'] as Task), archivedAt: timestampFromMs(1) }) };
    expect(arch.columns['b1']?.['s1']).toEqual(['b']);
    expect(arch.tasks['a']).toBeDefined();
    // Restored from the archive: the known archived task is live again and re-enters its column.
    const back = { ...arch, ...upsertTask(arch, { ...(arch.tasks['a'] as Task), archivedAt: undefined }) };
    expect(back.columns['b1']?.['s1']).toContain('a');
    const gone = { ...d, ...removeTask(d, 'c') };
    expect(gone.columns['b1']?.['s2']).toEqual([]);
    expect(gone.tasks['c']).toBeUndefined();
    const mine = { ...d, ...upsertTask(d, { ...(d.tasks['a'] as Task), subscribed: true, unread: true, viewerState: true }) };
    expect(mine.unread['a']).toBe('w1');
    const broadcast = { ...mine, ...upsertTask(mine, { ...(mine.tasks['a'] as Task), subscribed: false, unread: false, viewerState: false, title: 'x' }) };
    expect(broadcast.tasks['a']?.subscribed).toBe(true);
    expect(broadcast.tasks['a']?.unread).toBe(true);
    expect(broadcast.unread['a']).toBe('w1');
  });

  it('the badge counts open unread tasks only: a closed one leaves it and keeps its own mark', () => {
    const d = loaded();
    const mine = { ...d, ...upsertTask(d, { ...(d.tasks['a'] as Task), subscribed: true, unread: true, viewerState: true }) };
    expect(mine.unread['a']).toBe('w1');
    const done = { ...mine, ...upsertTask(mine, { ...(mine.tasks['a'] as Task), viewerState: false, unread: false, completedAt: timestampFromMs(1) }) };
    expect(done.unread['a']).toBeUndefined();
    expect(done.tasks['a']?.unread).toBe(true);
    const notice = { ...d, ...upsertTask(d, { ...(d.tasks['b'] as Task), unread: true, viewerState: true, completedAt: timestampFromMs(1) }) };
    expect(notice.unread['b']).toBeUndefined();
    expect(notice.tasks['b']?.unread).toBe(true);
  });

  it('TASK_ACTIVITY appends once, a merged row supersedes its predecessor, a removal hides it (ADR-0081)', () => {
    const act = (id: string) => create(TaskActivitySchema, { id, taskId: 't1', kind: 'status' });
    let d: BoardsData = { ...EMPTY_DATA, ...appendActivity(EMPTY_DATA, act('01')) };
    expect(appendActivity(d, act('01'))).toEqual({});
    // Merged: the old row leaves the live list and is remembered as gone (it may be in the loaded page).
    d = { ...d, ...appendActivity(d, act('02'), '01') };
    expect(d.activity['t1']?.map((a) => a.id)).toEqual(['02']);
    expect(d.activityGone['t1']).toEqual(['01']);
    // Cancelled out: no row, only the removal (the task id comes from the event).
    const other = d.activity;
    d = { ...d, ...appendActivity(d, undefined, '02', 't1') };
    expect(d.activity['t1']).toEqual([]);
    expect(d.activityGone['t1']).toEqual(['01', '02']);
    expect(other['t1']?.length).toBe(1);
    // A removal of a row never seen live (the loaded page): only remembered.
    const before = d.activity;
    d = { ...d, ...appendActivity(d, undefined, '00', 't1') };
    expect(d.activity).toBe(before);
    expect(d.activityGone['t1']).toEqual(['01', '02', '00']);
    expect(appendActivity(d, undefined, '', '')).toEqual({});
  });
});

describe('my sidebar marks (CBF-242, ADR-0180)', () => {
  const board = (id: string, p: MessageInitShape<typeof BoardSchema> = {}) => create(BoardSchema, { id, workspaceId: 'w1', name: id, ...p });
  const data = (): BoardsData => ({ ...EMPTY_DATA, boards: { a: board('a', { favorite: true, favoritePosition: 0 }), b: board('b'), c: board('c', { workspaceId: 'w2', favorite: true }) } });

  it('a BOARD_UPDATE (zero marks) keeps my star, its place and my hidden mark', () => {
    let d = data();
    d = { ...d, ...setHidden(d, 'b', true) };
    d = { ...d, ...upsertBoard(d, board('a', { name: 'renamed' }), true) };
    d = { ...d, ...upsertBoard(d, board('b'), true) };
    expect([d.boards['a']?.favorite, d.boards['a']?.name, d.boards['b']?.hidden]).toEqual([true, 'renamed', true]);
  });

  it('a BOARD_CREATE / BOARD_UPDATE of a board new here never brings marks (CBF-318); READY / REST do', () => {
    const marked = { favorite: true, favoritePosition: 4, favoriteFolderId: 'f9', hidden: true, placement: create(BoardPlacementSchema, { boardId: 'n', categoryId: 'k' }) };
    const d = { ...EMPTY_DATA, ...upsertBoard(EMPTY_DATA, board('n', { name: 'new', ...marked }), true) };
    const n = d.boards['n'];
    expect([n?.favorite, n?.favoritePosition, n?.favoriteFolderId, n?.hidden, n?.placement, n?.name]).toEqual([false, 0, '', false, undefined, 'new']);
    const rest = upsertBoard(EMPTY_DATA, board('n', marked)).boards?.['n'];
    expect([rest?.favorite, rest?.favoriteFolderId, rest?.placement?.categoryId]).toEqual([true, 'f9', 'k']);
  });

  it('a layout stars the placed boards with their folder and place, unstars the rest of that workspace only, replaces its folders', () => {
    let d: BoardsData = { ...data(), favFolders: { old: create(BoardFavoriteFolderSchema, { id: 'old', workspaceId: 'w1' }), other: create(BoardFavoriteFolderSchema, { id: 'other', workspaceId: 'w2' }) } };
    const f1 = create(BoardFavoriteFolderSchema, { id: 'f1', workspaceId: 'w1', name: 'F', position: 0 });
    const placed = new Map([['b', { folderId: 'f1', position: 0 }]]);
    d = { ...d, ...setFavoriteLayout(d, 'w1', [f1], placed) };
    expect([d.boards['a']?.favorite, d.boards['b']?.favorite, d.boards['b']?.favoriteFolderId, d.boards['c']?.favorite]).toEqual([false, true, 'f1', true]);
    expect(Object.keys(d.favFolders).sort()).toEqual(['f1', 'other']);
    expect(setFavoriteLayout(d, 'w1', [f1], placed)).toEqual({});
    // A plain star of an unstarred board goes to the root.
    d = { ...d, ...setFavorite(d, 'b', false) };
    d = { ...d, ...setFavorite(d, 'b', true, 3) };
    expect([d.boards['b']?.favoriteFolderId, d.boards['b']?.favoritePosition]).toEqual(['', 3]);
    // A star-on of an already starred board changes nothing (CBF-265): a single-star event that
    // races a layout must not move the board out of its folder to the root.
    d = { ...d, ...setFavoriteLayout(d, 'w1', [f1], new Map([['b', { folderId: 'f1', position: 0 }]])) };
    expect(setFavorite(d, 'b', true, 2)).toEqual({});
    expect(d.boards['b']?.favoriteFolderId).toBe('f1');
  });
});

describe('my pinned projects (ADR-0184)', () => {
  const board = (id: string, p: MessageInitShape<typeof BoardSchema> = {}) => create(BoardSchema, { id, workspaceId: 'w1', name: id, ...p });
  const pins = (): BoardsData => ({
    ...EMPTY_DATA,
    boards: { a: board('a', { projects: [create(BoardProjectSchema, { id: 'p1', boardId: 'a', name: 'P1' }), create(BoardProjectSchema, { id: 'p2', boardId: 'a', name: 'P2' })] }) },
    projectFavs: { p1: { projectId: 'p1', workspaceId: 'w1', position: 0, folderId: '' }, p2: { projectId: 'p2', workspaceId: 'w1', position: 1, folderId: '' } },
  });

  it('a board refetch after READY (GET /api/boards/{id}) keeps the pins of the projects it still lists', () => {
    const d = pins();
    const again = { ...d, ...upsertBoard(d, d.boards['a'] as Board) }; // the same projects, as the GET answer carries them
    expect(again.projectFavs).toBe(d.projectFavs);
  });

  it('only the pins of the projects that left the board go (deleted — the server drops the rows by cascade)', () => {
    const d = pins();
    const next = board('a', { projects: [create(BoardProjectSchema, { id: 'p1', boardId: 'a', name: 'P1' })] });
    const shrunk = { ...d, ...upsertBoard(d, next) };
    expect(Object.keys(shrunk.projectFavs)).toEqual(['p1']);
    // A project added later does not touch the pins.
    const grown = { ...shrunk, ...upsertBoard(shrunk, board('a', { projects: [...next.projects, create(BoardProjectSchema, { id: 'p3', boardId: 'a', name: 'P3' })] })) };
    expect(Object.keys(grown.projectFavs)).toEqual(['p1']);
  });
});

describe('my placements (ADR-0180)', () => {
  const b = (id: string, ws = 'w1') => create(BoardSchema, { id, workspaceId: ws, name: id });
  it('sets, replaces and clears the placements of one workspace; another workspace and an upsert keep theirs', () => {
    let d: BoardsData = { ...EMPTY_DATA, boards: { a: b('a'), c: b('c'), z: b('z', 'w2') } };
    d = { ...d, ...setPlacements(d, 'w2', [create(BoardPlacementSchema, { boardId: 'z', categoryId: 'k', position: 1 })]) };
    d = { ...d, ...setPlacements(d, 'w1', [create(BoardPlacementSchema, { boardId: 'a', categoryId: 'k', position: 0 })]) };
    expect(d.boards['a']?.placement?.categoryId).toBe('k');
    expect(d.boards['c']?.placement).toBeUndefined();
    // A board event without the person's fields keeps the placement.
    d = { ...d, ...upsertBoard(d, b('a')) };
    expect(d.boards['a']?.placement?.categoryId).toBe('k');
    const same = setPlacements(d, 'w1', [create(BoardPlacementSchema, { boardId: 'a', categoryId: 'k', position: 0 })]);
    expect(same).toEqual({});
    d = { ...d, ...setPlacements(d, 'w1', []) };
    expect(d.boards['a']?.placement).toBeUndefined();
    expect(d.boards['z']?.placement?.categoryId).toBe('k');
  });
});

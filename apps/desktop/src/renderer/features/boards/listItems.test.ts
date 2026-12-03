// @vitest-environment jsdom
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { BoardFeature, BoardSchema, BoardStatusSchema, BoardStatusType, TaskPriority, TaskSchema, type Board, type Task } from '@calaba/protocol';
import { describe, expect, it, vi } from 'vitest';

// ListView's imports reach the platform layer.
vi.mock('../../platform', () => ({ platform: { kind: 'web', apiBase: '', apiFetch: vi.fn() }, isWeb: true }));

import { DEFAULT_PREFS, type BoardPrefs } from '../../stores/boardsUi';
import { focusOf, listItems, navIds, nestRows, type Item } from './ListView';

const task = (id: string, statusId: string, position: number, p: MessageInitShape<typeof TaskSchema> = {}): Task =>
  create(TaskSchema, { id, boardId: 'b1', workspaceId: 'w1', statusId, position, number: position, key: `CAL-${id}`, title: id, ...p });

const statuses = [
  create(BoardStatusSchema, { id: 'backlog', name: 'Backlog', position: 0, type: BoardStatusType.BACKLOG }),
  create(BoardStatusSchema, { id: 'todo', name: 'To Do', position: 1, type: BoardStatusType.UNSTARTED }),
  create(BoardStatusSchema, { id: 'doing', name: 'Doing', position: 2, type: BoardStatusType.STARTED }),
  create(BoardStatusSchema, { id: 'done', name: 'Done', position: 3, type: BoardStatusType.COMPLETED }),
  create(BoardStatusSchema, { id: 'cancel', name: 'Cancelled', position: 4, type: BoardStatusType.CANCELLED }),
];
const board = (disabled: BoardFeature[] = []): Board => create(BoardSchema, { id: 'b1', workspaceId: 'w1', statuses, disabledFeatures: disabled });
const prefs = (p: Partial<BoardPrefs> = {}): BoardPrefs => ({ ...DEFAULT_PREFS, kind: 'list', ...p });

// P (todo) with subtasks S1 (todo), S2 (doing), S3 (todo); a plain task T (todo).
const P = task('P', 'todo', 1, { subtaskCount: 3, subtaskDone: 0 });
const S1 = task('S1', 'todo', 2, { parentId: 'P' });
const S2 = task('S2', 'doing', 1, { parentId: 'P' });
const S3 = task('S3', 'todo', 3, { parentId: 'P' });
const T = task('T', 'todo', 4);
const all = [P, S1, S2, S3, T];

/** Rows as `id` / `>id` (nested) / `~id` (context parent), group headers as `[key count]` / `[key count/rows]`. */
const view = (items: Item[]): string[] =>
  items.map((x) =>
    x.kind === 'group'
      ? `[${x.key} ${x.count === x.rows ? x.count : `${x.count}/${x.rows}`}${x.collapsed ? ' shut' : ''}]`
      : x.kind === 'sub'
        ? `[${x.key} sub ${x.count}]`
        : `${x.context ? '~' : '>'.repeat(x.depth)}${x.id}`,
  );

describe('list rows with subtasks', () => {
  it('nests a subtask under its parent in the same group, the other one gets its parent as dimmed context', () => {
    expect(view(listItems(all, board(), prefs(), 'w1', all))).toEqual(['[status:todo 4]', 'P', '>S1', '>S3', 'T', '[status:doing 1/2]', '~P', '>S2']);
  });

  it('↑↓ order: a context parent shown also as a real row is not a second stop; a lone one is a stop once', () => {
    expect(navIds(listItems(all, board(), prefs(), 'w1', all))).toEqual(['P', 'S1', 'S3', 'T', 'S2']);
    // P filtered out: it shows only as context (in two groups), one stop where it first appears.
    const S4 = task('S4', 'backlog', 1, { parentId: 'P' });
    expect(navIds(listItems([S1, S2, S4, T], board(), prefs(), 'w1', [...all, S4]))).toEqual(['P', 'S4', 'S1', 'T', 'S2']);
  });

  it('«Показывать подзадачи» off: no rows with a parent', () => {
    expect(view(listItems(all, board(), prefs({ subtasks: false }), 'w1', all))).toEqual(['[status:todo 2]', 'P', 'T']);
  });

  it('«Не вкладывать»: flat rows', () => {
    expect(view(listItems(all, board(), prefs({ nesting: 'flat' }), 'w1', all))).toEqual(['[status:todo 4]', 'P', 'S1', 'S3', 'T', '[status:doing 1]', 'S2']);
  });

  it('«Все»: every subtask under a shown parent, even one that does not match', () => {
    const visible = [P, S1, T]; // S2, S3 filtered out
    expect(view(listItems(visible, board(), prefs({ nesting: 'all' }), 'w1', all))).toEqual(['[status:todo 3/5]', 'P', '>S1', '>S3', '>S2', 'T']);
  });

  it('«Все»: a grandchild nests under its own parent inside the parent\u2019s subtree', () => {
    const G1 = task('G1', 'todo', 4, { parentId: 'S1' });
    const visible = [P, T];
    expect(view(listItems(visible, board(), prefs({ nesting: 'all' }), 'w1', [...all, G1]))).toEqual(['[status:todo 2/6]', 'P', '>S1', '>>G1', '>S3', '>S2', 'T']);
  });

  it('a subtask whose parent is not loaded on the board stays top-level', () => {
    const orphan = task('O', 'todo', 5, { parentId: 'elsewhere' });
    expect(view(listItems([orphan], board(), prefs(), 'w1', [orphan]))).toEqual(['[status:todo 1]', 'O']);
  });

  it('SUBTASKS off: flat and the toggle is ignored', () => {
    expect(view(listItems(all, board([BoardFeature.SUBTASKS]), prefs({ subtasks: false }), 'w1', all))).toEqual(['[status:todo 4]', 'P', 'S1', 'S3', 'T', '[status:doing 1]', 'S2']);
  });

  it('the last child closes the tree connector', () => {
    const rows = nestRows([P, S1, S3]);
    expect(rows.map((r) => [r.id, r.depth, r.last, r.cont])).toEqual([
      ['P', 0, false, []],
      ['S1', 1, false, []],
      ['S3', 1, true, []],
    ]);
  });

  it('nests any depth: a connector column per ancestor level, verticals of continuing branches', () => {
    const G1 = task('G1', 'todo', 4, { parentId: 'S1' });
    const rows = nestRows([P, S1, G1, S3]);
    expect(rows.map((r) => [r.id, r.depth, r.last, r.cont])).toEqual([
      ['P', 0, false, []],
      ['S1', 1, false, []],
      ['G1', 2, true, [true]], // S1's branch continues to S3: a vertical runs through G1's row
      ['S3', 1, true, []],
    ]);
  });

  it('a hidden middle level keeps its steps as blank columns', () => {
    const G1 = task('G1', 'todo', 4, { parentId: 'S1' });
    // S1 is loaded on the board but filtered out of the group: G1 nests under P two steps up.
    const rows = nestRows([P, G1], { mode: 'matching', byId: (id) => (id === 'S1' ? S1 : id === 'P' ? P : undefined), kidsOf: () => [], shown: new Set([P.id, G1.id]) });
    expect(rows.map((r) => [r.id, r.depth, r.last, r.cont])).toEqual([
      ['P', 0, false, []],
      ['G1', 2, true, [false]],
    ]);
  });

  it('a collapsed group keeps its header and count, drops its rows', () => {
    expect(view(listItems(all, board(), prefs({ collapsed: ['status:todo'] }), 'w1', all))).toEqual(['[status:todo 4 shut]', '[status:doing 1/2]', '~P', '>S2']);
  });
});

describe('«Фокус» grouping', () => {
  const tasks = [
    task('u', 'todo', 1, { priority: TaskPriority.URGENT }),
    task('ud', 'done', 1, { priority: TaskPriority.URGENT }),
    task('a1', 'todo', 2, { priority: TaskPriority.HIGH }),
    task('a2', 'doing', 3, { priority: TaskPriority.LOW }),
    task('a3', 'todo', 3, { priority: TaskPriority.MEDIUM }),
    task('b', 'backlog', 1),
    task('c', 'cancel', 1),
  ];

  it('urgent open tasks, active (started first, then priority), backlog, completed + cancelled', () => {
    expect(view(listItems(tasks, board(), prefs({ groupBy: 'focus', sort: 'key' }), 'w1', tasks))).toEqual([
      '[focus:urgent 1]',
      'u',
      '[focus:active 3]',
      'a2',
      'a1',
      'a3',
      '[focus:backlog 1]',
      'b',
      '[focus:done 2]',
      'ud',
      'c',
    ]);
  });

  it('PRIORITY off: no «Срочные»', () => {
    expect(focusOf(BoardStatusType.UNSTARTED, TaskPriority.URGENT, false)).toBe('active');
    expect(view(listItems(tasks, board([BoardFeature.PRIORITY]), prefs({ groupBy: 'focus' }), 'w1', tasks))[0]).toBe('[focus:active 4]');
  });

  it('group «+» presets: urgent priority, backlog status', () => {
    const groups = listItems(tasks, board(), prefs({ groupBy: 'focus' }), 'w1', tasks).flatMap((x) => (x.kind === 'group' ? [x.create] : []));
    expect(groups).toEqual([{ priority: TaskPriority.URGENT }, {}, { statusId: 'backlog' }, {}]);
  });
});

const rowsOf = (items: Item[]): string[] => items.flatMap((x) => (x.kind === 'row' ? [x.id] : []));

describe('«Подгруппировка» of the list (CBF-229)', () => {
  const tasks = [
    task('a', 'todo', 1, { priority: TaskPriority.LOW }),
    task('b', 'todo', 2, { priority: TaskPriority.URGENT }),
    task('c', 'done', 1, { priority: TaskPriority.URGENT }),
  ];
  it('splits each group into sub-groups with their own headers and counts', () => {
    const items = listItems(tasks, board(), prefs({ groupBy: 'status', subGroup: 'priority' }), 'w1', tasks);
    expect(items.map((x) => (x.kind === 'group' ? `g:${x.key}:${x.count}` : x.kind === 'sub' ? `s:${x.count}` : x.id))).toEqual([
      'g:status:todo:2',
      's:1',
      'b',
      's:1',
      'a',
      'g:status:done:1',
      's:1',
      'c',
    ]);
  });
  it('off by default, ignored without a primary group, when it equals the groupBy, or switched off by a feature', () => {
    expect(listItems(tasks, board(), prefs(), 'w1', tasks).some((x) => x.kind === 'sub')).toBe(false);
    expect(listItems(tasks, board(), prefs({ groupBy: 'none', subGroup: 'priority' }), 'w1', tasks).some((x) => x.kind === 'sub')).toBe(false);
    expect(listItems(tasks, board(), prefs({ groupBy: 'status', subGroup: 'status' }), 'w1', tasks).some((x) => x.kind === 'sub')).toBe(false);
    // PRIORITY off: the sub-grouping falls back (ADR-0058 §3).
    expect(listItems(tasks, board([BoardFeature.PRIORITY]), prefs({ groupBy: 'status', subGroup: 'priority' }), 'w1', tasks).some((x) => x.kind === 'sub')).toBe(false);
  });
});

describe('«Завершённые по давности» of the list (CBF-229)', () => {
  it('done tasks sink below the active in their group, newest completed first (default on)', () => {
    const tasks = [
      task('old', 'done', 1, { completedAt: timestampFromMs(1) }),
      task('new', 'done', 2, { completedAt: timestampFromMs(3) }),
      task('active', 'todo', 3),
    ];
    const items = listItems(tasks, board(), prefs({ groupBy: 'none', completion: 'all', sort: 'key' }), 'w1', tasks);
    expect(rowsOf(items)).toEqual(['active', 'new', 'old']);
    // Off: the chosen sort (by key: 1, 2, 3) holds for everything.
    const off = listItems(tasks, board(), prefs({ groupBy: 'none', completion: 'all', sort: 'key', doneRecent: false }), 'w1', tasks);
    expect(rowsOf(off)).toEqual(['old', 'new', 'active']);
  });
  it('a group of only done tasks (grouped by status) keeps its order by recency', () => {
    const tasks = [
      task('a', 'done', 1, { completedAt: timestampFromMs(1) }),
      task('b', 'done', 2, { completedAt: timestampFromMs(2) }),
    ];
    const items = listItems(tasks, board(), prefs({ groupBy: 'status', completion: 'all' }), 'w1', tasks);
    expect(rowsOf(items)).toEqual(['b', 'a']);
  });
});

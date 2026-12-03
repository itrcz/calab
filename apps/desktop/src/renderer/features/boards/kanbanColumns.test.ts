import { BoardStatusType, type BoardStatus, type Task } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { EMPTY_FILTER } from '../../lib/boards/filter';
import type { BoardsData } from '../../lib/boards/reducers';
import { migratePrefs } from '../../stores/boardsUi';
import { columnTaskIds, columnsOf, kanbanColumns } from './model';

const st = (id: string, type = BoardStatusType.UNSTARTED, position = 0): BoardStatus => ({ id, type, position }) as BoardStatus;
const A = st('a', BoardStatusType.UNSTARTED, 1);
const B = st('b', BoardStatusType.STARTED, 2);
const C = st('c', BoardStatusType.COMPLETED, 3);
const ALL = [A, B, C];
const ids = (l: readonly BoardStatus[]): string[] => l.map((s) => s.id);

describe('«Скрывать пустые столбцы» (CBF-236): kanbanColumns', () => {
  it('off: every column the viewer has not hidden', () => {
    expect(ids(kanbanColumns(ALL, new Set(['b']), false, false))).toEqual(['a', 'b', 'c']);
  });
  it('on: only the columns with a task, in board order', () => {
    expect(ids(kanbanColumns(ALL, new Set(['a', 'c']), true, false))).toEqual(['a', 'c']);
  });
  it('on, a card is dragged: the empty columns follow the filled ones, nothing already shown moves', () => {
    expect(ids(kanbanColumns(ALL, new Set(['b']), true, true))).toEqual(['b', 'a', 'c']);
    expect(ids(kanbanColumns(ALL, new Set(['a', 'c']), true, true))).toEqual(['a', 'c', 'b']);
  });
  it('on, nothing anywhere: the board keeps its normal look (all columns)', () => {
    expect(ids(kanbanColumns(ALL, new Set(), true, false))).toEqual(['a', 'b', 'c']);
  });
  it('a column appears with its first task and goes with its last', () => {
    expect(ids(kanbanColumns(ALL, new Set(['a']), true, false))).toEqual(['a']);
    expect(ids(kanbanColumns(ALL, new Set(['a', 'b']), true, false))).toEqual(['a', 'b']);
    expect(ids(kanbanColumns(ALL, new Set(['b']), true, false))).toEqual(['b']);
  });
  it('a column hidden by hand stays hidden: it is not among `shown` to begin with', () => {
    const { shown } = columnsOf({ statuses: ALL } as never, { hidden: ['b'], completion: 'all' });
    expect(ids(kanbanColumns(shown, new Set(['a']), true, true))).toEqual(['a', 'c']);
  });
});

describe('columnTaskIds: what makes a column empty', () => {
  const task = (id: string, statusId: string, parentId = ''): Task => ({ id, statusId, parentId }) as Task;
  const s = {
    columns: { b1: { a: ['t1', 't2'], b: ['t3'], c: [] } },
    tasks: { t1: task('t1', 'a'), t2: task('t2', 'a'), t3: task('t3', 'b', 't1') },
  } as unknown as BoardsData;
  const ctx = { me: 'u', statuses: {}, today: new Date(0) } as never;
  const p = { filter: EMPTY_FILTER, completion: 'all' as const };
  it('counts the tasks of each status', () => {
    expect([A, B, C].map((x) => columnTaskIds(s, 'b1', x, p, ctx, false).length)).toEqual([2, 1, 0]);
  });
  it('subtasks switched off: a column of subtasks only is empty', () => {
    expect(columnTaskIds(s, 'b1', B, p, ctx, true)).toEqual([]);
  });
});

describe('the option is a stored board pref', () => {
  it('survives the prefs migration, absent = off', () => {
    const out = migratePrefs({ b1: { kind: 'kanban', hideEmpty: true }, b2: { kind: 'kanban' } });
    expect(out['b1']?.hideEmpty).toBe(true);
    expect(out['b2']?.hideEmpty).toBeUndefined();
  });
});

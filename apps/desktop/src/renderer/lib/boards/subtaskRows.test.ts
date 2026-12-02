import { create } from '@bufbuild/protobuf';
import { BoardStatusSchema, BoardSchema, TaskSchema, type BoardStatus, type Task } from '@calaba/protocol';
import { BoardStatusType, TaskPriority } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { checkboxStatus, sortSubtasks, SUBTASK_SORTS } from './subtaskRows';

const status = (id: string, position: number, type: BoardStatusType): BoardStatus =>
  create(BoardStatusSchema, { id, position, type });

const board = create(BoardSchema, {
  statuses: [
    status('todo', 0, BoardStatusType.UNSTARTED),
    status('doing', 1, BoardStatusType.STARTED),
    status('done', 2, BoardStatusType.COMPLETED),
  ],
});

const task = (id: string, over: { title?: string; statusId?: string; priority?: TaskPriority } = {}): Task =>
  create(TaskSchema, { id, boardId: 'b', statusId: 'todo', title: id, ...over });

describe('sortSubtasks', () => {
  it('manual keeps the given order, unknown rows dropped until they load', () => {
    const rows = [task('a'), undefined, task('c')];
    expect(sortSubtasks(rows, { b: board }, 'manual')).toEqual(['a', 'c']);
  });

  it('status orders by the board status position', () => {
    const a = task('a', { statusId: 'done' });
    const b = task('b', { statusId: 'doing' });
    const c = task('c', { statusId: 'todo' });
    expect(sortSubtasks([a, b, c], { b: board }, 'status')).toEqual(['c', 'b', 'a']);
  });

  it('priority: urgent first, none last, index breaks ties', () => {
    const a = task('a', { priority: TaskPriority.NONE });
    const b = task('b', { priority: TaskPriority.URGENT });
    const c = task('c', { priority: TaskPriority.NONE });
    const d = task('d', { priority: TaskPriority.HIGH });
    expect(sortSubtasks([a, b, c, d], { b: board }, 'priority')).toEqual(['b', 'd', 'a', 'c']);
  });

  it('title is compared case-insensitively, numeric-aware', () => {
    const a = task('a', { title: 'Beta' });
    const b = task('b', { title: 'alpha 10' });
    const c = task('c', { title: 'alpha 9' });
    expect(sortSubtasks([a, b, c], { b: board }, 'title')).toEqual(['c', 'b', 'a']);
  });

  it('every sort is covered', () => {
    expect(SUBTASK_SORTS).toEqual(['manual', 'status', 'priority', 'title']);
  });
});

describe('checkboxStatus', () => {
  it('completing goes to the first COMPLETED status', () => {
    expect(checkboxStatus(board.statuses, false)).toBe('done');
  });

  it('reopening prefers UNSTARTED, then BACKLOG, then the first status', () => {
    expect(checkboxStatus(board.statuses, true)).toBe('todo');
    const backlogFirst = [status('x', 0, BoardStatusType.BACKLOG), status('y', 1, BoardStatusType.STARTED), status('z', 2, BoardStatusType.COMPLETED)];
    expect(checkboxStatus(backlogFirst, true)).toBe('x');
    const onlyDone = [status('d', 0, BoardStatusType.COMPLETED)];
    expect(checkboxStatus(onlyDone, true)).toBe('d');
  });

  it('no COMPLETED status → the checkbox cannot complete', () => {
    const noDone = [status('t', 0, BoardStatusType.UNSTARTED)];
    expect(checkboxStatus(noDone, false)).toBeUndefined();
  });

  it('positions, not array order, decide «first»', () => {
    const shuffled = [status('late', 5, BoardStatusType.COMPLETED), status('early', 1, BoardStatusType.COMPLETED)];
    expect(checkboxStatus(shuffled, false)).toBe('early');
  });
});

import { BoardStatusType, type BoardStatus } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { planMissing } from './plan';

const st = (id: string, type: BoardStatusType): BoardStatus => ({ id, type }) as BoardStatus;
const statuses = [st('todo', BoardStatusType.UNSTARTED), st('doing', BoardStatusType.STARTED), st('review', BoardStatusType.STARTED), st('done', BoardStatusType.COMPLETED)];
const board = { planRequired: true, statuses };
const task = { parentId: '', statusId: 'todo', estimate: 0, dueOn: '' };

describe('planMissing (ADR-0171)', () => {
  it('asks for the estimate, then the due date, on entering STARTED', () => {
    expect(planMissing(task, board, 'doing')).toBe('estimate');
    expect(planMissing({ ...task, estimate: 3 }, board, 'doing')).toBe('dueOn');
    expect(planMissing({ ...task, estimate: 3, dueOn: '2030-01-01' }, board, 'doing')).toBeNull();
  });
  it('counts the values set in the same change', () => {
    expect(planMissing(task, board, 'doing', { estimate: 5, dueOn: '2030-01-01' })).toBeNull();
  });
  it('lets through other moves, subtasks and boards without the setting', () => {
    expect(planMissing({ ...task, statusId: 'doing' }, board, 'review')).toBeNull();
    expect(planMissing(task, board, 'done')).toBeNull();
    expect(planMissing({ ...task, parentId: 'p' }, board, 'doing')).toBeNull();
    expect(planMissing(task, { ...board, planRequired: false }, 'doing')).toBeNull();
    expect(planMissing(task, undefined, 'doing')).toBeNull();
  });
});

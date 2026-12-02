// @vitest-environment jsdom
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { BoardFeature, BoardSchema, BoardStatusSchema, BoardStatusType, TaskPriority, TaskSchema, type Task } from '@calaba/protocol';
import { describe, expect, it, vi } from 'vitest';

// myFocus's import chain reaches the platform layer.
vi.mock('../../platform', () => ({ platform: { kind: 'web', apiBase: '', apiFetch: vi.fn() }, isWeb: true }));

import { myFocusGroups } from './myFocus';

const task = (id: string, statusId: string, p: MessageInitShape<typeof TaskSchema> = {}): Task =>
  create(TaskSchema, { id, boardId: 'b1', workspaceId: 'w1', statusId, position: 1, number: 1, key: `CAL-${id}`, title: id, ...p });

/** Two boards with their own statuses: the task's own board decides its «Фокус» group. */
const boards = [
  create(BoardSchema, {
    id: 'b1',
    workspaceId: 'w1',
    statuses: [
      create(BoardStatusSchema, { id: 'todo', name: 'To Do', position: 1, type: BoardStatusType.UNSTARTED }),
      create(BoardStatusSchema, { id: 'backlog', name: 'Backlog', position: 2, type: BoardStatusType.BACKLOG }),
      create(BoardStatusSchema, { id: 'done', name: 'Done', position: 3, type: BoardStatusType.COMPLETED }),
    ],
  }),
  create(BoardSchema, {
    id: 'b2',
    workspaceId: 'w1',
    disabledFeatures: [BoardFeature.PRIORITY], // PRIORITY off
    statuses: [create(BoardStatusSchema, { id: 'todo2', name: 'To Do', position: 1, type: BoardStatusType.UNSTARTED })],
  }),
];

const typeOf = (x: Task): BoardStatusType | undefined => boards.flatMap((b) => b.statuses).find((s) => s.id === x.statusId)?.type;
const urgentOn = (x: Task): boolean => !boards.find((b) => b.id === x.boardId)?.disabledFeatures.includes(BoardFeature.PRIORITY);

describe('«Мои задачи» grouped by «Фокус» (CBF-232)', () => {
  it('the groups in order, only the non-empty; urgent needs PRIORITY on', () => {
    const list = [
      task('plain', 'todo'),
      task('urgent', 'todo', { priority: TaskPriority.URGENT }),
      task('backlog', 'backlog'),
      task('closed', 'done'),
      task('urgentNoPrio', 'todo2', { boardId: 'b2', priority: TaskPriority.URGENT }),
    ];
    expect(myFocusGroups(list, typeOf, urgentOn).map((g) => `${g.key}:${g.tasks.map((x) => x.id).join(',')}`)).toEqual([
      'urgent:urgent',
      'active:plain,urgentNoPrio',
      'backlog:backlog',
      'done:closed',
    ]);
  });
  it('without done tasks there is no «Завершённые» group', () => {
    const list = [task('plain', 'todo'), task('backlog', 'backlog')];
    expect(myFocusGroups(list, typeOf, urgentOn).map((g) => g.key)).toEqual(['active', 'backlog']);
  });
});

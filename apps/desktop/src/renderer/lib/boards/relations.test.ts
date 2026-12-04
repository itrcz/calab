import { create } from '@bufbuild/protobuf';
import { BoardStatusType, LockedTaskSchema, TaskRelationKind, TaskRelationSchema } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { relationRows, removeArgs } from './relations';

const rel = (taskId: string, relatedId: string, kind: TaskRelationKind) => create(TaskRelationSchema, { taskId, relatedId, kind });
const task = {
  id: 'me',
  relations: [
    rel('me', 'open', TaskRelationKind.RELATES),
    rel('me', 'secret', TaskRelationKind.RELATES),
    rel('blocker', 'me', TaskRelationKind.BLOCKS),
    rel('me', 'dup', TaskRelationKind.DUPLICATES),
  ],
};
const stub = create(LockedTaskSchema, { id: 'secret', key: 'SEC-1', title: 'секретная', statusType: BoardStatusType.STARTED });

describe('relationRows', () => {
  it('draws a task I see as a plain row and one I cannot as a locked row with its stub', () => {
    const g = relationRows(task, new Set(['open']), { secret: stub }, true);
    expect(g.relates).toEqual([
      { other: 'open', kind: TaskRelationKind.RELATES, view: 'open' },
      { other: 'secret', kind: TaskRelationKind.RELATES, view: 'locked', stub },
    ]);
  });

  it('without a stub (the board hides titles) a bare locked row keeps the group from being empty', () => {
    const g = relationRows(task, new Set(['open']), { secret: stub }, true);
    expect(g.blocked).toEqual([{ other: 'blocker', kind: TaskRelationKind.BLOCKS, view: 'locked', stub: undefined }]);
    expect(g.duplicates).toEqual([{ other: 'dup', kind: TaskRelationKind.DUPLICATES, view: 'locked', stub: undefined }]);
    expect(g.blocks).toEqual([]);
  });

  it('before the full answer an unknown side is not drawn yet, a stub already is', () => {
    const g = relationRows(task, new Set(), { secret: stub }, false);
    expect(g.relates.map((r) => r.other)).toEqual(['secret']);
    expect(g.blocked).toEqual([]);
    expect(g.duplicates).toEqual([]);
  });
});

describe('removeArgs', () => {
  it('removes a blocker I see on its side, a locked one from my task', () => {
    const g = relationRows(task, new Set(['blocker']), {}, true);
    const row = g.blocked[0];
    if (!row) throw new Error('no row');
    expect(removeArgs(task, 'blocked', row)).toEqual(['blocker', 'me']);
    const locked = relationRows(task, new Set(), {}, true).blocked[0];
    if (!locked) throw new Error('no row');
    expect(removeArgs(task, 'blocked', locked)).toEqual(['me', 'blocker']);
    expect(removeArgs(task, 'relates', { other: 'secret', kind: TaskRelationKind.RELATES, view: 'locked', stub })).toEqual(['me', 'secret']);
  });
});

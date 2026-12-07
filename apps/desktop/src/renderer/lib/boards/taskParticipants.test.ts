import { describe, expect, it } from 'vitest';
import type { MentionCandidate } from '../mentions';
import { groupMentionCandidates, taskParticipantIds } from './taskParticipants';

const U = (n: number): string => `0000000${n}-0000-4000-8000-000000000000`;
const cand = (id: string, name: string): MentionCandidate => ({
  id,
  name,
  alt: [],
});
const msg = (authorId: string, content = ''): { msg: { authorId: string; content: string } } => ({
  msg: { authorId, content },
});

describe('taskParticipantIds', () => {
  it('collects assignees, the author, commenters and mentioned users', () => {
    const task = {
      assignees: [{ userId: U(1) }],
      createdBy: U(2),
    } as Parameters<typeof taskParticipantIds>[0];
    const ids = taskParticipantIds(task, [msg(U(3), `hi @${U(4)} and mail@x.test`), msg(U(1))]);
    expect([...ids].sort()).toEqual([U(1), U(2), U(3), U(4)]);
  });

  it('works without a task and without comments', () => {
    expect(taskParticipantIds(undefined, []).size).toBe(0);
  });
});

describe('groupMentionCandidates', () => {
  const ranked = [cand('a', 'Anna'), cand('b', 'Boris'), cand('c', 'Clara'), cand('d', 'Dmitry')];

  it('puts participants first and keeps the order inside each group', () => {
    const out = groupMentionCandidates(ranked, new Set(['c', 'b']), new Map(), 20);
    expect(out.map((x) => x.c.id)).toEqual(['b', 'c', 'a', 'd']);
    expect(out.map((x) => x.participant)).toEqual([true, true, false, false]);
  });

  it('sinks outsiders inside their group only', () => {
    const out = groupMentionCandidates(ranked, new Set(['a', 'b']), new Map([['a', 'card']]), 20);
    expect(out.map((x) => x.c.id)).toEqual(['b', 'a', 'c', 'd']);
  });

  it('no participants: the plain order, one group', () => {
    const out = groupMentionCandidates(ranked, new Set(), new Map(), 20);
    expect(out.map((x) => x.c.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(out.some((x) => x.participant)).toBe(false);
  });

  it('cuts to the cap after grouping', () => {
    expect(groupMentionCandidates(ranked, new Set(['d']), new Map(), 2).map((x) => x.c.id)).toEqual(['d', 'a']);
  });
});

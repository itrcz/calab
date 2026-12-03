import { describe, expect, it } from 'vitest';
import { entryPath, readEntry, STATE_KEY, withEntry } from './historyBridge';
import { jump, type Loc } from './navHistory';

const room = (r: string): Loc => ({ kind: 'room', ws: 'a', room: r });
const board: Loc = { kind: 'board', ws: 'a', board: 'b1' };
const task: Loc = { kind: 'task', ws: 'a', board: 'b1', task: 't1', from: '' };

describe('history entry codec (ADR-0179)', () => {
  it('round-trips a place and keeps foreign keys of the state', () => {
    const s = withEntry({ calabNav: 2, other: 'x' }, { i: 3, loc: task });
    expect(s).toMatchObject({ calabNav: 2, other: 'x' });
    expect(readEntry(structuredClone(s))).toEqual({ i: 3, loc: task });
    expect(readEntry(withEntry(null, { i: 0, loc: board }))).toEqual({ i: 0, loc: board });
  });

  it('rejects foreign, wiped and malformed states', () => {
    const bad: unknown[] = [
      null,
      undefined,
      'x',
      1,
      {},
      { calabNav: 1 },
      { [STATE_KEY]: null },
      { [STATE_KEY]: { i: -1, loc: board } },
      { [STATE_KEY]: { i: 1.5, loc: board } },
      { [STATE_KEY]: { i: 1, loc: { kind: 'nope', ws: 'a' } } },
      { [STATE_KEY]: { i: 1, loc: { kind: 'room' } } },
      { [STATE_KEY]: { i: 1, loc: { kind: 'task', ws: 'a', board: 'b1' } } },
      { [STATE_KEY]: { i: 1, loc: { kind: 'mail' } } },
    ];
    for (const s of bad) expect(readEntry(s)).toBeNull();
  });

  it('addresses: /b/<id>, /t/<KEY-N>, / — and never rewrites a foreign address', () => {
    expect(entryPath(board, '/', undefined)).toBe('/b/b1');
    expect(entryPath(task, '/b/b1', 'DEV-7')).toBe('/t/DEV-7');
    expect(entryPath(task, '/', undefined)).toBe('/b/b1');
    expect(entryPath(room('r1'), '/t/DEV-7', undefined)).toBe('/');
    expect(entryPath({ kind: 'board', ws: 'a', board: 'mine' }, '/', undefined)).toBe('/');
    expect(entryPath(board, '/wiki/page', undefined)).toBeNull();
    expect(entryPath(room('r1'), '/admin', undefined)).toBeNull();
  });
});

describe('jump: the ‹ › stacks follow the browser', () => {
  it('one step back / forward equals step()', () => {
    const h = jump({ back: [room('r1'), board], forward: [] }, task, board, -1);
    expect(h).toEqual({ back: [room('r1')], forward: [task] });
    expect(jump(h, board, task, 1)).toEqual({ back: [room('r1'), board], forward: [] });
  });

  it('a long press jumps several entries; the passed ones go forward in order', () => {
    const h = jump({ back: [room('r1'), room('r2'), board], forward: [] }, task, room('r1'), -1);
    expect(h).toEqual({ back: [], forward: [task, board, room('r2')] });
  });

  it('an entry the stacks no longer hold (a reload) leaves them as they are', () => {
    expect(jump({ back: [], forward: [] }, task, board, -1)).toEqual({ back: [], forward: [task] });
  });
});

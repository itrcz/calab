import { describe, expect, it } from 'vitest';
import { applyOrder, clearOrder, isShown, moveKey, orderKey, saveOrder, showMode, stepKey, withMode } from './sidebarPrefs';

describe('the boards column items, how they show (ADR-0180)', () => {
  it('«Не показывать» wins; an item is in one list at most', () => {
    expect(showMode('a', [], [])).toBe('always');
    expect(showMode('a', [], ['a'])).toBe('count');
    expect(showMode('a', ['a'], ['a'])).toBe('never');
    expect(withMode('a', 'count', ['a', 'b'], [])).toEqual({ hidden: ['b'], counted: ['a'] });
    expect(withMode('a', 'never', [], ['a'])).toEqual({ hidden: ['a'], counted: [] });
    expect(withMode('a', 'always', ['a'], ['a'])).toEqual({ hidden: [], counted: [] });
  });

  it('«Когда есть счётчик» shows while the count is above zero', () => {
    expect(isShown('always', 0)).toBe(true);
    expect(isShown('count', 0)).toBe(false);
    expect(isShown('count', 3)).toBe(true);
    expect(isShown('never', 3)).toBe(false);
  });
});

describe('my order of the boards column (ADR-0180)', () => {
  const keys = ['favorites', 'boards', 'cat:1', 'cat:2', 'folder:9'];

  it('no order: the shared one', () => {
    expect(applyOrder(keys, [], 'w')).toEqual(keys);
  });

  it('my order per workspace; an item I never placed follows its shared predecessor', () => {
    const order = ['w/cat:2', 'w/favorites', 'x/boards', 'w/boards'];
    // cat:1 after «boards» (its shared predecessor), folder:9 after cat:2.
    expect(applyOrder(keys, order, 'w')).toEqual(['cat:2', 'folder:9', 'favorites', 'boards', 'cat:1']);
    // The first shared item, not placed: first.
    expect(applyOrder(['a', 'b', 'c'], ['w/c', 'w/b'], 'w')).toEqual(['a', 'c', 'b']);
    // Keys of items that are gone are ignored.
    expect(applyOrder(['a', 'b'], ['w/zz', 'w/b', 'w/a'], 'w')).toEqual(['b', 'a']);
  });

  it('saving replaces only my workspace; the reset drops it', () => {
    const order = ['x/a', 'w/b', 'w/a', 'x/b'];
    expect(saveOrder(order, 'w', [['my_tasks'], ['a', 'b']])).toEqual(['x/a', 'x/b', 'w/my_tasks', 'w/a', 'w/b']);
    expect(clearOrder(order, 'w')).toEqual(['x/a', 'x/b']);
    expect(orderKey('w', 'cat:1')).toBe('w/cat:1');
  });

  it('move and step', () => {
    expect(moveKey(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b']);
    expect(moveKey(['a', 'b', 'c'], 'a', 9)).toEqual(['b', 'c', 'a']);
    expect(stepKey(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(stepKey(['a', 'b', 'c'], 'a', -1)).toBeNull();
    expect(stepKey(['a', 'b', 'c'], 'c', 1)).toBeNull();
  });
});

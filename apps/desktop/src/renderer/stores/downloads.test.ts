import { beforeEach, describe, expect, it } from 'vitest';
import { useDownloads } from './downloads';

beforeEach(() => useDownloads.setState({ byId: {}, order: [], folded: false, started: '' }));
const state = (): ReturnType<typeof useDownloads.getState> => useDownloads.getState();

describe('useDownloads', () => {
  it('one download per key: a second press is refused while it runs', () => {
    expect(state().add('a#1', 'a', 'A')).toBe(true);
    expect(state().add('a#2', 'a', 'A')).toBe(false);
    expect(state().order).toEqual(['a#1']);
    state().remove('a#1');
    expect(state().add('a#3', 'a', 'A')).toBe(true);
  });

  it('a known total: writes at whole percents only', () => {
    state().add('a', 'a', 'A');
    state().progress('a', 5_000, 1_000_000);
    const before = state().byId;
    state().progress('a', 9_000, 1_000_000);
    expect(state().byId).toBe(before);
    state().progress('a', 10_000, 1_000_000);
    expect(state().byId['a']?.received).toBe(10_000);
  });

  it('an unknown total: writes at 0.1 MB steps only', () => {
    state().add('a', 'a', 'A');
    const before = state().byId;
    state().progress('a', 99_000, 0);
    expect(state().byId).toBe(before);
    state().progress('a', 100_000, 0);
    expect(state().byId['a']?.received).toBe(100_000);
  });

  it('folded stays through progress; a new download and the last end unfold', () => {
    state().add('a', 'a', 'A');
    state().fold(true);
    state().progress('a', 500_000, 0);
    expect(state().folded).toBe(true);
    state().add('b', 'b', 'B');
    expect([state().folded, state().started]).toEqual([false, 'B']);
    state().fold(true);
    state().remove('a');
    expect(state().folded).toBe(true);
    state().remove('b');
    expect([state().folded, state().started]).toEqual([false, '']);
  });

  it('progress of an unknown id changes nothing', () => {
    const before = state();
    state().progress('gone', 1, 2);
    expect(state()).toBe(before);
  });
});

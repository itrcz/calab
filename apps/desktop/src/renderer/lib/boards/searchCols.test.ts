import { afterEach, describe, expect, it, vi } from 'vitest';
import { COL_MAX, COL_MIN, clampCol, loadCols, parseCols, saveCols } from './searchCols';

describe('searchCols', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('clamps to the column limits', () => {
    expect(clampCol('status', 5)).toBe(COL_MIN.status);
    expect(clampCol('status', 9999)).toBe(COL_MAX.status);
    expect(clampCol('key', 100.4)).toBe(100);
  });

  it('parses only known finite numbers and clamps them', () => {
    expect(parseCols('{"key":10,"board":150,"x":1,"updated":"7","status":null}')).toEqual({ key: COL_MIN.key, board: 150 });
  });

  it('survives garbage', () => {
    expect(parseCols(null)).toEqual({});
    expect(parseCols('not json')).toEqual({});
    expect(parseCols('[1,2]')).toEqual({});
    expect(parseCols('7')).toEqual({});
  });

  it('round-trips per user through localStorage', () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) });
    saveCols('u1', { assignee: 100, key: 80 });
    expect(loadCols('u1')).toEqual({ assignee: 100, key: 80 });
    expect(loadCols('u2')).toEqual({});
    saveCols('u1', {});
    expect(data.size).toBe(0);
  });

  it('works without storage', () => {
    const boom = (): never => {
      throw new Error('blocked');
    };
    vi.stubGlobal('localStorage', { getItem: boom, setItem: boom, removeItem: boom });
    expect(loadCols('u1')).toEqual({});
    expect(() => saveCols('u1', { key: 80 })).not.toThrow();
  });
});

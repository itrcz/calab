import { describe, expect, it } from 'vitest';
import { boardPath, isPlainClick, taskPath } from './newTab';

const ev = (o: Partial<Parameters<typeof isPlainClick>[0]> = {}): Parameters<typeof isPlainClick>[0] => ({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...o });

describe('newTab', () => {
  it('a plain left click is plain; modified and non-primary are not', () => {
    expect(isPlainClick(ev())).toBe(true);
    expect(isPlainClick(ev({ ctrlKey: true }))).toBe(false);
    expect(isPlainClick(ev({ metaKey: true }))).toBe(false);
    expect(isPlainClick(ev({ shiftKey: true }))).toBe(false);
    expect(isPlainClick(ev({ button: 1 }))).toBe(false);
  });
  it('builds the same paths as the address bar', () => {
    expect(taskPath('ABC-12')).toBe('/t/ABC-12');
    expect(boardPath('b 1')).toBe('/b/b%201');
  });
});

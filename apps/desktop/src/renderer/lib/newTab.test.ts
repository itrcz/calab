// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { boardPath, fromNestedControl, isPlainClick, taskPath } from './newTab';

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
  it('a press on a nested control is not the row\'s', () => {
    const row = document.createElement('div');
    row.innerHTML = '<span class="t">title</span><button class="b"><svg class="i"></svg></button>';
    expect(fromNestedControl(row.querySelector('.t'), row)).toBe(false);
    expect(fromNestedControl(row.querySelector('.i'), row)).toBe(true);
    const btn = document.createElement('button');
    btn.innerHTML = '<span class="k">KEY-1</span>';
    expect(fromNestedControl(btn.querySelector('.k'), btn)).toBe(false);
  });
});

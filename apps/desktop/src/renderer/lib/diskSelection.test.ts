import { describe, expect, it } from 'vitest';
import { setLocale } from '../i18n';
import { useDiskUi } from '../stores/diskUi';
import { downloadLabel, menuTargets, NO_PICKS, pickAll, pickedIds, pickOne, pickRange, pickToggle } from './diskSelection';

const keys = (p: { picked: Readonly<Record<string, true>> }): string[] => Object.keys(p.picked).sort();
const order = ['a', 'b', 'c', 'd', 'e'];

describe('disk selection (CBF-343)', () => {
  it('a click picks one item, Ctrl/Cmd+click toggles', () => {
    let p = pickOne('b');
    expect(p).toEqual({ selected: 'b', picked: { b: true }, anchor: 'b' });
    p = pickToggle(p, 'd');
    expect(keys(p)).toEqual(['b', 'd']);
    expect(p.selected).toBe('d');
    p = pickToggle(p, 'd');
    expect(keys(p)).toEqual(['b']);
    expect(p.selected).toBe('b');
    p = pickToggle(p, 'b');
    expect(keys(p)).toEqual([]);
    expect(p.selected).toBeNull();
    expect(pickOne(null)).toBe(NO_PICKS);
  });

  it('Shift+click picks the range from the anchor in the shown order, both ways', () => {
    let p = pickRange(pickOne('b'), 'd', order);
    expect(keys(p)).toEqual(['b', 'c', 'd']);
    expect(p.anchor).toBe('b');
    p = pickRange(p, 'a', order);
    expect(keys(p)).toEqual(['a', 'b']);
    // The anchor is the last Ctrl/Cmd click.
    p = pickRange(pickToggle(pickOne('a'), 'e'), 'c', order);
    expect(keys(p)).toEqual(['c', 'd', 'e']);
    // No anchor shown (or none at all): the item alone.
    expect(keys(pickRange(NO_PICKS, 'c', order))).toEqual(['c']);
    expect(keys(pickRange(pickOne('zz'), 'c', order))).toEqual(['c']);
  });

  it('Ctrl/Cmd+A picks everything shown, keeping the primary', () => {
    const p = pickAll(pickOne('c'), order);
    expect(keys(p)).toEqual(order);
    expect(p.selected).toBe('c');
    expect(pickAll(pickOne('zz'), order).selected).toBe('a');
    expect(pickAll(pickOne('c'), [])).toBe(NO_PICKS);
  });

  it('the store clears the selection on a folder change, the trash and leaving the section', () => {
    const ui = useDiskUi.getState();
    ui.select('a');
    ui.toggle('b');
    expect(keys(useDiskUi.getState())).toEqual(['a', 'b']);
    ui.openFolder('w', 'f');
    expect(useDiskUi.getState()).toMatchObject({ selected: null, picked: {}, anchor: null });
    ui.selectAll(order);
    ui.openTrash('w', true);
    expect(keys(useDiskUi.getState())).toEqual([]);
    ui.setActive(true);
    ui.selectRange('c', order);
    ui.setActive(false);
    expect(keys(useDiskUi.getState())).toEqual([]);
  });

  it('a repeated click on the one picked item keeps the state (no re-render)', () => {
    useDiskUi.getState().select('a');
    const before = useDiskUi.getState();
    useDiskUi.getState().select('a');
    expect(useDiskUi.getState()).toBe(before);
    useDiskUi.getState().toggle('b');
    useDiskUi.getState().select('a');
    expect(keys(useDiskUi.getState())).toEqual(['a']);
  });

  it('the menu acts on the selection only from an item inside it, and only on live items', () => {
    const picked = { a: true, b: true, c: true } as const;
    const live = (id: string): boolean => id !== 'c';
    expect(menuTargets('a', picked, live)).toEqual(['a', 'b']);
    expect(menuTargets('z', picked, live)).toEqual(['z']);
    expect(menuTargets('a', { a: true, c: true }, live)).toEqual(['a']);
    expect(pickedIds(picked, live)).toEqual(['a', 'b']);
  });

  it('labels «Скачать» / «Скачать (N)»', async () => {
    await setLocale('ru');
    expect(downloadLabel(1)).toBe('Скачать');
    expect(downloadLabel(3)).toBe('Скачать (3)');
    await setLocale('en');
    expect(downloadLabel(3)).toBe('Download (3)');
    await setLocale('ru');
  });
});

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import type { MenuItemConstructorOptions } from 'electron';
import { parseFormatMenu } from '../shared/menu';
import { editMenuItems, formatMenuItems, type EditMenuParams } from './contextMenuModel';
import { mainStrings } from './strings';

const s = mainStrings();
const base: EditMenuParams = {
  isEditable: false,
  selectionText: '',
  misspelledWord: '',
  dictionarySuggestions: [],
  editFlags: { canCut: true, canCopy: true, canPaste: true },
};
const labels = (p: Partial<EditMenuParams>, replace = vi.fn()): Array<string | undefined> => editMenuItems({ ...base, ...p }, s, replace).map((i) => i.label);

describe('editMenuItems', () => {
  it('offers only Copy for selected plain text', () => {
    expect(labels({ selectionText: 'abc' })).toEqual([s.menuCopy]);
  });

  it('offers nothing without a selection or an editable field', () => {
    expect(labels({})).toEqual([]);
  });

  it('offers Cut/Copy/Paste/Select All in an editable field', () => {
    expect(labels({ isEditable: true })).toEqual([s.menuCut, s.menuCopy, s.menuPaste, s.menuSelectAll]);
  });

  it('reflects edit flags and puts spelling suggestions first', () => {
    const replace = vi.fn();
    const items = editMenuItems(
      { ...base, isEditable: true, misspelledWord: 'helo', dictionarySuggestions: ['hello', 'help', 'halo', 'hero', 'helot', 'held'], editFlags: { canCut: false, canCopy: false, canPaste: true } },
      s,
      replace,
    );
    expect(items.slice(0, 5).map((i) => i.label)).toEqual(['hello', 'help', 'halo', 'hero', 'helot']);
    expect(items[5]?.type).toBe('separator');
    expect(items[6]).toMatchObject({ role: 'cut', enabled: false });
    items[0]?.click?.({} as never, undefined, {});
    expect(replace).toHaveBeenCalledWith('hello');
  });

  it('skips spelling entries when there are no suggestions', () => {
    expect(labels({ isEditable: true, misspelledWord: 'zzzq' })[0]).toBe(s.menuCut);
  });
});

describe('formatMenuItems', () => {
  it('puts the formatting submenu after the edit items, hotkeys shown but not registered', () => {
    const req = parseFormatMenu({ title: 'Форматирование', items: [{ kind: 'bold', label: 'Жирный' }, { kind: 'link', label: 'Ссылка' }, { kind: 'evil', label: 'x' }] });
    if (!req) throw new Error('request rejected');
    const pick = vi.fn();
    const items = formatMenuItems(req, s, pick);
    expect(items.map((i) => i.label ?? i.type)).toEqual([s.menuCut, s.menuCopy, s.menuPaste, s.menuSelectAll, 'separator', 'Форматирование']);
    const sub = items[5]?.submenu as MenuItemConstructorOptions[];
    expect(sub).toHaveLength(2);
    expect(sub[0]).toMatchObject({ label: 'Жирный', accelerator: 'CommandOrControl+B', registerAccelerator: false });
    expect(sub[1]?.accelerator).toBeUndefined();
    sub[0]?.click?.({} as never, undefined, {});
    expect(pick).toHaveBeenCalledWith('bold');
  });

  it('rejects an unusable request', () => {
    expect(parseFormatMenu(null)).toBeNull();
    expect(parseFormatMenu({ title: 'x', items: [] })).toBeNull();
    expect(parseFormatMenu({ title: '', items: [{ kind: 'bold', label: 'B' }] })).toBeNull();
  });
});

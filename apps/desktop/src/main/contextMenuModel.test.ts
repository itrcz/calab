import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import type { MenuItemConstructorOptions } from 'electron';
import { parseFormatMenu } from '../shared/menu';
import { editMenuItems, formatMenuItems, linkMenuItems, mailtoAddress, type EditMenuParams, type LinkMenuParams } from './contextMenuModel';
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

describe('linkMenuItems', () => {
  const none: LinkMenuParams = { linkURL: '', mediaType: 'none', hasImageContents: false };
  const acts = () => ({ open: vi.fn(), copy: vi.fn(), compose: vi.fn(), copyImage: vi.fn() });
  const click = (item: MenuItemConstructorOptions | undefined): void => (item?.click as (() => void) | undefined)?.();

  it('opens or copies an http(s) link', () => {
    const a = acts();
    const items = linkMenuItems({ ...none, linkURL: 'https://claude.ai/magic?x=1' }, s, a);
    expect(items.map((i) => i.label)).toEqual([s.webAppOpenLink, s.webAppCopyLink]);
    click(items[0]);
    click(items[1]);
    expect(a.open).toHaveBeenCalledWith('https://claude.ai/magic?x=1');
    expect(a.copy).toHaveBeenCalledWith('https://claude.ai/magic?x=1');
  });

  it('writes to or copies the address of a mailto: link', () => {
    const a = acts();
    const items = linkMenuItems({ ...none, linkURL: 'mailto:support%40anthropic.com?subject=Hi' }, s, a);
    expect(items.map((i) => i.label)).toEqual([s.menuWriteTo, s.menuCopyAddress]);
    click(items[0]);
    click(items[1]);
    expect(a.compose).toHaveBeenCalledWith('mailto:support%40anthropic.com?subject=Hi');
    expect(a.copy).toHaveBeenCalledWith('support@anthropic.com');
  });

  it('copies a loaded image, after the link part', () => {
    const items = linkMenuItems({ linkURL: 'https://a.example', mediaType: 'image', hasImageContents: true }, s, acts());
    expect(items.map((i) => i.type ?? i.label)).toEqual([s.webAppOpenLink, s.webAppCopyLink, 'separator', s.menuCopyImage]);
    expect(linkMenuItems({ ...none, mediaType: 'image', hasImageContents: false }, s, acts())).toEqual([]);
  });

  it('offers nothing for other schemes or no link', () => {
    for (const linkURL of ['', 'javascript:alert(1)', 'file:///etc/passwd', 'calab://join/x']) expect(linkMenuItems({ ...none, linkURL }, s, acts())).toEqual([]);
  });

  it('decodes a mailto address', () => {
    expect(mailtoAddress('mailto:a%2Bb@x.org?cc=c@x.org')).toBe('a+b@x.org');
    expect(mailtoAddress('mailto:?subject=x')).toBe('');
  });
});

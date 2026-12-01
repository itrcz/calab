import type { MenuItemConstructorOptions } from 'electron';
import type { MainStrings } from '../shared/ipc';
import { FORMAT_MENU_ACCELERATORS, type FormatMenuKind, type FormatMenuRequest } from '../shared/menu';

/** The slice of Electron's ContextMenuParams the edit/selection part reads. */
export interface EditMenuParams {
  isEditable: boolean;
  selectionText: string;
  misspelledWord: string;
  dictionarySuggestions: string[];
  editFlags: { canCut: boolean; canCopy: boolean; canPaste: boolean };
}

const MAX_SUGGESTIONS = 5;

/**
 * Native «edit» part of a context menu, shared by the app window and the web-app views:
 * an editable field gets spelling suggestions + Cut/Copy/Paste/Select All, plain selected text
 * gets Copy, anything else gets nothing (no trailing separator).
 */
export function editMenuItems(
  p: EditMenuParams,
  s: Pick<MainStrings, 'menuCut' | 'menuCopy' | 'menuPaste' | 'menuSelectAll'>,
  replaceMisspelling: (word: string) => void,
): MenuItemConstructorOptions[] {
  if (p.isEditable) {
    const items: MenuItemConstructorOptions[] = [];
    if (p.misspelledWord) {
      for (const w of p.dictionarySuggestions.slice(0, MAX_SUGGESTIONS)) items.push({ label: w, click: () => replaceMisspelling(w) });
      if (items.length) items.push({ type: 'separator' });
    }
    items.push({ label: s.menuCut, role: 'cut', enabled: p.editFlags.canCut });
    items.push({ label: s.menuCopy, role: 'copy', enabled: p.editFlags.canCopy });
    items.push({ label: s.menuPaste, role: 'paste', enabled: p.editFlags.canPaste });
    items.push({ label: s.menuSelectAll, role: 'selectAll' });
    return items;
  }
  if (p.selectionText) return [{ label: s.menuCopy, role: 'copy' }];
  return [];
}

/**
 * A composer field's menu over a selection (the renderer asks for it instead of the native one):
 * Cut/Copy/Paste/Select All, then «Форматирование» with the field's formatting and its hotkeys
 * (display only: the field handles the keys itself).
 */
export function formatMenuItems(
  req: FormatMenuRequest,
  s: Pick<MainStrings, 'menuCut' | 'menuCopy' | 'menuPaste' | 'menuSelectAll'>,
  pick: (kind: FormatMenuKind) => void,
): MenuItemConstructorOptions[] {
  const edit = editMenuItems({ isEditable: true, selectionText: '', misspelledWord: '', dictionarySuggestions: [], editFlags: { canCut: true, canCopy: true, canPaste: true } }, s, () => undefined);
  const submenu = req.items.map(({ kind, label }): MenuItemConstructorOptions => {
    const accelerator = FORMAT_MENU_ACCELERATORS[kind];
    return { label, ...(accelerator ? { accelerator, registerAccelerator: false } : {}), click: () => pick(kind) };
  });
  return [...edit, { type: 'separator' }, { label: req.title, submenu }];
}

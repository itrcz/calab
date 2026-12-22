import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { ROOT } from '../lib/disk';
import { NO_PICKS, pickAll, pickOne, pickRange, pickToggle } from '../lib/diskSelection';
import { useBoardsUi } from './boardsUi';

/**
 * The «Диск» section's UI state (ADR-0094 §8): whether the disk mode covers the column and the
 * centre, the open folder of each workspace (remembered), the trash view, the search text of the
 * open folder, the inline rename and the dialog on top. The view (tiles / list) and the sort are
 * device prefs (stores/prefs.ts).
 *
 * Exclusive with the other workspace modes, like the boards: the boards turned on anywhere turn
 * the disk off (below); a room, a day or history travel turn it off in stores/ui.ts (leaveDisk);
 * the rail's sections go through features/shell/sectionNav.ts showMode.
 */
export type DiskDialog =
  | { kind: 'access'; itemId: string }
  | { kind: 'link'; itemId: string }
  | { kind: 'history'; itemId: string }
  | { kind: 'move'; itemIds: readonly string[] }
  | { kind: 'disk-history'; wsId: string }
  /** «Место»; `full`: opened by a 413 on upload (the title says the storage is full). */
  | { kind: 'usage'; wsId: string; full?: boolean }
  | { kind: 'preview'; itemId: string };

interface DiskUiState {
  active: boolean;
  setActive: (on: boolean) => void;
  /** Workspace → the open folder id (ROOT = the root). */
  folderOf: Readonly<Record<string, string>>;
  /** Workspace → the trash is shown instead of a folder. */
  trashOf: Readonly<Record<string, true>>;
  openFolder: (wsId: string, folderId: string) => void;
  openTrash: (wsId: string, on: boolean) => void;
  /** The bar's search: filters the open listing on the client; cleared on navigation. */
  query: string;
  setQuery: (q: string) => void;
  /** The item whose name is an input now. */
  renaming: string | null;
  setRenaming: (id: string | null) => void;
  /** The primary highlighted item (click; the context menu); always in `picked` while set. */
  selected: string | null;
  /** Every highlighted item (CBF-343, lib/diskSelection.ts): a row reads `picked[id]`. */
  picked: Readonly<Record<string, true>>;
  /** Where a Shift+click range starts. */
  anchor: string | null;
  /** One item alone (null: none). */
  select: (id: string | null) => void;
  /** Ctrl/Cmd+click. */
  toggle: (id: string) => void;
  /** Shift+click over the shown order. */
  selectRange: (id: string, order: readonly string[]) => void;
  /** Ctrl/Cmd+A over the shown order. */
  selectAll: (order: readonly string[]) => void;
  dialog: DiskDialog | null;
  openDialog: (d: DiskDialog | null) => void;
}

export const useDiskUi = create<DiskUiState>()(
  persist(
    (set) => ({
      active: false,
      setActive: (active) => set((s) => (s.active === active ? s : active ? { active } : { active, renaming: null, ...NO_PICKS, query: '' })),
      folderOf: {},
      trashOf: {},
      openFolder: (wsId, folderId) =>
        set((s) => {
          const trashOf = { ...s.trashOf };
          delete trashOf[wsId];
          return { folderOf: { ...s.folderOf, [wsId]: folderId }, trashOf, query: '', renaming: null, ...NO_PICKS };
        }),
      openTrash: (wsId, on) =>
        set((s) => {
          const trashOf = { ...s.trashOf };
          if (on) trashOf[wsId] = true;
          else delete trashOf[wsId];
          return { trashOf, query: '', renaming: null, ...NO_PICKS };
        }),
      query: '',
      setQuery: (query) => set({ query }),
      renaming: null,
      setRenaming: (renaming) => set((s) => (s.renaming === renaming ? s : { renaming })),
      selected: null,
      picked: {},
      anchor: null,
      // The same single item again changes nothing (no re-render of the listing).
      select: (id) => set((s) => (s.selected === id && Object.keys(s.picked).length === (id === null ? 0 : 1) ? s : pickOne(id))),
      toggle: (id) => set((s) => pickToggle(s, id)),
      selectRange: (id, order) => set((s) => pickRange(s, id, order)),
      selectAll: (order) => set((s) => pickAll(s, order)),
      dialog: null,
      openDialog: (dialog) => set({ dialog }),
    }),
    {
      name: 'calaba-disk-ui',
      version: 1,
      partialize: (s) => ({ folderOf: s.folderOf }),
      merge: (stored, cur) => {
        const p = (stored ?? {}) as Partial<DiskUiState>;
        const folderOf: Record<string, string> = {};
        if (p.folderOf && typeof p.folderOf === 'object') for (const [k, v] of Object.entries(p.folderOf)) if (typeof v === 'string') folderOf[k] = v;
        return { ...cur, folderOf };
      },
    },
  ),
);

/** The open folder of a workspace (a string: a selector re-renders only when it changes). */
export const folderOf = (s: Pick<DiskUiState, 'folderOf'>, wsId: string): string => s.folderOf[wsId] ?? ROOT;

/** Leaves the disk mode (a room, a day, a board opened from anywhere). */
export function leaveDisk(): void {
  if (useDiskUi.getState().active) useDiskUi.getState().setActive(false);
}

// The boards turned on from anywhere (a link, «Мои задачи», a task) leave the disk.
useBoardsUi.subscribe((s, prev) => {
  if (s.active && !prev.active) leaveDisk();
});

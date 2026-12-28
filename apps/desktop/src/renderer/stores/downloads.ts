import { create } from 'zustand';

/** One running download of the desktop app (CBF-352); it leaves the store when it ends. */
export interface Download {
  id: string;
  /** What was asked for: a second press on the same thing is ignored while it runs. */
  key: string;
  name: string;
  /** Bytes so far, in the steps the row shows (not every tick). */
  received: number;
  /** 0 = unknown (a folder archive). */
  total: number;
}

/** Without a total the row shows bytes to one decimal of a megabyte: smaller steps change nothing. */
const UNKNOWN_STEP = 100_000;

interface DownloadsState {
  byId: Readonly<Record<string, Download>>;
  order: readonly string[];
  /** The card is folded into the title bar's pill. A new download unfolds it: the press is answered. */
  folded: boolean;
  /** The name of the last download started (announced to screen readers once). */
  started: string;
  fold: (on: boolean) => void;
  /** False: a download of this `key` is already running. */
  add: (id: string, key: string, name: string) => boolean;
  rename: (id: string, name: string) => void;
  /** Writes only on a visible change: a whole percent, or 0.1 MB when the total is unknown. */
  progress: (id: string, received: number, total: number) => void;
  remove: (id: string) => void;
}

export const useDownloads = create<DownloadsState>()((set, get) => ({
  byId: {},
  order: [],
  folded: false,
  started: '',
  fold: (folded) => set({ folded }),
  add: (id, key, name) => {
    if (Object.values(get().byId).some((d) => d.key === key)) return false;
    set((s) => ({ byId: { ...s.byId, [id]: { id, key, name, received: 0, total: 0 } }, order: [...s.order, id], folded: false, started: name }));
    return true;
  },
  rename: (id, name) =>
    set((s) => {
      const d = s.byId[id];
      return d && d.name !== name ? { byId: { ...s.byId, [id]: { ...d, name } } } : s;
    }),
  progress: (id, received, total) =>
    set((s) => {
      const d = s.byId[id];
      if (!d) return s;
      const step = total > 0 ? total / 100 : UNKNOWN_STEP;
      if (d.total === total && Math.floor(d.received / step) === Math.floor(received / step)) return s;
      return { byId: { ...s.byId, [id]: { ...d, received, total } } };
    }),
  remove: (id) =>
    set((s) => {
      if (!s.byId[id]) return s;
      const byId = { ...s.byId };
      delete byId[id];
      const order = s.order.filter((x) => x !== id);
      return { byId, order, ...(order.length ? {} : { folded: false, started: '' }) };
    }),
}));

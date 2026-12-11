import { create } from 'zustand';
import { wikiApi } from '../../services/wiki';

/**
 * What a wiki page linked outside the Wiki (a document chip in a task description) shows now.
 * `page` carries the live title and icon; `closed` — the page exists but this reader has no
 * WIKI_VIEW (the name is not ours to know); `trashed` / `deleted` — in the trash or gone;
 * `error` — the batch ask failed (the next mount tries again, after the TTL).
 */
export type PageLinkState = 'page' | 'closed' | 'trashed' | 'deleted' | 'loading' | 'error';

export interface PageLinkInfo {
  state: PageLinkState;
  title: string;
  icon: string;
}

interface Entry extends PageLinkInfo {
  at: number;
}

interface PageInfoState {
  byWs: Record<string, Record<string, Entry>>;
  set: (ws: string, id: string, v: PageLinkInfo) => void;
}

const usePageInfo = create<PageInfoState>()((set) => ({
  byWs: {},
  set: (ws, id, v) =>
    set((s) => {
      const ofWs = s.byWs[ws] ?? {};
      if (ofWs[id]?.state === v.state && ofWs[id]?.title === v.title && ofWs[id]?.icon === v.icon) return s;
      return { byWs: { ...s.byWs, [ws]: { ...ofWs, [id]: { ...v, at: Date.now() } } } };
    }),
}));

/** The chip's view of a page right now (unknown ids read as `loading` until the answer lands). */
export function pageInfoView(ws: string, id: string): PageLinkInfo {
  const e = usePageInfo.getState().byWs[ws]?.[id];
  return e ? { state: e.state, title: e.title, icon: e.icon } : { state: 'loading', title: '', icon: '' };
}

/** React entry: the store as an external one for useSyncExternalStore-style subscriptions. */
export const pageInfoStore = usePageInfo;

const TTL_MS = 60_000;
const pending = new Map<string, Set<string>>();
let scheduled = false;

/** One request per tick however many chips mounted (the ids of one workspace travel together). */
function flush(): void {
  scheduled = false;
  for (const [ws, ids] of pending) {
    pending.delete(ws);
    const list = [...ids];
    const fresh = usePageInfo.getState().byWs[ws] ?? {};
    const ask = list.filter((id) => {
      const e = fresh[id];
      return !e || Date.now() - e.at > TTL_MS;
    });
    if (!ask.length) continue;
    for (const id of ask) usePageInfo.getState().set(ws, id, { state: 'loading', title: '', icon: '' });
    wikiApi.pageInfo(ws, ask)
      .then((r) => {
        const got = new Set<string>();
        for (const p of r.pages) {
          got.add(p.id);
          usePageInfo.getState().set(ws, p.id, p.canSee && !p.trashed ? { state: 'page', title: p.title, icon: p.icon } : p.canSee ? { state: 'trashed', title: '', icon: '' } : { state: 'closed', title: '', icon: '' });
        }
        for (const id of ask) if (!got.has(id)) usePageInfo.getState().set(ws, id, { state: 'deleted', title: '', icon: '' });
      })
      .catch(() => {
        for (const id of ask) usePageInfo.getState().set(ws, id, { state: 'error', title: '', icon: '' });
      });
  }
}

/**
 * Resolves the pages of `ws` for the chips (batch, like the boards' mention-access: the server
 * knows the page's access chain, the client cannot guess). Fresh answers are kept for a minute;
 * a failure is retried by the next mount after the TTL.
 */
export function ensurePageInfo(ws: string, ids: readonly string[]): void {
  if (!ws || !ids.length) return;
  let set = pending.get(ws);
  if (!set) {
    set = new Set();
    pending.set(ws, set);
  }
  for (const id of ids) set.add(id);
  if (!scheduled) {
    scheduled = true;
    queueMicrotask(flush);
  }
}

import type { PublicWikiComment, WikiPageComment } from '@calaba/protocol';
import type { JsonObject } from '@bufbuild/protobuf';
import { create } from 'zustand';

/**
 * Comments of the open wiki pages (CBF-302, ADR-0189): a store of its own, by id, apart from the
 * tree's — like the canvas comments. A page's threads are kept only once they were loaded
 * (`loaded`); gateway events for other pages are dropped, the next open reads them fresh.
 * Components select primitives or `useShallow` id lists: a mark or a thread re-renders for its
 * own comment only.
 *
 * `ranges` is what the editor's decoration plugin resolved the anchors to against the live
 * document (it is the only one that can): thread id → {from, to}, or null when the range's text
 * is gone («фрагмент удалён»). Written only on actual change, so a recompute never loops.
 *
 * The public page (`/w/{code}`) keeps its read-only threads under `public[code]` with the
 * authors' display names; the same plugin decorates them.
 *
 * The UI part (active, draft, showResolved) is one per app: only one page is on screen at a time.
 */

interface WikiCommentsState {
  byId: Readonly<Record<string, WikiPageComment>>;
  /** Page → its thread roots, the oldest first. */
  threads: Readonly<Record<string, readonly string[]>>;
  /** Root → its replies, the oldest first. */
  replies: Readonly<Record<string, readonly string[]>>;
  /** Pages whose comments were read (events apply to them only). */
  loaded: Readonly<Record<string, true>>;
  /** Pages whose last read failed (the header offers a retry instead of loading forever). */
  failed: Readonly<Record<string, true>>;
  setFailed: (pageId: string, on: boolean) => void;
  /** Replaces a page's comments (a full read: roots with their replies, the oldest first). */
  setPage: (pageId: string, list: readonly WikiPageComment[]) => void;
  /** A whole thread arrived (an event, a write of ours): replaces what the page held of it. */
  upsertThread: (pageId: string, root: WikiPageComment, replies: readonly WikiPageComment[]) => void;
  /** A thread is gone (its root was deleted). */
  removeThread: (pageId: string, rootId: string) => void;
  /** The page is gone or out of reach: its comments go. */
  forget: (pageId: string) => void;

  /** Resolved ranges (the editor's decoration plugin writes; see the header). */
  ranges: Readonly<Record<string, { from: number; to: number } | null>>;
  setRanges: (next: Readonly<Record<string, { from: number; to: number } | null>>) => void;

  /** The public page's threads (read-only, with the authors' names). */
  publicThreads: Readonly<Record<string, readonly PublicWikiComment[]>>;
  setPublic: (code: string, list: readonly PublicWikiComment[]) => void;

  /** The thread whose popover / sheet is open. */
  active: string | null;
  setActive: (id: string | null) => void;
  /** A new thread being written (the anchor of its range, its live editor positions). */
  draft: { pageId: string; anchor: JsonObject } | null;
  setDraft: (d: { pageId: string; anchor: JsonObject } | null) => void;
  /** The thread to show once its page is open (a notice, a list click): scrolls to the anchor. */
  focus: { pageId: string; threadId: string } | null;
  setFocus: (f: { pageId: string; threadId: string } | null) => void;
  /** «Показать решённые» in the header's list. */
  showResolved: boolean;
  setShowResolved: (on: boolean) => void;
}

const without = <T,>(rec: Readonly<Record<string, T>>, keys: readonly string[]): Record<string, T> => {
  const out = { ...rec };
  for (const k of keys) delete out[k];
  return out;
};

export const useWikiComments = create<WikiCommentsState>()((set) => ({
  byId: {},
  threads: {},
  replies: {},
  loaded: {},
  failed: {},
  setFailed: (pageId, on) =>
    set((s) => {
      if (!!s.failed[pageId] === on) return s;
      return { failed: on ? { ...s.failed, [pageId]: true } : without(s.failed, [pageId]) };
    }),
  setPage: (pageId, list) =>
    set((s) => {
      const gone = (s.threads[pageId] ?? []).flatMap((r) => [r, ...(s.replies[r] ?? [])]);
      const byId = without(s.byId, gone);
      const replies = without(s.replies, s.threads[pageId] ?? []);
      const ranges = without(s.ranges, gone);
      const roots: string[] = [];
      for (const c of list) {
        byId[c.id] = c;
        if (!c.parentId) {
          roots.push(c.id);
          replies[c.id] = [];
        }
      }
      for (const c of list) {
        if (c.parentId && replies[c.parentId]) replies[c.parentId] = [...(replies[c.parentId] ?? []), c.id];
      }
      return { byId, replies, ranges, threads: { ...s.threads, [pageId]: roots }, loaded: { ...s.loaded, [pageId]: true } };
    }),
  upsertThread: (pageId, root, replies) =>
    set((s) => {
      if (!s.loaded[pageId]) return s;
      const was = s.replies[root.id] ?? [];
      const byId = without(s.byId, was);
      const list = [root, ...replies];
      const ids: string[] = [];
      for (const c of list) {
        byId[c.id] = c;
        ids.push(c.id);
      }
      const known = (s.threads[pageId] ?? []).includes(root.id);
      return {
        byId,
        replies: { ...s.replies, [root.id]: ids.slice(1) },
        threads: known ? s.threads : { ...s.threads, [pageId]: [...(s.threads[pageId] ?? []), root.id] },
        // The thread's range resolves anew on the next doc / store change the plugin sees.
        ranges: without(s.ranges, [root.id]),
      };
    }),
  removeThread: (pageId, rootId) =>
    set((s) => {
      if (!s.byId[rootId]) return s;
      const gone = [rootId, ...(s.replies[rootId] ?? [])];
      return {
        byId: without(s.byId, gone),
        replies: without(s.replies, [rootId]),
        ranges: without(s.ranges, gone),
        threads: { ...s.threads, [pageId]: (s.threads[pageId] ?? []).filter((r) => r !== rootId) },
        active: s.active && gone.includes(s.active) ? null : s.active,
      };
    }),
  forget: (pageId) =>
    set((s) => {
      if (!s.loaded[pageId] && !s.threads[pageId]) return s;
      const roots = s.threads[pageId] ?? [];
      return {
        byId: without(s.byId, roots.flatMap((r) => [r, ...(s.replies[r] ?? [])])),
        replies: without(s.replies, roots),
        ranges: without(s.ranges, roots.flatMap((r) => [r, ...(s.replies[r] ?? [])])),
        threads: without(s.threads, [pageId]),
        loaded: without(s.loaded, [pageId]),
        draft: s.draft?.pageId === pageId ? null : s.draft,
      };
    }),

  ranges: {},
  setRanges: (next) =>
    set((s) => {
      const a = s.ranges;
      const b = next;
      if (Object.keys(a).length !== Object.keys(b).length) return { ranges: b };
      for (const k of Object.keys(b)) {
        const x = a[k];
        const y = b[k];
        if ((x ?? null) === (y ?? null)) continue;
        if (x && y && x.from === y.from && x.to === y.to) continue;
        return { ranges: b };
      }
      return s;
    }),

  publicThreads: {},
  setPublic: (code, list) => set((s) => ({ publicThreads: { ...s.publicThreads, [code]: list } })),

  active: null,
  setActive: (active) => set((s) => (s.active === active ? s : { active })),
  draft: null,
  setDraft: (draft) => set({ draft }),
  focus: null,
  setFocus: (focus) => set({ focus }),
  showResolved: false,
  setShowResolved: (showResolved) => set({ showResolved }),
}));

/** Open threads of a page (the counter of the header's button). */
export function openThreads(s: Pick<WikiCommentsState, 'byId' | 'threads'>, pageId: string): number {
  let n = 0;
  for (const id of s.threads[pageId] ?? []) if (s.byId[id] && !s.byId[id].resolved) n++;
  return n;
}

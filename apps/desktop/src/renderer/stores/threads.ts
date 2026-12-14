import { RoomType, type Message, type ThreadState, type ThreadSummary } from '@calaba/protocol';
import { create } from 'zustand';
import { HOME } from './dms';
import { useRooms } from './rooms';
import {
  anchorBase,
  capOldest,
  findByKey,
  keyIndex,
  mergeAscending,
  mergeLatest,
  mergeReactions,
  reactWith,
  tombstoneOf,
  upsertWindow,
  withThread,
  type ChatMessage,
  type RoomMessages,
  type UpsertOptions,
} from './messages';

/**
 * Message threads on the client (ADR-0192 §8). A thread's replies are a window of the same shape
 * and reducers as a room's (`stores/messages.ts`: `mergeAscending`, `capOldest`, `upsertWindow`),
 * plus its root. Thread events (THREAD_MESSAGE_*) write only here: the room feed never re-renders
 * for a reply outside it. `state` holds the viewer's known thread states; `unreadByScope` — the
 * number of unread followed threads per scope (a workspace, or HOME for DMs) — is derived from it
 * on every state change and read by the «Треды» rows as a number (ADR-0192 §8).
 */
export interface ThreadWindow extends RoomMessages {
  roomId: string;
  /** The root message, or its placeholder (`deleted`) when the root is gone and the thread lives on. */
  root: Message | null;
}

/** Windows kept: the open thread and the three last closed ones (ADR-0192 §8). */
export const MAX_KEPT_THREADS = 4;
/** A thread window holds at most this many replies (a thread is ≤ 10 000; paging drops the far end). */
export const THREAD_WINDOW_CAP = 500;

const EMPTY_THREAD: ThreadWindow = { roomId: '', root: null, items: [], hasMoreBefore: true, hasMoreAfter: false, loading: false, loaded: false, error: null, base: 0 };

export const EMPTY_THREAD_WINDOW = EMPTY_THREAD;

interface ThreadsState {
  /** Root id → the loaded window of its replies (ascending). */
  byRoot: Record<string, ThreadWindow>;
  /** Root ids whose windows are kept, the least recently opened first (≤ MAX_KEPT_THREADS). */
  kept: readonly string[];
  /** The viewer's state of known threads (READY `thread_states`, GET …/threads, THREAD_STATE_UPDATE). */
  state: Record<string, ThreadState>;
  /** Unread followed threads per scope (workspace id | HOME), for the «Треды» row; derived from `state`. */
  unreadByScope: Record<string, number>;
  setLoading: (roomId: string, rootId: string, loading: boolean, error?: string | null) => void;
  /** The newest page (API order: newest first) with the root: the first load or a resync. */
  setLatest: (roomId: string, rootId: string, root: Message | null, latestDesc: Message[], hasMore: boolean) => void;
  /** A window around a reply (ascending), e.g. opened on it from a search hit or a link. */
  setWindow: (roomId: string, rootId: string, root: Message | null, asc: Message[], hasMoreBefore: boolean, hasMoreAfter: boolean) => void;
  /** Older page (newest first). */
  prependPage: (rootId: string, desc: Message[], hasMore: boolean) => void;
  /** Newer page (oldest first). */
  appendPage: (rootId: string, asc: Message[], hasMore: boolean) => void;
  /** A reply from THREAD_MESSAGE_CREATE / UPDATE, MESSAGE_* of a broadcast reply or a REST answer. */
  upsert: (m: Message, opts?: UpsertOptions) => void;
  /** THREAD_MESSAGE_DELETE / own delete. */
  remove: (rootId: string, id: string) => void;
  addPending: (rootId: string, c: ChatMessage) => void;
  patchPending: (rootId: string, key: string, patch: Partial<ChatMessage>) => void;
  dropPending: (rootId: string, key: string) => void;
  /** A reaction change of a reply or a root in any kept window (MESSAGE_REACTION_*, an optimistic toggle). */
  applyReaction: (messageId: string, emoji: string, add: boolean, mine: boolean) => void;
  /** MESSAGE_UPDATE of a root (its text, reactions, pin): the summary stays. */
  updateRoot: (m: Message) => void;
  /** MESSAGE_DELETE of a root with `thread_kept`: the root becomes its placeholder. */
  tombstoneRoot: (rootId: string) => void;
  /** THREAD_UPDATE: the root's summary (undefined = the thread is gone). */
  patchSummary: (rootId: string, thread: ThreadSummary | undefined) => void;
  setState: (st: ThreadState) => void;
  /**
   * A state read by REST (GET …/threads/{root}, the «Треды» list): applied only when no event changed
   * the thread's state since the request went out (`since` = stateSeq() then) — never over a fresher one.
   */
  setStateIfFresh: (st: ThreadState, since: number) => void;
  /** READY: the states it lists replace the known ones. */
  setStates: (list: readonly ThreadState[]) => void;
  /** The thread is gone (THREAD_UPDATE without a summary): its state goes. */
  dropState: (rootId: string) => void;
  /** Rooms came or went (a DM created, access changed): the counts are derived again. */
  recount: () => void;
  /**
   * The thread was opened: its window becomes the most recent, the oldest beyond
   * MAX_KEPT_THREADS are dropped (never the open one, never one holding an unsent reply).
   */
  touch: (rootId: string) => void;
  /** Rooms gone (revoked, deleted): their threads go. */
  dropRooms: (roomIds: ReadonlySet<string>) => void;
  reset: () => void;
}

const thread = (s: ThreadsState, rootId: string): ThreadWindow => s.byRoot[rootId] ?? EMPTY_THREAD;

/** Keeps every changed window's `base` exact (Virtuoso's firstItemIndex), as stores/messages does. */
function anchored(s: ThreadsState, patch: Partial<ThreadsState>): Partial<ThreadsState> {
  const byRoot = patch.byRoot;
  if (!byRoot || byRoot === s.byRoot) return patch;
  for (const id of Object.keys(byRoot)) {
    const next = byRoot[id];
    const prev = s.byRoot[id];
    if (!next || next === prev) continue;
    const base = anchorBase(prev, next);
    if (base !== next.base) byRoot[id] = { ...next, base };
  }
  return patch;
}

const hasUnsent = (w: ThreadWindow | undefined): boolean => !!w?.items.some((c) => c.status !== 'sent');

/** The kept list after opening `rootId`, and the windows it drops. */
export function keepThread(kept: readonly string[], rootId: string, byRoot: Record<string, ThreadWindow>, max = MAX_KEPT_THREADS): { kept: string[]; drop: string[] } {
  const next = [...kept.filter((id) => id !== rootId), rootId];
  const drop: string[] = [];
  for (let i = 0; next.length - drop.length > max && i < next.length - 1; i++) {
    const id = next[i];
    if (id && !hasUnsent(byRoot[id])) drop.push(id);
  }
  return { kept: next.filter((id) => !drop.includes(id)), drop };
}

/** The window holding `messageId` as a reply or as the root, if any is kept. */
export function threadOfMessage(byRoot: Record<string, ThreadWindow>, messageId: string): string | null {
  if (byRoot[messageId]) return messageId;
  for (const [rootId, w] of Object.entries(byRoot)) if (keyIndex(w.items).has(messageId)) return rootId;
  return null;
}

/** Selector: a reply or the root of a kept thread window by id (stable while unchanged). */
export function threadMessageById(s: { byRoot: Record<string, ThreadWindow> }, rootId: string, id: string): Message | undefined {
  const w = s.byRoot[rootId];
  if (!w || !id) return undefined;
  if (w.root?.id === id) return w.root;
  return findByKey(w.items, id)?.msg;
}

/** The «Треды» scope of a room: its workspace, HOME for a DM; null = a room this client does not know. */
export function threadScope(roomId: string): string | null {
  const room = useRooms.getState().byId[roomId];
  if (!room) return null;
  return room.type === RoomType.DM || room.type === RoomType.NOTES ? HOME : room.workspaceId;
}

/** Unread followed threads per scope: one per state with `unread` (the badge counts threads, not replies). */
export function unreadCounts(state: Record<string, ThreadState>, scopeOf: (roomId: string) => string | null = threadScope): Record<string, number> {
  const out: Record<string, number> = {};
  for (const st of Object.values(state)) {
    if (!st.unread || !st.subscribed) continue;
    const scope = scopeOf(st.roomId);
    if (scope !== null) out[scope] = (out[scope] ?? 0) + 1;
  }
  return out;
}

function sameCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

/** The new state map with its counts; the counts object is kept when nothing changed (no re-render of the rows). */
function withState(s: ThreadsState, state: Record<string, ThreadState>): Partial<ThreadsState> {
  const counts = unreadCounts(state);
  return sameCounts(counts, s.unreadByScope) ? { state } : { state, unreadByScope: counts };
}

/**
 * Per root: the sequence number of its last state change from an event or a local action (not React
 * state: nobody renders it). A REST answer carries states read when its request went out (`since` =
 * stateSeq() then); setStateIfFresh drops a root's state that changed after that.
 */
const revs = new Map<string, number>();
let seq = 0;
export const stateSeq = (): number => seq;
const bump = (rootId: string): void => void revs.set(rootId, ++seq);

const sameState = (a: ThreadState | undefined, b: ThreadState): boolean =>
  !!a && a.roomId === b.roomId && a.subscribed === b.subscribed && a.lastReadReplyId === b.lastReadReplyId && a.unread === b.unread && a.mentioned === b.mentioned;

export const useThreads = create<ThreadsState>()((rawSet, get) => {
  // An empty patch wakes nobody: zustand notifies its subscribers on every set (docs/09 S3 minor).
  const set = (fn: (s: ThreadsState) => Partial<ThreadsState>): void => {
    const s = get();
    const patch = fn(s);
    if (Object.keys(patch).length > 0) rawSet(anchored(s, patch));
  };
  const put = (s: ThreadsState, rootId: string, w: ThreadWindow): Partial<ThreadsState> => ({ byRoot: { ...s.byRoot, [rootId]: w } });
  return {
    byRoot: {},
    kept: [],
    state: {},
    unreadByScope: {},
    setLoading: (roomId, rootId, loading, error = null) => set((s) => put(s, rootId, { ...thread(s, rootId), roomId, loading, error })),
    setLatest: (roomId, rootId, root, latestDesc, hasMore) =>
      set((s) => {
        const cur = s.byRoot[rootId];
        const base: ThreadWindow = cur?.loaded && !cur.hasMoreAfter ? cur : { ...EMPTY_THREAD, ...(cur ? { base: cur.base, items: cur.items.filter((c) => c.status !== 'sent') } : {}) };
        const merged = base.loaded ? mergeLatest(base, latestDesc, hasMore) : { ...base, items: [...mergeAscending([], latestDesc), ...base.items], hasMoreBefore: hasMore, hasMoreAfter: false };
        return put(s, rootId, { ...merged, roomId, root, loaded: true, loading: false, error: null });
      }),
    setWindow: (roomId, rootId, root, asc, hasMoreBefore, hasMoreAfter) =>
      set((s) => {
        const cur = thread(s, rootId);
        const pending = cur.items.filter((c) => c.status !== 'sent');
        return put(s, rootId, { ...cur, roomId, root, items: [...mergeAscending([], asc), ...pending], hasMoreBefore, hasMoreAfter, loaded: true, loading: false, error: null });
      }),
    prependPage: (rootId, desc, hasMore) =>
      set((s) => {
        const cur = s.byRoot[rootId];
        if (!cur) return {};
        const items = mergeAscending(cur.items, desc);
        // An older page drops the newest rows past the cap (they reload by `after`).
        const n = items.filter((c) => c.status === 'sent').length;
        const capped = n > THREAD_WINDOW_CAP ? { items: [...items.slice(0, THREAD_WINDOW_CAP), ...items.slice(n)], hasMoreAfter: true } : { items };
        return put(s, rootId, { ...cur, ...capped, hasMoreBefore: hasMore, loading: false });
      }),
    appendPage: (rootId, asc, hasMore) =>
      set((s) => {
        const cur = s.byRoot[rootId];
        if (!cur) return {};
        return put(s, rootId, capOldest({ ...cur, items: mergeAscending(cur.items, asc), hasMoreAfter: hasMore, loading: false }, THREAD_WINDOW_CAP));
      }),
    upsert: (m, opts = {}) =>
      set((s) => {
        const rootId = m.threadRootId;
        const cur = rootId ? s.byRoot[rootId] : undefined;
        if (!rootId || !cur?.loaded) return {}; // not open: read fresh when opened
        const next = upsertWindow(cur, m, opts);
        return next === cur ? {} : put(s, rootId, next);
      }),
    remove: (rootId, id) =>
      set((s) => {
        const cur = s.byRoot[rootId];
        if (!cur || !keyIndex(cur.items).has(id)) return {};
        return put(s, rootId, { ...cur, items: cur.items.filter((c) => c.key !== id) });
      }),
    addPending: (rootId, c) => set((s) => put(s, rootId, { ...thread(s, rootId), items: [...thread(s, rootId).items, c] })),
    patchPending: (rootId, key, patch) =>
      set((s) => {
        const cur = s.byRoot[rootId];
        if (!cur) return {};
        return put(s, rootId, { ...cur, items: cur.items.map((c) => (c.key === key ? { ...c, ...patch } : c)) });
      }),
    dropPending: (rootId, key) =>
      set((s) => {
        const cur = s.byRoot[rootId];
        if (!cur) return {};
        return put(s, rootId, { ...cur, items: cur.items.filter((c) => c.key !== key) });
      }),
    applyReaction: (messageId, emoji, add, mine) =>
      set((s) => {
        let byRoot: Record<string, ThreadWindow> | null = null;
        for (const [rootId, w] of Object.entries(s.byRoot)) {
          if (w.root?.id === messageId) {
            const reactions = reactWith(w.root.reactions, emoji, add, mine);
            if (reactions !== w.root.reactions) (byRoot ??= { ...s.byRoot })[rootId] = { ...w, root: { ...w.root, reactions } };
            continue;
          }
          const i = keyIndex(w.items).get(messageId);
          const c = i === undefined ? undefined : w.items[i];
          if (i === undefined || !c) continue;
          const reactions = reactWith(c.msg.reactions, emoji, add, mine);
          if (reactions === c.msg.reactions) continue;
          const items = w.items.slice();
          items[i] = { ...c, msg: { ...c.msg, reactions } };
          (byRoot ??= { ...s.byRoot })[rootId] = { ...w, items };
        }
        return byRoot ? { byRoot } : {};
      }),
    updateRoot: (m) =>
      set((s) => {
        const cur = s.byRoot[m.id];
        if (!cur?.root || cur.root.deleted) return {};
        // An event's copy has neither `Reaction.me` nor the summary (ADR-0192 §3): ours stay.
        return put(s, m.id, { ...cur, root: withThread({ ...m, reactions: mergeReactions(m.reactions, cur.root.reactions) }, m.thread ?? cur.root.thread) });
      }),
    tombstoneRoot: (rootId) =>
      set((s) => {
        const cur = s.byRoot[rootId];
        if (!cur?.root) return {};
        return put(s, rootId, { ...cur, root: tombstoneOf(cur.root) });
      }),
    patchSummary: (rootId, summary) =>
      set((s) => {
        const cur = s.byRoot[rootId];
        if (!cur?.root || cur.root.thread === summary) return {};
        return put(s, rootId, { ...cur, root: withThread(cur.root, summary) });
      }),
    setState: (st) => {
      bump(st.rootId);
      // An unchanged state wakes nobody (no `set` at all: zustand notifies on any set).
      if (sameState(get().state[st.rootId], st)) return;
      set((s) => withState(s, { ...s.state, [st.rootId]: st }));
    },
    setStateIfFresh: (st, since) => {
      if ((revs.get(st.rootId) ?? 0) > since || sameState(get().state[st.rootId], st)) return;
      set((s) => withState(s, { ...s.state, [st.rootId]: st }));
    },
    setStates: (list) => {
      for (const st of list) bump(st.rootId);
      set((s) => withState(s, Object.fromEntries(list.map((st) => [st.rootId, st]))));
    },
    dropState: (rootId) => {
      bump(rootId);
      if (!get().state[rootId]) return;
      set((s) => {
        const state = { ...s.state };
        delete state[rootId];
        return withState(s, state);
      });
    },
    recount: () => {
      const counts = unreadCounts(get().state);
      if (!sameCounts(counts, get().unreadByScope)) set(() => ({ unreadByScope: counts }));
    },
    touch: (rootId) =>
      set((s) => {
        if (s.kept[s.kept.length - 1] === rootId) return {};
        const { kept, drop } = keepThread(s.kept, rootId, s.byRoot);
        if (drop.length === 0) return { kept };
        const byRoot = { ...s.byRoot };
        for (const id of drop) delete byRoot[id];
        return { kept, byRoot };
      }),
    dropRooms: (roomIds) =>
      set((s) => {
        const gone = Object.entries(s.byRoot).filter(([, w]) => roomIds.has(w.roomId)).map(([id]) => id);
        const states = Object.values(s.state).filter((st) => roomIds.has(st.roomId));
        if (gone.length === 0 && states.length === 0) return {};
        const byRoot = { ...s.byRoot };
        for (const id of gone) delete byRoot[id];
        const state = { ...s.state };
        for (const st of states) delete state[st.rootId];
        return { byRoot, ...withState(s, state), kept: s.kept.filter((id) => !gone.includes(id)) };
      }),
    reset: () => {
      revs.clear();
      rawSet({ byRoot: {}, kept: [], state: {}, unreadByScope: {} });
    },
  };
});

/** All unread followed threads (the app badge, ADR-0192 §5). */
export function unreadThreadsTotal(s: Pick<ThreadsState, 'unreadByScope'>): number {
  let n = 0;
  for (const v of Object.values(s.unreadByScope)) n += v;
  return n;
}

/** «Треды» of a scope: the number of unread followed threads (a primitive: the row re-renders only when it changes). */
export const useThreadsUnread = (scope: string): number => useThreads((s) => s.unreadByScope[scope] ?? 0);

// A room that arrives after its thread's state (a DM created later, access back) is counted then;
// the derivation is O(unread threads ≤ 50) and writes nothing when the counts are the same.
useRooms.subscribe((s, prev) => {
  if (s.byId !== prev.byId && Object.keys(useThreads.getState().state).length > 0) useThreads.getState().recount();
});

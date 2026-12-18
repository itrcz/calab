import type { Message, TaskNoticeEntry, WikiNoticeEntry } from '@calaba/protocol';
import { create } from 'zustand';

/**
 * Mentions inbox (title bar «Упоминания», ADR-0141): chat mentions — history from
 * GET /api/me/mentions merged with the ones that arrive live over the gateway — task notices —
 * GET /api/me/task-notices merged with the live TASK_UPDATE notices — and wiki notices (CBF-303) —
 * GET /api/me/wiki-notices merged with the live WIKI_PAGE_NOTICE. Each list newest first, unique
 * by id (uuidv7: the three interleave by id).
 */
interface InboxState {
  items: Message[];
  /** Task notices (ADR-0141). */
  notices: TaskNoticeEntry[];
  /** Wiki notices (CBF-303). */
  wiki: WikiNoticeEntry[];
  /** History was fetched at least once (the first open shows a spinner until then). */
  loaded: boolean;
  loading: boolean;
  /** Older mention history exists on the server. */
  hasMore: boolean;
  /** Older task notices exist on the server. */
  noticesHasMore: boolean;
  /** Older wiki notices exist on the server. */
  wikiHasMore: boolean;
  /**
   * The next older page of task notices: the server's next_before — the last history row it
   * scanned, which may be a notice of a task hidden now (not listed), so not the last entry's id.
   */
  noticesCursor: string;
  /** The next older page of wiki notices (the same rule). */
  wikiCursor: string;
  setLoading: (v: boolean) => void;
  /** Merges a history page; `hasMore` only moves forward from the oldest page. */
  addPage: (list: Message[], hasMore: boolean, older: boolean) => void;
  /** Merges a page of task notices, like addPage; `cursor` is the page's next_before. */
  addNotices: (list: TaskNoticeEntry[], hasMore: boolean, older: boolean, cursor?: string) => void;
  /** Merges a page of wiki notices, like addNotices. */
  addWiki: (list: WikiNoticeEntry[], hasMore: boolean, older: boolean, cursor?: string) => void;
  addLive: (m: Message) => void;
  addLiveNotice: (e: TaskNoticeEntry) => void;
  addLiveWiki: (e: WikiNoticeEntry) => void;
  /** Edit: keeps the new content, or drops the item when it no longer mentions me. */
  update: (m: Message, stillMentions: boolean) => void;
  remove: (messageId: string) => void;
  removeRooms: (keep: (roomId: string) => boolean) => void;
  /** A task gone for me (purged, or a scoped viewer lost it): its notices leave. */
  removeTask: (taskId: string) => void;
  /**
   * Ids (message or notice) dismissed with the ✕ (CBF-155, ADR-0163) on this device or another
   * (INBOX_DISMISS): they leave the lists and stay out of every later merge — a history page that
   * raced the dismissal, or an edit that mentions me again.
   */
  dismissed: ReadonlySet<string>;
  dismiss: (ids: readonly string[]) => void;
  /** The server refused a dismissal: the items come back (rollback of the optimistic removal). */
  undismiss: (items: Message[], notices: TaskNoticeEntry[], wiki?: WikiNoticeEntry[]) => void;
  /**
   * Tasks read (ADR-0176) — opened, «Прочитать всё», INBOX_READ from another device: their notices
   * lose the unread mark; `all` reads every notice.
   */
  readTasks: (taskIds: readonly string[] | 'all') => void;
  /** Wiki pages read (CBF-303): their notices lose the unread mark; `all` reads every one. */
  readWiki: (pageIds: readonly string[] | 'all') => void;
  /**
   * CBF-331 (stores/inboxUnread PersonalReads): personal notices a row click opened, and the ones
   * it left owed when it read their task. Session memory: a reload goes by the server's marks.
   */
  personalSeen: ReadonlySet<string>;
  personalKept: ReadonlySet<string>;
  /** A row click opened the personal notice `id`; `keep`: the task's other personal ones still owed. */
  openedPersonal: (id: string, keep: readonly string[]) => void;
  /** Tasks read by «Прочитать всё», INBOX_READ or the ✕: nothing of them is owed any more. */
  dropKept: (taskIds: readonly string[] | 'all') => void;
  /** The popover's «Все / Непрочитанные» switch (ADR-0176). */
  unreadOnly: boolean;
  setUnreadOnly: (v: boolean) => void;
  reset: () => void;
}

/** uuidv7 ids are time-ordered: newest first; dismissed ids never enter. */
const merge = <T extends { id: string }>(a: T[], b: T[], dismissed: ReadonlySet<string>): T[] => {
  const byId = new Map<string, T>();
  for (const m of [...a, ...b]) if (!dismissed.has(m.id)) byId.set(m.id, m);
  return [...byId.values()].sort((x, y) => (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
};

const NONE: ReadonlySet<string> = new Set();

/** Kept in memory; older pages are fetched on demand. */
const MAX_ITEMS = 500;

export const useInbox = create<InboxState>()((set) => ({
  items: [],
  notices: [],
  wiki: [],
  loaded: false,
  loading: false,
  hasMore: false,
  noticesHasMore: false,
  wikiHasMore: false,
  noticesCursor: '',
  wikiCursor: '',
  dismissed: NONE,
  personalSeen: NONE,
  personalKept: NONE,
  unreadOnly: false,
  openedPersonal: (id, keep) =>
    set((s) => {
      const kept = new Set([...s.personalKept, ...keep]);
      kept.delete(id);
      return { personalSeen: new Set([...s.personalSeen, id]), personalKept: kept };
    }),
  dropKept: (ids) =>
    set((s) => {
      if (!s.personalKept.size) return {};
      if (ids === 'all') return { personalKept: NONE };
      const tasks = new Set(ids);
      const drop = new Set(s.notices.filter((e) => tasks.has(e.taskId) && s.personalKept.has(e.id)).map((e) => e.id));
      return drop.size ? { personalKept: new Set([...s.personalKept].filter((id) => !drop.has(id))) } : {};
    }),
  setUnreadOnly: (unreadOnly) => set({ unreadOnly }),
  setLoading: (loading) => set({ loading }),
  addPage: (list, hasMore, older) =>
    set((s) => ({ items: merge(s.items, list, s.dismissed).slice(0, MAX_ITEMS), loaded: true, hasMore: older || !s.loaded ? hasMore : s.hasMore })),
  addNotices: (list, hasMore, older, cursor) =>
    set((s) => {
      const notices = merge(s.notices, list, s.dismissed).slice(0, MAX_ITEMS);
      if (!older && s.loaded) return { notices };
      // An older server has no next_before: the oldest listed notice is the cursor then.
      const next = hasMore ? cursor || list.at(-1)?.id || '' : '';
      return { notices, noticesHasMore: hasMore && next !== '', noticesCursor: next };
    }),
  addWiki: (list, hasMore, older, cursor) =>
    set((s) => {
      const wiki = merge(s.wiki, list, s.dismissed).slice(0, MAX_ITEMS);
      if (!older && s.loaded) return { wiki };
      const next = hasMore ? cursor || list.at(-1)?.id || '' : '';
      return { wiki, wikiHasMore: hasMore && next !== '', wikiCursor: next };
    }),
  addLive: (m) => set((s) => (s.dismissed.has(m.id) ? {} : { items: merge([m], s.items, s.dismissed).slice(0, MAX_ITEMS) })),
  addLiveNotice: (e) => set((s) => (s.dismissed.has(e.id) ? {} : { notices: merge([e], s.notices, s.dismissed).slice(0, MAX_ITEMS) })),
  addLiveWiki: (e) => set((s) => (s.dismissed.has(e.id) ? {} : { wiki: merge([e], s.wiki, s.dismissed).slice(0, MAX_ITEMS) })),
  update: (m, still) =>
    set((s) => {
      if (s.dismissed.has(m.id)) return {};
      if (!s.items.some((x) => x.id === m.id)) return still ? { items: merge([m], s.items, s.dismissed) } : {};
      return { items: still ? s.items.map((x) => (x.id === m.id ? m : x)) : s.items.filter((x) => x.id !== m.id) };
    }),
  remove: (id) => set((s) => (s.items.some((x) => x.id === id) ? { items: s.items.filter((x) => x.id !== id) } : {})),
  removeRooms: (keep) => set((s) => ({ items: s.items.filter((m) => keep(m.roomId)) })),
  removeTask: (taskId) =>
    set((s) => (s.notices.some((e) => e.taskId === taskId) ? { notices: s.notices.filter((e) => e.taskId !== taskId) } : {})),
  dismiss: (ids) =>
    set((s) => {
      const fresh = ids.filter((id) => !s.dismissed.has(id));
      if (!fresh.length) return {};
      const dismissed = new Set([...s.dismissed, ...fresh]);
      const items = s.items.some((x) => dismissed.has(x.id)) ? s.items.filter((x) => !dismissed.has(x.id)) : s.items;
      const notices = s.notices.some((x) => dismissed.has(x.id)) ? s.notices.filter((x) => !dismissed.has(x.id)) : s.notices;
      const wiki = s.wiki.some((x) => dismissed.has(x.id)) ? s.wiki.filter((x) => !dismissed.has(x.id)) : s.wiki;
      return { dismissed, items, notices, wiki };
    }),
  undismiss: (items, notices, wiki = []) =>
    set((s) => {
      const dismissed = new Set(s.dismissed);
      for (const x of [...items, ...notices, ...wiki]) dismissed.delete(x.id);
      return {
        dismissed,
        items: merge(s.items, items, dismissed).slice(0, MAX_ITEMS),
        notices: merge(s.notices, notices, dismissed).slice(0, MAX_ITEMS),
        wiki: merge(s.wiki, wiki, dismissed).slice(0, MAX_ITEMS),
      };
    }),
  readTasks: (ids) =>
    set((s) => {
      const read = ids === 'all' ? null : new Set(ids);
      if (!s.notices.some((e) => e.unread && (!read || read.has(e.taskId)))) return {};
      return { notices: s.notices.map((e) => (e.unread && (!read || read.has(e.taskId)) ? { ...e, unread: false } : e)) };
    }),
  readWiki: (ids) =>
    set((s) => {
      const read = ids === 'all' ? null : new Set(ids);
      if (!s.wiki.some((e) => e.unread && (!read || read.has(e.pageId)))) return {};
      return { wiki: s.wiki.map((e) => (e.unread && (!read || read.has(e.pageId)) ? { ...e, unread: false } : e)) };
    }),
  reset: () =>
    set({ items: [], notices: [], wiki: [], loaded: false, loading: false, hasMore: false, noticesHasMore: false, wikiHasMore: false, noticesCursor: '', wikiCursor: '', dismissed: NONE, personalSeen: NONE, personalKept: NONE, unreadOnly: false }),
}));

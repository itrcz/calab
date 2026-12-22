import { create } from '@bufbuild/protobuf';
import { RoomType, ThreadStateSchema, type ListThreadsResponse, type ThreadState } from '@calaba/protocol';
import { t } from '../i18n';
import { ApiError } from '../lib/api/client';
import { api } from '../lib/api/endpoints';
import { log } from '../lib/log';
import { useArchiveView } from '../stores/archiveView';
import { HOME } from '../stores/dms';
import { useRooms } from '../stores/rooms';
import { useSearchPanel } from '../stores/searchPanel';
import { useSession } from '../stores/session';
import { toast } from '../stores/toasts';
import { stateSeq, useThreads } from '../stores/threads';
import { activeRoomId, useUi } from '../stores/ui';
import type { PushThread } from '../lib/pushThread';
import { loadErrText } from './chat';
import { subscribeThreads } from './gateway';

/**
 * Message threads (ADR-0192 §8): opening, loading and reading a thread. `openThread` is the one
 * entry point — the strip, «Ответить в треде», a search hit, a link, a notification (S4/S5) all
 * come here.
 */

const PAGE = 50;

/** Loads in flight per root (a newer one supersedes an older one's answer). */
const loads = new Map<string, number>();
let gen = 0;

/**
 * Opens the thread under `rootId` in room `roomId`: the room's chat (unless it is already on
 * screen — the voice room's chat, an archived room's history), then the panel; `replyId` scrolls
 * to that reply and highlights it. Without READY.threads_enabled it does nothing. `inPlace`: the
 * phone's «Треды» screen pushes the thread over itself, the room stays closed (back returns to the
 * list). Without `replyId` an unread thread opens at its first unread reply.
 */
export function openThread(roomId: string, rootId: string, replyId = '', opts: { inPlace?: boolean } = {}): void {
  if (!useSession.getState().threadsEnabled) return;
  const archived = useArchiveView.getState().room?.id === roomId;
  if (!archived && !opts.inPlace && activeRoomId() !== roomId) {
    const room = useRooms.getState().byId[roomId];
    if (room) {
      const dm = room.type === RoomType.DM || room.type === RoomType.NOTES;
      useUi.getState().openRoom(dm ? HOME : room.workspaceId, roomId);
    }
  }
  useUi.getState().setThread({ roomId, rootId, jumpTo: replyId });
  useThreads.getState().touch(rootId);
  // ADR-0192 §3: subscribe before anything else on it (typing, the replies' events).
  subscribeThreads([{ roomId, rootId }]);
  const st = useThreads.getState().state[rootId];
  const fromUnread = !replyId && st?.unread && st.lastReadReplyId ? st.lastReadReplyId : '';
  void loadThread(roomId, rootId, replyId, fromUnread);
}

// The panel closed any way (✕, Esc, another room opened, the phone's back): the subscription goes.
useUi.subscribe((s, prev) => {
  if (prev.thread && !s.thread) subscribeThreads([]);
});

// A new search shows its results in the right slot the thread holds (`thread ?? search`): the
// thread steps aside. A thread opened from a result (S5) leaves `seq` alone and covers the results.
useSearchPanel.subscribe((s, prev) => {
  if (s.open && s.seq !== prev.seq) {
    closeThread();
    useUi.getState().openRoomThreads(null);
  }
});

export function closeThread(): void {
  if (useUi.getState().thread) useUi.getState().setThread(null);
}

/** «Развернуть / Свернуть» (CBF-337): the open thread between the right slot and the feed's place; remembered. */
export function toggleThreadExpanded(): void {
  const ui = useUi.getState();
  ui.setThreadExpanded(!ui.threadExpanded);
}

/**
 * ⌘⇧F / Ctrl+Shift+F (by the physical key — any layout): «Развернуть / Свернуть» of an open thread
 * on the desktop. Not while a dialog is open or a combo is being recorded.
 */
export function isThreadExpandHotkey(e: Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing'>): boolean {
  return (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === 'KeyF' && !e.isComposing;
}

/**
 * The newest page with the root (or a page around `replyId`, or from the first reply after
 * `readUpTo` — an unread thread). A kept window shows at once and is brought up to date
 * underneath. 404 / 410 = the thread is gone (its root and last reply deleted elsewhere): the
 * panel closes with «Тред недоступен» instead of an endless «Повторить» (docs/09 S3 minor).
 * The answer's state never overwrites one an event brought while the request was out.
 */
export async function loadThread(roomId: string, rootId: string, replyId = '', readUpTo = ''): Promise<void> {
  const th = useThreads.getState();
  const cur = th.byRoot[rootId];
  if (replyId && cur?.loaded && cur.items.some((c) => c.key === replyId)) return;
  const my = ++gen;
  loads.set(rootId, my);
  const since = stateSeq();
  if (!cur?.loaded) th.setLoading(roomId, rootId, true);
  const applyState = (st: ThreadState | undefined): void => {
    if (st) useThreads.getState().setStateIfFresh(st, since);
  };
  try {
    if (replyId) {
      // Around the reply: the older half (newest first), then from just before it on (the reply
      // itself included; a reply id is always after its root's, so the root starts a thread).
      const older = await api.threads.get(roomId, rootId, { before: replyId, limit: PAGE / 2 });
      const newer = await api.threads.get(roomId, rootId, { after: older.replies[0]?.id ?? rootId, limit: PAGE / 2 });
      if (loads.get(rootId) !== my) return;
      useThreads.getState().setWindow(roomId, rootId, older.root ?? null, [...older.replies.slice().reverse(), ...newer.replies], older.hasMore, newer.hasMore);
      applyState(older.state);
      return;
    }
    if (readUpTo) {
      // An unread thread (docs/09 S3 minor): from the first reply after my marker, the read ones
      // above it; that reply is shown and highlighted like a link's.
      const newer = await api.threads.get(roomId, rootId, { after: readUpTo, limit: PAGE / 2 });
      const first = newer.replies[0]?.id;
      if (first) {
        const older = await api.threads.get(roomId, rootId, { before: first, limit: PAGE / 2 });
        if (loads.get(rootId) !== my) return;
        useThreads.getState().setWindow(roomId, rootId, older.root ?? null, [...older.replies.slice().reverse(), ...newer.replies], older.hasMore, newer.hasMore);
        applyState(older.state);
        if (useUi.getState().thread?.rootId === rootId) useUi.getState().setThread({ roomId, rootId, jumpTo: first });
        return;
      }
    }
    const r = await api.threads.get(roomId, rootId, { limit: PAGE });
    if (loads.get(rootId) !== my) return;
    useThreads.getState().setLatest(roomId, rootId, r.root ?? null, r.replies, r.hasMore);
    applyState(r.state);
  } catch (e) {
    if (loads.get(rootId) !== my) return;
    log.warn('thread load failed', e);
    if (e instanceof ApiError && (e.status === 404 || e.status === 410) && !(e.status === 410 && useArchiveView.getState().room?.id === roomId)) {
      threadGone(rootId);
      return;
    }
    useThreads.getState().setLoading(roomId, rootId, false, loadErrText(e));
  } finally {
    if (loads.get(rootId) === my) loads.delete(rootId);
  }
}

const olderLoading = new Set<string>();
const newerLoading = new Set<string>();

export async function loadOlderReplies(rootId: string): Promise<void> {
  const w = useThreads.getState().byRoot[rootId];
  const first = w?.items.find((c) => c.status === 'sent');
  if (!w?.hasMoreBefore || !first || olderLoading.has(rootId)) return;
  olderLoading.add(rootId);
  try {
    const r = await api.threads.get(w.roomId, rootId, { before: first.key, limit: PAGE });
    useThreads.getState().prependPage(rootId, r.replies, r.hasMore);
  } catch (e) {
    log.warn('older replies failed', e);
  } finally {
    olderLoading.delete(rootId);
  }
}

export async function loadNewerReplies(rootId: string): Promise<void> {
  const w = useThreads.getState().byRoot[rootId];
  const sent = w?.items.filter((c) => c.status === 'sent');
  const last = sent?.[sent.length - 1];
  if (!w?.hasMoreAfter || !last || newerLoading.has(rootId)) return;
  newerLoading.add(rootId);
  try {
    const r = await api.threads.get(w.roomId, rootId, { after: last.key, limit: PAGE });
    useThreads.getState().appendPage(rootId, r.replies, r.hasMore);
  } catch (e) {
    log.warn('newer replies failed', e);
  } finally {
    newerLoading.delete(rootId);
  }
}

/** The read marker sent last per root: one PUT per new newest reply seen. */
const sentRead = new Map<string, string>();

/**
 * The newest reply is on screen (the panel's bottom): the thread's read marker moves to it. Only
 * while the window is focused and visible — a hidden window reads nothing (ADR-0192 §8).
 */
export function markThreadRead(roomId: string, rootId: string, replyId: string): void {
  if (!replyId || document.hidden || !document.hasFocus()) return;
  if (sentRead.get(rootId) === replyId) return;
  const st = useThreads.getState().state[rootId];
  if (st && st.lastReadReplyId >= replyId && !st.unread) return;
  sentRead.set(rootId, replyId);
  if (st) useThreads.getState().setState({ ...st, lastReadReplyId: replyId, unread: false, mentioned: false });
  api.threads.read(roomId, rootId, replyId).catch((e: unknown) => {
    sentRead.delete(rootId);
    log.warn('thread read failed', e);
  });
}

/** After a reconnect (READY): the open thread is read again, the subscription goes with the rooms. */
export function resyncOpenThread(): void {
  const open = useUi.getState().thread;
  if (!open) return;
  if (!useSession.getState().threadsEnabled) {
    closeThread();
    return;
  }
  subscribeThreads([{ roomId: open.roomId, rootId: open.rootId }]);
  void loadThread(open.roomId, open.rootId);
}

/**
 * A tapped push of a reply in a thread (web push, the phone shell; the caller opened its room):
 * the thread's panel on that reply (a pushed screen over the room on the phone). A cold start taps
 * before READY: the thread opens once READY says threads are on (else the room stays, as before).
 */
export function openPushThread(roomId: string, thread: PushThread): void {
  if (!thread.rootId) return;
  const go = (): void => openThread(roomId, thread.rootId, thread.replyId);
  if (useSession.getState().ready) {
    go();
    return;
  }
  const off = useSession.subscribe((s) => {
    if (!s.ready) return;
    off();
    go();
  });
}

/** The react-query key of a scope's «Треды» list (every page). */
export const threadsListKey = (scope: string) => ['threads-list', scope] as const;

/** Page size of «Треды» (the server: ≤ 50, default 30). */
export const THREADS_PAGE = 30;

/**
 * A page of «Треды» (GET /api/me/threads): the scope's followed threads, the latest reply first;
 * `before` = the previous page's last item's last reply. The items' states join the known ones
 * (so a thread's «following» is known before it is opened), never over a fresher state.
 */
export async function fetchThreadsPage(scope: string, before: string, signal?: AbortSignal): Promise<ListThreadsResponse> {
  const since = stateSeq();
  const r = await api.threads.mine(scope === HOME ? { dm: true } : { workspaceId: scope }, { limit: THREADS_PAGE, ...(before ? { before } : {}) }, signal);
  for (const it of r.items) if (it.state) useThreads.getState().setStateIfFresh(it.state, since);
  return r;
}

/** The cursor after a page: its last item's last reply ('' = no more). */
export const threadsCursor = (page: ListThreadsResponse): string => (page.hasMore ? (page.items.at(-1)?.lastReply?.id ?? '') : '');

/** The react-query key of a room's «Все треды» (every page). */
export const roomThreadsKey = (roomId: string) => ['room-threads', roomId] as const;

/**
 * A page of «Все треды» of a room (GET /api/rooms/{id}/threads, CBF-337): every thread of it, the
 * latest reply first; `before` as fetchThreadsPage. The states of the threads I follow join the
 * known ones (never over a fresher one); the others are left out — the map stays the size of what I
 * follow and open, not of a room's history.
 */
export async function fetchRoomThreadsPage(roomId: string, before: string, signal?: AbortSignal): Promise<ListThreadsResponse> {
  const since = stateSeq();
  const r = await api.threads.room(roomId, { limit: THREADS_PAGE, ...(before ? { before } : {}) }, signal);
  for (const it of r.items) if (it.state?.subscribed) useThreads.getState().setStateIfFresh(it.state, since);
  return r;
}

/** The thread is gone (404 / 410 on reading it): its panel closes with a toast, its state goes. */
function threadGone(rootId: string): void {
  useThreads.getState().setLoading(useThreads.getState().byRoot[rootId]?.roomId ?? '', rootId, false, null);
  useThreads.getState().dropState(rootId);
  if (useUi.getState().thread?.rootId === rootId) {
    closeThread();
    toast.error(t('thread.err.unavailable'));
  }
}

/**
 * «Включить / выключить уведомления об ответах» (ADR-0192 §2): optimistic; the server's ThreadState
 * is the truth (turning on catches the marker up — nothing becomes unread). A refusal rolls back.
 */
export async function setThreadSubscription(roomId: string, rootId: string, subscribed: boolean): Promise<void> {
  const th = useThreads.getState();
  const prev = th.state[rootId];
  th.setState(create(ThreadStateSchema, { roomId, rootId, lastReadReplyId: prev?.lastReadReplyId ?? '', subscribed, unread: false, mentioned: false }));
  try {
    useThreads.getState().setState(await api.threads.subscribe(roomId, rootId, subscribed));
  } catch (e) {
    if (prev) useThreads.getState().setState(prev);
    else useThreads.getState().dropState(rootId);
    toast.fail(e, t(subscribed ? 'thread.followFailed' : 'thread.unfollowFailed'));
  }
}

/** Threads whose state is being asked for (probeThreadState). */
const probing = new Set<string>();

/**
 * A reply mentions me in a thread whose state I do not know (ADR-0192 §2): I may follow it, or have
 * turned it off — one page of one reply brings the server's state (only that, never over a fresher one).
 */
export async function probeThreadState(roomId: string, rootId: string): Promise<void> {
  // One request per thread at a time: mentions in a busy thread do not pile up requests.
  if (probing.has(rootId)) return;
  probing.add(rootId);
  const since = stateSeq();
  try {
    const r = await api.threads.get(roomId, rootId, { limit: 1 });
    if (r.state) useThreads.getState().setStateIfFresh(r.state, since);
  } catch (e) {
    log.warn('thread state failed', e);
  } finally {
    probing.delete(rootId);
  }
}

/** Whether I follow the thread: its known state, else the summary REST gave the root (events never carry it). */
export function followsThread(rootId: string, summarySubscribed: boolean | undefined): boolean {
  return useThreads.getState().state[rootId]?.subscribed ?? summarySubscribed ?? false;
}

export function resetThreadCaches(): void {
  loads.clear();
  olderLoading.clear();
  newerLoading.clear();
  sentRead.clear();
}

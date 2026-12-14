import { RoomType } from '@calaba/protocol';
import { api } from '../lib/api/endpoints';
import { log } from '../lib/log';
import { useArchiveView } from '../stores/archiveView';
import { HOME } from '../stores/dms';
import { useRooms } from '../stores/rooms';
import { useSearchPanel } from '../stores/searchPanel';
import { useSession } from '../stores/session';
import { useThreads } from '../stores/threads';
import { activeRoomId, useUi } from '../stores/ui';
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
 * to that reply and highlights it. Without READY.threads_enabled it does nothing.
 */
export function openThread(roomId: string, rootId: string, replyId = ''): void {
  if (!useSession.getState().threadsEnabled) return;
  const archived = useArchiveView.getState().room?.id === roomId;
  if (!archived && activeRoomId() !== roomId) {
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
  void loadThread(roomId, rootId, replyId);
}

// The panel closed any way (✕, Esc, another room opened, the phone's back): the subscription goes.
useUi.subscribe((s, prev) => {
  if (prev.thread && !s.thread) subscribeThreads([]);
});

// A new search shows its results in the right slot the thread holds (`thread ?? search`): the
// thread steps aside. A thread opened from a result (S5) leaves `seq` alone and covers the results.
useSearchPanel.subscribe((s, prev) => {
  if (s.open && s.seq !== prev.seq) closeThread();
});

export function closeThread(): void {
  if (useUi.getState().thread) useUi.getState().setThread(null);
}

/**
 * The newest page with the root (or a page around `replyId`). A kept window shows at once and is
 * brought up to date underneath; 404 = the thread is gone (the panel shows the error state).
 */
export async function loadThread(roomId: string, rootId: string, replyId = ''): Promise<void> {
  const th = useThreads.getState();
  const cur = th.byRoot[rootId];
  if (replyId && cur?.loaded && cur.items.some((c) => c.key === replyId)) return;
  const my = ++gen;
  loads.set(rootId, my);
  if (!cur?.loaded) th.setLoading(roomId, rootId, true);
  try {
    if (replyId) {
      // Around the reply: the older half (newest first), then from just before it on (the reply
      // itself included; a reply id is always after its root's, so the root starts a thread).
      const older = await api.threads.get(roomId, rootId, { before: replyId, limit: PAGE / 2 });
      const newer = await api.threads.get(roomId, rootId, { after: older.replies[0]?.id ?? rootId, limit: PAGE / 2 });
      if (loads.get(rootId) !== my) return;
      useThreads.getState().setWindow(roomId, rootId, older.root ?? null, [...older.replies.slice().reverse(), ...newer.replies], older.hasMore, newer.hasMore);
      if (older.state) useThreads.getState().setState(older.state);
      return;
    }
    const r = await api.threads.get(roomId, rootId, { limit: PAGE });
    if (loads.get(rootId) !== my) return;
    useThreads.getState().setLatest(roomId, rootId, r.root ?? null, r.replies, r.hasMore);
    if (r.state) useThreads.getState().setState(r.state);
  } catch (e) {
    if (loads.get(rootId) !== my) return;
    log.warn('thread load failed', e);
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

export function resetThreadCaches(): void {
  loads.clear();
  olderLoading.clear();
  newerLoading.clear();
  sentRead.clear();
}

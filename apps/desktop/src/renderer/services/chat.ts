import { create } from '@bufbuild/protobuf';
import { timestampNow } from '@bufbuild/protobuf/wkt';
import { MessageSchema, type FileMeta, type Message, type UnfurlResponse } from '@calaba/protocol';
import { t } from '../i18n';
import { ApiError } from '../lib/api/client';
import { errorText, fileTooLarge } from '../lib/api/errors';
import { api, uploadFile, uploadPath, type UploadHandle } from '../lib/api/endpoints';
import { sendSticker } from './stickers';
import { voiceQuery, type VoiceMeta } from '../lib/voiceNote';
import { attachmentFile } from '../lib/image';
import { canToggleReaction } from '../features/chat/reactionLimit';
import { reportPlanError } from './plan';
import { tooLargeError } from './uploadLimit';
import { log } from '../lib/log';
import { findByKey, lastSentId, messageById, useMessages, type ChatMessage, type PendingUpload } from '../stores/messages';
import { useRooms } from '../stores/rooms';
import { useReadReceipts } from '../stores/readReceipts';
import { NO_MARKS, addMark, afterFlush, planFlush, type Marks } from './readMarker';
import { useBoards } from '../stores/boards';
import { myUserId, useSession } from '../stores/session';
import { threadMessageById, threadOfMessage, useThreads } from '../stores/threads';
import { toast } from '../stores/toasts';
import { sendTyping } from './gateway';

const PAGE = 50;

/** A row of a room's loaded window by key (O(1), stores/messages `keyIndex`). */
const findMessage = (roomId: string, key: string): ChatMessage | undefined => findByKey(useMessages.getState().rooms[roomId]?.items ?? [], key);
export const MAX_ATTACHMENTS = 20;
export const MAX_CONTENT = 4000;

function errText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.is('ERROR_CODE_RATE_LIMITED')) return t('chat.rateLimited');
  }
  return errorText(e);
}

/**
 * A page request that takes longer than this is abandoned (docs/09 #146): a request that stalled
 * (sleep / a network switch / a dead connection while it was in flight) kept the room's load
 * pending forever, and the in-flight dedupe turned every later open of that room into a no-op —
 * an endless spinner until the app restarted.
 */
export const LOAD_TIMEOUT_MS = 15_000;
/** A load pending this long no longer blocks a new one when the room is opened again. */
export const STALE_LOAD_MS = 10_000;

class LoadTimeout extends Error {
  constructor() {
    super('messages request timed out');
    this.name = 'LoadTimeout';
  }
}

type Page = Awaited<ReturnType<typeof api.messages.list>>;

/** One page of a room, abandoned after LOAD_TIMEOUT_MS (also when the transport ignores the abort). */
async function listPage(roomId: string, p: { before?: string; after?: string; limit?: number }): Promise<Page> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_res, rej) => {
    timer = setTimeout(() => {
      ctl.abort();
      rej(new LoadTimeout());
    }, LOAD_TIMEOUT_MS);
  });
  // ADR-0192: with threads on, the pages also carry placeholders of deleted roots whose thread lives.
  const req = api.messages.list(roomId, useSession.getState().threadsEnabled ? { ...p, threads: 1 } : p, ctl.signal);
  req.catch(() => undefined); // when it loses the race, its AbortError is not an unhandled rejection
  try {
    const page = await Promise.race([req, timeout]);
    // ✓✓ of rooms READY does not list (task rooms, ADR-0140): the others' seen marker.
    if (page.peerReadMessageId) useReadReceipts.getState().set(roomId, page.peerReadMessageId);
    return page;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The first load / older page of each room in flight: its generation and start. A newer load of
 * the same room (a retry, or an open after STALE_LOAD_MS) supersedes it: the late answer of the
 * old one is dropped and never touches the newer one's state.
 */
const loads = new Map<string, { gen: number; at: number }>();
let loadGen = 0;

function inFlight(roomId: string): boolean {
  const l = loads.get(roomId);
  return !!l && Date.now() - l.at < STALE_LOAD_MS;
}

function beginLoad(roomId: string): number {
  const gen = ++loadGen;
  loads.set(roomId, { gen, at: Date.now() });
  useMessages.getState().setLoading(roomId, true);
  return gen;
}

const isCurrent = (roomId: string, gen: number): boolean => loads.get(roomId)?.gen === gen;

function endLoad(roomId: string, gen: number): void {
  if (isCurrent(roomId, gen)) loads.delete(roomId);
}

export function loadErrText(e: unknown): string {
  return e instanceof LoadTimeout || (e instanceof DOMException && e.name === 'AbortError') ? t('err.ctx.loadMessages') : errText(e);
}

/**
 * First load of a room: always its newest page — a chat opens at the latest message (CBF-31,
 * owner). It used to load a window starting at the first unread one and open there (docs/09 #39):
 * with a read marker that lagged (read on another device, or the reader never reached the bottom,
 * which is what marks read) the chat kept opening somewhere in the middle of its history, and with
 * more than a page unread that window did not even reach the present. The unread divider and the
 * «к первому непрочитанному» banner still lead to the first unread row.
 */
export async function openRoom(roomId: string): Promise<void> {
  const st = useMessages.getState().rooms[roomId];
  if (st?.loaded || inFlight(roomId)) return;
  await loadOlder(roomId, true);
}

/**
 * «Повторить» and the reconnect retry (docs/09 #146): forgets a pending load of the room (its late
 * answer is dropped) and loads the room again.
 */
export function reloadRoom(roomId: string): Promise<void> {
  loads.delete(roomId);
  const st = useMessages.getState().rooms[roomId];
  if (st && !st.loaded) useMessages.getState().setLoading(roomId, false);
  return openRoom(roomId);
}

/** After READY / RESUMED: rooms whose first load failed (the error state) load again. */
export async function retryFailedLoads(): Promise<void> {
  const failed = Object.entries(useMessages.getState().rooms).filter(([id, r]) => !r.loaded && !!r.error && !inFlight(id));
  await Promise.all(failed.map(([id]) => reloadRoom(id)));
}

/**
 * Cursor pagination upwards (`before` = oldest loaded id). `first`: the room's first load from
 * openRoom, where a load pending longer than STALE_LOAD_MS no longer blocks.
 */
export async function loadOlder(roomId: string, first = false): Promise<void> {
  if (first ? inFlight(roomId) : loads.has(roomId)) return;
  const st = useMessages.getState().rooms[roomId];
  if (st?.loaded && !st.hasMoreBefore) return;
  const gen = beginLoad(roomId);
  try {
    // A window not loaded yet may hold a confirmed send of mine (CBF-354): that is no page cursor.
    const oldest = st?.loaded ? st.items.find((c) => c.status === 'sent')?.msg.id : undefined;
    const res = await listPage(roomId, { ...(oldest ? { before: oldest } : {}), limit: PAGE });
    if (!isCurrent(roomId, gen)) return; // superseded by a retry
    useMessages.getState().prependPage(roomId, res.messages, res.hasMore);
    const newest = res.messages[0];
    if (!oldest && newest) useRooms.getState().setLastMessage(roomId, newest.id);
  } catch (e) {
    if (!isCurrent(roomId, gen)) return;
    log.warn('load messages failed', e);
    useMessages.getState().setLoading(roomId, false, loadErrText(e));
  } finally {
    endLoad(roomId, gen);
  }
}

const newerLoading = new Set<string>();

/** Cursor pagination downwards, while the loaded window doesn't reach the newest message. */
export async function loadNewer(roomId: string): Promise<void> {
  if (newerLoading.has(roomId)) return;
  const st = useMessages.getState().rooms[roomId];
  if (!st?.loaded || !st.hasMoreAfter) return;
  const newest = lastSentId(st.items);
  if (!newest) return;
  newerLoading.add(roomId);
  try {
    const res = await listPage(roomId, { after: newest, limit: PAGE });
    useMessages.getState().appendPage(roomId, res.messages, res.hasMore);
    if (!res.hasMore) {
      // Events that arrived while the window was detached were skipped: one catch-up page.
      const last = res.messages.at(-1)?.id ?? newest;
      const tail = await listPage(roomId, { after: last, limit: PAGE });
      useMessages.getState().appendPage(roomId, tail.messages, tail.hasMore);
    }
  } catch (e) {
    log.warn('load newer failed', e);
  } finally {
    newerLoading.delete(roomId);
  }
}

/**
 * Makes sure `messageId` is in the loaded window (search result, reply quote, pin).
 * Returns false if it no longer exists.
 */
export async function ensureLoaded(roomId: string, messageId: string): Promise<boolean> {
  const has = (): boolean => !!messageById(useMessages.getState(), roomId, messageId);
  if (has()) return true;
  try {
    const after = await listPage(roomId, { after: messageId, limit: 25 });
    const first = after.messages[0];
    const before = await listPage(roomId, { ...(first ? { before: first.id } : {}), limit: first ? 26 : PAGE });
    const asc = [...before.messages].reverse().concat(after.messages);
    if (!asc.some((m) => m.id === messageId)) {
      useMessages.getState().markGone(messageId);
      return false;
    }
    useMessages.getState().setWindow(roomId, asc, before.hasMore, after.hasMore);
    return true;
  } catch (e) {
    log.warn('jump failed', e);
    toast.fail(e, t('err.ctx.loadMessage'));
    return false;
  }
}

/** Resolves true once `ok()` holds (polled every 50 ms; only while a jump waits), false after `ms`. */
async function waitFor(ok: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

/**
 * Like ensureLoaded, but keeps the window contiguous with the newest message: pages upwards from
 * the present until `messageId` is loaded (≤ `maxPages`). For feeds without «load newer» — a
 * task's activity (a search hit in its comments, ADR-0062 §4). False when it was not reached.
 */
export async function revealOlder(roomId: string, messageId: string, maxPages = 20): Promise<boolean> {
  const st = (): ReturnType<typeof useMessages.getState>['rooms'][string] | undefined => useMessages.getState().rooms[roomId];
  const has = (): boolean => !!findMessage(roomId, messageId);
  void openRoom(roomId);
  if (!(await waitFor(() => !!st()?.loaded || !!st()?.error, 15_000))) return has();
  for (let i = 0; i < maxPages && !has(); i++) {
    if (!st()?.hasMoreBefore) break;
    if (!(await waitFor(() => !loads.has(roomId), 15_000))) break;
    await loadOlder(roomId);
  }
  return has();
}

/**
 * After a fresh IDENTIFY (server deploy → INVALID_SESSION{resumable:false}) missed events are
 * not replayed: refetch the newest page of every loaded room and merge it in place (no flicker).
 */
export async function resyncLoadedRooms(): Promise<void> {
  const loaded = Object.entries(useMessages.getState().rooms).filter(([, r]) => r.loaded && !r.hasMoreAfter);
  await Promise.all(
    loaded.map(async ([roomId]) => {
      try {
        const res = await listPage(roomId, { limit: PAGE });
        useMessages.getState().resyncLatest(roomId, res.messages, res.hasMore);
      } catch (e) {
        log.warn('resync failed', roomId, e);
      }
    }),
  );
}

/** Back to the newest messages after browsing an older window. */
export async function loadPresent(roomId: string): Promise<void> {
  const st = useMessages.getState().rooms[roomId];
  if (!st?.hasMoreAfter) return;
  try {
    const res = await listPage(roomId, { limit: PAGE });
    useMessages.getState().setWindow(roomId, [...res.messages].reverse(), res.hasMore, false);
  } catch (e) {
    toast.fail(e, t('err.ctx.loadMessages'), () => void loadPresent(roomId));
  }
}

// ---- reactions / pins

/**
 * Adds or removes the viewer's `emoji`. At most MAX_REACTIONS_PER_USER different emojis per
 * message (docs/09 #27): a new one past the limit is not sent, only the hint is shown; the
 * server's 409 REACTION_LIMIT (a stale view, another device) shows the same hint.
 */
export async function toggleReaction(roomId: string, m: Message, emoji: string): Promise<void> {
  // The store's copy: the caller's may be a render old. A thread's reply or root (ADR-0192) may be
  // only in the thread window; a root or a broadcast reply in both — each copy takes the change.
  const th = useThreads.getState();
  const inThread = threadOfMessage(th.byRoot, m.id);
  const cur = messageById(useMessages.getState(), roomId, m.id) ?? (inThread ? threadMessageById(th, inThread, m.id) : undefined) ?? m;
  const mine = cur.reactions.find((r) => r.emoji === emoji)?.me ?? false;
  const add = !mine;
  if (add && !canToggleReaction(cur.reactions, emoji)) {
    toast.info(t('chat.reactionLimit'));
    return;
  }
  const apply = (on: boolean): void => {
    useMessages.getState().applyReaction(roomId, m.id, emoji, on, true);
    if (inThread) useThreads.getState().applyReaction(m.id, emoji, on, true);
  };
  apply(add);
  try {
    await (add ? api.messages.addReaction(m.id, emoji) : api.messages.removeReaction(m.id, emoji));
  } catch (e) {
    apply(!add);
    if (e instanceof ApiError && e.reason === 'REACTION_LIMIT') toast.info(t('chat.reactionLimit'));
    else toast.fail(e, t('err.ctx.react'));
  }
}

/**
 * A message from a REST answer into every window that shows it: the room's (a reply outside the
 * feed never goes there) and, for a thread's reply or root, the thread's (ADR-0192).
 */
export function upsertAnswer(m: Message): void {
  useMessages.getState().upsert(m, { rest: true });
  if (m.threadRootId) useThreads.getState().upsert(m, { rest: true });
  else useThreads.getState().updateRoot(m);
}

export async function setPinned(m: Message, pin: boolean): Promise<void> {
  try {
    await (pin ? api.messages.pin(m.id) : api.messages.unpin(m.id));
    // MESSAGE_UPDATE brings pinned_at to everyone, including us.
  } catch (e) {
    toast.fail(e, t(pin ? 'err.ctx.pin' : 'err.ctx.unpin'));
  }
}

/**
 * «Скрыть превью» (docs/09 #51): author or MANAGE_MESSAGES. Optimistic; the server answers with
 * the message and fans out MESSAGE_UPDATE (no edited_at: it is not an edit). Rolls back on error.
 */
export async function setEmbedsHidden(m: Message, hidden: boolean): Promise<void> {
  const apply = (v: boolean): void => {
    const cur = messageById(useMessages.getState(), m.roomId, m.id) ?? (m.threadRootId ? threadMessageById(useThreads.getState(), m.threadRootId, m.id) : undefined) ?? m;
    if (cur.embedsHidden !== v) upsertAnswer({ ...cur, embedsHidden: v });
  };
  apply(hidden);
  try {
    const r = await api.messages.setEmbedsHidden(m.id, hidden);
    if (r.message) upsertAnswer(r.message);
  } catch (e) {
    apply(!hidden);
    toast.fail(e, hidden ? t('chat.embedHideFailed') : t('chat.embedShowFailed'));
  }
}

const pinsLoading = new Set<string>();

/**
 * Pins of a room, fetched once: afterwards MESSAGE_UPDATE / MESSAGE_DELETE keep them current
 * (stores/messages updatePins), including while the room is closed. Refetched only after a fresh
 * IDENTIFY (resyncPins: missed events are not replayed) or once the store dropped them (unload).
 */
export async function loadPins(roomId: string, force = false): Promise<void> {
  if (pinsLoading.has(roomId) || (!force && useMessages.getState().pins[roomId] !== undefined)) return;
  pinsLoading.add(roomId);
  try {
    const res = await api.messages.pins(roomId);
    useMessages.getState().setPins(roomId, res.messages);
  } catch (e) {
    log.warn('load pins failed', e);
  } finally {
    pinsLoading.delete(roomId);
  }
}

/** After a fresh IDENTIFY: refetch every room's pins we hold (see loadPins). */
export async function resyncPins(): Promise<void> {
  const held = Object.entries(useMessages.getState().pins).filter(([, p]) => p !== undefined);
  await Promise.all(held.map(([roomId]) => loadPins(roomId, true)));
}

// ---- link previews: one request per URL per session (the server caches for everyone)

const unfurlCache = new Map<string, Promise<UnfurlResponse | null>>();
// The answers already in, by URL (same keys as unfurlCache): a row the virtualised feed remounts
// draws its preview at its final height on the first render (GitHub #313, peekUnfurl).
const unfurlDone = new Map<string, UnfurlResponse | null>();
const UNFURL_CACHE_MAX = 300;

/** Pauses before the retries of a transient unfurl failure (429 / 5xx / network); a test shrinks them. */
export const unfurlRetryMs = { delays: [2000, 6000] };

// 404 is the server's «no preview» (cached there too); any other 4xx but 408 / 429 is no card either.
const isNoPreview = (e: unknown): boolean => e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 408;

/** The card, null for «no preview», undefined when the request kept failing for a transient reason. */
async function fetchUnfurl(url: string): Promise<UnfurlResponse | null | undefined> {
  for (let i = 0; ; i++) {
    try {
      const r = await api.unfurl.get(url);
      return r.title || r.description || r.imageUrl || r.task || r.board ? r : null;
    } catch (e) {
      if (isNoPreview(e)) return null;
      const delay = unfurlRetryMs.delays[i];
      if (delay === undefined) return undefined;
      await new Promise((res) => setTimeout(res, delay));
    }
  }
}

export function unfurl(url: string): Promise<UnfurlResponse | null> {
  const hit = unfurlCache.get(url);
  if (hit) return hit;
  // A bot's fresh link is asked for the moment its message lands, and the answer can be a 429 /
  // 503 / dropped request that is gone seconds later. It used to be remembered as «no preview» for
  // the whole session (CBF-176): retry, and when it still fails forget it, so the next mount of
  // the row asks again instead of reading a stale «none».
  const p: Promise<UnfurlResponse | null> = fetchUnfurl(url).then((r) => {
    // Not if the cache was cleared (sign-out, revoked rooms) or the entry evicted meanwhile.
    if (unfurlCache.get(url) === p) {
      if (r === undefined) unfurlCache.delete(url);
      else unfurlDone.set(url, r);
    }
    return r ?? null;
  });
  unfurlCache.set(url, p);
  if (unfurlCache.size > UNFURL_CACHE_MAX) {
    const oldest = unfurlCache.keys().next().value;
    if (oldest !== undefined) {
      unfurlCache.delete(oldest);
      unfurlDone.delete(oldest);
    }
  }
  return p;
}

/**
 * The preview of `url` if its answer is already in (null: there is none), undefined if not asked or
 * still on its way. A row remounted by the virtualised feed (scrolled back into its overscan) used
 * to draw no preview on its first render and the card a render later, even with the answer cached:
 * every remount grew the row after Virtuoso had measured it, which restarted Virtuoso's scroll to
 * the bottom while opening a room — a room of links never settled and stayed hidden (GitHub #313).
 */
export function peekUnfurl(url: string): UnfurlResponse | null | undefined {
  return unfurlDone.get(url);
}

export interface OutgoingFile {
  file: Blob;
  name: string;
  previewUrl?: string;
  /** A voice message (docs/09 #43): uploaded with its duration and waveform. */
  voice?: VoiceMeta;
}

function newNonce(): string {
  return crypto.randomUUID();
}

/** Where an attachment of this room goes: a task comment → its board (ADR-0042), else uploadPath. */
function attachmentPath(workspaceId: string, roomId: string): string {
  const b = useBoards.getState();
  const taskId = b.roomTask[roomId];
  const boardId = taskId ? b.tasks[taskId]?.boardId : undefined;
  return boardId ? `/api/boards/${boardId}/files` : uploadPath(workspaceId, roomId);
}

/**
 * Optimistic send: shows the message immediately (pending), uploads files
 * with progress, then POSTs with a `nonce` — retries are idempotent on the
 * server (docs/04, "Сообщения: порядок и идемпотентность").
 */
/** A reply in a thread (ADR-0192): its root and «Также отправить в комнату / ЛС». */
export interface ThreadSend {
  rootId: string;
  broadcast: boolean;
}

/**
 * Where an optimistic message lives until the server answers: the room's window, or for a thread
 * reply the thread's (a broadcast reply reaches the room by the server's answer and MESSAGE_CREATE).
 */
export interface PendingTarget {
  find: (key: string) => ChatMessage | undefined;
  add: (c: ChatMessage) => void;
  patch: (key: string, patch: Partial<ChatMessage>) => void;
  drop: (key: string) => void;
  /** The server's message: into the windows, the room's marker moved for a feed message. */
  sent: (m: Message) => void;
}

export function pendingTarget(roomId: string, threadRootId = ''): PendingTarget {
  if (threadRootId) {
    const th = (): ReturnType<typeof useThreads.getState> => useThreads.getState();
    return {
      find: (key) => findByKey(th().byRoot[threadRootId]?.items ?? [], key),
      add: (c) => th().addPending(threadRootId, c),
      patch: (key, p) => th().patchPending(threadRootId, key, p),
      drop: (key) => th().dropPending(threadRootId, key),
      sent: (m) => {
        th().upsert(m, { rest: true });
        // A broadcast reply is a feed message: the room shows it and it is read (my own).
        if (m.threadBroadcast) {
          useMessages.getState().upsert(m, { rest: true });
          useRooms.getState().setLastMessage(roomId, m.id);
          useRooms.getState().setRead(roomId, m.id);
        }
      },
    };
  }
  const st = (): ReturnType<typeof useMessages.getState> => useMessages.getState();
  return {
    find: (key) => findMessage(roomId, key),
    add: (c) => st().addPending(roomId, c),
    patch: (key, p) => st().patchPending(roomId, key, p),
    drop: (key) => st().dropPending(roomId, key),
    sent: (m) => {
      st().upsert(m, { rest: true });
      useRooms.getState().setLastMessage(roomId, m.id);
      useRooms.getState().setRead(roomId, m.id);
    },
  };
}

export async function sendMessage(
  workspaceId: string,
  roomId: string,
  content: string,
  files: OutgoingFile[],
  replyToId: string | undefined,
  nonce = newNonce(),
  thread?: ThreadSend,
): Promise<void> {
  const key = `local:${nonce}`;
  const target = pendingTarget(roomId, thread?.rootId);
  const uploads: PendingUpload[] = files.map((f, i) => ({
    key: `${nonce}:${i}`,
    name: f.name,
    size: f.file.size,
    progress: 0,
    ...(f.previewUrl ? { previewUrl: f.previewUrl } : {}),
  }));
  const msg = create(MessageSchema, {
    id: '',
    roomId,
    authorId: myUserId(),
    content,
    nonce,
    replyToId: replyToId ?? '',
    createdAt: timestampNow(),
    threadRootId: thread?.rootId ?? '',
    threadBroadcast: !!thread?.broadcast,
  });
  const existing = target.find(key);
  if (existing) target.patch(key, { status: 'pending', uploads, error: '', final: false });
  else target.add({ key, msg, status: 'pending', uploads } satisfies ChatMessage);

  try {
    // A file above the known limit is refused here, not after uploading it (CBF-191).
    for (const f of files) {
      const big = tooLargeError(workspaceId, f.file.size);
      if (big) throw big;
    }
    const metas: FileMeta[] = [];
    const handles: UploadHandle[] = [];
    for (const [i, f] of files.entries()) {
      const path = attachmentPath(workspaceId, roomId) + (f.voice ? voiceQuery(f.voice) : '');
      // HEIC (iPhone photos) → JPEG `.jpg` that every client shows (docs/02 «Изображения»).
      const out = f.voice ? { blob: f.file, name: f.name } : await attachmentFile(f.file, f.name);
      if (out.blob !== f.file) {
        const cur = target.find(key);
        if (cur?.uploads) {
          target.patch(key, {
            uploads: cur.uploads.map((u, j) => (j === i ? { ...u, name: out.name, size: out.blob.size } : u)),
          });
        }
      }
      const h = uploadFile(path, out.blob, out.name, (p) => {
        const cur = target.find(key);
        if (!cur?.uploads) return;
        target.patch(key, {
          uploads: cur.uploads.map((u, j) => (j === i ? { ...u, progress: p } : u)),
        });
      });
      handles.push(h);
      metas.push(await h.promise);
    }
    const res = await api.messages.create(roomId, {
      content,
      attachmentIds: metas.map((m) => m.id),
      replyToId: replyToId ?? '',
      nonce,
      ...(thread ? { threadRootId: thread.rootId, threadBroadcast: thread.broadcast } : {}),
    });
    if (res.message) target.sent(res.message);
    failedFiles.delete(key);
  } catch (e) {
    log.warn('send failed', e);
    // «Повторить» uploads the same files again; a file too large for the limit cannot succeed.
    if (files.length > 0) failedFiles.set(key, files);
    target.patch(key, { status: 'failed', error: errText(e), final: fileTooLarge(e) });
    // 413 FILE_QUOTA_EXCEEDED: how full the storage is, and «Связаться» when the plan is the cause (ADR-0024).
    reportPlanError(e, workspaceId);
  }
}

/** The files of failed messages by message key, for «Повторить» (the store keeps only names and sizes). */
const failedFiles = new Map<string, OutgoingFile[]>();

/** «Удалить» on a failed message: it goes, and so do its files kept for a retry. */
export function dropFailed(roomId: string, key: string, threadRootId = ''): void {
  failedFiles.delete(key);
  pendingTarget(roomId, threadRootId).drop(key);
}

/** Retry keeps the same nonce, so the server never creates a duplicate; it uploads the same files again. */
export function retrySend(workspaceId: string, roomId: string, c: ChatMessage, files: OutgoingFile[] = failedFiles.get(c.key) ?? []): Promise<void> {
  // A thread reply (ADR-0192) carries its root and the broadcast choice in the optimistic copy.
  const thread = c.msg.threadRootId ? { rootId: c.msg.threadRootId, broadcast: c.msg.threadBroadcast } : undefined;
  if (c.msg.sticker) return sendSticker(workspaceId, roomId, c.msg.sticker, c.msg.replyToId || undefined, c.msg.nonce, thread);
  return sendMessage(workspaceId, roomId, c.msg.content, files, c.msg.replyToId || undefined, c.msg.nonce, thread);
}

export async function editMessage(id: string, content: string): Promise<void> {
  try {
    const r = await api.messages.update(id, content);
    if (r.message) upsertAnswer(r.message);
  } catch (e) {
    toast.fail(e, t('err.ctx.edit'));
  }
}

/**
 * Deletes a message. A thread's reply goes from its window (THREAD_MESSAGE_DELETE confirms); the
 * root of a live thread stays as its placeholder (MESSAGE_DELETE with `thread_kept`, ADR-0192 §1).
 */
export async function deleteMessage(roomId: string, id: string, threadRootId = ''): Promise<void> {
  try {
    await api.messages.remove(id);
    if (threadRootId) {
      useThreads.getState().remove(threadRootId, id);
      useMessages.getState().markGone(id);
    }
    const row = messageById(useMessages.getState(), roomId, id);
    const root = row ?? (useThreads.getState().byRoot[id]?.root || undefined);
    if (root?.thread) {
      useMessages.getState().tombstone(roomId, id);
      useThreads.getState().tombstoneRoot(id);
    } else useMessages.getState().remove(roomId, id);
  } catch (e) {
    toast.fail(e, t('err.ctx.delete'));
  }
}

// ---- read state: move the marker forward when the newest message is on screen ----

const readTimers = new Map<string, number>();
/** Per room: the markers the server has (sent) and the ones waiting for the debounce (ADR-0140). */
const sentRead = new Map<string, Marks>();
const pendingRead = new Map<string, Marks>();

/**
 * Moves the room's read marker to `messageId` (local at once, the server after 600 ms of quiet).
 * `seen` (ADR-0140): the message is on screen right now — the feed's bottom, a card's last
 * comment — and also moves the seen marker behind the others' ✓✓; «mark as read» actions omit it.
 */
export function markRead(roomId: string, messageId: string, seen = false): void {
  if (!messageId || messageId.startsWith('local:')) return;
  useRooms.getState().setRead(roomId, messageId);
  const pending = addMark(pendingRead.get(roomId) ?? NO_MARKS, messageId, seen);
  if (!planFlush(sentRead.get(roomId) ?? NO_MARKS, pending).length) return;
  pendingRead.set(roomId, pending);
  const t = readTimers.get(roomId);
  if (t) window.clearTimeout(t);
  readTimers.set(
    roomId,
    window.setTimeout(() => {
      readTimers.delete(roomId);
      const p = pendingRead.get(roomId) ?? NO_MARKS;
      const sent = sentRead.get(roomId) ?? NO_MARKS;
      pendingRead.delete(roomId);
      sentRead.set(roomId, afterFlush(sent, p));
      void (async () => {
        for (const r of planFlush(sent, p)) await api.messages.markRead(roomId, r.messageId, r.seen);
      })().catch((e: unknown) => log.warn('mark read failed', e));
    }, 600),
  );
}

// ---- typing: at most one TYPING per 3 s per room (server rate limit 1/3 s) ----

const lastTyping = new Map<string, number>();

/** `threadRootId` (ADR-0192): typing in that thread — its own 3 s budget, like the server's key. */
export function notifyTyping(roomId: string, threadRootId = ''): void {
  const now = Date.now();
  const key = threadRootId ? `${roomId}:${threadRootId}` : roomId;
  if (now - (lastTyping.get(key) ?? 0) < 3000) return;
  lastTyping.set(key, now);
  sendTyping(roomId, threadRootId);
}

export function resetChatCaches(): void {
  loads.clear();
  newerLoading.clear();
  pinsLoading.clear();
  unfurlCache.clear();
  unfurlDone.clear();
  sentRead.clear();
  pendingRead.clear();
  lastTyping.clear();
  for (const t of readTimers.values()) window.clearTimeout(t);
  readTimers.clear();
}

/** Drop only the revoked workspace room windows and their pending read/typing work. */
export function clearChatRooms(ids: ReadonlySet<string>): void {
  for (const id of ids) {
    loads.delete(id);
    newerLoading.delete(id);
    pinsLoading.delete(id);
    sentRead.delete(id);
    pendingRead.delete(id);
    lastTyping.delete(id);
    const timer = readTimers.get(id);
    if (timer) window.clearTimeout(timer);
    readTimers.delete(id);
  }
  useThreads.getState().dropRooms(ids);
  unfurlCache.clear();
  unfurlDone.clear();
}

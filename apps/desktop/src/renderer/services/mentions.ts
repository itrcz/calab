import { create } from '@bufbuild/protobuf';
import { timestampFromMs, timestampMs } from '@bufbuild/protobuf/wkt';
import {
  NotificationLevel,
  TaskNoticeKind,
  RoomNotificationSettingsSchema,
  WorkspaceNotificationSettingsSchema,
  type Message,
  type TaskNoticeEntry,
  type WikiNoticeEntry,
} from '@calaba/protocol';
import { api } from '../lib/api/endpoints';
import { log } from '../lib/log';
import { useInbox } from '../stores/inbox';
import { personalNotice, personalUnread, primaryNotice } from '../stores/inboxUnread';
import { useWorkspaces } from '../stores/workspaces';
import { useSession } from '../stores/session';
import { openMessage, openTaskComment, openTaskDescription, openTaskHistory } from './searchNav';
import { useChatView } from '../features/chat/chatView';
import type { HistoryHint } from '../features/chat/mentionJump';
import { idAfter, useRooms, workspaceNotify, workspaceTaskLevel } from '../stores/rooms';
import { applyTasksRead, markTaskReadById, openTaskAnywhere } from './boards';
import { useBoards } from '../stores/boards';
import { toast } from '../stores/toasts';
import { t } from '../i18n';

const PAGE = 30;

/**
 * Mentions inbox history (ADR-0141): GET /api/me/mentions, GET /api/me/task-notices and GET
 * /api/me/wiki-notices (CBF-303), side by side. Without `older` it fetches the newest page of
 * each (merged with what is known, so live items and history never duplicate); `older` pages on
 * whichever list has more.
 */
export async function loadMentions(older = false): Promise<void> {
  const inbox = useInbox.getState();
  if (inbox.loading) return;
  // The oldest listed mention is the cursor; a list emptied by the ✕ (CBF-155) pages from the
  // top again — the server skips the dismissed ones.
  const before = older ? inbox.items.at(-1)?.id : undefined;
  const noticesBefore = older ? inbox.noticesCursor : undefined;
  const wikiBefore = older ? inbox.wikiCursor : undefined;
  const mentions = !older || inbox.hasMore;
  const notices = !older || (inbox.noticesHasMore && !!noticesBefore);
  const wiki = !older || (inbox.wikiHasMore && !!wikiBefore);
  if (!mentions && !notices && !wiki) return;
  inbox.setLoading(true);
  const [m, n, w] = await Promise.allSettled([
    // ADR-0192 §6 (S5): mentions in replies outside the feed come only with `threads=1`, and only
    // while threads are on (READY.threads_enabled) — the client has no way to open them otherwise.
    mentions ? api.me.mentions({ limit: PAGE, ...(before ? { before } : {}), ...(useSession.getState().threadsEnabled ? { threads: 1 as const } : {}) }) : null,
    notices ? api.me.taskNotices({ limit: PAGE, ...(noticesBefore ? { before: noticesBefore } : {}) }) : null,
    wiki ? api.me.wikiNotices({ limit: PAGE, ...(wikiBefore ? { before: wikiBefore } : {}) }) : null,
  ]);
  const s = useInbox.getState();
  // The notices first: addPage marks the inbox loaded, and a first page sets both «has more».
  if (n.status === 'fulfilled' && n.value) s.addNotices(n.value.entries, n.value.hasMore, older, n.value.nextBefore);
  else if (n.status === 'rejected') log.warn('load task notices failed', n.reason);
  if (w.status === 'fulfilled' && w.value) s.addWiki(w.value.entries, w.value.hasMore, older, w.value.nextBefore);
  else if (w.status === 'rejected') log.warn('load wiki notices failed', w.reason);
  // The list only: badges come from the server-counted read states (READY mention_count), not
  // from this history — seeding them from it badged the open room (review N7).
  if (m.status === 'fulfilled' && m.value) s.addPage(m.value.messages, m.value.hasMore, older);
  else if (m.status === 'rejected') log.warn('load mentions failed', m.reason);
  if (!useInbox.getState().loaded) useInbox.getState().addPage([], false, false);
  useInbox.getState().setLoading(false);
}

/** A wiki notice that just arrived (WIKI_PAGE_NOTICE): it enters the inbox live. */
export function addLiveWikiNotice(e: WikiNoticeEntry): void {
  useInbox.getState().addLiveWiki(e);
}

/**
 * Wiki pages read (CBF-303): opening a page (services/wiki markPageRead) or «Прочитать всё».
 * Optimistic here; the server's answer is the truth (INBOX_READ repeats it to my sessions).
 */
export function applyWikiRead(pageIds: readonly string[] | 'all'): void {
  useInbox.getState().readWiki(pageIds);
}

/** Moves the room's read marker forward to `messageId` (local + server; markers never go back). */
/**
 * Opens an inbox mention. A reply outside the feed (`threadRootId` without `threadBroadcast`,
 * ADR-0192) opens its room with the thread's panel on it — the thread's marker reads it (the room's
 * marker never stops on such a reply: the server answers 422). Any other: the room's marker moves
 * to it and the chat jumps there. Either way the message itself is shown and highlighted, with
 * «К упоминанию» once scrolled away (CBF-322).
 */
export function openInboxMention(m: Pick<Message, 'id' | 'roomId' | 'threadRootId' | 'threadBroadcast'>): void {
  if (m.threadRootId && !m.threadBroadcast) {
    openMessage(m.roomId, m.id, m.threadRootId, { mention: true });
    return;
  }
  markReadUpTo(m.roomId, m.id);
  openMessage(m.roomId, m.id, '', { mention: true });
}

/**
 * Where a task row of the inbox leads (CBF-322): a comment (`id` its message), a history entry
 * (`id` the entry, "" when the server kept none) or the description (a mention there); `at` null —
 * the task itself.
 */
export type NoticeTarget = {
  taskId: string;
  workspaceId: string;
  boardId: string;
  at: 'comment' | 'history' | 'description' | null;
  id: string;
  /** A history entry: what finds it without its id (CBF-332). */
  hint?: HistoryHint;
};

/**
 * Notices about a change the history keeps an entry of (the server fills `activityId` for them
 * since migration 00201), with the journal kinds of that entry (an assignee added with a new task
 * is in its "created" entry; server: noticeActivity in internal/boards/notify.go).
 */
const HISTORY_KINDS: ReadonlyMap<TaskNoticeKind, readonly string[]> = new Map([
  [TaskNoticeKind.STATUS, ['status']],
  [TaskNoticeKind.ASSIGNED, ['assignees', 'created']],
  [TaskNoticeKind.UNASSIGNED, ['assignees']],
]);

/** A bot account (its notices are never personal, CBF-331); a flag that never changes, so read once. */
export function isBotUser(userId: string): boolean {
  return !!useWorkspaces.getState().users[userId]?.isBot;
}

/**
 * A task's row lists its notices newest first (ADR-0176): the click shows `group[at]` — the row's
 * notice (primaryNotice, CBF-331). A comment or a mention in a comment carries the comment's
 * message id; a mention without one is in the description (the server sends MENTIONED only for those two); a status or assignee change
 * leads to its history entry (`activityId`, also for any other notice that carries one). The
 * rest (a due date, a rule…) open the task.
 */
export function noticeTarget(group: readonly TaskNoticeEntry[], at = 0): NoticeTarget | null {
  const e = group[at];
  if (!e) return null;
  const n = e.notice;
  const to = { taskId: e.taskId, workspaceId: e.workspaceId, boardId: e.boardId };
  if (n && (n.kind === TaskNoticeKind.COMMENT || n.kind === TaskNoticeKind.MENTIONED) && n.messageId) return { ...to, at: 'comment', id: n.messageId };
  if (n?.kind === TaskNoticeKind.MENTIONED) return { ...to, at: 'description', id: '' };
  if (n && (n.activityId || HISTORY_KINDS.has(n.kind))) {
    const hint: HistoryHint = { kinds: HISTORY_KINDS.get(n.kind) ?? [], actorId: n.actorId, ruleId: n.ruleId, at: e.createdAt ? timestampMs(e.createdAt) : 0 };
    return { ...to, at: 'history', id: n.activityId, hint };
  }
  return { ...to, at: null, id: '' };
}

/**
 * Opens an inbox task row (not Ctrl/⌘ — that is a background tab), CBF-322 — at the row's notice
 * (primaryNotice, CBF-331; opening a personal one reads it, and the task's other owed personal
 * ones stay owed although opening reads the task: the next click takes the next one): a comment's
 * notice opens the task on «Комментарии» at that comment, a status / assignee one on «История» at its
 * entry, a mention in the description at the mention — highlighted, with «К упоминанию»; any
 * other notice opens the task as before. Either way a jump still loading elsewhere is dropped.
 */
export function openInboxNotice(group: readonly TaskNoticeEntry[]): void {
  const inbox = useInbox.getState();
  const reads = { seen: inbox.personalSeen, kept: inbox.personalKept };
  const i = primaryNotice(group, reads, isBotUser);
  const to = noticeTarget(group, i);
  if (!to) return;
  const e = group[i] as TaskNoticeEntry;
  if (personalNotice(e, isBotUser) && personalUnread(e, reads)) {
    const owed = group.filter((x) => x !== e && personalNotice(x, isBotUser) && personalUnread(x, reads)).map((x) => x.id);
    inbox.openedPersonal(e.id, owed);
  }
  const seq = useChatView.getState().cancelJumps();
  const me = useSession.getState().me?.user?.id ?? '';
  if (to.at === 'comment') void openTaskComment(to.taskId, to.id, seq, true);
  else if (to.at === 'history') void openTaskHistory(to.taskId, to.id, seq, to.hint);
  else if (to.at === 'description' && me) void openTaskDescription(to.taskId, me, seq);
  else openTaskAnywhere({ id: to.taskId, workspaceId: to.workspaceId, boardId: to.boardId });
}

export function markReadUpTo(roomId: string, messageId: string): void {
  useRooms.getState().setRead(roomId, messageId);
  void api.messages.markRead(roomId, messageId).catch(() => undefined);
}

/**
 * «Прочитать всё» for tasks (ADR-0176): every unread task of mine becomes read on the server,
 * closed ones too (the popover moves the rooms' markers for the chat mentions). Optimistic for
 * what this client knows; a refusal shows a toast and reloads the newest notices (server truth).
 */
export async function readAllInboxTasks(): Promise<void> {
  const ids = new Set(Object.keys(useBoards.getState().unread));
  for (const e of useInbox.getState().notices) if (e.unread) ids.add(e.taskId);
  applyTasksRead([...ids]);
  useInbox.getState().readTasks('all');
  useInbox.getState().dropKept('all');
  useInbox.getState().readWiki('all'); // CBF-303: the wiki notices read with the tasks
  try {
    const r = await api.me.readInbox({ all: true });
    applyTasksRead(r.taskIds);
  } catch (e) {
    toast.fail(e, t('shell.inboxReadFailed'));
    void loadMentions();
  }
}

/** An inbox card the ✕ removes: a chat mention, a task's row (all of its notices listed, ADR-0176), or a wiki page's row (CBF-303). */
export type InboxDismissTarget = { m: Message } | { group: readonly TaskNoticeEntry[] } | { pages: readonly WikiNoticeEntry[] };

/**
 * The ✕ on an «Упоминания» card (CBF-155, ADR-0163): optimistic removal, rolled back with a
 * toast when the server refuses. Dismissing reads the item too: an unread mention moves its
 * room's marker up to it (as opening it does), a task's row clears the task's unread mark and
 * hides all of its listed notices (≤ 100, the server's cap). The other devices drop them on
 * INBOX_DISMISS.
 */
export async function dismissInboxItem(target: InboxDismissTarget): Promise<void> {
  const inbox = useInbox.getState();
  let ids: string[];
  if ('m' in target) {
    const m = target.m;
    // A reply outside the feed (ADR-0192) is never a room read marker (the server says 422).
    if ((!m.threadRootId || m.threadBroadcast) && idAfter(m.id, useRooms.getState().readState[m.roomId])) markReadUpTo(m.roomId, m.id);
    ids = [m.id];
  } else if ('group' in target) {
    const first = target.group[0];
    if (!first) return;
    markTaskReadById(first.taskId);
    ids = target.group.slice(0, 100).map((e) => e.id);
  } else {
    const first = target.pages[0];
    if (!first) return;
    ids = target.pages.slice(0, 100).map((e) => e.id);
  }
  inbox.dismiss(ids);
  try {
    await api.me.dismissInbox('m' in target ? { messageIds: ids } : 'group' in target ? { noticeIds: ids } : { wikiNoticeIds: ids });
  } catch (e) {
    useInbox.getState().undismiss('m' in target ? [target.m] : [], 'group' in target ? [...target.group] : [], 'pages' in target ? [...target.pages] : []);
    toast.fail(e, t('shell.inboxDismissFailed'));
  }
}

/**
 * Room notification settings (docs/05, «Уведомления»): optimistic, rolled back when the server
 * refuses. `mutedUntil` null = not muted; level INHERIT without a mute = the default.
 */
export async function setRoomNotifications(roomId: string, level: NotificationLevel, mutedUntil: number | null): Promise<void> {
  const rooms = useRooms.getState();
  const prev = rooms.notify[roomId];
  const next = create(RoomNotificationSettingsSchema, {
    roomId,
    level,
    ...(mutedUntil ? { mutedUntil: timestampFromMs(mutedUntil) } : {}),
  });
  rooms.setNotify(next);
  try {
    const res = await api.rooms.setNotifications(roomId, {
      level,
      ...(mutedUntil ? { mutedUntil: timestampFromMs(mutedUntil) } : {}),
    });
    if (res.settings) useRooms.getState().setNotify(res.settings);
  } catch (e) {
    log.warn('room notifications failed', e);
    useRooms.getState().setNotify(prev ?? create(RoomNotificationSettingsSchema, { roomId, level: NotificationLevel.INHERIT }));
    toast.error(t('chat.notifyFailed'));
  }
}

/**
 * Workspace notification settings (docs/09 item 22): the level of its rooms left at «Как в
 * пространстве», and a mute of the whole workspace. Optimistic like the room ones; level
 * MENTIONS without a mute = the default.
 */
export async function setWorkspaceNotifications(workspaceId: string, level: NotificationLevel, mutedUntil: number | null): Promise<void> {
  const rooms = useRooms.getState();
  const prev = rooms.wsNotify[workspaceId];
  const muted = mutedUntil ? { mutedUntil: timestampFromMs(mutedUntil) } : {};
  rooms.setWsNotify(create(WorkspaceNotificationSettingsSchema, { workspaceId, level, ...muted, taskLevel: prev?.taskLevel ?? NotificationLevel.UNSPECIFIED }));
  try {
    const res = await api.workspaces.setNotifications(workspaceId, { level, ...muted });
    if (res.settings) useRooms.getState().setWsNotify(res.settings);
  } catch (e) {
    log.warn('workspace notifications failed', e);
    useRooms.getState().setWsNotify(prev ?? create(WorkspaceNotificationSettingsSchema, { workspaceId, level: NotificationLevel.MENTIONS }));
    toast.error(t('chat.notifyFailed'));
  }
}

/**
 * The workspace's «Задачи» notifications (ADR-0042 §4): ALL | MENTIONS (assigned to me, @me) |
 * NONE. Sent with the current level and mute (the PUT replaces the whole setting). Optimistic.
 */
export async function setWorkspaceTaskLevel(workspaceId: string, taskLevel: NotificationLevel): Promise<void> {
  const rooms = useRooms.getState();
  const prev = rooms.wsNotify[workspaceId];
  const n = workspaceNotify(prev);
  const muted = n.mutedUntil ? { mutedUntil: timestampFromMs(n.mutedUntil) } : {};
  rooms.setWsNotify(create(WorkspaceNotificationSettingsSchema, { workspaceId, level: n.level, ...muted, taskLevel }));
  try {
    const res = await api.workspaces.setNotifications(workspaceId, { level: n.level, ...muted, taskLevel });
    if (res.settings) useRooms.getState().setWsNotify(res.settings);
  } catch (e) {
    log.warn('workspace task notifications failed', e);
    useRooms.getState().setWsNotify(prev ?? create(WorkspaceNotificationSettingsSchema, { workspaceId, level: NotificationLevel.MENTIONS }));
    toast.error(t('chat.notifyFailed'));
  }
}

/**
 * The workspace's «Вики» notifications (CBF-303): ALL (page changes of my subscriptions and
 * «вас подписали») | MENTIONS (only «вас подписали») | NONE. The same PUT as the task level.
 */
export async function setWorkspaceWikiLevel(workspaceId: string, wikiLevel: NotificationLevel): Promise<void> {
  const rooms = useRooms.getState();
  const prev = rooms.wsNotify[workspaceId];
  const n = workspaceNotify(prev);
  const task = workspaceTaskLevel(prev);
  const muted = n.mutedUntil ? { mutedUntil: timestampFromMs(n.mutedUntil) } : {};
  rooms.setWsNotify(create(WorkspaceNotificationSettingsSchema, { workspaceId, level: n.level, ...muted, taskLevel: task, wikiLevel }));
  try {
    const res = await api.workspaces.setNotifications(workspaceId, { level: n.level, ...muted, taskLevel: task, wikiLevel });
    if (res.settings) useRooms.getState().setWsNotify(res.settings);
  } catch (e) {
    log.warn('workspace wiki notifications failed', e);
    useRooms.getState().setWsNotify(prev ?? create(WorkspaceNotificationSettingsSchema, { workspaceId, level: NotificationLevel.MENTIONS }));
    toast.error(t('chat.notifyFailed'));
  }
}

import { timestampMs } from '@bufbuild/protobuf/wkt';
import { RoomType, type SearchFileRef, type SearchHit, type SearchTranscriptRef, type Task } from '@calaba/protocol';
import { t } from '../i18n';
import { isLatestJump, useChatView } from '../features/chat/chatView';
import { descriptionScope, historyScope, type HistoryHint } from '../features/chat/mentionJump';
import { useBoards } from '../stores/boards';
import { HOME } from '../stores/dms';
import { useRooms } from '../stores/rooms';
import { useSession } from '../stores/session';
import { toast } from '../stores/toasts';
import { threadDraftKey, useUi } from '../stores/ui';
import { isMobileNow } from '../lib/mobile';
import { loadTask, openTaskAnywhere } from './boards';
import { openInTab, wantsTab, type TabClickEvent } from './taskTab';
import { WEB_BUILD, openInBrowserTab, taskPath } from '../lib/newTab';
import { openEventOccurrence } from './calendar';
import { openCanvasHit } from './canvas';
import { openDiskHit } from './disk';
import { openThread } from './threads';
import { openWikiHit } from './wiki';

/**
 * Ctrl/⌘ on a task or a task comment hit: the task as a background tab, the search stays where it
 * is. True when it did; other hits ignore the key (and the phone has no tabs): `openHit` then.
 */
export function openHitInTab(h: SearchHit, e: TabClickEvent): boolean {
  const r = h.ref;
  if (!wantsTab(e)) return false;
  // The web build: the browser's own new tab at the task's address (CBF-249), like a card.
  const key = hitTaskKey(h);
  if (WEB_BUILD && key) openInBrowserTab(taskPath(key));
  else if (r.case === 'task') openInTab(r.value.taskId, h.workspaceId, r.value.boardId);
  else if (r.case === 'taskComment') void openTaskTab(r.value.taskId);
  else return false;
  return true;
}

/** The `KEY-N` of a task or task comment hit ('' for other hits): its `/t/<KEY-N>` address. */
export function hitTaskKey(h: SearchHit): string {
  const r = h.ref;
  return r.case === 'task' ? r.value.key : r.case === 'taskComment' ? r.value.taskKey : '';
}

/**
 * Where a search hit leads (ADR-0062 §4): a message — its room, scrolled to it; a task comment —
 * the task's panel scrolled to the comment; a task — its panel; an event — its card on the
 * matched occurrence; a file — the image viewer with «Показать в чате» (other files: the message
 * carrying it); a note — the shelf, scrolled to it; a transcript — the recording's transcript at
 * the segment; a remark of a recorded conversation — «Переговоры» on it; a wiki page — the wiki on that page; a canvas — the Canvas section on it (a folder: its path expanded in the tree); a Disk item — the Disk at its folder with it
 * selected (services/disk.ts openDiskHit). Nothing here writes a feed store: the target view
 * loads what it needs.
 */
export function openHit(h: SearchHit): void {
  const r = h.ref;
  switch (r.case) {
    case 'message':
      openMessage(r.value.roomId, r.value.messageId, r.value.threadRootId);
      return;
    case 'note':
      openMessage(r.value.roomId, r.value.messageId);
      return;
    case 'taskComment':
      // The last jump wins (CBF-322), as for a message.
      void openTaskComment(r.value.taskId, r.value.messageId, useChatView.getState().cancelJumps());
      return;
    case 'task':
      openTaskAnywhere({ id: r.value.taskId, workspaceId: h.workspaceId, boardId: r.value.boardId });
      return;
    case 'event':
      void openEventOccurrence(r.value.eventId, r.value.occurrenceStart ? timestampMs(r.value.occurrenceStart) : h.at ? timestampMs(h.at) : Date.now());
      return;
    case 'file':
      openFile(r.value, h.title);
      return;
    case 'transcript':
      openTranscript(r.value, h.at ? timestampMs(h.at) : Date.now());
      return;
    case 'conversation':
      // «Переговоры» of its room (ADR-0181 §5.6) on the conversation, the remark highlighted.
      useUi.getState().openDialog({ kind: 'conversations', workspaceId: h.workspaceId, roomId: r.value.roomId, conversationId: r.value.conversationId, remarkId: r.value.remarkId });
      return;
    case 'wiki':
      openWikiHit(h.workspaceId, r.value.pageId);
      return;
    case 'canvas':
      void openCanvasHit(h.workspaceId, r.value);
      return;
    case 'disk':
      void openDiskHit(h.workspaceId, r.value);
      return;
  }
}

/**
 * A message of any room: a task room's comment opens its task, a DM / notes shelf opens in «Личные».
 * A reply outside the feed (`threadRootId`, ADR-0192 §6) opens the room with its thread's panel on
 * it — `openThread`, which leaves the search panel's `seq` alone (the results stay under the thread
 * and come back when it closes).
 *
 * The last call wins (CBF-322): it makes every jump still loading stale. `mention` (the mentions
 * list): the feed offers «К упоминанию» once it landed, and the room list scrolls to the room
 * (its category expanded) — never touching the call.
 */
export function openMessage(roomId: string, messageId: string, threadRootId = '', opts: { mention?: boolean } = {}): void {
  const seq = useChatView.getState().cancelJumps();
  const mention = !!opts.mention;
  const room = useRooms.getState().byId[roomId];
  if (room?.type === RoomType.TASK) {
    const taskId = useBoards.getState().roomTask[roomId];
    if (taskId) {
      void openTaskComment(taskId, messageId, seq, mention);
      return;
    }
  }
  if (!room) {
    toast.info(t('chat.messageGone'));
    return;
  }
  const dm = room.type === RoomType.DM || room.type === RoomType.NOTES;
  if (threadRootId && useSession.getState().threadsEnabled) {
    openThread(roomId, threadRootId, messageId);
    // The panel shows the reply itself; a mention also takes the jump (the last click wins, «К упоминанию»).
    if (mention) useChatView.getState().requestJump(threadDraftKey(roomId, threadRootId), messageId, { mention });
  } else {
    useUi.getState().openRoom(dm ? HOME : room.workspaceId, roomId);
    useChatView.getState().requestJump(roomId, messageId, { mention });
  }
  // The room list scrolls to the room, its category expanded (no flash: the message is highlighted).
  if (mention && !dm && !isMobileNow()) useUi.getState().revealRoom(room.workspaceId, roomId, { quiet: true });
}

/** A task's tab by id alone (a comment hit): loads the task when the store has not got it. */
async function openTaskTab(taskId: string): Promise<void> {
  const task = useBoards.getState().tasks[taskId] ?? (await loadTask(taskId));
  if (!task) {
    toast.info(t('boards.err.notFound'));
    return;
  }
  openInTab(task.id, task.workspaceId, task.boardId);
}

/**
 * A task's comment: the task opens on «Комментарии» and its activity (features/boards/TaskPanel.tsx)
 * takes the jump. `seq` (cancelJumps): a task still loading when another jump was asked is dropped.
 */
export async function openTaskComment(taskId: string, messageId: string, seq: number, mention = false): Promise<void> {
  await openTaskAt(taskId, seq, (task) => (task.roomId ? task.roomId : null), messageId, mention);
}

/**
 * A task's history entry from the mentions list (a status / assignee notice, CBF-322): the task
 * opens on «История» (features/boards/TaskHistory.tsx pages to the entry — by its id, else by
 * `hint`: kind, actor and time, CBF-332 — or reports it gone only when the journal lacks it).
 */
export async function openTaskHistory(taskId: string, activityId: string, seq: number, hint?: HistoryHint): Promise<void> {
  await openTaskAt(taskId, seq, (task) => historyScope(task.id), activityId, true, hint);
}

/**
 * A mention of `userId` in a task's description (CBF-322): the task opens and its description
 * (DescriptionEditor in features/boards/TaskPanel.tsx) shows the first mention of the user.
 */
export async function openTaskDescription(taskId: string, userId: string, seq: number): Promise<void> {
  await openTaskAt(taskId, seq, (task) => descriptionScope(task.id), userId, true);
}

/** Loads the task if needed, opens it and asks the jump in its `scope` — unless a later jump was asked meanwhile. */
async function openTaskAt(taskId: string, seq: number, scope: (task: Task) => string | null, target: string, mention: boolean, hint?: HistoryHint): Promise<void> {
  const task = useBoards.getState().tasks[taskId] ?? (await loadTask(taskId));
  if (!isLatestJump(seq)) return;
  if (!task) {
    toast.info(t('boards.err.notFound'));
    return;
  }
  openTaskAnywhere(task);
  const s = scope(task);
  if (s) useChatView.getState().requestJump(s, target, { mention, ...(hint ? { hint } : {}) });
}

function isImage(mime: string): boolean {
  return /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(mime);
}

function openFile(f: SearchFileRef, name: string): void {
  // A file of a thread reply: the reply in its thread (the viewer's «Показать в чате» knows the feed only).
  if (!isImage(f.mime) || f.threadRootId) {
    openMessage(f.roomId, f.messageId, f.threadRootId);
    return;
  }
  useUi.getState().openDialog({
    kind: 'image',
    images: [{ fileId: f.fileId, name, width: 0, height: 0 }],
    index: 0,
    inChat: { roomId: f.roomId, messageId: f.messageId },
  });
}

function openTranscript(tr: SearchTranscriptRef, startedAt: number): void {
  const room = useRooms.getState().byId[tr.roomId];
  if (!room) {
    toast.info(t('chat.messageGone'));
    return;
  }
  const dm = room.type === RoomType.DM || room.type === RoomType.NOTES;
  useUi.getState().openRoom(dm ? HOME : room.workspaceId, room.id);
  useUi.getState().openDialog({ kind: 'transcript', roomId: tr.roomId, recordingId: tr.recordingId, messageId: tr.messageId, offsetMs: Number(tr.offsetMs), startedAt });
}

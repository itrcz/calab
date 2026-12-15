import { timestampMs } from '@bufbuild/protobuf/wkt';
import { RoomType, type Message, type Task } from '@calaba/protocol';
import { t } from '../i18n';
import { fmt } from '../lib/format';
import { fromMessageActions, meetingDescriptionFromMessage, taskDraftFromMessage, titleFromMessage, type DraftLabels, type MessageSource } from '../lib/fromMessage';
import { freebusyApi } from '../lib/calendar/freebusyApi';
import { boardForMessage } from '../features/boards/CreateTaskDialog';
import { CREATE_TASKS, hasBit } from '../features/boards/model';
import { newEvent } from '../features/calendar/actions';
import { useBoards, workspaceBoards } from '../stores/boards';
import { useBoardsUi, type TaskFromMessage } from '../stores/boardsUi';
import { dmPeer } from '../stores/dms';
import { useRooms } from '../stores/rooms';
import { myUserId } from '../stores/session';
import { isGuest, memberName, useWorkspaces } from '../stores/workspaces';
import { taskLink } from './boards';
import { calendarAvailable } from './calendar';
import { messageUrl } from './links';

/*
 * «Создать задачу» / «Назначить встречу» of the message menu (CBF-312, ADR-0195): the context of a
 * message read from the stores once, when the menu opens (never per feed row), and the two forms
 * opened prefilled. The builders are pure (lib/fromMessage.ts); the server checks everything again.
 */

interface Context {
  /** The workspace the task / meeting belongs to ('' = none: a DM with nobody to share one with). */
  workspaceId: string;
  /** A task comment: that task (its board first; no card in the chat). */
  task: Task | undefined;
  /** The message's chat is a task's comments. */
  taskRoom: boolean;
}

const createsTasks = (wsId: string): boolean => workspaceBoards(useBoards.getState().boards, wsId).some((b) => hasBit(b.permissions, CREATE_TASKS));

/** A member of the workspace who can be a watcher / an attendee: not a guest, not a bot, not me. */
function invitable(wsId: string, userId: string): boolean {
  if (!wsId || !userId || userId === myUserId()) return false;
  const st = useWorkspaces.getState();
  const m = st.byId[wsId]?.members[userId];
  return !!m && !isGuest(m) && !(m.user?.isBot ?? st.users[userId]?.isBot ?? false);
}

/**
 * A DM has no workspace (ADR-0020): the one where the peer is a member and `ok` holds — the
 * workspace of the last task made from a message first, then the sidebar's order.
 */
function dmWorkspace(peer: string, ok: (wsId: string) => boolean): string {
  const ws = useWorkspaces.getState();
  const last = useBoardsUi.getState().lastBoardWs;
  const order = last ? [last, ...ws.order.filter((id) => id !== last)] : ws.order;
  return order.find((id) => ws.byId[id] && invitable(id, peer) && ok(id)) ?? '';
}

function contextOf(roomId: string, purpose: 'task' | 'meeting'): Context {
  const room = useRooms.getState().byId[roomId];
  if (!room) return { workspaceId: '', task: undefined, taskRoom: false };
  if (room.type === RoomType.DM) {
    const ok = purpose === 'task' ? createsTasks : calendarAvailable;
    return { workspaceId: dmWorkspace(dmPeer(roomId), ok), task: undefined, taskRoom: false };
  }
  if (room.type === RoomType.TASK) {
    const task = Object.values(useBoards.getState().tasks).find((x) => x.roomId === roomId);
    return { workspaceId: room.workspaceId || task?.workspaceId || '', task, taskRoom: true };
  }
  return { workspaceId: room.workspaceId, task: undefined, taskRoom: false };
}

/** The thread a feed reply belongs to ('' = the feed: a root, a broadcast reply, a plain message). */
const threadOf = (m: Message): string => (m.threadRootId && !m.threadBroadcast ? m.threadRootId : '');

function sourceOf(m: Message, ctx: Context): MessageSource {
  const link = ctx.taskRoom ? (ctx.task ? taskLink(ctx.task.key) : '') : (messageUrl(m.roomId, m.id, threadOf(m)) ?? '');
  return {
    text: m.content,
    authorName: memberName(ctx.workspaceId || null, m.authorId),
    when: m.createdAt ? fmt.dateTime(new Date(timestampMs(m.createdAt))) : '',
    link,
    hasFiles: m.attachments.length > 0,
  };
}

function labelsOf(src: MessageSource): DraftLabels {
  return {
    link: t('boards.fromMessage.link'),
    linkFiles: t('boards.fromMessage.linkFiles'),
    untitled: t('boards.fromMessage.untitled', { name: src.authorName }),
    byline: src.when ? t('boards.fromMessage.byline', { name: src.authorName, when: src.when }) : src.authorName,
  };
}

/**
 * The two items of the menu, decided when it opens (CBF-312). `sent`: delivered; `own`: my
 * message. The workspace is resolved per item: in a DM the task's and the meeting's may differ.
 */
export function messageMenuActions(m: Message, sent: boolean, own: boolean): { task: boolean; meeting: boolean } {
  const facts = { sent, system: !!m.system || !m.authorId, own, hasText: !!m.content.trim(), hasFiles: m.attachments.length > 0 };
  const task = contextOf(m.roomId, 'task');
  const meeting = own ? null : contextOf(m.roomId, 'meeting');
  return {
    task: fromMessageActions({ ...facts, canCreateTask: !!task.workspaceId && createsTasks(task.workspaceId), canCreateEvent: false, authorInvitable: false }).task,
    meeting:
      !!meeting &&
      fromMessageActions({
        ...facts,
        canCreateTask: false,
        canCreateEvent: !!meeting.workspaceId && calendarAvailable(meeting.workspaceId),
        authorInvitable: invitable(meeting.workspaceId, m.authorId),
      }).meeting,
  };
}

/**
 * «Создать задачу»: the standard create dialog, prefilled — the board of the task whose comment it
 * is, else the last one used; the author as a watcher when they can be one; after saving, a reply
 * with the task's link in the source chat when I may write there (`canPost`; not in a task's comments).
 */
export function createTaskFromMessage(m: Message, canPost: boolean, fragment?: string): void {
  const ctx = contextOf(m.roomId, 'task');
  if (!ctx.workspaceId) return;
  const own = ctx.task ? useBoards.getState().boards[ctx.task.boardId] : undefined;
  const boardId = own && hasBit(own.permissions, CREATE_TASKS) ? own.id : boardForMessage(ctx.workspaceId);
  if (!boardId) return;
  const src = sourceOf(m, ctx);
  const draft = taskDraftFromMessage(src, labelsOf(src), fragment);
  const fromMessage: TaskFromMessage = {
    id: m.id,
    title: draft.title,
    description: draft.description,
    ...(invitable(ctx.workspaceId, m.authorId) ? { watcherId: m.authorId } : {}),
    ...(canPost && !ctx.taskRoom ? { card: { roomId: m.roomId, replyToId: m.id, threadRootId: threadOf(m), workspaceId: useRooms.getState().byId[m.roomId]?.workspaceId ?? '' } } : {}),
  };
  useBoardsUi.getState().openCreate({ boardId, fromMessage });
}

const MIN = 60_000;
/** How long the meeting form waits for the server's free slot before opening with its own default. */
const SUGGEST_WAIT = 1500;

/**
 * «Назначить встречу»: the meeting form with the author as the only attendee, the message quoted
 * with its link, 30 minutes from the nearest slot free for both (ADR-0041 suggest; the form's
 * default start when there is none or it is slow).
 */
export async function scheduleFromMessage(m: Message, fragment?: string): Promise<void> {
  const ctx = contextOf(m.roomId, 'meeting');
  if (!ctx.workspaceId || !invitable(ctx.workspaceId, m.authorId)) return;
  const src = sourceOf(m, ctx);
  const description = meetingDescriptionFromMessage(src, labelsOf(src), fragment);
  const from = Math.ceil(Date.now() / (15 * MIN)) * 15 * MIN;
  const ac = new AbortController();
  const timer = window.setTimeout(() => ac.abort(), SUGGEST_WAIT);
  const slot = await freebusyApi
    .suggest(ctx.workspaceId, { users: [myUserId(), m.authorId], durationMin: 30, from, to: from + 14 * 86_400_000, withinWorkHours: true }, ac.signal)
    .then((s) => s[0], () => undefined)
    .finally(() => window.clearTimeout(timer));
  // «Встреча: <first line>»: a default the form's title field keeps editable (and cuts to its limit).
  const about = titleFromMessage(fragment ?? m.content);
  newEvent(ctx.workspaceId, {
    ...(slot ? { start: slot.start, end: slot.start + 30 * MIN } : {}),
    ...(about ? { title: t('cal.fromMessage.title', { title: about }) } : {}),
    attendees: [m.authorId],
    description,
  });
}

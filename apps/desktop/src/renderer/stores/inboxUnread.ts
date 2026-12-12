import type { Message, Room, TaskNoticeEntry, WikiNoticeEntry } from '@calaba/protocol';
import { isDm } from './dms';
import { idAfter } from './rooms';

/**
 * «Read» for the mentions inbox is derived from the per-room read marker the client already
 * keeps (READY read_states, READ_STATE_UPDATE, own reads): a mention is unread while its
 * message id is after the room's marker. No extra server state.
 */
interface InboxSlice {
  items: ReadonlyArray<{ id: string; roomId: string }>;
  loaded: boolean;
  hasMore: boolean;
}

/** Inbox items (newest first) of known non-DM rooms still after the room's read marker. */
export function unreadInboxItems<T extends { id: string; roomId: string }>(
  items: ReadonlyArray<T>,
  readState: Record<string, string>,
  known: (roomId: string) => boolean = () => true,
): T[] {
  return items.filter((m) => known(m.roomId) && idAfter(m.id, readState[m.roomId]));
}

/**
 * Title bar badge. Per room the loaded history is exact when it reaches back to the room's
 * read marker (or the whole history is loaded); otherwise older unread mentions may exist
 * that are not loaded, so the server-counted `mentions` (READY, kept live) is the floor.
 * DMs are never in the inbox (ADR-0020).
 */
export function inboxBadgeCount(
  inbox: InboxSlice,
  readState: Record<string, string>,
  mentions: Record<string, number>,
  byId: Record<string, Room>,
): number {
  const known = (id: string): boolean => !!byId[id] && !isDm(byId[id]);
  const perRoom: Record<string, number> = {};
  if (inbox.loaded) for (const m of unreadInboxItems(inbox.items, readState, known)) perRoom[m.roomId] = (perRoom[m.roomId] ?? 0) + 1;
  const oldest = inbox.items.at(-1)?.id;
  let total = 0;
  const rooms = new Set([...Object.keys(perRoom), ...Object.keys(mentions)]);
  for (const id of rooms) {
    if (!known(id)) continue;
    const fromItems = perRoom[id] ?? 0;
    const marker = readState[id];
    const covered = inbox.loaded && (!inbox.hasMore || (oldest !== undefined && !!marker && oldest <= marker));
    total += covered ? fromItems : Math.max(fromItems, mentions[id] ?? 0);
  }
  return total;
}

/**
 * A row of the inbox (ADR-0141, ADR-0176): a chat mention, a task — its notices newest first
 * (`group[0]` is the one shown, the rest fold into «ещё N»), or a wiki page the same way
 * (CBF-303), placed by the newest one.
 */
export interface InboxRow {
  id: string;
  m?: Message;
  group?: TaskNoticeEntry[];
  pages?: WikiNoticeEntry[];
}

/**
 * Mentions, tasks and wiki pages in one list, newest first: the ids are uuidv7, so they interleave
 * by id. A task's (page's) notices make one row, at the place of its newest notice: a new notice
 * lifts the row.
 */
export function inboxRows(mentions: ReadonlyArray<Message>, notices: ReadonlyArray<TaskNoticeEntry>, wiki: ReadonlyArray<WikiNoticeEntry> = []): InboxRow[] {
  const rows: InboxRow[] = mentions.map((m) => ({ id: m.id, m }));
  const byTask = new Map<string, TaskNoticeEntry[]>();
  // Notices come newest first: the first one of a task is its newest.
  for (const e of notices) {
    const g = byTask.get(e.taskId);
    if (g) g.push(e);
    else {
      const group = [e];
      byTask.set(e.taskId, group);
      rows.push({ id: e.id, group });
    }
  }
  const byPage = new Map<string, WikiNoticeEntry[]>();
  for (const e of wiki) {
    const g = byPage.get(e.pageId);
    if (g) g.push(e);
    else {
      const group = [e];
      byPage.set(e.pageId, group);
      rows.push({ id: e.id, pages: group });
    }
  }
  return rows.sort((x, y) => (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
}

/**
 * Whether a task's row shows as unread (ADR-0176): one of its notices carries the server's unread
 * mark (kept live), or the task is in the boards' unread set (opening the task clears both).
 */
export function taskUnread(group: ReadonlyArray<{ unread: boolean }>, taskId: string, unread: Readonly<Record<string, string>>): boolean {
  return unread[taskId] !== undefined || group.some((e) => e.unread);
}

/**
 * Unread tasks for the title badge (bug #146, ADR-0176): the tasks with a notice in the inbox shown
 * as unread (taskUnread), one per task like the row dot.
 */
export function unreadNoticeCount(notices: ReadonlyArray<{ taskId: string; unread: boolean }>, unread: Readonly<Record<string, string>>): number {
  const seen = new Set<string>();
  for (const e of notices) if (unread[e.taskId] !== undefined || e.unread) seen.add(e.taskId);
  return seen.size;
}

/**
 * Unread wiki pages for the title badge (CBF-303), one per page like the row dot: a page's row is
 * unread while one of its notices is.
 */
export function unreadWikiCount(wiki: ReadonlyArray<{ pageId: string; unread: boolean }>): number {
  const seen = new Set<string>();
  for (const e of wiki) if (e.unread) seen.add(e.pageId);
  return seen.size;
}

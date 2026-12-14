import { CallOutcome, PresenceStatus, levelNotifies, type Message, type Room } from '@calaba/protocol';
import { showNotification } from '../lib/notifyHold';
import { toSource } from '../lib/notifyClick';
import { useChatView } from '../features/chat/chatView';
import { chatSound } from '../lib/chatSound';
import { mentionRolesOfMe, mentionsMe } from '../lib/mentions';
import { achievementForMe } from '../lib/achievements';
import { playSound } from '../lib/sounds';
import { useInbox } from '../stores/inbox';
import { prefs } from '../stores/prefs';
import { mayMentionAll } from '../lib/permissions';
import { HOME, isDm } from '../stores/dms';
import { effectiveNotify, useRooms } from '../stores/rooms';
import { useSession } from '../stores/session';
import { useUi } from '../stores/ui';
import { isGuest, memberName, rolesOf, useWorkspaces } from '../stores/workspaces';
import { platform } from '../platform';
import { onceAcrossTabs, type CrossTabDeps } from '../lib/crossTab';
import { previewText } from '../features/chat/mentionText';
import { roomLabel } from '../features/chat/roomLabel';
import { t } from '../i18n';
import { autorecordSkippedCardOf, roomIconCardOf, systemPreview } from '../lib/recording';
import { contactSharedCardOf } from '../lib/contactRequest';
import { callCardOf } from '../lib/callModel';

export { mentionsMe };

/** Web: browser tabs share the auth session and all get the message (#40) — notify in one. */
export const tabs: CrossTabDeps = {
  get locks() {
    // Web Locks exist only in secure contexts (https, localhost).
    return platform.kind === 'web' && typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : null;
  },
  hidden: () => document.visibilityState === 'hidden',
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
};

export interface NotifyDecision {
  dm: boolean;
  /** A mention of me, or any DM message (ADR-0020). */
  mention: boolean;
  /**
   * The effective level lets it make a sound / a system notification (docs/09 item 22): a DM,
   * a mention, or a room at «Все сообщения» (its own level, or its workspace's through
   * «Как в пространстве»); never a muted room / workspace or level NONE.
   */
  notify: boolean;
}

/** What an incoming message of someone else is to me, by the effective notification level. */
export function shouldNotify(m: Message, workspaceId: string, now = Date.now()): NotifyDecision {
  const myId = useSession.getState().me?.user?.id ?? '';
  const rooms = useRooms.getState();
  const room = rooms.byId[m.roomId];
  const dm = isDm(room) || (!workspaceId && !room);
  const ws = useWorkspaces.getState().byId[workspaceId];
  const authorAll = mayMentionAll(rolesOf(ws, m.authorId), m.authorId, room);
  // A role mention (ADR-0188) counts when I hold the role, as the server expands it.
  const mention = dm || mentionsMe(m, myId, authorAll, mentionRolesOfMe(rolesOf(ws, myId), authorAll, room, isGuest(ws?.members[m.authorId])));
  const eff = effectiveNotify(m.roomId, rooms, now);
  const notify = levelNotifies({
    dm,
    mention,
    room: eff.room.level,
    workspace: eff.workspace.level,
    roomMuted: eff.room.mutedUntil !== null,
    workspaceMuted: eff.workspace.mutedUntil !== null,
  });
  return { dm, mention, notify };
}

/**
 * Unread counters, mention badges, sounds and system notifications for a message from someone
 * else. Counters always count; sounds and notifications follow shouldNotify. A DM message
 * (ADR-0020) notifies like a mention but never goes to the mentions inbox.
 */
export function onIncomingMessage(m: Message, workspaceId: string, visible: boolean): void {
  // A DM call log line (ADR-0034): only a missed call is news — unread, a sound, «Пропущенный
  // звонок» from the caller; the other outcomes are read by both sides at once (the server).
  const call = callCardOf(m);
  if (call && call.outcome !== CallOutcome.MISSED) return;
  const myId = useSession.getState().me?.user?.id ?? '';
  const room = useRooms.getState().byId[m.roomId];
  const { dm, mention, notify } = shouldNotify(m, workspaceId);
  if (mention && !dm) useInbox.getState().addLive(m);
  const p = prefs();
  // Sounds (docs/09 #29, P1 #13, item 22): «Упоминание» for a mention / DM, «Новое сообщение»
  // only in rooms at «Все сообщения»; the open chat is quiet or silent.
  const sound = chatSound({
    // My achievement card (ADR-0061) is authored by me, yet it is news: it sounds like a mention.
    own: m.authorId === myId && !achievementForMe(m, myId),
    mention,
    visible,
    notify,
    // «Не беспокоить»: counters only, no sounds or notifications (mentions and DMs included).
    dnd: p.presence === PresenceStatus.DND,
    openChat: p.messageSoundOpenChat,
  });
  // Badges count regardless of the notification settings (chat on screen: the read marker
  // moves when it is seen).
  if (!visible) useRooms.getState().addUnread(m.roomId, m.id, mention);
  // The room picture changed (ADR-0092): counted, never a sound or a notification.
  if (roomIconCardOf(m) || contactSharedCardOf(m) || autorecordSkippedCardOf(m)) return; // a contact share too (ADR-0100), and the autorecord's «no slot» line (ADR-0181)
  let system = !visible && notify && p.presence !== PresenceStatus.DND && ((mention && p.notifyMentions) || p.notifyAll);
  // ADR-0192 §5: a reply also sent to the room comes twice (THREAD_MESSAGE_CREATE, MESSAGE_CREATE):
  // whichever decides to notify first takes its one sound and notification.
  let tone = sound;
  if ((tone || system) && !claimNotice(m.id)) {
    tone = null;
    system = false;
  }
  // A tab showing the chat claims the message even when it stays quiet, so another tab does
  // not notify about what is on screen.
  if (!tone && !system && !visible) return;
  onceAcrossTabs(`msg:${m.id}`, tabs, () => {
    if (tone) playSound(tone.name, { volume: tone.volume });
    if (system) showMessageNotification(m, workspaceId, room, dm);
  });
}

/** Messages that already made their one sound / notification in this tab (bounded, oldest out). */
const noticed = new Set<string>();
const NOTICED_MAX = 500;

/** Takes the one notice of a message: false when it was taken already (ADR-0192 §5, a broadcast reply). */
export function claimNotice(id: string): boolean {
  if (noticed.has(id)) return false;
  noticed.add(id);
  if (noticed.size > NOTICED_MAX) {
    const oldest = noticed.values().next().value;
    if (oldest !== undefined) noticed.delete(oldest);
  }
  return true;
}

/**
 * Whether a thread reply addressed to me (ADR-0192 §5: I follow the thread, or it mentions me
 * directly) may make a sound / a system notification: the rules of a mention — «Все» and
 * «Упоминания» pass, «Ничего» and a muted room / workspace silence it («Не беспокоить» is applied by
 * the caller, on top). Not addressed: never.
 */
export function threadReplyNotifies(m: Pick<Message, 'roomId'>, workspaceId: string, addressed: boolean, now = Date.now()): { dm: boolean; notify: boolean } {
  const rooms = useRooms.getState();
  const room = rooms.byId[m.roomId];
  const dm = isDm(room) || (!workspaceId && !room);
  if (!addressed) return { dm, notify: false };
  const eff = effectiveNotify(m.roomId, rooms, now);
  const notify = levelNotifies({
    dm,
    mention: true,
    room: eff.room.level,
    workspace: eff.workspace.level,
    roomMuted: eff.room.mutedUntil !== null,
    workspaceMuted: eff.workspace.mutedUntil !== null,
  });
  return { dm, notify };
}

/**
 * A reply in a thread from someone else (THREAD_MESSAGE_CREATE, ADR-0192 §5). `addressed`: the
 * server says it is for me (`subscribed`: I follow the thread or am mentioned directly);
 * `visible`: its panel is on screen in a focused window. A direct mention joins «Входящие»; an
 * addressee gets the mention sound and a notification «… · тред» that opens the thread at the
 * reply. No room badge: the thread's own unread («Треды») is the caller's. A reply also sent to
 * the room notifies once with its MESSAGE_CREATE (claimNotice), whichever comes first.
 */
export function onThreadReply(m: Message, workspaceId: string, addressed: boolean, visible: boolean): void {
  const myId = useSession.getState().me?.user?.id ?? '';
  if (!myId || m.authorId === myId) return;
  const { dm, notify } = threadReplyNotifies(m, workspaceId, addressed);
  if (!dm && mentionsMe(m, myId)) useInbox.getState().addLive(m);
  if (!addressed) return;
  const p = prefs();
  const dnd = p.presence === PresenceStatus.DND;
  let tone = chatSound({ own: false, mention: true, visible, notify, dnd, openChat: p.messageSoundOpenChat });
  let system = !visible && notify && !dnd && (p.notifyMentions || p.notifyAll);
  if ((tone || system) && !claimNotice(m.id)) {
    tone = null;
    system = false;
  }
  if (!tone && !system && !visible) return;
  const room = useRooms.getState().byId[m.roomId];
  onceAcrossTabs(`msg:${m.id}`, tabs, () => {
    if (tone) playSound(tone.name, { volume: tone.volume });
    if (system) showThreadNotification(m, workspaceId, room, dm);
  });
}

/**
 * The title of a message's system notification (ADR-0141): the source first — macOS cuts a long
 * title at its end — then the author: «#общий · Борис», ««Планёрка» · Борис» for a voice room; with
 * more than one workspace, its name after the room: «#общий (Команда) · Борис». A DM is titled
 * with its author alone (the chat is them).
 */
export function messageNoticeTitle(author: string, room: Pick<Room, 'name' | 'type'> | undefined, dm: boolean, wsName = ''): string {
  if (!room || dm) return author;
  const source = wsName ? `${roomLabel(room)} (${wsName})` : roomLabel(room);
  return author ? `${source} · ${author}` : source;
}

/** The workspace's name when the user has more than one (a room name alone is ambiguous then). */
function workspaceNameIfMany(workspaceId: string): string {
  const all = useWorkspaces.getState().byId;
  return workspaceId && Object.keys(all).length > 1 ? (all[workspaceId]?.ws.name ?? '') : '';
}

/** «#общий · Борис · тред» (ADR-0192 §5): the message title with the thread mark; a click opens the thread at the reply. */
function showThreadNotification(m: Message, workspaceId: string, room: Room | undefined, dm: boolean): void {
  const author = memberName(workspaceId || null, m.authorId);
  const body = previewText(workspaceId || null, m.content).slice(0, 180) || (m.attachments.length ? t('notify.attachment') : '');
  try {
    const title = `${messageNoticeTitle(author, room, dm, workspaceNameIfMany(workspaceId))} · ${t('thread.noticeTag')}`;
    const n = showNotification(title, { body, silent: true, tag: m.roomId });
    // The thread code loads on demand (this module stays out of the chat's import graph).
    n.onclick = toSource(() => void import('./threads').then((x) => x.openThread(m.roomId, m.threadRootId, m.id)).catch(() => undefined));
  } catch {
    // notifications unavailable
  }
  platform.app.attention();
}

function showMessageNotification(m: Message, workspaceId: string, room: Room | undefined, dm: boolean): void {
  const author = memberName(workspaceId || null, m.authorId);
  const body = systemPreview(m, author) || previewText(workspaceId || null, m.content).slice(0, 180) || (m.attachments.length ? t('notify.attachment') : '');
  try {
    const title = messageNoticeTitle(author, room, dm, workspaceNameIfMany(workspaceId));
    const n = showNotification(title, { body, silent: true, tag: m.roomId });
    // The chat (switching the workspace) at the message itself.
    n.onclick = toSource(() => {
      useUi.getState().openRoom(dm ? HOME : workspaceId, m.roomId);
      useChatView.getState().requestJump(m.roomId, m.id);
    });
  } catch {
    // notifications unavailable
  }
  platform.app.attention();
}

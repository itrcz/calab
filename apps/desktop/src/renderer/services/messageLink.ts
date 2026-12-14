import type { Message } from '@calaba/protocol';
import { t } from '../i18n';
import { HOME } from '../stores/dms';
import { useRooms } from '../stores/rooms';
import { useSession } from '../stores/session';
import { toast } from '../stores/toasts';
import { useUi } from '../stores/ui';
import { useChatView } from '../features/chat/chatView';
import { messageUrl } from './links';
import { openThread } from './threads';

/**
 * `/m/<room>/<message>` (a task made from a message links back to it, ADR-0042): the room opens
 * and scrolls to the message (the feed loads its window). After sign-in / READY if need be.
 * `thread` (ADR-0192 §3, `?thread=<reply>`): `messageId` is the thread's root — the room opens
 * with the thread's panel on that reply (`thread` = the root: the thread from its end); a reply
 * deleted since opens the thread without a highlight. Without READY.threads_enabled the root
 * opens in the feed, as an older client does.
 */
export function openMessageLink(roomId: string, messageId: string, thread = ''): void {
  if (!useSession.getState().ready) {
    const off = useSession.subscribe((s) => {
      if (!s.ready) return;
      off();
      openMessageLink(roomId, messageId, thread);
    });
    return;
  }
  if (import.meta.env.VITE_PLATFORM === 'web' && typeof location !== 'undefined' && location.pathname.startsWith('/m/')) {
    try {
      history.replaceState(null, '', '/');
    } catch {
      // not fatal
    }
  }
  const room = useRooms.getState().byId[roomId];
  if (!room) {
    toast.error(t('chat.messageGone'));
    return;
  }
  useUi.getState().openRoom(room.workspaceId || HOME, roomId);
  if (thread && useSession.getState().threadsEnabled) {
    openThread(roomId, messageId, thread === messageId ? '' : thread);
    return;
  }
  useChatView.getState().requestJump(roomId, messageId);
}

/** «Копировать ссылку» of a message: a reply outside the feed through its thread (`messageUrl`). */
export function copyMessageLink(m: Message): void {
  const url = messageUrl(m.roomId, m.id, m.threadRootId && !m.threadBroadcast ? m.threadRootId : '');
  if (!url) {
    toast.error(t('chat.linkCopyFailed'));
    return;
  }
  void navigator.clipboard.writeText(url).then(
    () => toast.success(t('chat.linkCopied')),
    () => toast.error(t('chat.linkCopyFailed')),
  );
}

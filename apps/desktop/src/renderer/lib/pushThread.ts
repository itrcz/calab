import { HOME } from '../stores/dms';
import { useUi } from '../stores/ui';

/** A thread a push points at (push-resolve with `threads`, ADR-0192 §5). */
export interface PushThread {
  rootId: string;
  replyId: string;
}

/**
 * A tapped push (web push, the phone shell): the room or DM at once, then — for a reply in a
 * thread — its panel on that reply. The thread code (services/threads) is loaded on demand: the
 * push controllers stay light and free of the chat's import graph.
 */
export function openPushTarget(roomId: string, workspaceId: string, thread?: PushThread): void {
  useUi.getState().openRoom(workspaceId || HOME, roomId);
  if (thread?.rootId) void import('../services/threads').then((m) => m.openPushThread(roomId, thread)).catch(() => undefined);
}

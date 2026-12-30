import type { AskConversationsResponse, RoomConversation } from '@calaba/protocol';
import { queryClient } from '../../lib/queryClient';
import { searchCache } from '../search/useSearch';
import { conversationKey, conversationSearchKey, conversationsKey } from './data';
import { conceal } from './hidden';
import { stopRemark, useRemarkAudio } from './remarkAudio';

/** «Переговоры» and the gateway: what an event, or a READY after a lost session, makes stale. */

/** ROOM_CONVERSATION: a conversation was opened / closed / finished / lost its audio / deleted. */
export function onRoomConversation(e: RoomConversation): void {
  void queryClient.invalidateQueries({ queryKey: conversationsKey(e.roomId) });
  void queryClient.invalidateQueries({ queryKey: conversationSearchKey(e.workspaceId) });
  const id = e.conversation?.id;
  if (!id) return;
  if (e.remarksChanged) forgetRemarks(id, e.workspaceId);
  if (e.conversation?.deleted) queryClient.removeQueries({ queryKey: conversationKey(id) });
  else void queryClient.invalidateQueries({ queryKey: conversationKey(id) });
}

/** Whether an «Спросить» answer keeps anything of the conversation. */
const askMentions = (res: AskConversationsResponse | undefined, id: string): boolean =>
  !!res && (res.hits.some((h) => h.conversation?.id === id) || res.citations.some((c) => c.conversationId === id));

/**
 * `remarks_changed` (ADR-0200 §7): a remark of the conversation was hidden or brought back. The
 * event names no remark, so everything of the conversation that may hold its text goes: a text the
 * owner opened, its audio, the transcript and search answers not on screen (those on screen are
 * refetched by the caller), and the AI answers quoting it.
 */
function forgetRemarks(id: string, workspaceId: string): void {
  conceal(id);
  if (useRemarkAudio.getState().conversationId === id) stopRemark();
  queryClient.removeQueries({ queryKey: conversationKey(id), type: 'inactive' });
  queryClient.removeQueries({ queryKey: conversationSearchKey(workspaceId), type: 'inactive' });
  searchCache.clear();
  void queryClient.resetQueries({ queryKey: ['conversations-ask', workspaceId], predicate: (q) => askMentions(q.state.data as AskConversationsResponse | undefined, id) });
}

/**
 * A READY after a lost session: a `remarks_changed` may have been missed, so nothing read before
 * it is kept — opened texts go, what is on screen is read again.
 */
export function resyncConversations(): void {
  conceal();
  searchCache.clear();
  for (const queryKey of [['conversation'], ['conversations'], ['conversations-search']]) {
    queryClient.removeQueries({ queryKey, type: 'inactive' });
    void queryClient.invalidateQueries({ queryKey });
  }
  queryClient.removeQueries({ queryKey: ['conversations-ask'], type: 'inactive' });
}

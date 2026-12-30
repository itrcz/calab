import { queryOptions } from '@tanstack/react-query';
import { create } from 'zustand';
import { api } from '../../lib/api/endpoints';
import { queryClient } from '../../lib/queryClient';

/**
 * A hidden remark opened by the workspace owner (ADR-0200 §7). Its text lives only in its own
 * query (gcTime 0): held by RevealKeeper while the conversation is on screen — a row scrolled away
 * by the virtual list and back costs no second (journaled) request — and dropped with the view or
 * on `remarks_changed`. The store keeps ids only, so opening one remark re-renders its row alone.
 */
export const useRevealed = create<{ ids: ReadonlyMap<string, string> }>()(() => ({ ids: new Map() }));

const HIDDEN = 'conversation-hidden';

export const hiddenRemarkOptions = (conversationId: string, remarkId: string) =>
  queryOptions({
    queryKey: [HIDDEN, conversationId, remarkId],
    queryFn: ({ signal }) => api.conversations.hiddenRemark(conversationId, remarkId, signal),
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnReconnect: false,
  });

export function reveal(conversationId: string, remarkId: string): void {
  useRevealed.setState((s) => ({ ids: new Map(s.ids).set(remarkId, conversationId) }));
}

/** Close opened texts: of one remark, of a conversation, or all of them. */
export function conceal(conversationId?: string, remarkId?: string): void {
  useRevealed.setState((s) => ({
    ids: new Map([...s.ids].filter(([r, c]) => (conversationId !== undefined && c !== conversationId) || (remarkId !== undefined && r !== remarkId))),
  }));
  const queryKey = [HIDDEN, ...(conversationId ? [conversationId] : []), ...(remarkId ? [remarkId] : [])];
  void queryClient.cancelQueries({ queryKey });
  queryClient.removeQueries({ queryKey });
}

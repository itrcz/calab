import { create } from '@bufbuild/protobuf';
import { ConversationSchema, RoomConversationSchema } from '@calaba/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../platform', () => ({ platform: { kind: 'web', app: { log: () => undefined } } }));
vi.mock('../../lib/api/endpoints', () => ({ api: {} }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });

const { queryClient } = await import('../../lib/queryClient');
const { conversationAskKey, conversationKey, conversationSearchKey, remarkActions } = await import('./data');
const { onRoomConversation, resyncConversations } = await import('./events');
const { conceal, hiddenRemarkOptions, reveal, useRevealed } = await import('./hidden');

const ask = { question: 'q', room: '', from: '', to: '', person: '' };
const changed = create(RoomConversationSchema, { workspaceId: 'w', roomId: 'r', conversation: create(ConversationSchema, { id: 'c' }), remarksChanged: true });

function seed(): void {
  reveal('c', 'p');
  reveal('other', 'p2');
  queryClient.setQueryData(hiddenRemarkOptions('c', 'p').queryKey, { remark: { text: 'secret' } } as never);
  queryClient.setQueryData(hiddenRemarkOptions('other', 'p2').queryKey, { remark: { text: 'kept' } } as never);
  queryClient.setQueryData(conversationKey('c'), { remarks: [{ text: 'secret' }] });
  queryClient.setQueryData(conversationSearchKey('w'), { rows: [{ text: 'secret' }] });
  queryClient.setQueryData(conversationAskKey('w', ask), { hits: [{ conversation: { id: 'c' } }], citations: [] });
}

describe('hidden remarks (ADR-0200 §7)', () => {
  afterEach(() => {
    conceal();
    queryClient.clear();
  });

  it('remarks_changed drops the opened text and everything cached of the conversation', () => {
    seed();
    onRoomConversation(changed);
    expect(queryClient.getQueryData(hiddenRemarkOptions('c', 'p').queryKey)).toBeUndefined();
    expect([...useRevealed.getState().ids.keys()]).toEqual(['p2']);
    expect(queryClient.getQueryData(hiddenRemarkOptions('other', 'p2').queryKey)).toBeDefined();
    expect(queryClient.getQueryData(conversationKey('c'))).toBeUndefined();
    expect(queryClient.getQueryData(conversationSearchKey('w'))).toBeUndefined();
    expect(queryClient.getQueryData(conversationAskKey('w', ask))).toBeUndefined();
  });

  it('an event of another change keeps the opened text', () => {
    seed();
    onRoomConversation({ ...changed, remarksChanged: false });
    expect(useRevealed.getState().ids.has('p')).toBe(true);
    expect(queryClient.getQueryData(hiddenRemarkOptions('c', 'p').queryKey)).toBeDefined();
  });

  it('a READY after a lost session keeps nothing read before it', () => {
    seed();
    resyncConversations();
    expect(useRevealed.getState().ids.size).toBe(0);
    expect(queryClient.getQueryData(hiddenRemarkOptions('other', 'p2').queryKey)).toBeUndefined();
    expect(queryClient.getQueryData(conversationKey('c'))).toBeUndefined();
  });

  it('the opened text is never kept once unobserved', () => {
    expect(hiddenRemarkOptions('c', 'p').gcTime).toBe(0);
  });

  const none = { guest: false, mine: false, manage: false, owner: false, closedRoom: false };
  it.each([
    ['author', { ...none, mine: true }, { hide: true, unhide: true, reveal: false }],
    ['MANAGE_RECORDINGS', { ...none, manage: true }, { hide: true, unhide: true, reveal: false }],
    ['workspace owner', { ...none, owner: true }, { hide: false, unhide: true, reveal: true }],
    ['owner, private room closed to them', { ...none, owner: true, closedRoom: true }, { hide: false, unhide: false, reveal: false }],
    ['owner and author, private room closed to them', { ...none, owner: true, mine: true, closedRoom: true }, { hide: true, unhide: true, reveal: false }],
    ['anyone else', none, { hide: false, unhide: false, reveal: false }],
    ['guest author', { ...none, guest: true, mine: true }, { hide: false, unhide: false, reveal: false }],
  ])('menu: %s', (_who, rights, want) => {
    expect(remarkActions(rights, false)).toEqual({ hide: want.hide, unhide: false, reveal: false });
    expect(remarkActions(rights, true)).toEqual({ hide: false, unhide: want.unhide, reveal: want.reveal });
  });
});

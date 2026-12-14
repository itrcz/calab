// @vitest-environment jsdom
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { RoomSchema, RoomType, SearchHitSchema, type SearchHit } from '@calaba/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Search hits and links into threads (ADR-0192 §3, §6; CBF-258 S5): both go through `openThread`,
// which leaves the search panel's `seq` alone — a hit opened from the results must not close itself.

const api = vi.hoisted(() => ({
  threads: { get: vi.fn(() => Promise.resolve({ root: undefined, replies: [], hasMore: false, state: undefined })), read: vi.fn(() => Promise.resolve()) },
  search: vi.fn(() => Promise.resolve({ sections: [] })),
}));
vi.mock('../lib/api/endpoints', () => ({ api }));
vi.mock('./gateway', () => ({ subscribeThreads: vi.fn() }));
vi.mock('../platform', () => ({ isWeb: false, platform: { kind: 'electron' } }));
vi.mock('../features/people/roomLink', () => ({ openRoomLink: vi.fn() }));
vi.mock('./voice', () => ({ voice: {} }));
vi.mock('./boards', () => ({ loadTask: vi.fn(), openTaskAnywhere: vi.fn() }));
vi.mock('./taskTab', () => ({ openInTab: vi.fn(), wantsTab: () => false }));
vi.mock('./calendar', () => ({ openEventOccurrence: vi.fn() }));
vi.mock('./canvas', () => ({ openCanvasHit: vi.fn() }));
vi.mock('./disk', () => ({ openDiskHit: vi.fn() }));
vi.mock('./wiki', () => ({ openWikiHit: vi.fn() }));
const toast = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }));
vi.mock('../stores/toasts', () => ({ toast }));

const { openHit } = await import('./searchNav');
const { openMessageLink } = await import('./messageLink');
const { fetchSearch } = await import('../features/search/useSearch');
const { useSearchPanel } = await import('../stores/searchPanel');
const { useSession } = await import('../stores/session');
const { useRooms } = await import('../stores/rooms');
const { activeRoomId, useUi } = await import('../stores/ui');
const { useChatView } = await import('../features/chat/chatView');

const ROOM = 'r1';
const hit = (ref: MessageInitShape<typeof SearchHitSchema>['ref']): SearchHit => create(SearchHitSchema, { workspaceId: 'ws', ref });

beforeEach(() => {
  vi.clearAllMocks();
  useSession.setState({ ready: true, threadsEnabled: true });
  useRooms.setState({ byId: { [ROOM]: create(RoomSchema, { id: ROOM, workspaceId: 'ws', type: RoomType.TEXT, name: 'общий' }) } });
  useUi.getState().setThread(null);
  useChatView.setState({ jump: null });
  useSearchPanel.setState({ open: false, seq: 0 });
});

describe('a search hit in a thread', () => {
  it('opens the room and the thread on the reply; the results panel keeps its search', () => {
    useSearchPanel.getState().show('релиз', 'all', 'messages');
    const seq = useSearchPanel.getState().seq;
    openHit(hit({ case: 'message', value: { roomId: ROOM, messageId: 'reply', threadRootId: 'root' } }));
    expect(useUi.getState().thread).toEqual({ roomId: ROOM, rootId: 'root', jumpTo: 'reply' });
    expect(activeRoomId()).toBe(ROOM);
    expect(useSearchPanel.getState()).toMatchObject({ open: true, seq });
    expect(useChatView.getState().jump).toBeNull();
    // A new search takes the right slot back: the thread steps aside.
    useSearchPanel.getState().show('другое', 'all', 'messages');
    expect(useUi.getState().thread).toBeNull();
  });

  it('a feed hit scrolls the feed; a file of a reply (an image too) opens its thread', () => {
    openHit(hit({ case: 'message', value: { roomId: ROOM, messageId: 'm1' } }));
    expect(useChatView.getState().jump).toMatchObject({ roomId: ROOM, messageId: 'm1' });
    expect(useUi.getState().thread).toBeNull();
    openHit(hit({ case: 'file', value: { roomId: ROOM, messageId: 'reply', fileId: 'f', mime: 'image/png', threadRootId: 'root' } }));
    expect(useUi.getState().thread).toEqual({ roomId: ROOM, rootId: 'root', jumpTo: 'reply' });
    expect(useUi.getState().dialog).toBeNull();
  });
});

describe('a message link into a thread', () => {
  it('?thread=<reply> opens the thread on the reply; ?thread=<root> the thread from its end', () => {
    openMessageLink(ROOM, 'root', 'reply');
    expect(useUi.getState().thread).toEqual({ roomId: ROOM, rootId: 'root', jumpTo: 'reply' });
    useUi.getState().setThread(null);
    openMessageLink(ROOM, 'root', 'root');
    expect(useUi.getState().thread).toEqual({ roomId: ROOM, rootId: 'root', jumpTo: '' });
  });

  it('without threads the root opens in the feed, as an older client does; no access — «недоступно»', () => {
    useSession.setState({ threadsEnabled: false });
    openMessageLink(ROOM, 'root', 'reply');
    expect(useUi.getState().thread).toBeNull();
    expect(useChatView.getState().jump).toMatchObject({ roomId: ROOM, messageId: 'root' });
    useSession.setState({ threadsEnabled: true });
    useChatView.setState({ jump: null });
    openMessageLink('hidden', 'root', 'reply');
    expect(toast.error).toHaveBeenCalledOnce();
    expect(useUi.getState().thread).toBeNull();
    expect(useChatView.getState().jump).toBeNull();
  });
});

describe('GET /api/search', () => {
  it('asks for thread replies only with READY.threads_enabled', async () => {
    const signal = new AbortController().signal;
    await fetchSearch({ q: 'x', scope: 'all' }, signal);
    expect(api.search).toHaveBeenLastCalledWith({ q: 'x', scope: 'all', threads: '1' }, signal);
    useSession.setState({ threadsEnabled: false });
    await fetchSearch({ q: 'x', scope: 'all' }, signal);
    expect(api.search).toHaveBeenLastCalledWith({ q: 'x', scope: 'all' }, signal);
  });
});

// @vitest-environment jsdom
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import {
  ListThreadsResponseSchema,
  MessageSchema,
  RoomSchema,
  RoomType,
  ThreadListItemSchema,
  ThreadStateSchema,
  ThreadSummarySchema,
  type ListThreadsResponse,
  type Message,
} from '@calaba/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CBF-337: «Развернуть / Свернуть» of the thread panel (the remembered choice, ⌘⇧F, the panel's
 * header in both places) and «Все треды» of a room (pages, empty and error states, opening a
 * thread from it, the header's count).
 */

const roomPages = vi.fn<(roomId: string, p: { before?: string; limit?: number }) => Promise<ListThreadsResponse>>();
vi.mock('../../../lib/api/endpoints', () => ({
  api: {
    threads: {
      room: (roomId: string, p: { before?: string; limit?: number }) => roomPages(roomId, p),
      // openThread loads the thread: never answered here (the panel is not under test).
      get: () => new Promise(() => undefined),
    },
  },
}));
vi.mock('../../../services/gateway', () => ({ subscribeThreads: () => undefined, subscribeRooms: () => undefined }));
vi.mock('../../../components/Avatar', () => ({ Avatar: () => null, avatarColor: () => '#888' }));
// The phone layout is the web client's (lib/mobile.ts): `env.phone` makes it the web at a phone's width.
const env = vi.hoisted(() => ({ phone: false }));
vi.mock('../../../platform', () => ({
  platform: { kind: 'electron', app: { log: () => undefined } },
  get isWeb() {
    return env.phone;
  },
}));
// Virtuoso stand-in: every row, the footer, and «the end came into view» as a button.
vi.mock('react-virtuoso', async () => {
  const React = await import('react');
  type P = {
    data: unknown[];
    context: unknown;
    computeItemKey: (i: number, d: unknown) => string;
    itemContent: (i: number, d: unknown, x: unknown) => ReactNode;
    endReached?: () => void;
    components?: { Footer?: (p: { context: unknown }) => ReactNode };
  };
  const Virtuoso = React.forwardRef(function Virtuoso(p: P, _ref: unknown) {
    const Footer = p.components?.Footer;
    return React.createElement(
      'div',
      null,
      p.data.map((d, i) => React.createElement('div', { key: p.computeItemKey(i, d) }, p.itemContent(i, d, p.context))),
      Footer ? React.createElement(Footer, { context: p.context }) : null,
      React.createElement('button', { type: 'button', 'data-testid': 'virtuoso-end', onClick: () => p.endReached?.() }),
    );
  });
  return { Virtuoso };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) =>
  ({ matches: env.phone && query.includes('max-width'), media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;

const ROOM = 'r1';
const room = create(RoomSchema, { id: ROOM, workspaceId: 'w1', name: 'общий', type: RoomType.TEXT });
const at = (i: number) => timestampFromMs(Date.parse('2026-12-20T09:00:00') + i * 60_000);
const msg = (id: string, i: number, extra: MessageInitShape<typeof MessageSchema> = {}): Message =>
  create(MessageSchema, { id, roomId: ROOM, authorId: 'u2', content: `text of ${id}`, createdAt: at(i), ...extra });
const item = (root: string, i: number, opts: { unread?: boolean; subscribed?: boolean } = {}) =>
  create(ThreadListItemSchema, {
    root: msg(root, i, { thread: create(ThreadSummarySchema, { replyCount: 3, lastReplyId: `${root}-last`, lastReplyAt: at(i + 50) }) }),
    lastReply: msg(`${root}-last`, i + 50, { threadRootId: root, authorId: 'u3', content: `reply under ${root}` }),
    state: create(ThreadStateSchema, { roomId: ROOM, rootId: root, subscribed: opts.subscribed ?? false, unread: opts.unread ?? false }),
    unreadCount: opts.unread ? 2 : 0,
  });
const page = (items: ReturnType<typeof item>[], hasMore: boolean) => create(ListThreadsResponseSchema, { items, hasMore });

let root: Root | null = null;

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function render(node: ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => root?.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  await settle();
  return host;
}

const q = (host: ParentNode, id: string): HTMLElement | null => host.querySelector(`[data-testid="${id}"]`);

beforeEach(async () => {
  env.phone = false;
  roomPages.mockReset();
  const { useSession } = await import('../../../stores/session');
  const { useRooms } = await import('../../../stores/rooms');
  const { useUi } = await import('../../../stores/ui');
  const { useThreads } = await import('../../../stores/threads');
  useSession.setState({ threadsEnabled: true });
  useRooms.setState((s) => ({ byId: { ...s.byId, [ROOM]: room } }));
  useUi.setState({ thread: null, roomThreads: null, threadExpanded: false, activeWorkspaceId: 'w1', lastRoom: { w1: ROOM } });
  useThreads.getState().reset();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('thread layout: «Развернуть / Свернуть» (CBF-337)', () => {
  it('toggles the remembered choice, which is persisted with the layout prefs', async () => {
    const { useUi } = await import('../../../stores/ui');
    const { toggleThreadExpanded } = await import('../../../services/threads');
    toggleThreadExpanded();
    expect(useUi.getState().threadExpanded).toBe(true);
    const persisted = useUi.persist.getOptions().partialize?.(useUi.getState()) as { threadExpanded?: boolean };
    expect(persisted.threadExpanded).toBe(true);
    toggleThreadExpanded();
    expect(useUi.getState().threadExpanded).toBe(false);
  });

  it('⌘⇧F / Ctrl+Shift+F by the physical key, any layout; not without Shift or with Alt', async () => {
    const { isThreadExpandHotkey } = await import('../../../services/threads');
    const k = (over: Partial<KeyboardEvent>) => ({ code: 'KeyF', metaKey: false, ctrlKey: false, shiftKey: true, altKey: false, isComposing: false, ...over });
    expect(isThreadExpandHotkey(k({ metaKey: true }))).toBe(true);
    expect(isThreadExpandHotkey(k({ ctrlKey: true }))).toBe(true); // the Russian layout sends key «А», code KeyF
    expect(isThreadExpandHotkey(k({ metaKey: true, shiftKey: false }))).toBe(false);
    expect(isThreadExpandHotkey(k({ metaKey: true, altKey: true }))).toBe(false);
    expect(isThreadExpandHotkey(k({ shiftKey: true }))).toBe(false);
  });

  it('the thread is expanded only for its own room and never on the phone', async () => {
    const { useUi } = await import('../../../stores/ui');
    const { useThreadExpanded } = await import('./scope');
    let seen: boolean[] = [];
    function Probe({ id }: { id: string }): ReactNode {
      seen.push(useThreadExpanded(id));
      return null;
    }
    useUi.setState({ threadExpanded: true, thread: { roomId: ROOM, rootId: 'm1', jumpTo: '' } });
    await render(
      <>
        <Probe id={ROOM} />
        <Probe id="other" />
      </>,
    );
    expect(seen.slice(-2)).toEqual([true, false]);
    act(() => root?.unmount());
    env.phone = true;
    seen = [];
    await render(<Probe id={ROOM} />);
    expect(seen.at(-1)).toBe(false);
  });
});

describe('«Все треды» of a room (CBF-337)', () => {
  it('lists every thread with the root author first, pages on reaching the end with the last reply as cursor', async () => {
    roomPages.mockResolvedValueOnce(page([item('a', 1, { subscribed: true, unread: true }), item('b', 2)], true)).mockResolvedValueOnce(page([item('c', 3)], false));
    const { RoomThreadsPanel } = await import('./RoomThreads');
    const host = await render(<RoomThreadsPanel roomId={ROOM} variant="column" />);
    expect(roomPages).toHaveBeenCalledWith(ROOM, { limit: 30 });
    let rows = host.querySelectorAll('[data-testid="threads-item"]');
    expect(rows).toHaveLength(2);
    // In a room's list the first line is the root's author, the second the root's text alone.
    expect(rows[0]?.querySelector('[data-testid="threads-item-root"]')?.textContent).toBe('text of a');
    expect(rows[0]?.querySelector('[data-testid="threads-item-last"]')?.textContent).toContain('reply under a');
    expect(rows[0]?.getAttribute('data-unread')).toBe('true');
    expect(rows[1]?.hasAttribute('data-unread')).toBe(false);
    // A followed thread's state joins the known ones; one I do not follow does not.
    const { useThreads } = await import('../../../stores/threads');
    expect(useThreads.getState().state.a?.unread).toBe(true);
    expect(useThreads.getState().state.b).toBeUndefined();
    act(() => q(host, 'virtuoso-end')?.click());
    await settle();
    expect(roomPages).toHaveBeenLastCalledWith(ROOM, { limit: 30, before: 'b-last' });
    rows = host.querySelectorAll('[data-testid="threads-item"]');
    expect(rows).toHaveLength(3);
    // No more pages: reaching the end asks nothing.
    act(() => q(host, 'virtuoso-end')?.click());
    await settle();
    expect(roomPages).toHaveBeenCalledTimes(2);
  });

  it('a click opens the thread over the list; closing the thread shows the list again', async () => {
    roomPages.mockResolvedValue(page([item('a', 1)], false));
    const { useUi } = await import('../../../stores/ui');
    const { closeThread } = await import('../../../services/threads');
    useUi.getState().openRoomThreads(ROOM);
    const { RoomThreadsPanel } = await import('./RoomThreads');
    const host = await render(<RoomThreadsPanel roomId={ROOM} variant="column" />);
    act(() => (host.querySelector('[data-testid="threads-item"]') as HTMLButtonElement).click());
    expect(useUi.getState().thread).toMatchObject({ roomId: ROOM, rootId: 'a' });
    expect(useUi.getState().roomThreads).toBe(ROOM);
    closeThread();
    expect(useUi.getState().roomThreads).toBe(ROOM);
    // Opening another room closes it; opening the list closes an open thread.
    useUi.getState().setThread({ roomId: ROOM, rootId: 'a', jumpTo: '' });
    useUi.getState().openRoomThreads(null);
    useUi.getState().openRoomThreads(ROOM);
    expect(useUi.getState().thread).toBeNull();
    useUi.getState().openRoom('w1', 'r2');
    expect(useUi.getState().roomThreads).toBeNull();
  });

  it('empty and error states; ✕ closes the list', async () => {
    const { useUi } = await import('../../../stores/ui');
    const { RoomThreadsPanel } = await import('./RoomThreads');
    roomPages.mockResolvedValueOnce(page([], false));
    useUi.getState().openRoomThreads(ROOM);
    let host = await render(<RoomThreadsPanel roomId={ROOM} variant="column" />);
    expect(q(host, 'room-threads-empty')).not.toBeNull();
    act(() => (host.querySelector('[data-testid="room-threads"] button[aria-label]') as HTMLButtonElement).click());
    expect(useUi.getState().roomThreads).toBeNull();
    act(() => root?.unmount());
    roomPages.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(page([item('a', 1)], false));
    host = await render(<RoomThreadsPanel roomId={ROOM} variant="column" />);
    expect(q(host, 'room-threads-load-failed')).not.toBeNull();
    act(() => q(host, 'room-threads-load-failed')?.click());
    await settle();
    expect(host.querySelectorAll('[data-testid="threads-item"]')).toHaveLength(1);
  });

  it('the header button counts this room\'s followed threads with new replies, toggles the list', async () => {
    const { useThreads } = await import('../../../stores/threads');
    const { useUi } = await import('../../../stores/ui');
    const { RoomThreadsButton } = await import('./RoomThreads');
    useThreads.getState().setStates([
      create(ThreadStateSchema, { roomId: ROOM, rootId: 'a', subscribed: true, unread: true }),
      create(ThreadStateSchema, { roomId: ROOM, rootId: 'b', subscribed: true, unread: true }),
      create(ThreadStateSchema, { roomId: 'r2', rootId: 'c', subscribed: true, unread: true }),
    ]);
    const host = await render(<RoomThreadsButton roomId={ROOM} />);
    expect(q(host, 'room-threads-count')?.textContent).toBe('2');
    // The count is of the threads I follow, not of the room's threads: the name says so.
    expect(q(host, 'room-threads-button')?.getAttribute('aria-label')).toMatch(/(следите|follow): 2$/);
    act(() => q(host, 'room-threads-button')?.click());
    expect(useUi.getState().roomThreads).toBe(ROOM);
    act(() => q(host, 'room-threads-button')?.click());
    expect(useUi.getState().roomThreads).toBeNull();
  });
});

// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { MessageSchema, RoomSchema, RoomType, ThreadSummarySchema } from '@calaba/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CBF-337 «Развернуть»: the same ThreadPanel in the room feed's place under the room header — the
 * feed and its composer leave, the thread's own composer is there; «Свернуть», «← Назад к чату»,
 * Esc and ⌘⇧F; a jump into the feed closes the expanded thread.
 */

// Every API call stays unanswered: the layout is under test, not the data.
vi.mock('../../lib/api/endpoints', () => {
  const pending = (): Promise<never> => new Promise(() => undefined);
  const group = new Proxy({}, { get: () => pending });
  return { api: new Proxy({}, { get: () => group }) };
});
vi.mock('../../services/gateway', async (orig) => ({ ...(await orig<object>()), subscribeRooms: () => undefined, subscribeThreads: () => undefined }));
vi.mock('react-virtuoso', async () => {
  const React = await import('react');
  type P = { data: unknown[]; context: unknown; firstItemIndex?: number; computeItemKey: (i: number, d: unknown) => string; itemContent: (i: number, d: unknown, x: unknown) => React.ReactNode };
  const Virtuoso = React.forwardRef(function Virtuoso(p: P, _ref: unknown) {
    const base = p.firstItemIndex ?? 0;
    return React.createElement('div', { 'data-testid': 'virtuoso' }, p.data.map((d, i) => React.createElement('div', { key: p.computeItemKey(base + i, d) }, p.itemContent(base + i, d, p.context))));
  });
  return { Virtuoso };
});
vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined } }, isWeb: false }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;
const g = globalThis as { ResizeObserver?: unknown; IntersectionObserver?: unknown };
g.ResizeObserver ??= class { observe(): void {} unobserve(): void {} disconnect(): void {} };
g.IntersectionObserver ??= class { observe(): void {} unobserve(): void {} disconnect(): void {} takeRecords(): [] { return []; } };

const ROOM = 'r1';
const ROOT = 'm1';
const room = create(RoomSchema, { id: ROOM, workspaceId: 'w1', name: 'общий', type: RoomType.TEXT });
const rootMsg = create(MessageSchema, {
  id: ROOT,
  roomId: ROOM,
  authorId: 'u2',
  content: 'the root',
  createdAt: timestampFromMs(Date.parse('2026-12-20T09:00:00')),
  thread: create(ThreadSummarySchema, { replyCount: 1, lastReplyId: 't1' }),
});

let root: Root | null = null;

async function mountChat(): Promise<HTMLElement> {
  const { ChatPane } = await import('./ChatPane');
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root?.render(
      <QueryClientProvider client={client}>
        <ChatPane workspaceId="w1" roomId={ROOM} />
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return host;
}

const q = (host: ParentNode, id: string): HTMLElement | null => host.querySelector(`[data-testid="${id}"]`);

beforeAll(async () => {
  await import('./ChatPane');
}, 60_000);

beforeEach(async () => {
  const { useSession } = await import('../../stores/session');
  const { useRooms } = await import('../../stores/rooms');
  const { useUi } = await import('../../stores/ui');
  const { useMessages } = await import('../../stores/messages');
  const { useThreads } = await import('../../stores/threads');
  const { useChatView } = await import('./chatView');
  useSession.setState({ threadsEnabled: true });
  useRooms.setState((s) => ({ byId: { ...s.byId, [ROOM]: room } }));
  useMessages.getState().reset();
  useMessages.getState().prependPage(ROOM, [rootMsg], false);
  useThreads.getState().reset();
  useThreads.getState().setLatest(ROOM, ROOT, rootMsg, [], false);
  useChatView.getState().clearJump();
  useUi.setState({ thread: { roomId: ROOM, rootId: ROOT, jumpTo: '' }, threadExpanded: true, roomThreads: null, dialog: null });
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('an expanded thread in the chat (CBF-337)', () => {
  it('takes the feed\'s place under the room header: the thread\'s composer, not the room\'s', async () => {
    const host = await mountChat();
    const panel = host.querySelector('[data-testid="thread-panel"]');
    expect(panel?.getAttribute('data-variant')).toBe('full');
    expect(q(host, 'thread-composer')).not.toBeNull();
    expect(q(host, 'composer')).toBeNull();
    expect(q(host, 'thread-back')).not.toBeNull();
    // The room header stays above it.
    expect(host.querySelector('section h1')?.textContent).toBe('общий');
  });

  it('«Свернуть» moves it back to the right slot: the feed and its composer return', async () => {
    const { useUi } = await import('../../stores/ui');
    const host = await mountChat();
    act(() => q(host, 'thread-expand')?.click());
    expect(useUi.getState().threadExpanded).toBe(false);
    expect(useUi.getState().thread?.rootId).toBe(ROOT);
    expect(q(host, 'thread-panel')).toBeNull();
    expect(q(host, 'composer')).not.toBeNull();
  });

  it('⌘⇧F toggles it; «Назад к чату» and Esc close the thread', async () => {
    const { useUi } = await import('../../stores/ui');
    const host = await mountChat();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'F', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(useUi.getState().threadExpanded).toBe(false);
    act(() => useUi.getState().setThreadExpanded(true));
    act(() => q(host, 'thread-back')?.click());
    expect(useUi.getState().thread).toBeNull();
    expect(q(host, 'composer')).not.toBeNull();
    act(() => useUi.getState().setThread({ roomId: ROOM, rootId: ROOT, jumpTo: '' }));
    const panel = q(host, 'thread-panel');
    act(() => {
      panel?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useUi.getState().thread).toBeNull();
    // The choice stays: the next thread opens expanded again.
    expect(useUi.getState().threadExpanded).toBe(true);
  });

  it('files staged in the thread\'s composer survive «Свернуть / Развернуть» and go when the thread closes', async () => {
    const { useUi } = await import('../../stores/ui');
    const { useRooms } = await import('../../stores/rooms');
    const { ChatPane } = await import('./ChatPane');
    const { ThreadPanel, keptStagedFiles } = await import('./thread/ThreadPanel');
    // A DM: its fixed rights attach files (a room's would need a member's roles).
    useRooms.setState((s) => ({ byId: { ...s.byId, [ROOM]: create(RoomSchema, { id: ROOM, type: RoomType.DM, name: 'bob' }) } }));
    // AppShell's right slot: the panel there while the thread is not expanded.
    function Slot(): ReactNode {
      const expanded = useUi((s) => s.threadExpanded);
      return expanded ? null : <ThreadPanel workspaceId="" variant="column" />;
    }
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root?.render(
        <QueryClientProvider client={client}>
          <ChatPane workspaceId="" roomId={ROOM} />
          <Slot />
        </QueryClientProvider>,
      ),
    );
    const input = host.querySelector<HTMLInputElement>('[data-testid="thread-composer"] input[type="file"]');
    expect(input).not.toBeNull();
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    act(() => {
      input?.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const chips = (): number => host.querySelectorAll('[data-testid="thread-composer"] [data-testid="composer-attachments"] > *').length;
    expect(chips()).toBe(1);
    act(() => q(host, 'thread-expand')?.click()); // → the right slot
    expect(q(host, 'thread-panel')?.getAttribute('data-variant')).toBe('column');
    expect(chips()).toBe(1);
    act(() => q(host, 'thread-expand')?.click()); // → the feed's place again
    expect(q(host, 'thread-panel')?.getAttribute('data-variant')).toBe('full');
    expect(chips()).toBe(1);
    act(() => q(host, 'thread-back')?.click());
    expect(keptStagedFiles(ROOT)).toBeUndefined();
    act(() => useUi.getState().setThread({ roomId: ROOM, rootId: ROOT, jumpTo: '' }));
    expect(chips()).toBe(0);
  });

  it('a jump into the room\'s feed (a pinned message, a search hit) closes the expanded thread', async () => {
    const { useUi } = await import('../../stores/ui');
    const { useChatView } = await import('./chatView');
    await mountChat();
    act(() => useChatView.getState().requestJump(ROOM, ROOT));
    expect(useUi.getState().thread).toBeNull();
  });
});

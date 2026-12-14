// @vitest-environment jsdom
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { DispatchEventSchema, MessageSchema, PERMISSION_BITS, RoomSchema, RoomType, ThreadSummarySchema, type Message } from '@calaba/protocol';
import { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../stores/messages';

/**
 * ADR-0192 §8 render budget (CLAUDE.md «Ререндеры»), the scenario «a reply in a thread while the
 * feed is open»: THREAD_MESSAGE_CREATE re-renders no feed row at all, THREAD_UPDATE exactly the
 * root's row. Bubble renders are counted through its child MessageMenu (rendered on every Bubble
 * render), commits through a React Profiler round the whole feed. Also the flag gate: without
 * READY.threads_enabled no thread element is in the DOM.
 */
const renders = new Map<string, number>();
vi.mock('./MessageMenu', () => ({
  MessageMenu: ({ c }: { c: ChatMessage }) => {
    renders.set(c.key, (renders.get(c.key) ?? 0) + 1);
    return null;
  },
}));
// Virtuoso stand-in: every row's renderer runs on every list render (Virtuoso's worst case — it
// re-runs the mounted rows' renderers whenever it renders), so only the rows' memo stops work.
vi.mock('react-virtuoso', async () => {
  const React = await import('react');
  type P = { data: unknown[]; context: unknown; firstItemIndex?: number; computeItemKey: (i: number, d: unknown) => string; itemContent: (i: number, d: unknown, x: unknown) => React.ReactNode };
  const Virtuoso = React.forwardRef(function Virtuoso(p: P, _ref: unknown) {
    const base = p.firstItemIndex ?? 0;
    return React.createElement('div', null, p.data.map((d, i) => React.createElement('div', { key: p.computeItemKey(base + i, d) }, p.itemContent(base + i, d, p.context))));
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
const ROOT = 'm05';
const room = create(RoomSchema, { id: ROOM, workspaceId: 'w1', name: 'общий', type: RoomType.TEXT });
const at = (i: number) => timestampFromMs(Date.parse('2026-01-14T09:00:00') + i * 60_000);
const msg = (id: string, i: number, extra: MessageInitShape<typeof MessageSchema> = {}): Message => create(MessageSchema, { id, roomId: ROOM, authorId: i % 2 ? 'u2' : 'u3', content: `message ${id}`, createdAt: at(i), ...extra });
const summary = (n: number) => create(ThreadSummarySchema, { replyCount: n, lastReplyId: `t${n}`, lastReplyAt: at(100 + n), participantIds: ['u2', 'u3'] });

let root: Root | null = null;
let commits = 0;

async function mount(threadsEnabled: boolean, extra: Message[] = []): Promise<HTMLElement> {
  const { useSession } = await import('../../stores/session');
  const { useMessages } = await import('../../stores/messages');
  const { useThreads } = await import('../../stores/threads');
  const { MessageList } = await import('./MessageList');
  useSession.setState({ threadsEnabled });
  useMessages.getState().reset();
  useThreads.getState().reset();
  const page = [...Array.from({ length: 12 }, (_, i) => msg(`m${String(i).padStart(2, '0')}`, i, i === 5 ? { thread: summary(2) } : {})), ...extra];
  useMessages.getState().prependPage(ROOM, page.reverse(), false);
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(

        <Profiler id="feed" onRender={() => (commits += 1)}>
          <MessageList workspaceId="w1" room={room} perms={PERMISSION_BITS.VIEW_ROOM | PERMISSION_BITS.SEND_MESSAGES} newMarker="" />
        </Profiler>
      ,
    );
  });
  // Virtuoso places the initial position over a few frames.
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
  }
  return host;
}

async function dispatch(ev: MessageInitShape<typeof DispatchEventSchema>['event']): Promise<void> {
  const { applyDispatch } = await import('../../services/dispatch');
  act(() => applyDispatch(create(DispatchEventSchema, { event: ev })));
}

const total = (): number => [...renders.values()].reduce((a, b) => a + b, 0);

// The feed and the dispatcher pull in most of the app: imported once, before the timed tests.
beforeAll(async () => {
  await import('./MessageList');
  await import('../../services/dispatch');
}, 60_000);

beforeEach(() => {
  renders.clear();
  commits = 0;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('threads: feed re-renders (ADR-0192 §8)', () => {
  it('the feed renders its rows, the root with its strip', async () => {
    const host = await mount(true);
    expect(renders.size).toBe(12);
    expect(host.querySelectorAll('[data-testid="thread-strip"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="thread-strip"]')?.textContent).toContain('2');
  });

  it('THREAD_MESSAGE_CREATE re-renders no feed row and commits nothing', async () => {
    await mount(true);
    renders.clear();
    commits = 0;
    await dispatch({ case: 'threadMessageCreate', value: { workspaceId: 'w1', message: msg('t3', 200, { threadRootId: ROOT }) } });
    expect(total()).toBe(0);
    expect(commits).toBe(0);
  });

  it('a reply addressed to me (S4: «Треды» unread) re-renders no feed row; only the root\'s strip turns bold', async () => {
    const host = await mount(true);
    renders.clear();
    await dispatch({ case: 'threadMessageCreate', value: { workspaceId: 'w1', message: msg('t4', 201, { threadRootId: ROOT }), subscribed: true } });
    expect(total()).toBe(0);
    expect(host.querySelector('[data-testid="thread-strip"]')?.getAttribute('data-unread')).toBe('true');
  });

  it('«Ответ в треде» on a broadcast reply; none when the root is at or before my «Удалить чат» mark (S6 forced broadcast: the thread is 404 for me)', async () => {
    const { useDms } = await import('../../stores/dms');
    const reply = msg('m12', 12, { threadRootId: ROOT, threadBroadcast: true });
    useDms.setState((s) => ({ byRoom: { ...s.byRoom, [ROOM]: { roomId: ROOM, peerId: 'u2', activity: 0, archivedAt: 0, clearedBefore: '' } } }));
    let host = await mount(true, [reply]);
    expect(host.querySelectorAll('[data-testid="thread-broadcast-link"]')).toHaveLength(1);
    act(() => root?.unmount());
    useDms.setState((s) => ({ byRoom: { ...s.byRoom, [ROOM]: { roomId: ROOM, peerId: 'u2', activity: 0, archivedAt: 0, clearedBefore: 'm06' } } }));
    host = await mount(true, [reply]);
    expect(host.querySelectorAll('[data-testid="thread-broadcast-link"]')).toHaveLength(0);
    useDms.setState((s) => {
      const byRoom = { ...s.byRoom };
      delete byRoom[ROOM];
      return { byRoom };
    });
  });

  it('THREAD_UPDATE re-renders exactly the root row, once', async () => {
    const host = await mount(true);
    renders.clear();
    commits = 0;
    await dispatch({ case: 'threadUpdate', value: { workspaceId: 'w1', roomId: ROOM, rootId: ROOT, thread: summary(3) } });
    expect([...renders.entries()]).toEqual([[ROOT, 1]]);
    expect(commits).toBe(1);
    expect(host.querySelector('[data-testid="thread-strip"]')?.textContent).toContain('3');
  });

  it('without READY.threads_enabled no thread element is in the DOM', async () => {
    const host = await mount(false);
    expect(renders.size).toBe(12);
    expect(host.querySelector('[data-testid^="thread-"]')).toBeNull();
    expect(host.innerHTML).not.toMatch(/thread/i);
  });
});

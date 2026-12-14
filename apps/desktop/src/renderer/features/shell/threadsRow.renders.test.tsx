// @vitest-environment jsdom
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { DispatchEventSchema, MessageSchema, RoomSchema, RoomType, ThreadSummarySchema, WorkspaceRole, WorkspaceSchema, WorkspaceSnapshotSchema, type Message } from '@calaba/protocol';
import { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ADR-0192 §8 render budget for the «Треды» row (CLAUDE.md «Ререндеры»): a reply in someone else's
 * thread re-renders nothing of the room column; a reply addressed to me re-renders the «Треды» row
 * alone (its selector is a number), never a room row; a reply that does not change the count — not
 * even that row. Room rows are counted through their RoomIcon (rendered on every row render), the
 * «Треды» row through SidebarNavRow, commits through a Profiler round the column.
 */
const roomRows = new Map<string, number>();
let navRows = 0;
vi.mock('../../components/RoomIcon', () => ({
  RoomIcon: ({ roomId }: { roomId: string }) => {
    roomRows.set(roomId, (roomRows.get(roomId) ?? 0) + 1);
    return null;
  },
}));
vi.mock('./SidebarNavRow', () => ({
  SidebarNavRow: ({ label, strong, testId }: { label: string; strong?: boolean; testId?: string }) => {
    navRows += 1;
    return <button type="button" data-testid={testId} data-strong={strong || undefined}>{label}</button>;
  },
}));
vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined, attention: () => undefined } }, isWeb: false }));
vi.mock('../../lib/sounds', () => ({ playSound: () => undefined }));
vi.mock('../workspace/TempArchive', () => ({ useArchiveCount: () => 0, TempArchiveButton: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;
const g = globalThis as { ResizeObserver?: unknown; IntersectionObserver?: unknown };
g.ResizeObserver ??= class { observe(): void {} unobserve(): void {} disconnect(): void {} };
g.IntersectionObserver ??= class { observe(): void {} unobserve(): void {} disconnect(): void {} takeRecords(): [] { return []; } };

const ME = '0190a0b0-0000-7000-8000-00000000000a';
const ROOT = '0190a0b0-0000-7000-8000-000000000100';
const rooms = ['r1', 'r2', 'r3', 'r4'];
let seq = 200;
const reply = (extra: MessageInitShape<typeof MessageSchema> = {}): Message =>
  create(MessageSchema, { id: `0190a0b0-0000-7000-8000-${String(++seq).padStart(12, '0')}`, roomId: 'r1', authorId: 'u2', content: 'ответ', threadRootId: ROOT, ...extra });

let root: Root | null = null;
let commits = 0;

async function mount(threadsEnabled: boolean): Promise<HTMLElement> {
  const { useSession } = await import('../../stores/session');
  const { useWorkspaces } = await import('../../stores/workspaces');
  const { useRooms } = await import('../../stores/rooms');
  const { useThreads } = await import('../../stores/threads');
  const { Sidebar } = await import('./Sidebar');
  useSession.setState({ me: { user: { id: ME } }, threadsEnabled, ready: true } as never);
  useThreads.getState().reset();
  useRooms.getState().reset();
  useWorkspaces.getState().reset();
  useWorkspaces.getState().applySnapshot(
    create(WorkspaceSnapshotSchema, {
      workspace: create(WorkspaceSchema, { id: 'w1', name: 'Команда' }),
      role: WorkspaceRole.MEMBER,
      rooms: rooms.map((id, i) => create(RoomSchema, { id, workspaceId: 'w1', name: `room-${id}`, type: RoomType.TEXT, position: i })),
    }),
  );
  useRooms.getState().upsertMany(rooms.map((id, i) => create(RoomSchema, { id, workspaceId: 'w1', name: `room-${id}`, type: RoomType.TEXT, position: i })));
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <Profiler id="column" onRender={() => (commits += 1)}>
        <Sidebar workspaceId="w1" />
      </Profiler>,
    );
  });
  return host;
}

async function dispatch(ev: MessageInitShape<typeof DispatchEventSchema>['event']): Promise<void> {
  const { applyDispatch } = await import('../../services/dispatch');
  act(() => applyDispatch(create(DispatchEventSchema, { event: ev })));
}

const roomRenders = (): number => [...roomRows.values()].reduce((a, b) => a + b, 0);

beforeAll(async () => {
  await import('./Sidebar');
  await import('../../services/dispatch');
}, 60_000);
beforeEach(() => {
  roomRows.clear();
  navRows = 0;
  commits = 0;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('«Треды» row: re-renders (ADR-0192 §8)', () => {
  it('the column renders its rooms and the «Треды» row on top', async () => {
    const host = await mount(true);
    expect(roomRows.size).toBe(4);
    expect(host.querySelector('[data-testid="threads-row"]')).not.toBeNull();
  });

  it('a reply in someone else\'s thread (not for me) and its THREAD_UPDATE re-render no row and commit nothing', async () => {
    await mount(true);
    roomRows.clear();
    navRows = 0;
    commits = 0;
    await dispatch({ case: 'threadMessageCreate', value: { workspaceId: 'w1', message: reply(), subscribed: false } });
    await dispatch({ case: 'threadUpdate', value: { workspaceId: 'w1', roomId: 'r1', rootId: ROOT, thread: create(ThreadSummarySchema, { replyCount: 1 }) } });
    expect(roomRenders()).toBe(0);
    expect(navRows).toBe(0);
    expect(commits).toBe(0);
  });

  it('a reply for me: the «Треды» row alone, once; a second reply (the count stays 1) — nothing', async () => {
    const host = await mount(true);
    roomRows.clear();
    navRows = 0;
    commits = 0;
    await dispatch({ case: 'threadMessageCreate', value: { workspaceId: 'w1', message: reply(), subscribed: true } });
    expect(roomRenders()).toBe(0);
    expect(navRows).toBe(1);
    expect(commits).toBe(1);
    expect(host.querySelector('[data-testid="threads-row"]')?.getAttribute('data-strong')).toBe('true');
    navRows = 0;
    commits = 0;
    await dispatch({ case: 'threadMessageCreate', value: { workspaceId: 'w1', message: reply(), subscribed: true } });
    expect(roomRenders()).toBe(0);
    expect(navRows).toBe(0);
    expect(commits).toBe(0);
  });

  it('without READY.threads_enabled there is no «Треды» row', async () => {
    const host = await mount(false);
    expect(host.querySelector('[data-testid="threads-row"]')).toBeNull();
    expect(navRows).toBe(0);
  });
});

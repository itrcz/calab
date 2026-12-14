// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { create } from 'zustand';

const fixture = vi.hoisted(() => ({ setBadge: vi.fn() }));
vi.mock('../platform', () => ({ platform: { notifications: { setBadge: fixture.setBadge }, app: { setBadge: fixture.setBadge } } }));
const session = create(() => ({ ready: false }));
const rooms = create(() => ({ count: 0 }));
vi.doMock('../stores/session', () => ({ useSession: session }));
vi.doMock('../stores/rooms', () => ({ useRooms: rooms, badgeCount: (s: {count: number}) => s.count }));
const threads = create<{ unreadByScope: Record<string, number> }>(() => ({ unreadByScope: {} }));
vi.doMock('../stores/threads', () => ({ useThreads: threads, unreadThreadsTotal: (s: { unreadByScope: Record<string, number> }) => Object.values(s.unreadByScope).reduce((a, b) => a + b, 0) }));

it('preserves the push count until READY, updates reads, and reconciles an unchanged count on foreground', async () => {
  const { startAppBadge } = await import('./badge');
  startAppBadge();
  rooms.setState({ count: 7 });
  expect(fixture.setBadge).not.toHaveBeenCalled();
  session.setState({ ready: true });
  expect(fixture.setBadge).toHaveBeenLastCalledWith(7);
  rooms.setState({ count: 0 });
  expect(fixture.setBadge).toHaveBeenLastCalledWith(0);
  fixture.setBadge.mockClear();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
  expect(fixture.setBadge).toHaveBeenCalledExactlyOnceWith(0);
  session.setState({ ready: false });
  rooms.setState({ count: 3 });
  expect(fixture.setBadge).toHaveBeenCalledTimes(1);
});

it('adds the unread followed threads (ADR-0192 §5)', async () => {
  const { startAppBadge } = await import('./badge');
  startAppBadge(); // already started: the subscriptions of the first test stand
  session.setState({ ready: true });
  rooms.setState({ count: 2 });
  threads.setState({ unreadByScope: { w1: 1, '@me': 2 } });
  expect(fixture.setBadge).toHaveBeenLastCalledWith(5);
  threads.setState({ unreadByScope: {} });
  expect(fixture.setBadge).toHaveBeenLastCalledWith(2);
});

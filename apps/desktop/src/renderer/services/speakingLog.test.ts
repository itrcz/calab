import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpeakingLogEvent } from '../../shared/speakingLog';

const sent: SpeakingLogEvent[] = [];
const leaveHooks: (() => void)[] = [];
const mockPlatform = {
  kind: 'electron' as 'electron' | 'web',
  app: {
    speakingLog: vi.fn((batch: SpeakingLogEvent[]) => {
      sent.push(...batch);
    }),
  },
};

vi.mock('../platform', () => ({ platform: mockPlatform }));
vi.mock('./voice', () => ({ voice: { onBeforeLeave: (fn: () => void) => leaveHooks.push(fn) } }));

const { useSession } = await import('../stores/session');
const { useVoice } = await import('../stores/voice');
const { useRooms } = await import('../stores/rooms');
const { useWorkspaces } = await import('../stores/workspaces');
const { useDms } = await import('../stores/dms');
const { FLUSH_MS, resetSpeakingLogForTest, startSpeakingLog } = await import('./speakingLog');

function seedEnabled(enabled: boolean): void {
  useSession.setState({
    me: { user: { id: 'u1', displayName: 'Alice', username: 'alice' } } as never,
    settings: { speakingLog: enabled } as never,
  });
}

describe('speaking log renderer service', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 2, 14, 0, 0, 0));
    sent.length = 0;
    mockPlatform.kind = 'electron';
    mockPlatform.app.speakingLog.mockClear();
    resetSpeakingLogForTest();
    useVoice.setState({ roomId: null, workspaceId: null, speaking: {}, levelDb: -60 });
    useRooms.setState({
      byId: { r1: { id: 'r1', name: 'Product' } as never },
    });
    useDms.setState({
      byRoom: { dm1: { roomId: 'dm1', peerId: 'u2', activity: 0, archivedAt: 0, clearedBefore: '' } },
    });
    useWorkspaces.setState({
      byId: {
        ws1: {
          members: {
            u1: { nickname: '', user: { id: 'u1', displayName: 'Alice', username: 'alice' } },
            u2: { nickname: 'Bobby', user: { id: 'u2', displayName: 'Bob', username: 'bob' } },
          },
          voice: {
            u1: { userId: 'u1', roomId: 'r1', pending: false },
            u2: { userId: 'u2', roomId: 'r1', pending: false },
          },
        } as never,
      },
      users: {
        u1: { id: 'u1', displayName: 'Alice', username: 'alice' } as never,
        u2: { id: 'u2', displayName: 'Bob', username: 'bob' } as never,
      },
    });
  });

  afterEach(() => {
    resetSpeakingLogForTest();
    vi.useRealTimers();
  });

  it('does nothing and registers zero timers when disabled (default)', () => {
    seedEnabled(false);
    startSpeakingLog();

    useVoice.setState({ roomId: 'r1', workspaceId: 'ws1', speaking: { u2: true } });
    vi.advanceTimersByTime(FLUSH_MS * 2);
    useVoice.setState({ speaking: {} });
    for (const fn of leaveHooks) fn();
    useVoice.setState({ roomId: null, workspaceId: null });

    expect(sent).toEqual([]);
    expect(mockPlatform.app.speakingLog).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('logs room_enter, batched speak spans, and room_leave, with zero idle timers', () => {
    seedEnabled(true);
    startSpeakingLog();
    expect(vi.getTimerCount()).toBe(0);

    // Entering a room flushes room_enter right away; no timer while nobody speaks.
    useVoice.setState({ roomId: 'r1', workspaceId: 'ws1', speaking: {} });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'room_enter',
      room_id: 'r1',
      room_name: 'Product',
      participants: [
        { id: 'u1', name: 'Alice', self: true },
        { id: 'u2', name: 'Bobby', self: false },
      ],
    });
    expect(vi.getTimerCount()).toBe(0);

    // Frequent mic level updates do nothing and start no timers.
    useVoice.setState({ levelDb: -30 });
    useVoice.setState({ levelDb: -18 });
    expect(vi.getTimerCount()).toBe(0);
    expect(mockPlatform.app.speakingLog).toHaveBeenCalledTimes(1);

    // Speaking starts the periodic flush timer; after speech ends and flushes, the timer stops.
    useVoice.setState({ speaking: { u2: true } });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2200);
    useVoice.setState({ speaking: {} });
    vi.advanceTimersByTime(FLUSH_MS);

    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      type: 'speak',
      room_id: 'r1',
      room_name: 'Product',
      user_id: 'u2',
      name: 'Bobby',
      self: false,
    });
    if (sent[1]?.type === 'speak') {
      expect(sent[1].end_ms - sent[1].start_ms).toBe(2200);
    }
    expect(vi.getTimerCount()).toBe(0);

    // Active speech right before leaving is flushed in onBeforeLeave without duplicate room_leave.
    useVoice.setState({ speaking: { u1: true } });
    vi.advanceTimersByTime(1500);
    for (const fn of leaveHooks) fn();
    useVoice.setState({ roomId: null, workspaceId: null, speaking: {} });

    expect(sent.map((e) => e.type)).toEqual(['room_enter', 'speak', 'speak', 'room_leave']);
    expect(sent[2]).toMatchObject({ type: 'speak', user_id: 'u1', name: 'Alice', self: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves DM 1:1 call room name and peer when workspaceId is empty', () => {
    seedEnabled(true);
    startSpeakingLog();

    useVoice.setState({ roomId: 'dm1', workspaceId: '', speaking: {} });
    expect(sent[0]).toMatchObject({
      type: 'room_enter',
      room_id: 'dm1',
      room_name: 'DM: Bob',
      participants: [
        { id: 'u1', name: 'Alice', self: true },
        { id: 'u2', name: 'Bob', self: false },
      ],
    });
  });
});

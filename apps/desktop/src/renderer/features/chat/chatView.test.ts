import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mem = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
});
// Frames run on demand (flush), timers are faked.
let frames: Array<() => void> = [];
vi.stubGlobal('requestAnimationFrame', (f: () => void) => frames.push(f));
vi.stubGlobal('cancelAnimationFrame', () => undefined);
const flush = (): void => {
  const run = frames;
  frames = [];
  run.forEach((f) => f());
};

const { HIGHLIGHT_MS, dropMentionMark, flashHighlight, isLatestJump, landJump, useChatView } = await import('./chatView');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  frames = [];
  useChatView.setState({ jump: null, highlight: null, mentionMark: null });
});
afterEach(() => vi.useRealTimers());

describe('the last jump wins (CBF-322)', () => {
  it('a later request — another mention, the same one again — makes the earlier stale', () => {
    useChatView.getState().requestJump('r1', 'm1', { mention: true });
    const first = useChatView.getState().jump;
    useChatView.getState().requestJump('r1', 'm1', { mention: true });
    const again = useChatView.getState().jump;
    expect(first && isLatestJump(first.seq)).toBe(false);
    expect(again && isLatestJump(again.seq)).toBe(true);
    expect(again).toMatchObject({ roomId: 'r1', messageId: 'm1', mention: true });
  });

  it('cancelJumps drops the pending jump and the mark and hands out the latest seq', () => {
    useChatView.getState().requestJump('r1', 'm1');
    const pending = useChatView.getState().jump;
    useChatView.setState({ mentionMark: { scope: 'r1', messageId: 'm1' } });
    const seq = useChatView.getState().cancelJumps();
    expect(useChatView.getState().jump).toBeNull();
    expect(useChatView.getState().mentionMark).toBeNull();
    expect(isLatestJump(seq)).toBe(true);
    expect(pending && isLatestJump(pending.seq)).toBe(false);
  });
});

describe('landing', () => {
  it('a mention jump highlights its row and leaves the «К упоминанию» mark a frame later', () => {
    useChatView.getState().requestJump('r1', 'm1', { mention: true });
    const j = useChatView.getState().jump;
    if (!j) throw new Error('no jump');
    landJump(j);
    expect(useChatView.getState().highlight).toBe('m1');
    expect(useChatView.getState().mentionMark).toBeNull();
    flush();
    expect(useChatView.getState().mentionMark).toEqual({ scope: 'r1', messageId: 'm1' });
    vi.advanceTimersByTime(HIGHLIGHT_MS);
    expect(useChatView.getState().highlight).toBeNull();
  });

  it('a jump that became stale before its frame leaves no mark; a plain jump never does', () => {
    useChatView.getState().requestJump('r1', 'm1', { mention: true });
    const j = useChatView.getState().jump;
    if (!j) throw new Error('no jump');
    landJump(j);
    useChatView.getState().requestJump('r2', 'm2', { mention: true });
    flush();
    expect(useChatView.getState().mentionMark).toBeNull();
    useChatView.getState().requestJump('r3', 'm3');
    const plain = useChatView.getState().jump;
    if (!plain) throw new Error('no jump');
    landJump(plain);
    flush();
    expect(useChatView.getState().mentionMark).toBeNull();
  });

  it('any new jump (the button\'s own return included) hides the button; leaving the feed drops its mark only', () => {
    useChatView.setState({ mentionMark: { scope: 'r1', messageId: 'm1' } });
    dropMentionMark('r2');
    expect(useChatView.getState().mentionMark).not.toBeNull();
    dropMentionMark('r1');
    expect(useChatView.getState().mentionMark).toBeNull();
    useChatView.setState({ mentionMark: { scope: 'r1', messageId: 'm1' } });
    useChatView.getState().requestJump('r1', 'm1');
    expect(useChatView.getState().mentionMark).toBeNull();
  });

  it('the same row highlighted again restarts the highlight (cleared for a frame) with a fresh timer', () => {
    flashHighlight('m1');
    vi.advanceTimersByTime(HIGHLIGHT_MS - 100);
    flashHighlight('m1');
    expect(useChatView.getState().highlight).toBeNull();
    flush();
    expect(useChatView.getState().highlight).toBe('m1');
    // The first timer is gone: still on after it would have fired.
    vi.advanceTimersByTime(200);
    expect(useChatView.getState().highlight).toBe('m1');
    vi.advanceTimersByTime(HIGHLIGHT_MS);
    expect(useChatView.getState().highlight).toBeNull();
  });
});

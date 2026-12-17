import { RoomType, type Room, type Task } from '@calaba/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mem = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
});

const ui = vi.hoisted(() => ({ openRoom: vi.fn(), revealRoom: vi.fn() }));
vi.mock('../stores/ui', () => ({ useUi: { getState: () => ui }, threadDraftKey: (r: string, root: string) => `${r}:${root}` }));
const boards = vi.hoisted(() => ({ loadTask: vi.fn(), openTaskAnywhere: vi.fn() }));
vi.mock('./boards', () => boards);
const threads = vi.hoisted(() => ({ openThread: vi.fn() }));
vi.mock('./threads', () => threads);
vi.mock('./taskTab', () => ({ openInTab: vi.fn(), wantsTab: () => false }));
vi.mock('./calendar', () => ({ openEventOccurrence: vi.fn() }));
vi.mock('./canvas', () => ({ openCanvasHit: vi.fn() }));
vi.mock('./disk', () => ({ openDiskHit: vi.fn() }));
vi.mock('./wiki', () => ({ openWikiHit: vi.fn() }));
vi.mock('../lib/mobile', () => ({ isMobileNow: () => false }));
const toasts = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), fail: vi.fn() }));
vi.mock('../stores/toasts', () => ({ toast: toasts }));

const { openMessage, openTaskComment, openTaskDescription, openTaskHistory } = await import('./searchNav');
const { isLatestJump, useChatView } = await import('../features/chat/chatView');
const { useRooms } = await import('../stores/rooms');
const { useBoards } = await import('../stores/boards');
const { useSession } = await import('../stores/session');

const room = (id: string, type: RoomType): Room => ({ id, type, workspaceId: 'w', name: id }) as Room;
const task = { id: 't', workspaceId: 'w', boardId: 'b', roomId: 'tr' } as Task;

beforeEach(() => {
  vi.clearAllMocks();
  useChatView.setState({ jump: null, mentionMark: null, highlight: null });
  useRooms.setState({ byId: { r: room('r', RoomType.TEXT), tr: room('tr', RoomType.TASK) } });
  useBoards.setState({ roomTask: { tr: 't' }, tasks: {} });
  useSession.setState({ threadsEnabled: true });
});

describe('openMessage from the mentions list (CBF-322)', () => {
  it('a room message: the room opens, the jump is a mention one, the room list scrolls to it quietly', () => {
    openMessage('r', 'm1', '', { mention: true });
    expect(ui.openRoom).toHaveBeenCalledWith('w', 'r');
    expect(useChatView.getState().jump).toMatchObject({ roomId: 'r', messageId: 'm1', mention: true });
    expect(ui.revealRoom).toHaveBeenCalledWith('w', 'r', { quiet: true });
  });

  it('a reply in a thread: the thread opens on it and the thread scope takes the jump', () => {
    openMessage('r', 'm2', 'root', { mention: true });
    expect(threads.openThread).toHaveBeenCalledWith('r', 'root', 'm2');
    expect(useChatView.getState().jump).toMatchObject({ roomId: 'r:root', messageId: 'm2', mention: true });
  });

  it('a search jump stays as it was: no mention mark, no room list scroll', () => {
    openMessage('r', 'm1');
    expect(useChatView.getState().jump?.mention).toBeUndefined();
    expect(ui.revealRoom).not.toHaveBeenCalled();
  });

  it('a room no longer known (access revoked): a toast, no jump', () => {
    openMessage('gone', 'm1', '', { mention: true });
    expect(toasts.info).toHaveBeenCalled();
    expect(useChatView.getState().jump).toBeNull();
    expect(ui.openRoom).not.toHaveBeenCalled();
  });
});

describe('openTaskComment', () => {
  it('the task opens and its comment room takes a mention jump', async () => {
    useBoards.setState({ tasks: { t: task } });
    await openTaskComment('t', 'c1', useChatView.getState().cancelJumps(), true);
    expect(boards.openTaskAnywhere).toHaveBeenCalledWith(task);
    expect(useChatView.getState().jump).toMatchObject({ roomId: 'tr', messageId: 'c1', mention: true });
  });

  it('a task still loading when another mention is clicked is dropped (the last click wins)', async () => {
    let resolve: (t: Task) => void = () => undefined;
    boards.loadTask.mockReturnValue(new Promise<Task>((r) => (resolve = r)));
    const pending = openTaskComment('t', 'c1', useChatView.getState().cancelJumps(), true);
    openMessage('r', 'm9', '', { mention: true });
    const latest = useChatView.getState().jump;
    resolve(task);
    await pending;
    expect(boards.openTaskAnywhere).not.toHaveBeenCalled();
    expect(useChatView.getState().jump).toBe(latest);
    expect(latest && isLatestJump(latest.seq)).toBe(true);
  });

  it('a deleted or forbidden task: a toast, nothing opened, no jump', async () => {
    boards.loadTask.mockResolvedValue(null);
    await openTaskComment('t', 'c1', useChatView.getState().cancelJumps(), true);
    expect(toasts.info).toHaveBeenCalled();
    expect(boards.openTaskAnywhere).not.toHaveBeenCalled();
    expect(useChatView.getState().jump).toBeNull();
  });
});

describe('openTaskHistory / openTaskDescription (CBF-322 stage 2)', () => {
  it('the task opens and its history / description scope takes a mention jump', async () => {
    useBoards.setState({ tasks: { t: task } });
    await openTaskHistory('t', 'a1', useChatView.getState().cancelJumps());
    expect(boards.openTaskAnywhere).toHaveBeenCalledWith(task);
    expect(useChatView.getState().jump).toMatchObject({ roomId: 'hist:t', messageId: 'a1', mention: true });
    await openTaskDescription('t', 'me', useChatView.getState().cancelJumps());
    expect(useChatView.getState().jump).toMatchObject({ roomId: 'desc:t', messageId: 'me', mention: true });
  });

  it('a later click wins over a task still loading', async () => {
    let resolve: (t: Task) => void = () => undefined;
    boards.loadTask.mockReturnValue(new Promise<Task>((r) => (resolve = r)));
    const pending = openTaskHistory('t', 'a1', useChatView.getState().cancelJumps());
    openMessage('r', 'm9', '', { mention: true });
    resolve(task);
    await pending;
    expect(boards.openTaskAnywhere).not.toHaveBeenCalled();
    expect(useChatView.getState().jump?.roomId).toBe('r');
  });
});

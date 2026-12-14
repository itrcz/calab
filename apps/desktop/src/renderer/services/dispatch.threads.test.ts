import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { DispatchEventSchema, MessageSchema, RoomSchema, RoomType, ThreadStateSchema, ThreadSummarySchema, type Message } from '@calaba/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ADR-0192 §2, §5, S4: what a thread reply does on this client — the «Треды» unread of an addressee,
 * nothing for anyone else, never the room's badge, preview or order; the open panel in a focused
 * window reads at once; a blocked author lights nothing; a gone thread drops its state.
 */
const mem = new Map<string, string>();
vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
const focus = vi.hoisted(() => ({ on: false }));
vi.stubGlobal('document', { hasFocus: () => focus.on, hidden: false });
vi.stubGlobal('window', globalThis);

const onThreadReply = vi.fn<(m: Message, ws: string, addressed: boolean, visible: boolean) => void>();
const onIncomingMessage = vi.fn();
const threadsGet = vi.fn();
vi.mock('./voice', () => ({ voice: { leave: vi.fn(), currentRoomId: null, onMoved: vi.fn(), reconcileSelfState: vi.fn(), stopStream: vi.fn(), checkSeat: vi.fn(), onGatewayBack: vi.fn(), refreshRights: vi.fn() } }));
vi.mock('./chat', () => ({ resyncLoadedRooms: vi.fn(() => Promise.resolve()), resyncPins: vi.fn(() => Promise.resolve()), retryFailedLoads: vi.fn(() => Promise.resolve()), loadErrText: () => 'err' }));
vi.mock('./mentions', () => ({ loadMentions: () => Promise.resolve() }));
vi.mock('./notify', async () => {
  const lib = await vi.importActual<typeof import('../lib/mentions')>('../lib/mentions');
  return {
    onIncomingMessage: (...a: unknown[]): void => void onIncomingMessage(...a),
    onThreadReply: (...a: Parameters<typeof onThreadReply>): void => onThreadReply(...a),
    mentionsMe: lib.mentionsMe,
  };
});
vi.mock('./profile', () => ({ applyUserSettings: vi.fn() }));
vi.mock('../stores/toasts', () => ({ toast: { info: vi.fn(), error: vi.fn(), fail: vi.fn() } }));
vi.mock('../platform', () => ({ platform: { kind: 'web', app: { log: () => undefined } } }));
vi.mock('../lib/api/endpoints', () => ({ api: { threads: { get: (...a: unknown[]): unknown => threadsGet(...a) as unknown } } }));

const { applyDispatch } = await import('./dispatch');
const { useThreads } = await import('../stores/threads');
const { useRooms } = await import('../stores/rooms');
const { useSession } = await import('../stores/session');
const { useBlocks } = await import('../stores/blocks');
const { useUi } = await import('../stores/ui');
const { useInbox } = await import('../stores/inbox');
const { useRoomPreviews } = await import('../stores/roomPreviews');
const { HOME } = await import('../stores/dms');

const ME = '0190a0b0-0000-7000-8000-00000000000a';
const ROOM = 'r1';
const ROOT = '0190a0b0-0000-7000-8000-000000000100';
let seq = 200;
const reply = (extra: MessageInitShape<typeof MessageSchema> = {}): Message =>
  create(MessageSchema, { id: `0190a0b0-0000-7000-8000-${String(++seq).padStart(12, '0')}`, roomId: ROOM, authorId: 'u2', content: 'ответ', threadRootId: ROOT, ...extra });
const send = (ev: MessageInitShape<typeof DispatchEventSchema>['event']): void => applyDispatch(create(DispatchEventSchema, { event: ev }));
const created = (m: Message, subscribed: boolean): void => send({ case: 'threadMessageCreate', value: { workspaceId: 'w1', message: m, subscribed } });
const unread = (): number => useThreads.getState().unreadByScope['w1'] ?? 0;

beforeEach(() => {
  focus.on = false;
  onThreadReply.mockClear();
  threadsGet.mockReset();
  useThreads.getState().reset();
  useRooms.getState().reset();
  useRooms.getState().upsertMany([create(RoomSchema, { id: ROOM, workspaceId: 'w1', type: RoomType.TEXT, name: 'общий' }), create(RoomSchema, { id: 'dm1', workspaceId: '', type: RoomType.DM })]);
  useRooms.getState().setRead(ROOM, '0190a0b0-0000-7000-8000-000000000001');
  useSession.setState({ me: { user: { id: ME } }, threadsEnabled: true } as never);
  useBlocks.setState({ ids: {} } as never);
  useUi.setState({ thread: null });
  useInbox.getState().reset();
});

describe('THREAD_MESSAGE_CREATE (ADR-0192 §5)', () => {
  it('to a follower: «Треды» unread (+1 thread, not per reply); the room stays read, unbadged, its preview and order as they were', () => {
    const rooms = useRooms.getState();
    const previews = useRoomPreviews.getState();
    created(reply(), true);
    created(reply(), true);
    expect(unread()).toBe(1);
    expect(useThreads.getState().state[ROOT]).toMatchObject({ subscribed: true, unread: true });
    const after = useRooms.getState();
    expect(after.unread).toBe(rooms.unread);
    expect(after.mentions).toBe(rooms.mentions);
    expect(after.lastMessage).toBe(rooms.lastMessage);
    expect(after.readState).toBe(rooms.readState);
    expect(useRoomPreviews.getState()).toBe(previews);
    expect(onIncomingMessage).not.toHaveBeenCalled();
    expect(onThreadReply).toHaveBeenLastCalledWith(expect.anything(), 'w1', true, false);
  });

  it('someone not addressed (only the panel open): nothing lit, never notified', () => {
    created(reply(), false);
    expect(unread()).toBe(0);
    expect(onThreadReply).toHaveBeenLastCalledWith(expect.anything(), 'w1', false, false);
  });

  it('a blocked author lights nothing and notifies nobody', () => {
    useBlocks.setState({ ids: { u2: true } } as never);
    created(reply(), true);
    expect(unread()).toBe(0);
    expect(onThreadReply).not.toHaveBeenCalled();
  });

  it('my own reply (another device) changes nothing here: THREAD_STATE_UPDATE carries it', () => {
    created(reply({ authorId: ME }), true);
    expect(unread()).toBe(0);
    expect(onThreadReply).not.toHaveBeenCalled();
  });

  it('the open panel in a focused window reads at once; an unfocused window does not', () => {
    useUi.setState({ thread: { roomId: ROOM, rootId: ROOT, jumpTo: '' } });
    focus.on = true;
    created(reply(), true);
    expect(unread()).toBe(0);
    expect(onThreadReply).toHaveBeenLastCalledWith(expect.anything(), 'w1', true, true);
    focus.on = false;
    created(reply(), true);
    expect(unread()).toBe(1);
  });

  it('mentioned while not known to follow: the server\'s state decides — turned off stays dark, a mention that subscribed lights', async () => {
    // Turned off: the server keeps no unread.
    useThreads.getState().setState(create(ThreadStateSchema, { roomId: ROOM, rootId: ROOT, subscribed: false }));
    threadsGet.mockResolvedValue({ replies: [], state: create(ThreadStateSchema, { roomId: ROOM, rootId: ROOT, subscribed: false }) });
    created(reply({ content: `@${ME} глянь` }), true);
    await vi.waitFor(() => expect(threadsGet).toHaveBeenCalledTimes(1));
    expect(unread()).toBe(0);
    // Only viewed before (cached «not following»): the mention subscribed me — unread.
    threadsGet.mockResolvedValue({ replies: [], state: create(ThreadStateSchema, { roomId: ROOM, rootId: ROOT, subscribed: true, unread: true, mentioned: true }) });
    created(reply({ content: `@${ME} глянь` }), true);
    await vi.waitFor(() => expect(unread()).toBe(1));
    // Unknown state, not mentioned: a follower at once, no request.
    useThreads.getState().reset();
    threadsGet.mockClear();
    created(reply(), true);
    expect(unread()).toBe(1);
    expect(threadsGet).not.toHaveBeenCalled();
  });

  it('addressed, not mentioned: a follower whatever a stale cached «not following» says; mentions while a probe is out ask once', async () => {
    useThreads.getState().setState(create(ThreadStateSchema, { roomId: ROOM, rootId: ROOT, subscribed: false }));
    created(reply(), true);
    expect(unread()).toBe(1);
    expect(threadsGet).not.toHaveBeenCalled();
    useThreads.getState().reset();
    useThreads.getState().setState(create(ThreadStateSchema, { roomId: ROOM, rootId: ROOT, subscribed: false }));
    let answer: (v: unknown) => void = () => undefined;
    threadsGet.mockReturnValue(new Promise((r) => (answer = r)));
    for (let i = 0; i < 5; i++) created(reply({ content: `@${ME} глянь` }), true);
    expect(threadsGet).toHaveBeenCalledTimes(1);
    answer({ replies: [], state: create(ThreadStateSchema, { roomId: ROOM, rootId: ROOT, subscribed: true, unread: true, mentioned: true }) });
    await vi.waitFor(() => expect(unread()).toBe(1));
  });

  it('a DM thread counts in «Личные» (HOME)', () => {
    send({ case: 'threadMessageCreate', value: { workspaceId: '', message: reply({ roomId: 'dm1' }), subscribed: true } });
    expect(useThreads.getState().unreadByScope).toEqual({ [HOME]: 1 });
  });
});

describe('THREAD_STATE_UPDATE / THREAD_UPDATE', () => {
  it('read on another device clears «Треды»; a gone thread (THREAD_UPDATE without a summary) drops its state', () => {
    created(reply(), true);
    send({ case: 'threadStateUpdate', value: { state: create(ThreadStateSchema, { roomId: ROOM, rootId: ROOT, subscribed: true, unread: false, lastReadReplyId: 'x' }) } });
    expect(unread()).toBe(0);
    created(reply(), true);
    expect(unread()).toBe(1);
    send({ case: 'threadUpdate', value: { workspaceId: 'w1', roomId: ROOM, rootId: ROOT } });
    expect(useThreads.getState().state[ROOT]).toBeUndefined();
    expect(unread()).toBe(0);
  });

  it('THREAD_UPDATE with a summary leaves the state alone', () => {
    created(reply(), true);
    send({ case: 'threadUpdate', value: { workspaceId: 'w1', roomId: ROOM, rootId: ROOT, thread: create(ThreadSummarySchema, { replyCount: 2 }) } });
    expect(unread()).toBe(1);
  });
});

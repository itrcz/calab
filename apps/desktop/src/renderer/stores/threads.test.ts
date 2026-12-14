import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { MessageSchema, RoomSchema, RoomType, ThreadStateSchema, ThreadSummarySchema, type Message } from '@calaba/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { HOME } from './dms';
import { useMessages } from './messages';
import { useRooms } from './rooms';
import { MAX_KEPT_THREADS, keepThread, stateSeq, unreadThreadsTotal, useThreads, type ThreadWindow } from './threads';

const msg = (id: string, extra: MessageInitShape<typeof MessageSchema> = {}): Message => create(MessageSchema, { id, roomId: 'r', authorId: 'u', content: id, ...extra });
const summary = (n: number, last = 'r9') => create(ThreadSummarySchema, { replyCount: n, lastReplyId: last, participantIds: ['u'] });
const feed = (): Message[] => useMessages.getState().rooms['r']?.items.map((c) => c.msg) ?? [];
const replies = (root = 'm2'): string[] => useThreads.getState().byRoot[root]?.items.map((c) => c.key) ?? [];

beforeEach(() => {
  useMessages.getState().reset();
  useThreads.getState().reset();
  // The room's feed: m1, m2 (a root with 2 replies), m3; newest first as the API gives it.
  useMessages.getState().prependPage('r', [msg('m3'), msg('m2', { thread: summary(2) }), msg('m1')], false);
  // The thread's window: the root and its replies.
  useThreads.getState().setLatest('r', 'm2', msg('m2', { thread: summary(2) }), [msg('r2', { threadRootId: 'm2' }), msg('r1', { threadRootId: 'm2' })], false);
});

describe('ADR-0192 §8: thread reducers', () => {
  it('THREAD_UPDATE replaces exactly one feed row; the other rows keep their objects', () => {
    const before = useMessages.getState().rooms['r']?.items ?? [];
    useMessages.getState().patchThread('r', 'm2', summary(3));
    const after = useMessages.getState().rooms['r']?.items ?? [];
    expect(after.map((c, i) => c === before[i])).toEqual([true, false, true]);
    expect(after[1]?.msg.thread?.replyCount).toBe(3);
  });

  it('THREAD_UPDATE of a room not loaded writes nothing at all', () => {
    const s = useMessages.getState();
    useMessages.getState().patchThread('other', 'x', summary(1));
    expect(useMessages.getState()).toBe(s);
  });

  it('MESSAGE_UPDATE without the summary (events never carry it) keeps the aggregate', () => {
    useMessages.getState().upsert(msg('m2', { content: 'edited' }));
    const row = feed()[1];
    expect(row?.content).toBe('edited');
    expect(row?.thread?.replyCount).toBe(2);
  });

  it('MESSAGE_DELETE with thread_kept: the root becomes its placeholder; THREAD_UPDATE without a thread removes it', () => {
    useMessages.getState().tombstone('r', 'm2');
    useThreads.getState().tombstoneRoot('m2');
    expect(feed()[1]).toMatchObject({ id: 'm2', deleted: true, content: '' });
    expect(feed()[1]?.thread?.replyCount).toBe(2);
    expect(useThreads.getState().byRoot['m2']?.root?.deleted).toBe(true);
    useMessages.getState().patchThread('r', 'm2', undefined);
    expect(feed().map((m) => m.id)).toEqual(['m1', 'm3']);
  });

  it('THREAD_UPDATE without a thread on a live root clears its strip, the row stays', () => {
    useMessages.getState().patchThread('r', 'm2', undefined);
    expect(feed()[1]?.id).toBe('m2');
    expect(feed()[1]?.thread).toBeUndefined();
  });

  it('THREAD_MESSAGE_CREATE (a reply outside the feed) never touches useMessages', () => {
    const s = useMessages.getState();
    const reply = msg('r3', { threadRootId: 'm2' });
    useThreads.getState().upsert(reply);
    useMessages.getState().upsert(reply); // even a stray call: a thread-only reply is not a feed message
    expect(useMessages.getState()).toBe(s);
    expect(replies()).toEqual(['r1', 'r2', 'r3']);
  });

  it('a broadcast reply (THREAD_MESSAGE_CREATE, then MESSAGE_CREATE) is one row by id in each window', () => {
    const b = msg('r3', { threadRootId: 'm2', threadBroadcast: true });
    useThreads.getState().upsert(b);
    useThreads.getState().upsert(b);
    useMessages.getState().upsert(b);
    useMessages.getState().upsert(b);
    expect(replies()).toEqual(['r1', 'r2', 'r3']);
    expect(feed().map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'r3']);
    expect(useThreads.getState().byRoot['m2']?.items[2]?.msg.id).toBe(feed()[3]?.id);
  });

  it('the optimistic reply is replaced by the server copy by nonce', () => {
    useThreads.getState().addPending('m2', { key: 'local:n1', msg: msg('', { nonce: 'n1', threadRootId: 'm2' }), status: 'pending' });
    useThreads.getState().upsert(msg('r3', { nonce: 'n1', threadRootId: 'm2' }), { rest: true });
    expect(replies()).toEqual(['r1', 'r2', 'r3']);
  });

  it('THREAD_MESSAGE_DELETE removes the reply; an edit of the root keeps the summary', () => {
    useThreads.getState().remove('m2', 'r1');
    expect(replies()).toEqual(['r2']);
    useThreads.getState().updateRoot(msg('m2', { content: 'new' }));
    expect(useThreads.getState().byRoot['m2']?.root).toMatchObject({ content: 'new' });
    expect(useThreads.getState().byRoot['m2']?.root?.thread?.replyCount).toBe(2);
  });

  it('a reaction of a thread-only reply changes its window and nothing in the feed', () => {
    const s = useMessages.getState();
    useThreads.getState().applyReaction('r1', '👍', true, true);
    expect(useThreads.getState().byRoot['m2']?.items[0]?.msg.reactions).toEqual([expect.objectContaining({ emoji: '👍', count: 1, me: true })]);
    expect(useMessages.getState()).toBe(s);
  });
});

describe('kept windows (ADR-0192 §8: the open one and three closed)', () => {
  const win = (unsent = false): ThreadWindow => ({ roomId: 'r', root: null, items: unsent ? [{ key: 'local:x', msg: msg(''), status: 'failed' }] : [], hasMoreBefore: false, hasMoreAfter: false, loading: false, loaded: true, error: null, base: 0 });

  it('opening a fifth thread drops the least recently opened', () => {
    const byRoot = { a: win(), b: win(), c: win(), d: win() };
    const { kept, drop } = keepThread(['a', 'b', 'c', 'd'], 'e', byRoot);
    expect(kept).toEqual(['b', 'c', 'd', 'e']);
    expect(drop).toEqual(['a']);
    expect(kept.length).toBe(MAX_KEPT_THREADS);
  });

  it('reopening a kept thread moves it to the end and drops nothing', () => {
    expect(keepThread(['a', 'b', 'c', 'd'], 'b', {})).toEqual({ kept: ['a', 'c', 'd', 'b'], drop: [] });
  });

  it('a window holding an unsent reply is never dropped', () => {
    const { kept, drop } = keepThread(['a', 'b', 'c', 'd'], 'e', { a: win(true), b: win(), c: win(), d: win() });
    expect(drop).toEqual(['b']);
    expect(kept).toEqual(['a', 'c', 'd', 'e']);
  });

  it('touch() drops the windows past the cap from the store', () => {
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      useThreads.getState().setLatest('r', id, msg(id), [], false);
      useThreads.getState().touch(id);
    }
    expect(Object.keys(useThreads.getState().byRoot).sort()).toEqual(['b', 'c', 'd', 'e', 'm2']);
    expect(useThreads.getState().kept).toEqual(['b', 'c', 'd', 'e']);
  });
});

describe('ADR-0192 §8: «Треды» counts', () => {
  const st = (rootId: string, roomId: string, unread: boolean, extra: Partial<{ subscribed: boolean; lastReadReplyId: string; mentioned: boolean }> = {}) =>
    create(ThreadStateSchema, { rootId, roomId, subscribed: true, unread, lastReadReplyId: '', ...extra });
  beforeEach(() => {
    useRooms.getState().reset();
    useRooms.getState().upsertMany([
      create(RoomSchema, { id: 'w1r', workspaceId: 'w1', type: RoomType.TEXT }),
      create(RoomSchema, { id: 'w2r', workspaceId: 'w2', type: RoomType.VOICE }),
      create(RoomSchema, { id: 'dm', workspaceId: '', type: RoomType.DM }),
    ]);
  });

  it('READY: unread followed threads per scope — a workspace, HOME for a DM; read, unfollowed and unknown rooms do not count', () => {
    useThreads.getState().setStates([st('a', 'w1r', true), st('b', 'w1r', true), st('c', 'w2r', false), st('d', 'dm', true), st('e', 'w2r', true, { subscribed: false }), st('f', 'gone', true)]);
    expect(useThreads.getState().unreadByScope).toEqual({ w1: 2, [HOME]: 1 });
    expect(unreadThreadsTotal(useThreads.getState())).toBe(3);
  });

  it('a state change moves the count; THREAD_STATE_UPDATE read → 0; a thread gone drops its state', () => {
    useThreads.getState().setStates([st('a', 'w1r', true)]);
    useThreads.getState().setState(st('a', 'w1r', false, { lastReadReplyId: 'x' }));
    expect(useThreads.getState().unreadByScope).toEqual({});
    useThreads.getState().setState(st('a', 'w1r', true));
    useThreads.getState().dropState('a');
    expect(useThreads.getState().state['a']).toBeUndefined();
    expect(useThreads.getState().unreadByScope).toEqual({});
  });

  it('a room known later (a DM created after READY) is counted then', () => {
    useThreads.getState().setStates([st('a', 'late', true)]);
    expect(useThreads.getState().unreadByScope).toEqual({});
    useRooms.getState().upsert(create(RoomSchema, { id: 'late', workspaceId: 'w2', type: RoomType.TEXT }));
    expect(useThreads.getState().unreadByScope).toEqual({ w2: 1 });
  });

  it('an unchanged state, an unchanged count and an empty patch wake nobody', () => {
    useThreads.getState().setStates([st('a', 'w1r', true)]);
    let calls = 0;
    const off = useThreads.subscribe(() => (calls += 1));
    useThreads.getState().setState(st('a', 'w1r', true));
    useThreads.getState().recount();
    useThreads.getState().patchSummary('nope', undefined);
    useThreads.getState().applyReaction('nope', '👍', true, true);
    off();
    expect(calls).toBe(0);
  });

  it('a REST state never overwrites one an event brought while the request was out', () => {
    const since = stateSeq();
    useThreads.getState().setState(st('a', 'w1r', false, { lastReadReplyId: 'r9' })); // THREAD_STATE_UPDATE meanwhile
    useThreads.getState().setStateIfFresh(st('a', 'w1r', true), since);
    expect(useThreads.getState().state['a']?.unread).toBe(false);
    useThreads.getState().setStateIfFresh(st('b', 'w1r', true), since); // untouched since: applied
    expect(useThreads.getState().unreadByScope).toEqual({ w1: 1 });
  });
});

import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { MessageSchema, TaskNoticeEntrySchema, TaskNoticeKind } from '@calaba/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mem = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
});
vi.stubGlobal('document', { hasFocus: () => true });

const api = vi.hoisted(() => ({ mentions: vi.fn(), taskNotices: vi.fn(), wikiNotices: vi.fn(), dismissInbox: vi.fn(), readInbox: vi.fn() }));
const messagesApi = vi.hoisted(() => ({ markRead: vi.fn() }));
const boards = vi.hoisted(() => ({ markTaskReadById: vi.fn(), applyTasksRead: vi.fn(), openTaskAnywhere: vi.fn() }));
const toasts = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), fail: vi.fn() }));
vi.mock('../lib/api/endpoints', () => ({ api: { me: api, messages: messagesApi } }));
vi.mock('./boards', () => boards);
const nav = vi.hoisted(() => ({ openMessage: vi.fn(), openTaskComment: vi.fn(), openTaskHistory: vi.fn(), openTaskDescription: vi.fn() }));
vi.mock('./searchNav', () => nav);
vi.mock('../stores/toasts', () => ({ toast: toasts }));
vi.mock('../lib/log', () => ({ log: { warn: () => undefined } }));
vi.mock('../platform', () => ({ platform: { kind: 'web', app: { log: () => undefined } } }));

const { dismissInboxItem, isBotUser, loadMentions, noticeTarget, openInboxMention, openInboxNotice, readAllInboxTasks } = await import('./mentions');
const { primaryNotice } = await import('../stores/inboxUnread');
const { useWorkspaces } = await import('../stores/workspaces');
const { isLatestJump, useChatView } = await import('../features/chat/chatView');
const { useSession } = await import('../stores/session');
const { useBoards } = await import('../stores/boards');
const { useRooms } = await import('../stores/rooms');
const { useInbox } = await import('../stores/inbox');

const id = (n: number): string => `0190a0b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const mention = (roomId: string, n: number) => create(MessageSchema, { id: id(n), roomId, authorId: 'other' });
const m = (mid: string) => create(MessageSchema, { id: mid, roomId: 'a' });
const n = (nid: string) => create(TaskNoticeEntrySchema, { id: nid, taskId: 't' });

beforeEach(() => {
  useRooms.getState().reset();
  useInbox.getState().reset();
  api.mentions.mockReset();
  api.taskNotices.mockReset();
  api.taskNotices.mockResolvedValue({ entries: [], hasMore: false });
  api.wikiNotices.mockReset();
  api.wikiNotices.mockResolvedValue({ entries: [], hasMore: false });
});

describe('loadMentions (review N7)', () => {
  it('fills the inbox list only: badges come from the read-state counters, never from history', async () => {
    api.mentions.mockResolvedValue({ messages: [mention('open', 5), mention('other', 6)], hasMore: false });
    await loadMentions();
    expect(useInbox.getState().items).toHaveLength(2);
    expect(useRooms.getState().mentions).toEqual({}); // no phantom badge on the open room
  });
});

describe('loadMentions (ADR-0141)', () => {
  it('loads chat mentions and task notices side by side', async () => {
    api.mentions.mockResolvedValue({ messages: [m('04')], hasMore: false });
    api.taskNotices.mockResolvedValue({ entries: [n('05')], hasMore: true });
    await loadMentions();
    const s = useInbox.getState();
    expect(s.loaded).toBe(true);
    expect(s.items.map((x) => x.id)).toEqual(['04']);
    expect(s.notices.map((x) => x.id)).toEqual(['05']);
    expect(s.noticesHasMore).toBe(true);
    // Older: only the list that has more pages on, from its oldest id.
    api.taskNotices.mockResolvedValue({ entries: [n('01')], hasMore: false });
    await loadMentions(true);
    expect(api.mentions).toHaveBeenCalledTimes(1);
    expect(api.taskNotices).toHaveBeenLastCalledWith({ limit: 30, before: '05' });
    expect(useInbox.getState().notices.map((x) => x.id)).toEqual(['05', '01']);
  });

  it('pages task notices by next_before, past a page of tasks hidden now', async () => {
    api.mentions.mockResolvedValue({ messages: [], hasMore: false });
    // The whole first page is of tasks the caller no longer sees: no entries, a cursor.
    api.taskNotices.mockResolvedValue({ entries: [], hasMore: true, nextBefore: '09' });
    await loadMentions();
    expect(useInbox.getState().noticesHasMore).toBe(true);
    api.taskNotices.mockResolvedValue({ entries: [n('07'), n('06')], hasMore: true, nextBefore: '03' });
    await loadMentions(true);
    expect(api.taskNotices).toHaveBeenLastCalledWith({ limit: 30, before: '09' });
    api.taskNotices.mockResolvedValue({ entries: [n('02')], hasMore: false, nextBefore: '' });
    await loadMentions(true);
    expect(api.taskNotices).toHaveBeenLastCalledWith({ limit: 30, before: '03' });
    expect(useInbox.getState().notices.map((x) => x.id)).toEqual(['07', '06', '02']);
    expect(useInbox.getState().noticesHasMore).toBe(false);
  });

  it('a mention list emptied by the ✕ (CBF-155) still pages: from the top, the server skips the dismissed', async () => {
    api.mentions.mockResolvedValue({ messages: [m('04'), m('03')], hasMore: true });
    await loadMentions();
    useInbox.getState().dismiss(['04', '03']);
    api.mentions.mockResolvedValue({ messages: [m('02')], hasMore: false });
    await loadMentions(true);
    expect(api.mentions).toHaveBeenLastCalledWith({ limit: 30 });
    expect(useInbox.getState().items.map((x) => x.id)).toEqual(['02']);
    expect(useInbox.getState().hasMore).toBe(false);
  });

  it('one failing list does not empty the other', async () => {
    api.mentions.mockRejectedValue(new Error('down'));
    api.taskNotices.mockResolvedValue({ entries: [n('05')], hasMore: false });
    await loadMentions();
    const s = useInbox.getState();
    expect(s.loaded).toBe(true);
    expect(s.loading).toBe(false);
    expect(s.notices).toHaveLength(1);
  });
});

describe('dismissInboxItem (CBF-155)', () => {
  beforeEach(() => {
    api.dismissInbox.mockReset();
    messagesApi.markRead.mockReset().mockResolvedValue(undefined);
    boards.markTaskReadById.mockReset();
    toasts.fail.mockReset();
  });

  it('removes an unread mention at once, reads it up to the mention and sends its id', async () => {
    const x = mention('r1', 7);
    useInbox.getState().addPage([x, mention('r1', 3)], false, false);
    api.dismissInbox.mockResolvedValue(undefined);
    const done = dismissInboxItem({ m: x });
    expect(useInbox.getState().items.map((i) => i.id)).toEqual([id(3)]); // optimistic
    await done;
    expect(api.dismissInbox).toHaveBeenCalledWith({ messageIds: [id(7)] });
    expect(useRooms.getState().readState['r1']).toBe(id(7));
    expect(messagesApi.markRead).toHaveBeenCalledWith('r1', id(7));
  });

  it('a read mention does not move the marker; a refusal brings the card back with a toast', async () => {
    const x = mention('r1', 5);
    useRooms.getState().setRead('r1', id(9));
    useInbox.getState().addPage([x], false, false);
    api.dismissInbox.mockRejectedValue(new Error('down'));
    await dismissInboxItem({ m: x });
    expect(messagesApi.markRead).not.toHaveBeenCalled();
    expect(useInbox.getState().items.map((i) => i.id)).toEqual([id(5)]);
    expect(toasts.fail).toHaveBeenCalledTimes(1);
  });

  it('a task row: sends all of its notice ids and reads the task (ADR-0176)', async () => {
    api.dismissInbox.mockResolvedValue(undefined);
    const older = n('01');
    const latest = n('02');
    useInbox.getState().addNotices([latest, older], false, false);
    await dismissInboxItem({ group: [latest, older] });
    expect(boards.markTaskReadById).toHaveBeenCalledWith('t');
    expect(api.dismissInbox).toHaveBeenLastCalledWith({ noticeIds: ['02', '01'] });
    expect(useInbox.getState().notices).toEqual([]);
  });

  it('a refused task row comes back whole', async () => {
    api.dismissInbox.mockRejectedValue(new Error('500'));
    const older = n('01');
    const latest = n('02');
    useInbox.getState().addNotices([latest, older], false, false);
    await dismissInboxItem({ group: [latest, older] });
    expect(useInbox.getState().notices.map((e) => e.id)).toEqual(['02', '01']);
    expect(toasts.fail).toHaveBeenCalled();
  });
});

describe('readAllInboxTasks (ADR-0176)', () => {
  const unreadNotice = (nid: string, taskId: string) => create(TaskNoticeEntrySchema, { id: nid, taskId, unread: true });
  beforeEach(() => {
    boards.applyTasksRead.mockReset();
    api.readInbox.mockReset();
    toasts.fail.mockReset();
    useBoards.setState({ unread: { t2: 'w' } });
  });

  it('reads what this client knows at once, then what the server read', async () => {
    useInbox.getState().addNotices([unreadNotice('02', 't1')], false, false);
    api.readInbox.mockResolvedValue({ taskIds: ['t1', 't2', 't7'] });
    await readAllInboxTasks();
    expect(boards.applyTasksRead.mock.calls[0]?.[0]).toEqual(['t2', 't1']);
    expect(useInbox.getState().notices.every((e) => !e.unread)).toBe(true);
    expect(api.readInbox).toHaveBeenCalledWith({ all: true });
    expect(boards.applyTasksRead.mock.calls[1]?.[0]).toEqual(['t1', 't2', 't7']);
  });

  it('a refusal shows a toast and reloads the notices from the server', async () => {
    useInbox.getState().addNotices([unreadNotice('02', 't1')], false, false);
    api.readInbox.mockRejectedValue(new Error('500'));
    api.taskNotices.mockResolvedValue({ entries: [unreadNotice('02', 't1')], hasMore: false });
    api.mentions.mockResolvedValue({ messages: [], hasMore: false });
    await readAllInboxTasks();
    await vi.waitFor(() => expect(useInbox.getState().notices[0]?.unread).toBe(true));
    expect(toasts.fail).toHaveBeenCalled();
  });
});

describe('thread mentions (ADR-0192 §6, CBF-258 S5→S4)', () => {
  it('asks for replies outside the feed (threads=1) only while threads are on', async () => {
    api.mentions.mockResolvedValue({ messages: [], hasMore: false });
    useSession.setState({ threadsEnabled: false });
    await loadMentions();
    expect(api.mentions.mock.calls[0]?.[0]).not.toHaveProperty('threads');
    useInbox.getState().reset();
    useSession.setState({ threadsEnabled: true });
    await loadMentions();
    expect(api.mentions.mock.calls[1]?.[0]).toMatchObject({ threads: 1 });
    useSession.setState({ threadsEnabled: false });
  });

  it('a reply outside the feed opens its thread and never moves the room marker; a feed mention (or a broadcast reply) reads the room', () => {
    nav.openMessage.mockClear();
    messagesApi.markRead.mockReset();
    messagesApi.markRead.mockResolvedValue(undefined);
    openInboxMention({ id: id(9), roomId: 'r', threadRootId: id(1), threadBroadcast: false });
    expect(nav.openMessage).toHaveBeenLastCalledWith('r', id(9), id(1), { mention: true });
    expect(messagesApi.markRead).not.toHaveBeenCalled();
    openInboxMention({ id: id(10), roomId: 'r', threadRootId: id(1), threadBroadcast: true });
    expect(nav.openMessage).toHaveBeenLastCalledWith('r', id(10), '', { mention: true });
    openInboxMention({ id: id(11), roomId: 'r', threadRootId: '', threadBroadcast: false });
    expect(nav.openMessage).toHaveBeenLastCalledWith('r', id(11), '', { mention: true });
    expect(useRooms.getState().readState['r']).toBe(id(11));
  });
});

describe('task rows of the inbox (CBF-322)', () => {
  const entry = (nid: string, kind: TaskNoticeKind, messageId = '', activityId = '') =>
    create(TaskNoticeEntrySchema, { id: nid, taskId: 't', workspaceId: 'w', boardId: 'b', notice: { kind, messageId, activityId, actorId: 'u' } });
  const at = (g: Parameters<typeof noticeTarget>[0]) => {
    const to = noticeTarget(g);
    return to && [to.at, to.id];
  };

  it('the newest notice of the row decides: a comment (or a mention in one) leads to that comment', () => {
    expect(noticeTarget([entry(id(3), TaskNoticeKind.COMMENT, id(30)), entry(id(2), TaskNoticeKind.STATUS)])).toEqual({ taskId: 't', workspaceId: 'w', boardId: 'b', at: 'comment', id: id(30) });
    expect(at([entry(id(4), TaskNoticeKind.MENTIONED, id(40))])).toEqual(['comment', id(40)]);
  });

  it('a status / assignee event leads to its history entry, a mention without a comment to the description (stage 2)', () => {
    expect(at([entry(id(5), TaskNoticeKind.STATUS, '', id(50)), entry(id(4), TaskNoticeKind.COMMENT, id(40))])).toEqual(['history', id(50)]);
    expect(at([entry(id(7), TaskNoticeKind.ASSIGNED, '', id(70))])).toEqual(['history', id(70)]);
    expect(at([entry(id(8), TaskNoticeKind.UNASSIGNED, '', id(80))])).toEqual(['history', id(80)]);
    // No entry kept (a change undone, a notice made before 00201): still «История», found there by the hint (CBF-332).
    expect(at([entry(id(9), TaskNoticeKind.STATUS)])).toEqual(['history', '']);
    expect(at([entry(id(6), TaskNoticeKind.MENTIONED)])).toEqual(['description', '']);
    // The rest open the task.
    expect(at([entry(id(10), TaskNoticeKind.DUE_CHANGED)])).toEqual([null, '']);
    expect(noticeTarget([])).toBeNull();
  });

  it('CBF-332: a history target carries the hint that finds an entry without its id — journal kinds, actor, rule, time', () => {
    const e = create(TaskNoticeEntrySchema, {
      id: id(9), taskId: 't', workspaceId: 'w', boardId: 'b', createdAt: timestampFromMs(1_766_000_000_000),
      notice: { kind: TaskNoticeKind.ASSIGNED, actorId: 'u', ruleId: '' },
    });
    expect(noticeTarget([e])?.hint).toEqual({ kinds: ['assignees', 'created'], actorId: 'u', ruleId: '', at: 1_766_000_000_000 });
    expect(noticeTarget([entry(id(5), TaskNoticeKind.STATUS, '', id(50))])?.hint?.kinds).toEqual(['status']);
    expect(noticeTarget([entry(id(4), TaskNoticeKind.COMMENT, id(40))])?.hint).toBeUndefined();
    openInboxNotice([e]);
    expect(nav.openTaskHistory.mock.calls.at(-1)?.[3]).toEqual({ kinds: ['assignees', 'created'], actorId: 'u', ruleId: '', at: 1_766_000_000_000 });
  });

  it('a comment row opens the task at the comment as a mention jump, stale jumps dropped; others open the task', () => {
    nav.openTaskComment.mockClear();
    boards.openTaskAnywhere.mockClear();
    useChatView.getState().requestJump('elsewhere', id(1));
    const older = useChatView.getState().jump;
    openInboxNotice([entry(id(3), TaskNoticeKind.COMMENT, id(30))]);
    expect(older && isLatestJump(older.seq)).toBe(false);
    expect(useChatView.getState().jump).toBeNull();
    const [taskId, messageId, seq, mention] = (nav.openTaskComment.mock.calls[0] ?? []) as unknown[];
    expect([taskId, messageId, mention]).toEqual(['t', id(30), true]);
    expect(isLatestJump(seq as number)).toBe(true);
    expect(boards.openTaskAnywhere).not.toHaveBeenCalled();
    openInboxNotice([entry(id(11), TaskNoticeKind.DUE_CHANGED)]);
    expect(boards.openTaskAnywhere).toHaveBeenLastCalledWith({ id: 't', workspaceId: 'w', boardId: 'b' });
    expect(nav.openTaskComment).toHaveBeenCalledTimes(1);
  });

  it('a status row opens «История» at its entry, a description mention at the mention of me (stage 2)', () => {
    boards.openTaskAnywhere.mockClear();
    openInboxNotice([entry(id(5), TaskNoticeKind.STATUS, '', id(50))]);
    const [taskId, activityId, seq] = (nav.openTaskHistory.mock.calls.at(-1) ?? []) as unknown[];
    expect([taskId, activityId]).toEqual(['t', id(50)]);
    expect(isLatestJump(seq as number)).toBe(true);
    useSession.setState({ me: { user: { id: 'me' } } as never });
    openInboxNotice([entry(id(6), TaskNoticeKind.MENTIONED)]);
    expect(nav.openTaskDescription.mock.calls.at(-1)?.slice(0, 2)).toEqual(['t', 'me']);
    expect(boards.openTaskAnywhere).not.toHaveBeenCalled();
  });
});

describe('the row notice: an unread personal one first (CBF-331)', () => {
  const ev = (n: number, kind: TaskNoticeKind, o: { unread?: boolean; reply?: boolean; actorId?: string } = {}) =>
    create(TaskNoticeEntrySchema, {
      id: id(n), taskId: 't', workspaceId: 'w', boardId: 'b', unread: o.unread ?? true,
      notice: { kind, messageId: kind === TaskNoticeKind.COMMENT || kind === TaskNoticeKind.MENTIONED ? id(n * 10) : '', actorId: o.actorId ?? 'u', reply: o.reply ?? false },
    });
  const reads = () => ({ seen: useInbox.getState().personalSeen, kept: useInbox.getState().personalKept });
  const row = (g: Parameters<typeof primaryNotice>[0]) => primaryNotice(g, reads(), isBotUser);
  /** Opens the row; the comment it jumped to. */
  const click = (g: Parameters<typeof openInboxNotice>[0]) => {
    nav.openTaskComment.mockClear();
    openInboxNotice(g);
    return (nav.openTaskComment.mock.calls[0] as unknown[] | undefined)?.[1];
  };
  /** Opening the task reads all of its notices on the server (ADR-0176). */
  const readTask = <T extends { unread: boolean }>(g: T[]): T[] => g.map((e) => ({ ...e, unread: false }));

  beforeEach(() => {
    useWorkspaces.setState({ users: { bot: { id: 'bot', isBot: true } as never } });
  });

  it('no unread personal notice: the newest event, as before; a mention read elsewhere (the task opened) too', () => {
    expect(row([ev(3, TaskNoticeKind.STATUS), ev(2, TaskNoticeKind.COMMENT), ev(1, TaskNoticeKind.ASSIGNED)])).toBe(0);
    expect(row(readTask([ev(3, TaskNoticeKind.STATUS), ev(2, TaskNoticeKind.MENTIONED)]))).toBe(0);
  });

  it('one unread mention under newer system events (a status, a bot release comment): the mention leads, then the newest', () => {
    let g = [ev(4, TaskNoticeKind.COMMENT, { actorId: 'bot' }), ev(3, TaskNoticeKind.STATUS), ev(2, TaskNoticeKind.MENTIONED), ev(1, TaskNoticeKind.COMMENT)];
    expect(row(g)).toBe(2);
    expect(click(g)).toBe(id(20));
    g = readTask(g);
    expect(row(g)).toBe(0);
    expect(click(g)).toBe(id(40));
  });

  it('several: the earliest unread first, then the next (a reply to me), then the newest — although the first click read the task', () => {
    let g = [ev(5, TaskNoticeKind.STATUS), ev(4, TaskNoticeKind.COMMENT, { reply: true }), ev(3, TaskNoticeKind.COMMENT), ev(2, TaskNoticeKind.MENTIONED), ev(1, TaskNoticeKind.STATUS)];
    expect(click(g)).toBe(id(20));
    g = readTask(g);
    expect(row(g)).toBe(1);
    expect(click(g)).toBe(id(40));
    expect(row(g)).toBe(0);
  });

  it('an opened mention is read even before the task read comes back (never stuck on it)', () => {
    const g = [ev(3, TaskNoticeKind.STATUS), ev(2, TaskNoticeKind.MENTIONED)];
    click(g);
    expect(row(g)).toBe(0);
  });

  it('a bot mention is not personal; «Прочитать всё» drops the owed ones', async () => {
    expect(row([ev(3, TaskNoticeKind.STATUS), ev(2, TaskNoticeKind.MENTIONED, { actorId: 'bot' })])).toBe(0);
    let g = [ev(4, TaskNoticeKind.STATUS), ev(3, TaskNoticeKind.MENTIONED), ev(2, TaskNoticeKind.MENTIONED)];
    useInbox.setState({ notices: g });
    click(g);
    g = readTask(g);
    expect(row(g)).toBe(1);
    api.readInbox.mockResolvedValue({ taskIds: [] });
    await readAllInboxTasks();
    expect(row(g)).toBe(0);
  });
});

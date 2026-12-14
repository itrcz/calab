import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import {
  MessageKind,
  MessageSchema,
  NotificationLevel,
  RoomNotificationSettingsSchema,
  RoomSchema,
  RoomType,
  WorkspaceNotificationSettingsSchema,
} from '@calaba/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mem = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
});
vi.stubGlobal('document', { hasFocus: () => true });
// No Web Locks: a single tab, sounds fire synchronously (the cross-tab claim: lib/crossTab.test.ts).
vi.stubGlobal('navigator', {});
// System notifications shown (title, options, the click handler); held ones need addEventListener.
const shown = vi.hoisted((): Array<{ title: string; opts: NotificationOptions; n: { onclick: (() => void) | null } }> => []);
vi.stubGlobal(
  'Notification',
  class {
    onclick: (() => void) | null = null;
    constructor(title: string, opts: NotificationOptions = {}) {
      shown.push({ title, opts, n: this });
    }
    addEventListener(): void {}
  },
);
const showWindow = vi.hoisted(() => vi.fn());

const played = vi.hoisted((): Array<[string, unknown]> => []);
vi.mock('../lib/sounds', () => ({ playSound: (name: string, opts: unknown) => void played.push([name, opts]) }));
vi.mock('../platform', () => ({ platform: { kind: 'web', app: { log: () => undefined, attention: () => undefined, showWindow } } }));

const { mentionsMe, messageNoticeTitle, onIncomingMessage, onThreadReply, shouldNotify, threadReplyNotifies } = await import('./notify');
const { usePrefs } = await import('../stores/prefs');
const { PresenceStatus } = await import('@calaba/protocol');
const { useUi } = await import('../stores/ui');
const { useWorkspaces } = await import('../stores/workspaces');
const { useChatView } = await import('../features/chat/chatView');
const { useRooms } = await import('../stores/rooms');
const { useSession } = await import('../stores/session');
const { useInbox } = await import('../stores/inbox');
const { HOME } = await import('../stores/dms');

const ME = '0190a0b0-0000-7000-8000-00000000000a';
const id = (n: number): string => `0190a0b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const msg = (n: number, content = '') => create(MessageSchema, { id: id(n), roomId: 'a', authorId: 'other', content });

beforeEach(() => {
  useRooms.getState().reset();
  useRooms.getState().setRead('a', id(1));
  useSession.setState({ me: { user: { id: ME } } } as never);
});

describe('live unread / mention counters', () => {
  it('a message off screen counts +1 unread, a mention also +1 mention', () => {
    onIncomingMessage(msg(2), 'ws', false);
    onIncomingMessage(msg(3, `hi @${ME}`), 'ws', false);
    expect(useRooms.getState().unread['a']).toBe(2);
    expect(useRooms.getState().mentions['a']).toBe(1);
  });

  it('the open, read room does not grow (review N7)', () => {
    onIncomingMessage(msg(2, `hi @${ME}`), 'ws', true);
    expect(useRooms.getState().unread['a']).toBe(0);
    expect(useRooms.getState().mentions['a']).toBeUndefined();
  });
});

describe('direct messages (ADR-0020)', () => {
  it('every DM message counts as a mention and stays out of the mentions inbox', () => {
    useInbox.getState().reset();
    useRooms.getState().upsert({ id: 'a', type: RoomType.DM, workspaceId: '' } as never);
    onIncomingMessage(msg(2, 'без упоминания'), '', false);
    expect(useRooms.getState().unread['a']).toBe(1);
    expect(useRooms.getState().mentions['a']).toBe(1);
    expect(useInbox.getState().items).toHaveLength(0);
  });
});

describe('new message sound (docs/09 P1 #13, item 22)', () => {
  const level = (room?: NotificationLevel, ws?: NotificationLevel, opts: { roomMuted?: boolean; wsMuted?: boolean } = {}): void => {
    const s = useRooms.getState();
    s.upsert(create(RoomSchema, { id: 'a', workspaceId: 'ws', type: RoomType.TEXT }));
    const until = { mutedUntil: timestampFromMs(Date.now() + 60_000) };
    s.setNotifyAll(room || opts.roomMuted ? [create(RoomNotificationSettingsSchema, { roomId: 'a', level: room ?? NotificationLevel.INHERIT, ...(opts.roomMuted ? until : {}) })] : []);
    s.setWsNotifyAll(ws || opts.wsMuted ? [create(WorkspaceNotificationSettingsSchema, { workspaceId: 'ws', level: ws ?? NotificationLevel.MENTIONS, ...(opts.wsMuted ? until : {}) })] : []);
  };
  const sound = (content = ''): string | null => {
    played.length = 0;
    onIncomingMessage(msg(Math.floor(Math.random() * 1e9) + 10, content), 'ws', false);
    return played[0]?.[0] ?? null;
  };
  const MENTION = `hi @${ME}`;

  it('by default (workspace «Только упоминания») a plain message is silent, a mention sounds', () => {
    level();
    expect(sound()).toBeNull();
    expect(sound(MENTION)).toBe('mention');
    expect(shouldNotify(msg(2), 'ws')).toEqual({ dm: false, mention: false, notify: false });
  });

  it('a room picture change (ADR-0092) counts as unread but never sounds, even at «Все сообщения»', () => {
    level(NotificationLevel.ALL);
    played.length = 0;
    const m = create(MessageSchema, {
      id: id(500),
      roomId: 'a',
      authorId: 'other',
      kind: MessageKind.SYSTEM,
      system: { payload: { case: 'roomIcon', value: { fileId: 'f' } } },
    });
    onIncomingMessage(m, 'ws', false);
    expect(played).toHaveLength(0);
    expect(useRooms.getState().unread['a']).toBe(1);
  });

  it('«Все сообщения» on the room, or on the workspace through «Как в пространстве», plays «Новое сообщение»', () => {
    level(NotificationLevel.ALL);
    expect(sound()).toBe('message');
    level(NotificationLevel.INHERIT, NotificationLevel.ALL);
    expect(sound()).toBe('message');
    level(NotificationLevel.MENTIONS, NotificationLevel.ALL);
    expect(sound()).toBeNull();
    expect(sound(MENTION)).toBe('mention');
  });

  it('NONE and mutes silence everything, mentions included; the counters still count', () => {
    level(NotificationLevel.NONE, NotificationLevel.ALL);
    expect(sound(MENTION)).toBeNull();
    level(NotificationLevel.ALL, undefined, { roomMuted: true });
    expect(sound(MENTION)).toBeNull();
    level(NotificationLevel.ALL, NotificationLevel.ALL, { wsMuted: true });
    expect(sound(MENTION)).toBeNull();
    level(undefined, NotificationLevel.NONE);
    expect(sound(MENTION)).toBeNull();
    expect(useRooms.getState().mentions['a']).toBeGreaterThan(0);
  });

  it('a DM notifies every message as a mention, whatever the workspaces say', () => {
    const s = useRooms.getState();
    s.upsert(create(RoomSchema, { id: 'a', workspaceId: '', type: RoomType.DM }));
    s.setWsNotifyAll([create(WorkspaceNotificationSettingsSchema, { workspaceId: 'ws', level: NotificationLevel.NONE })]);
    played.length = 0;
    onIncomingMessage(msg(5), '', false);
    expect(played).toEqual([['mention', { volume: 1 }]]);
    s.setNotify(create(RoomNotificationSettingsSchema, { roomId: 'a', level: NotificationLevel.NONE }));
    played.length = 0;
    onIncomingMessage(msg(6), '', false);
    expect(played).toHaveLength(0);
  });

  it('the open chat in focus does not sound (default «выкл.»)', () => {
    level(NotificationLevel.ALL);
    played.length = 0;
    onIncomingMessage(msg(3), 'ws', true);
    expect(played).toHaveLength(0);
  });
});

describe('system notification of a message (ADR-0141, #99)', () => {
  it('the title starts with the source: room, then author; a DM is its author', () => {
    expect(messageNoticeTitle('Борис', { name: 'общий', type: RoomType.TEXT }, false)).toBe('#общий · Борис');
    expect(messageNoticeTitle('Борис', { name: 'Планёрка', type: RoomType.VOICE }, false)).toBe('«Планёрка» · Борис');
    expect(messageNoticeTitle('Борис', { name: 'общий', type: RoomType.TEXT }, false, 'Команда')).toBe('#общий (Команда) · Борис');
    expect(messageNoticeTitle('Борис', { name: '', type: RoomType.DM }, true)).toBe('Борис');
    expect(messageNoticeTitle('Борис', undefined, false)).toBe('Борис');
  });

  it('a mention elsewhere notifies with the room in the title; a click shows the window, opens the room in its workspace and jumps to the message', async () => {
    const s = useRooms.getState();
    s.upsert(create(RoomSchema, { id: 'a', workspaceId: 'ws2', type: RoomType.TEXT, name: 'общий' }));
    useWorkspaces.setState({ byId: { ws1: { ws: { name: 'Один' }, members: {}, roles: [] }, ws2: { ws: { name: 'Два' }, members: {}, roles: [] } } } as never);
    const openRoom = vi.fn();
    useUi.setState({ openRoom } as never);
    shown.length = 0;
    showWindow.mockClear();
    const m = msg(700, `hi @${ME}`);
    onIncomingMessage(m, 'ws2', false);
    await vi.waitFor(() => expect(shown).toHaveLength(1)); // web: shown after the service worker lookup
    expect(shown[0]?.title).toMatch(/^#общий \(Два\) · /);
    expect(shown[0]?.opts.tag).toBe('a');
    shown[0]?.n.onclick?.();
    expect(showWindow).toHaveBeenCalledTimes(1);
    expect(openRoom).toHaveBeenCalledWith('ws2', 'a');
    expect(useChatView.getState().jump).toMatchObject({ roomId: 'a', messageId: m.id });
    expect(showWindow.mock.invocationCallOrder[0]).toBeLessThan(openRoom.mock.invocationCallOrder[0] ?? 0);
  });

  it('a DM message: a click opens the chat in «Личные» (HOME), not a workspace', async () => {
    useRooms.getState().upsert({ id: 'd', type: RoomType.DM, workspaceId: '' } as never);
    const openRoom = vi.fn();
    useUi.setState({ openRoom } as never);
    shown.length = 0;
    const m = create(MessageSchema, { id: id(701), roomId: 'd', authorId: 'other', content: 'привет' });
    onIncomingMessage(m, '', false);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    shown[0]?.n.onclick?.();
    expect(openRoom).toHaveBeenCalledWith(HOME, 'd');
    expect(useChatView.getState().jump).toMatchObject({ roomId: 'd', messageId: m.id });
  });
});

describe('thread replies (ADR-0192 §5)', () => {
  let n = 9000;
  const reply = (content = '', extra: Partial<{ threadBroadcast: boolean }> = {}) =>
    create(MessageSchema, { id: id(++n), roomId: 'a', authorId: 'other', content, threadRootId: id(8999), ...extra });
  const level = (room?: NotificationLevel, ws?: NotificationLevel, muted = false): void => {
    const s = useRooms.getState();
    s.upsert(create(RoomSchema, { id: 'a', workspaceId: 'ws', type: RoomType.TEXT, name: 'общий' }));
    s.setNotifyAll(room || muted ? [create(RoomNotificationSettingsSchema, { roomId: 'a', level: room ?? NotificationLevel.INHERIT, ...(muted ? { mutedUntil: timestampFromMs(Date.now() + 60_000) } : {}) })] : []);
    s.setWsNotifyAll(ws ? [create(WorkspaceNotificationSettingsSchema, { workspaceId: 'ws', level: ws })] : []);
  };
  beforeEach(() => {
    played.length = 0;
    shown.length = 0;
    usePrefs.getState().setPrefs({ presence: PresenceStatus.ONLINE });
    useInbox.getState().reset();
    useWorkspaces.setState({ byId: { ws: { ws: { name: 'Команда' }, members: {}, roles: [] } } } as never);
  });

  it('an addressee is notified by the rules of a mention: «Все» and «Упоминания» pass, «Ничего» and a mute silence', () => {
    level(NotificationLevel.ALL);
    expect(threadReplyNotifies(reply(), 'ws', true).notify).toBe(true);
    level(); // the workspace default: «Только упоминания»
    expect(threadReplyNotifies(reply(), 'ws', true).notify).toBe(true);
    level(NotificationLevel.NONE, NotificationLevel.ALL);
    expect(threadReplyNotifies(reply(), 'ws', true).notify).toBe(false);
    level(NotificationLevel.ALL, undefined, true);
    expect(threadReplyNotifies(reply(), 'ws', true).notify).toBe(false);
    level(undefined, NotificationLevel.NONE);
    expect(threadReplyNotifies(reply(), 'ws', true).notify).toBe(false);
  });

  it('someone not addressed is never notified, even at «Все сообщения»', () => {
    level(NotificationLevel.ALL);
    expect(threadReplyNotifies(reply(), 'ws', false).notify).toBe(false);
    onThreadReply(reply('всем привет'), 'ws', false, false);
    expect(played).toHaveLength(0);
  });

  it('an addressee hears the mention sound and gets «… · тред»; «Не беспокоить» silences both', async () => {
    level();
    onThreadReply(reply('ответ'), 'ws', true, false);
    expect(played).toEqual([['mention', { volume: 1 }]]);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]?.title).toMatch(/^#общий · .* · тред$/);
    played.length = 0;
    shown.length = 0;
    usePrefs.getState().setPrefs({ presence: PresenceStatus.DND });
    onThreadReply(reply('ответ'), 'ws', true, false);
    expect(played).toHaveLength(0);
    expect(shown).toHaveLength(0);
  });

  it('@everyone in a reply outside the feed is not a mention; with «Также отправить» it is; a direct one joins «Входящие»', () => {
    level();
    expect(mentionsMe(reply('@everyone смотрите'), ME, true)).toBe(false);
    expect(mentionsMe(reply('@everyone смотрите', { threadBroadcast: true }), ME, true)).toBe(true);
    expect(mentionsMe(reply(`@${ME} глянь`), ME, true)).toBe(true);
    onThreadReply(reply(`@${ME} глянь`), 'ws', true, false);
    expect(useInbox.getState().items).toHaveLength(1);
  });

  it('a reply also sent to the room: one sound and one notification, whichever event comes first; the room counts it', async () => {
    level(); // «Только упоминания»: the room alone stays quiet, the thread's addressee does not
    const before = useRooms.getState().unread['a'] ?? 0;
    const a = reply('итог', { threadBroadcast: true });
    onThreadReply(a, 'ws', true, false);
    onIncomingMessage(a, 'ws', false);
    const b = reply('итог', { threadBroadcast: true });
    onIncomingMessage(b, 'ws', false);
    onThreadReply(b, 'ws', true, false);
    expect(played).toHaveLength(2);
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    expect(shown.every((x) => x.title.endsWith('· тред'))).toBe(true);
    // At «Все сообщения» the room decides first in this order: still one.
    level(NotificationLevel.ALL);
    played.length = 0;
    const c = reply('итог', { threadBroadcast: true });
    onIncomingMessage(c, 'ws', false);
    onThreadReply(c, 'ws', true, false);
    expect(played).toHaveLength(1);
    expect(useRooms.getState().unread['a']).toBe(before + 3);
  });

  it('the thread on screen in a focused window: no notification (the open-chat cue only, off by default)', () => {
    level();
    onThreadReply(reply('ответ'), 'ws', true, true);
    expect(shown).toHaveLength(0);
    expect(played).toHaveLength(0);
  });
});

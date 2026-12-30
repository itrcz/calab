import { create } from '@bufbuild/protobuf';
import { FileMetaSchema, MessageSchema, type Message } from '@calaba/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailMessage } from '../../../shared/mail';
import type { ForwardItem } from '../chat/forwardModel';

interface Body {
  nonce: string;
  content: string;
  attachmentIds: string[];
}
const createMessage = vi.fn<(roomId: string, body: Body) => Promise<{ message?: Message }>>();
const listMessages = vi.fn<(roomId: string, q: { before?: string }) => Promise<{ messages: Message[]; hasMore: boolean }>>();
vi.mock('../../lib/api/endpoints', () => ({
  api: {
    messages: { create: (roomId: string, body: Body) => createMessage(roomId, body), list: (roomId: string, q: { before?: string }) => listMessages(roomId, q) },
  },
  uploadFile: () => ({ promise: Promise.resolve(create(FileMetaSchema, { id: 'file-1' })), abort: () => undefined }),
  uploadPath: (ws: string, room: string) => (ws ? `/api/workspaces/${ws}/files` : `/api/dms/${room}/files`),
}));
vi.mock('../../services/gateway', () => ({ sendTyping: () => undefined }));
vi.mock('../../services/dms', () => ({ ensureDm: () => Promise.resolve('dm-1') }));
vi.mock('../../stores/toasts', () => ({ toast: { fail: vi.fn(), info: vi.fn(), error: vi.fn() }, useToasts: { getState: () => ({ push: vi.fn() }) } }));
vi.mock('../../platform', () => ({ platform: { kind: 'web', app: { log: () => undefined } } }));

let attachments: MailMessage['attachments'] = [];
const mail = (): MailMessage =>
  ({ id: 'mail-1', subject: 'Hi', from: { name: 'A', email: 'a@example.test' }, date: 0, text: 'body', html: '', snippet: '', attachments }) as unknown as MailMessage;
vi.mock('../../stores/mail', () => ({
  mailApi: () => ({ messages: { get: () => Promise.resolve(mail()), attachment: () => Promise.resolve(new Uint8Array([1, 2, 3])) } }),
  useMail: { getState: () => ({ bodies: {} }), subscribe: () => () => undefined },
}));

const { sendMailToChats } = await import('./toChat');
const { openRoom } = await import('../../services/chat');
const { useMessages } = await import('../../stores/messages');

const ID = '0190a0b0-0000-7000-8000-000000000002';
let stored: Message[] = [];

beforeEach(() => {
  useMessages.getState().reset();
  stored = [];
  attachments = [];
  createMessage.mockReset().mockImplementation((roomId, b) => {
    const m = create(MessageSchema, { id: ID, roomId, content: b.content, nonce: b.nonce });
    stored = [m];
    return Promise.resolve({ message: m });
  });
  listMessages.mockReset().mockImplementation((_r, q) => Promise.resolve({ messages: q.before ? [] : stored, hasMore: false }));
});

const rows = (roomId: string) => (useMessages.getState().rooms[roomId]?.items ?? []).map((c) => [c.key, c.status]);

describe('mail «Отправить в чат…» into a chat that was not opened (CBF-354)', () => {
  it.each([
    ['a room', { kind: 'room', roomId: 'room-1', name: 'Room' } as ForwardItem, 'room-1', false],
    ['a room, with an attachment', { kind: 'room', roomId: 'room-1', name: 'Room' } as ForwardItem, 'room-1', true],
    ['a DM', { kind: 'member', userId: 'u2', name: 'Bob' } as ForwardItem, 'dm-1', true],
  ])('%s: one delivered message, nothing left sending', async (_name, target, roomId, withFile) => {
    if (withFile) attachments = [{ id: 'a1', name: 'a.txt', mime: 'text/plain', size: 3, inline: false }];
    await sendMailToChats('mail-1', [target]);
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(createMessage.mock.calls[0]?.[1].attachmentIds).toEqual(withFile ? ['file-1'] : []);
    expect(rows(roomId)).toEqual([[ID, 'sent']]);
    await openRoom(roomId);
    expect(rows(roomId)).toEqual([[ID, 'sent']]);
  });

  it('the room is opened while the POST is still out, and the page already has the message', async () => {
    let answer = (): void => undefined;
    createMessage.mockImplementation((roomId, b) => {
      const m = create(MessageSchema, { id: ID, roomId, content: b.content, nonce: b.nonce });
      stored = [m];
      return new Promise((res) => (answer = () => res({ message: m })));
    });
    const sending = sendMailToChats('mail-1', [{ kind: 'room', roomId: 'room-1', name: 'Room', voice: false } as ForwardItem]);
    await vi.waitFor(() => expect(createMessage).toHaveBeenCalled());
    await openRoom('room-1');
    expect(rows('room-1')).toEqual([[ID, 'sent']]);
    answer();
    await sending;
    expect(rows('room-1')).toEqual([[ID, 'sent']]);
  });
});

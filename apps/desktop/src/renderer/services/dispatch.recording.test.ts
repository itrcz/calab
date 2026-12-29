import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { DispatchEventSchema, MessageKind, MessageSchema, RecordingStatus, type RecordingCardSchema } from '@calaba/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * CBF-353: the transcript of a meeting recording kept in the query cache ends with its card —
 * MESSAGE_UPDATE of a deleted recording (the original card or a forwarded copy) drops it, so
 * the text is not shown again from memory; another change of the card makes it stale.
 */
const mem = new Map<string, string>();
vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
vi.stubGlobal('document', { hasFocus: () => false, hidden: false });
vi.stubGlobal('window', globalThis);

vi.mock('./voice', () => ({ voice: { leave: vi.fn(), currentRoomId: null, onMoved: vi.fn(), reconcileSelfState: vi.fn(), stopStream: vi.fn(), checkSeat: vi.fn(), onGatewayBack: vi.fn(), refreshRights: vi.fn() } }));
vi.mock('./chat', () => ({ resyncLoadedRooms: vi.fn(() => Promise.resolve()), resyncPins: vi.fn(() => Promise.resolve()), retryFailedLoads: vi.fn(() => Promise.resolve()), loadErrText: () => 'err' }));
vi.mock('./mentions', () => ({ loadMentions: () => Promise.resolve() }));
vi.mock('./profile', () => ({ applyUserSettings: vi.fn() }));
vi.mock('../stores/toasts', () => ({ toast: { info: vi.fn(), error: vi.fn(), fail: vi.fn() } }));
vi.mock('../platform', () => ({ platform: { kind: 'web', app: { log: () => undefined } } }));
vi.mock('../lib/api/endpoints', () => ({ api: {} }));

const { applyDispatch } = await import('./dispatch');
const { queryClient } = await import('../lib/queryClient');
const { recordingTranscriptKey } = await import('../lib/recordingTranscriptCache');

const update = (card: MessageInitShape<typeof RecordingCardSchema>, forwardedTo?: string): void => {
  const message = create(MessageSchema, {
    id: '0190a0b0-0000-7000-8000-000000000001',
    roomId: forwardedTo ?? 'r1',
    authorId: 'u2',
    kind: MessageKind.SYSTEM,
    system: { payload: { case: 'recording', value: card } },
    ...(forwardedTo ? { forward: { messageId: 'm0' } } : {}),
  });
  applyDispatch(create(DispatchEventSchema, { event: { case: 'messageUpdate', value: { workspaceId: 'w1', message } } }));
};

describe('MESSAGE_UPDATE of a recording card and the kept transcript', () => {
  afterEach(() => queryClient.clear());

  it('a deleted recording: the transcript leaves the cache', () => {
    queryClient.setQueryData(recordingTranscriptKey('rec1'), { segments: [{ text: 'said in the meeting' }] });
    queryClient.setQueryData(recordingTranscriptKey('rec2'), { segments: [] });
    update({ recordingId: 'rec1', status: RecordingStatus.DONE, deletedAt: timestampFromDate(new Date()) });
    expect(queryClient.getQueryData(recordingTranscriptKey('rec1'))).toBeUndefined();
    expect(queryClient.getQueryData(recordingTranscriptKey('rec2'))).toBeDefined();
  });

  it('a forwarded copy of the card in another room does the same', () => {
    queryClient.setQueryData(recordingTranscriptKey('rec1'), { segments: [] });
    update({ recordingId: 'rec1', status: RecordingStatus.DONE, deletedAt: timestampFromDate(new Date()) }, 'dm1');
    expect(queryClient.getQueryData(recordingTranscriptKey('rec1'))).toBeUndefined();
  });

  it('a re-run (the card changed, not deleted): the kept transcript is stale', () => {
    queryClient.setQueryData(recordingTranscriptKey('rec1'), { segments: [] });
    update({ recordingId: 'rec1', status: RecordingStatus.UPLOADING, hasTranscript: true });
    expect(queryClient.getQueryState(recordingTranscriptKey('rec1'))?.isInvalidated).toBe(true);
  });
});

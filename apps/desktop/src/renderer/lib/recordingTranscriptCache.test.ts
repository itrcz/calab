import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { afterEach, describe, expect, it } from 'vitest';
import { MessageKind, MessageSchema, RecordingStatus } from '@calaba/protocol';
import { queryClient } from './queryClient';
import { onRecordingCardUpdate, recordingTranscriptKey } from './recordingTranscriptCache';

const card = (recordingId: string, deleted: boolean) =>
  create(MessageSchema, {
    kind: MessageKind.SYSTEM,
    system: {
      payload: { case: 'recording', value: { recordingId, status: RecordingStatus.DONE, hasTranscript: !deleted, ...(deleted ? { deletedAt: timestampFromDate(new Date()) } : {}) } },
    },
  });

describe('the kept transcript of a meeting recording (CBF-353)', () => {
  afterEach(() => queryClient.clear());

  it('a deleted recording drops its transcript from the cache, others stay', () => {
    queryClient.setQueryData(recordingTranscriptKey('r1'), { segments: [{ text: 'secret' }] });
    queryClient.setQueryData(recordingTranscriptKey('r2'), { segments: [{ text: 'other' }] });
    onRecordingCardUpdate(card('r1', true));
    expect(queryClient.getQueryData(recordingTranscriptKey('r1'))).toBeUndefined();
    expect(queryClient.getQueryData(recordingTranscriptKey('r2'))).toBeDefined();
  });

  it('another change of the card (a re-run) makes the kept transcript stale', () => {
    queryClient.setQueryData(recordingTranscriptKey('r1'), { segments: [] });
    expect(queryClient.getQueryState(recordingTranscriptKey('r1'))?.isInvalidated).toBe(false);
    onRecordingCardUpdate(card('r1', false));
    expect(queryClient.getQueryState(recordingTranscriptKey('r1'))?.isInvalidated).toBe(true);
  });

  it('a message that is not a recording card touches nothing', () => {
    queryClient.setQueryData(recordingTranscriptKey('r1'), { segments: [] });
    onRecordingCardUpdate(create(MessageSchema, { content: 'hi' }));
    expect(queryClient.getQueryState(recordingTranscriptKey('r1'))?.isInvalidated).toBe(false);
  });
});

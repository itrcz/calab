import type { Message } from '@calaba/protocol';
import { queryClient } from './queryClient';
import { recordingCardOf } from './recording';

/**
 * The kept copy of a meeting recording's transcript (GET …/recordings/{rid}/transcript) in the
 * react-query cache. It is never stale by time — a transcript changes only with its card — so
 * the card's MESSAGE_UPDATE is what ends it: a deleted recording drops the copy at once (its
 * text must not be shown again from memory), any other change of the card (a re-run stored a
 * new result, CBF-280) makes the next read ask the server.
 */
export const recordingTranscriptKey = (recordingId: string): readonly unknown[] => ['recording-transcript', recordingId];

/** MESSAGE_UPDATE: when the message is a recording card (its original or a forwarded copy). */
export function onRecordingCardUpdate(m: Pick<Message, 'kind' | 'system'>): void {
  const card = recordingCardOf(m);
  if (!card?.recordingId) return;
  const queryKey = recordingTranscriptKey(card.recordingId);
  if (card.deletedAt) queryClient.removeQueries({ queryKey });
  else void queryClient.invalidateQueries({ queryKey });
}

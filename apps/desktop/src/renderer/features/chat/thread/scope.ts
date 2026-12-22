import { MessageKind, RoomType, type Message, type Room } from '@calaba/protocol';
import { createContext, useContext } from 'react';
import { useMobile } from '../../../lib/mobile';
import { recordingCardOf } from '../../../lib/recording';
import { useSession } from '../../../stores/session';
import { threadDraftKey, useUi } from '../../../stores/ui';

/**
 * The thread a message row is shown in (ADR-0192 §8): its root id, '' in a room's feed. Provided
 * once by the thread panel — a constant for every row under it, never a changing value. Rows read
 * it for their composer key (reply, edit), and to leave out what a thread has not: the thread
 * strip, «Ответить в треде», pinning, selection, read ticks.
 */
export const ThreadScope = createContext('');

export const useThreadScope = (): string => useContext(ThreadScope);

/** The composer key of a row's message: its room's, or `room:root` inside a thread. */
export function composerKey(roomId: string, scope: string): string {
  return scope ? threadDraftKey(roomId, scope) : roomId;
}

/**
 * «Ответить в треде» on this message (ADR-0192 §1): a sent feed message that is not itself a reply
 * in a thread — an ordinary one (a sticker, a forward, a bot's) or a meeting recording card; never
 * in task rooms or notes shelves (the server says 422 THREADS_NOT_HERE). An existing thread opens
 * from its strip as well.
 */
export function mayStartThread(m: Message, sent: boolean, room: Room | undefined): boolean {
  if (!sent || m.threadRootId || m.deleted || !room) return false;
  if (room.type === RoomType.TASK || room.type === RoomType.NOTES) return false;
  return m.kind !== MessageKind.SYSTEM || !!recordingCardOf(m);
}

/** READY.threads_enabled: without it no thread element renders at all (a primitive selector). */
export const useThreadsOn = (): boolean => useSession((s) => s.threadsEnabled);

/**
 * The open thread of `roomId` stands in the room feed's place (CBF-337 «Развернуть»): the device's
 * remembered choice, on the desktop only (the phone shows a thread as its own screen anyway).
 */
export function useThreadExpanded(roomId: string): boolean {
  const mobile = useMobile();
  const here = useUi((s) => s.threadExpanded && !!roomId && s.thread?.roomId === roomId);
  return here && !mobile;
}

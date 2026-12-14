import type { ruThreads } from '../ru/threads';
import type { DictShape } from '../types';

/** English UI strings — message threads (ADR-0192). */
export const enThreads: DictShape<typeof ruThreads> = {
  'thread.title': 'Thread',
  'thread.replies': { one: '{n} reply', other: '{n} replies' },
  'thread.open': 'Open thread',
  'thread.reply': 'Reply in thread',
  'thread.close': 'Close thread',
  'thread.alsoRoom': 'Also send to {room}',
  'thread.alsoDm': 'Also send to the chat',
  'thread.alsoQuoteBlocked': 'A quote from the thread cannot go to the room',
  'thread.empty': 'No replies yet',
  'thread.emptyHint': 'Everyone who opens the thread will see your reply',
  'thread.deleted': 'Message deleted',
  'thread.loadFailed': 'Could not load the thread',
  'thread.placeholder': 'Reply in thread…',
  'thread.inThread': 'Reply in thread',
  'thread.lastReply': 'Last reply {time}',
  'thread.err.unavailable': 'The thread is unavailable',
  'thread.err.full': 'The thread already has 10,000 replies',
  'thread.err.quote': 'Only messages of this thread can be quoted',
};

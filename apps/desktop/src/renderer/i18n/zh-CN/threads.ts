import type { ruThreads } from '../ru/threads';
import type { DictShape } from '../types';

/** Simplified Chinese UI strings — message threads (ADR-0192). */
export const zhThreads: DictShape<typeof ruThreads> = {
  'thread.title': '话题',
  'thread.replies': { other: '{n} 条回复' },
  'thread.open': '打开话题',
  'thread.reply': '在话题中回复',
  'thread.close': '关闭话题',
  'thread.alsoRoom': '同时发送到 {room}',
  'thread.alsoDm': '同时发送到聊天',
  'thread.alsoQuoteBlocked': '话题中的引用不能发送到房间',
  'thread.empty': '还没有回复',
  'thread.emptyHint': '打开话题的人都会看到你的回复',
  'thread.deleted': '消息已删除',
  'thread.loadFailed': '无法加载话题',
  'thread.placeholder': '在话题中回复…',
  'thread.inThread': '话题中的回复',
  'thread.lastReply': '最后回复 {time}',
  'thread.err.unavailable': '话题不可用',
  'thread.err.full': '话题已有 10,000 条回复',
  'thread.err.quote': '只能引用本话题中的消息',
};

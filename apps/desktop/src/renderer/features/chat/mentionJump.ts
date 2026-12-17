import type { ChatMessage } from '../../stores/messages';

/**
 * Pure parts of the jump to a mention (CBF-322): whether a loaded target is only a deleted
 * placeholder, and where the «К упоминанию» button points.
 */

/** The target is in the window but deleted (a thread root's placeholder): not something to show. */
export function jumpTargetGone(items: readonly ChatMessage[] | undefined, id: string): boolean {
  const c = items?.find((x) => x.key === id || x.msg.id === id);
  return !!c && c.msg.deleted;
}

/**
 * A feed mounting with a jump to one of its loaded rows pending (a room just opened from the
 * mentions list or a search hit): it opens on that row instead of at the bottom. Opening at the
 * bottom and scrolling a few frames later raced the list's own initial placement, which kept
 * pulling the feed back down — the row was never on screen and never highlighted (CBF-322).
 * -1: no such jump, or its row is not loaded / deleted (the jump effect loads or reports it).
 */
export function jumpOpenIndex(items: readonly ChatMessage[], jump: { roomId: string; messageId: string } | null, roomId: string): number {
  if (!jump || jump.roomId !== roomId) return -1;
  const i = items.findIndex((x) => x.key === jump.messageId || x.msg.id === jump.messageId);
  return i >= 0 && !items[i]?.msg.deleted ? i : -1;
}

export type ReturnDir = 'up' | 'down' | null;

export interface Span {
  top: number;
  bottom: number;
}

/**
 * «К упоминанию»: null while any part of the target row is in the viewport; else the way back.
 * A row not rendered (virtualised away, or its window replaced) is placed by its id against the
 * first rendered row's — ids are time-ordered (uuidv7); `newestFirst` lists flip it (task
 * comments, CBF-234).
 */
export function returnDirection(row: Span | null, view: Span, target: string, firstRendered: string, newestFirst = false): ReturnDir {
  if (row) {
    if (row.bottom <= view.top + 1) return 'up';
    if (row.top >= view.bottom - 1) return 'down';
    return null;
  }
  if (!firstRendered || !target) return null;
  const older = target < firstRendered;
  if (newestFirst) return older ? 'down' : 'up';
  return older ? 'up' : 'down';
}

/**
 * Jump scopes inside a task beyond its comments (CBF-322 stage 2): «История» (the target is a
 * history entry id) and the description (the target is the user whose mention to show). The
 * comments keep the task room's id as their scope.
 */
export const historyScope = (taskId: string): string => `hist:${taskId}`;
export const descriptionScope = (taskId: string): string => `desc:${taskId}`;

/** What a task's «К упоминанию» follows: the mark's scope as one of the task's feeds, '' — none of them. */
export type TaskMark = 'comments' | 'history' | 'description' | '';

export function taskMarkOf(scope: string | undefined, taskId: string, roomId: string): TaskMark {
  if (!scope) return '';
  if (roomId && scope === roomId) return 'comments';
  if (scope === historyScope(taskId)) return 'history';
  if (scope === descriptionScope(taskId)) return 'description';
  return '';
}

/**
 * A jump into «История», page by page (newest first, the server pages by id): 'found' — the
 * entry is listed; 'more' — load the next page; 'gone' — no such entry (none asked for, no more
 * pages, or the pages loaded already reach below it: ids are time-ordered uuidv7, `cursor` is
 * the last id the server scanned).
 */
export function historyJumpStep(ids: readonly string[], target: string, hasMore: boolean, cursor: string): 'found' | 'more' | 'gone' {
  if (!target) return 'gone';
  if (ids.includes(target)) return 'found';
  // No cursor to page from (an empty page still claiming more): stop, or the first page reloads forever.
  if (!hasMore || cursor === '' || target >= cursor) return 'gone';
  return 'more';
}

/** The top of «К упоминанию ↑»: below the mini-player, the unread bar (over a stream: its inset bar) and the floating date. */
export function mentionTop(mini: boolean, banner: boolean, covered: boolean): string {
  if (covered && banner) return 'top-[6.5rem]';
  if (mini) return banner ? 'top-[7.75rem] mobile:top-[8rem]' : 'top-[5.75rem] mobile:top-24';
  return banner ? 'top-[4.75rem]' : 'top-12';
}

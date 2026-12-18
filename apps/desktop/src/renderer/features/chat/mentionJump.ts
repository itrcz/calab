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
 * What a history jump knows of its entry beside the id (CBF-332): the journal kinds the notice
 * is about, who made the change ('' — a rule or the server; `ruleId` the rule) and when the
 * notice was made (ms). It finds the entry of a notice without an id (made before migration
 * 00201, or of a change undone since) and of one whose entry merged into a later one (ADR-0081)
 * after the client got the notice.
 */
export interface HistoryHint {
  kinds: readonly string[];
  actorId: string;
  ruleId: string;
  at: number;
}

/** A history entry as the jump compares it. */
export interface HistoryEntryRef {
  id: string;
  kind: string;
  actorId: string;
  ruleId: string;
  at: number;
}

/** The loaded history: `fresh` — its first page was fetched for this jump; `failed` — a page did not load. */
export interface HistoryPaging {
  hasMore: boolean;
  /** The last id the server scanned (ids are time-ordered uuidv7). */
  cursor: string;
  fresh: boolean;
  failed: boolean;
}

/**
 * 'found' — the entry is listed (`id`, which may be the one it merged into); 'more' — load the
 * next page; 'reload' — the pages were loaded before this jump (entries made since may be
 * missing): fetch the first page again; 'open' — nothing unambiguous to show: «История» stays
 * open without a word; 'gone' — the server's journal, scanned past the entry, has neither it nor
 * an entry it could have merged into.
 */
export type HistoryStep = { step: 'found'; id: string } | { step: 'more' } | { step: 'reload' } | { step: 'open' } | { step: 'gone' };

/** The journal entry is written in the change's transaction, the notice after its commit. */
const ENTRY_BEFORE_NOTICE_MS = 60_000;
/** A later change of the same actor merges into a new entry within ADR-0081's 5 minutes. */
const MERGED_AFTER_NOTICE_MS = 6 * 60_000;

/** The time of a uuidv7 (its first 48 bits, Unix ms); NaN for anything else. */
export function uuidv7Ms(id: string): number {
  const hex = id.slice(0, 8) + id.slice(9, 13);
  return /^[0-9a-f]{12}$/i.test(hex) ? parseInt(hex, 16) : NaN;
}

/** The entry of the hint: one of its kinds, by its actor (or its rule), made around the notice. */
function hintMatch(list: readonly HistoryEntryRef[], hint: HistoryHint | undefined): string | null {
  if (!hint || !hint.kinds.length || !hint.at) return null;
  const hits = list.filter(
    (a) =>
      hint.kinds.includes(a.kind) &&
      (hint.actorId ? a.actorId === hint.actorId : !a.actorId && (!hint.ruleId || a.ruleId === hint.ruleId)) &&
      a.at >= hint.at - ENTRY_BEFORE_NOTICE_MS &&
      a.at <= hint.at + MERGED_AFTER_NOTICE_MS,
  );
  if (hits.length === 1) return hits[0]?.id ?? null;
  // Two changes in the window: the one the notice was made for, if only one is that close.
  const near = hits.filter((a) => Math.abs(a.at - hint.at) <= ENTRY_BEFORE_NOTICE_MS);
  return near.length === 1 ? (near[0]?.id ?? null) : null;
}

/**
 * A jump into «История», page by page (newest first, the server pages by id). The id decides
 * when listed; otherwise the hint, once the pages reach below the entry (the id) or below the
 * hint's window (no id). Paging ends: every 'more' moves the cursor down, no cursor or no more
 * pages stops it, and 'reload' is asked only of pages not fetched for this jump.
 */
export function historyJumpStep(list: readonly HistoryEntryRef[], target: string, hint: HistoryHint | undefined, p: HistoryPaging): HistoryStep {
  if (target && list.some((a) => a.id === target)) return { step: 'found', id: target };
  if (!target && !(hint?.at && hint.kinds.length)) return { step: 'open' };
  if (!p.fresh) return { step: 'reload' };
  const end = !p.hasMore || p.cursor === '' || p.failed;
  const below = target ? target >= p.cursor : !!hint?.at && uuidv7Ms(p.cursor) < hint.at - ENTRY_BEFORE_NOTICE_MS;
  if (!end && !below) return { step: 'more' };
  const id = hintMatch(list, hint);
  if (id) return { step: 'found', id };
  // Only a journal read past the entry says it is gone; a failed page or a notice without an id does not.
  return target && !p.failed ? { step: 'gone' } : { step: 'open' };
}

/** The top of «К упоминанию ↑»: below the mini-player, the unread bar (over a stream: its inset bar) and the floating date. */
export function mentionTop(mini: boolean, banner: boolean, covered: boolean): string {
  if (covered && banner) return 'top-[6.5rem]';
  if (mini) return banner ? 'top-[7.75rem] mobile:top-[8rem]' : 'top-[5.75rem] mobile:top-24';
  return banner ? 'top-[4.75rem]' : 'top-12';
}

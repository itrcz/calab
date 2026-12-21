import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../stores/messages';
import { descriptionScope, historyJumpStep, historyScope, jumpOpenIndex, jumpTargetGone, mentionTop, returnDirection, taskMarkOf, uuidv7Ms, type HistoryEntryRef, type HistoryHint } from './mentionJump';

const row = (id: string, deleted = false): ChatMessage => ({ key: id, status: 'sent', msg: { id, deleted } }) as unknown as ChatMessage;
const view = { top: 100, bottom: 700 };

describe('jumpTargetGone', () => {
  it('a deleted placeholder in the window is gone; a live row or one not loaded is not', () => {
    const items = [row('a'), row('b', true)];
    expect(jumpTargetGone(items, 'b')).toBe(true);
    expect(jumpTargetGone(items, 'a')).toBe(false);
    expect(jumpTargetGone(items, 'zz')).toBe(false);
    expect(jumpTargetGone(undefined, 'a')).toBe(false);
  });
});

describe('jumpOpenIndex (a feed mounting under a pending jump)', () => {
  const items = [row('a'), row('b'), row('c', true), row('d')];
  it('opens on the loaded target of a jump into this room, not at the bottom', () => {
    expect(jumpOpenIndex(items, { roomId: 'r', messageId: 'b' }, 'r')).toBe(1);
  });
  it('no jump, a jump elsewhere, a target not loaded or deleted: the usual opening', () => {
    expect(jumpOpenIndex(items, null, 'r')).toBe(-1);
    expect(jumpOpenIndex(items, { roomId: 'other', messageId: 'b' }, 'r')).toBe(-1);
    expect(jumpOpenIndex(items, { roomId: 'r', messageId: 'zz' }, 'r')).toBe(-1);
    expect(jumpOpenIndex(items, { roomId: 'r', messageId: 'c' }, 'r')).toBe(-1);
  });
});

describe('returnDirection («К упоминанию»)', () => {
  it('hidden while any part of the row is in the viewport', () => {
    expect(returnDirection({ top: 300, bottom: 360 }, view, 'm', 'a')).toBeNull();
    expect(returnDirection({ top: 60, bottom: 120 }, view, 'm', 'a')).toBeNull();
    expect(returnDirection({ top: 680, bottom: 760 }, view, 'm', 'a')).toBeNull();
  });

  it('points up / down once the row has left the viewport', () => {
    expect(returnDirection({ top: 20, bottom: 100 }, view, 'm', 'a')).toBe('up');
    expect(returnDirection({ top: 700, bottom: 760 }, view, 'm', 'a')).toBe('down');
  });

  it('a row not rendered is placed by its id against the first rendered row', () => {
    expect(returnDirection(null, view, '0193a', '0193b')).toBe('up');
    expect(returnDirection(null, view, '0193c', '0193b')).toBe('down');
    // Newest first (task comments): older is further down.
    expect(returnDirection(null, view, '0193a', '0193b', true)).toBe('down');
    expect(returnDirection(null, view, '0193c', '0193b', true)).toBe('up');
  });

  it('nothing rendered or no target: no button', () => {
    expect(returnDirection(null, view, 'm', '')).toBeNull();
    expect(returnDirection(null, view, '', 'a')).toBeNull();
  });
});

describe('mentionTop («К упоминанию ↑» clears the top strips)', () => {
  it('goes lower for each strip shown over the feed top', () => {
    expect(mentionTop(false, false, false)).toBe('top-12');
    expect(mentionTop(false, true, false)).toBe('top-[4.75rem]');
    expect(mentionTop(true, false, false)).toContain('top-[5.75rem]');
    expect(mentionTop(true, true, false)).toContain('top-[7.75rem]');
    expect(mentionTop(false, true, true)).toBe('top-[6.5rem]');
  });
});

describe('task jump scopes (CBF-322 stage 2)', () => {
  it('the mark names the task feed it belongs to; another task, another room or none: no pill', () => {
    expect(taskMarkOf('room1', 't', 'room1')).toBe('comments');
    expect(taskMarkOf(historyScope('t'), 't', 'room1')).toBe('history');
    expect(taskMarkOf(descriptionScope('t'), 't', 'room1')).toBe('description');
    expect(taskMarkOf(historyScope('t2'), 't', 'room1')).toBe('');
    expect(taskMarkOf('room2', 't', 'room1')).toBe('');
    expect(taskMarkOf(undefined, 't', 'room1')).toBe('');
    // No room yet: an empty scope never reads as the comments.
    expect(taskMarkOf('', 't', '')).toBe('');
  });
});

describe('historyJumpStep (a jump into «История»)', () => {
  const T = 1_766_000_000_000;
  // A uuidv7 of the time `ms` (ids sort as their times).
  const v7 = (ms: number): string => {
    const h = ms.toString(16).padStart(12, '0');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-7000-8000-000000000000`;
  };
  const e = (ms: number, kind = 'status', actorId = 'u'): HistoryEntryRef => ({ id: v7(ms), kind, actorId, ruleId: '', at: ms });
  const list = [e(T + 50_000, 'title'), e(T + 1_000), e(T - 30 * 60_000, 'assignees')];
  const status = list[1]?.id ?? '';
  const fresh = { hasMore: true, cursor: list[2]?.id ?? '', fresh: true, failed: false };
  const hint = (at: number, kinds = ['status'], actorId = 'u'): HistoryHint => ({ kinds, actorId, ruleId: '', at });

  it('uuidv7Ms reads the time of a uuidv7', () => {
    expect(uuidv7Ms(v7(T))).toBe(T);
    expect(Number.isNaN(uuidv7Ms(''))).toBe(true);
  });
  it('a listed entry is found by its id, also in pages loaded before the jump', () => {
    expect(historyJumpStep(list, status, hint(T), { ...fresh, fresh: false })).toEqual({ step: 'found', id: status });
  });
  it('an older entry with pages left: load the next page', () => {
    expect(historyJumpStep(list, v7(T - 60 * 60_000), hint(T - 60 * 60_000), fresh)).toEqual({ step: 'more' });
  });
  it('CBF-332: a notice without an id (made before 00201) finds its entry by kind, actor and time', () => {
    expect(historyJumpStep(list, '', hint(T + 3_000), fresh)).toEqual({ step: 'found', id: status });
    // Pages loaded before the jump may lack it: the first page again first.
    expect(historyJumpStep(list, '', hint(T + 3_000), { ...fresh, fresh: false })).toEqual({ step: 'reload' });
    // Not by another actor, of another kind, or far from the notice's time: «История» opens, no toast.
    expect(historyJumpStep(list, '', hint(T + 3_000, ['status'], 'x'), fresh)).toEqual({ step: 'open' });
    expect(historyJumpStep(list, '', hint(T + 3_000, ['assignees']), fresh)).toEqual({ step: 'open' });
    expect(historyJumpStep(list, '', hint(T + 3 * 60 * 60_000), fresh)).toEqual({ step: 'open' });
  });
  it('CBF-332: two such entries near the notice — «История» opens without a verdict; one at the notice wins over a later one', () => {
    expect(historyJumpStep([e(T + 20_000), ...list], '', hint(T + 10_000), fresh)).toEqual({ step: 'open' });
    expect(historyJumpStep([e(T + 4 * 60_000), ...list], '', hint(T + 2_000), fresh)).toEqual({ step: 'found', id: status });
  });
  it('CBF-332: a notice without an id pages down to its time, no further', () => {
    const recent = list.slice(0, 2);
    expect(historyJumpStep(recent, '', hint(T - 20 * 60_000), { ...fresh, cursor: status })).toEqual({ step: 'more' });
    expect(historyJumpStep(list, '', hint(T - 20 * 60_000), fresh)).toEqual({ step: 'open' });
  });
  it('CBF-332: an entry newer than pages loaded before the jump reloads the first page instead of «gone»', () => {
    expect(historyJumpStep(list, v7(T + 90_000), hint(T + 90_000), { ...fresh, fresh: false })).toEqual({ step: 'reload' });
  });
  it('CBF-332: an entry merged into a later one of the same actor (ADR-0081) lands on that one', () => {
    expect(historyJumpStep(list, v7(T - 60_000), hint(T - 60_000), fresh)).toEqual({ step: 'found', id: status });
  });
  it('gone only when the journal, read past the entry for this jump, has neither it nor its merge', () => {
    expect(historyJumpStep(list, v7(T - 20 * 60_000), hint(T - 20 * 60_000), fresh)).toEqual({ step: 'gone' });
    expect(historyJumpStep(list, v7(T - 60 * 60_000), hint(T - 60 * 60_000), { ...fresh, hasMore: false })).toEqual({ step: 'gone' });
    // A page that failed says nothing.
    expect(historyJumpStep(list, v7(T - 60 * 60_000), hint(T - 60 * 60_000), { ...fresh, hasMore: false, failed: true })).toEqual({ step: 'open' });
  });
  it('paging ends: no cursor or no pages left never asks for more; nothing to look for opens at once', () => {
    expect(historyJumpStep([], v7(T), hint(T), { hasMore: true, cursor: '', fresh: true, failed: false })).toEqual({ step: 'gone' });
    expect(historyJumpStep([], '', hint(T), { hasMore: false, cursor: '', fresh: true, failed: false })).toEqual({ step: 'open' });
    expect(historyJumpStep(list, '', undefined, { ...fresh, fresh: false })).toEqual({ step: 'open' });
    expect(historyJumpStep(list, '', { ...hint(T), kinds: [] }, fresh)).toEqual({ step: 'open' });
  });
});

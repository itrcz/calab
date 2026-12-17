import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../stores/messages';
import { descriptionScope, historyJumpStep, historyScope, jumpOpenIndex, jumpTargetGone, mentionTop, returnDirection, taskMarkOf } from './mentionJump';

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
  const ids = ['0193f', '0193e', '0193d'];
  it('a listed entry is found', () => {
    expect(historyJumpStep(ids, '0193e', true, '0193d')).toBe('found');
  });
  it('an older entry with pages left: load the next page', () => {
    expect(historyJumpStep(ids, '0193a', true, '0193d')).toBe('more');
  });
  it('gone: nothing asked for, no pages left, or the loaded pages already reach below it', () => {
    expect(historyJumpStep(ids, '', true, '0193d')).toBe('gone');
    expect(historyJumpStep(ids, '0193a', false, '0193d')).toBe('gone');
    expect(historyJumpStep(ids, '0193e5', true, '0193d')).toBe('gone');
    expect(historyJumpStep([], '0193a', false, '')).toBe('gone');
    expect(historyJumpStep([], '0193a', true, '')).toBe('gone');
  });
});

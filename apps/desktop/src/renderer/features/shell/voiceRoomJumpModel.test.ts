import { describe, expect, it } from 'vitest';
import { jumpDirection, revealScrollTop } from './voiceRoomJumpModel';

describe('jumpDirection', () => {
  it('is null while the row is visible', () => {
    expect(jumpDirection(true, -50, 0)).toBeNull();
  });
  it('points up or down by where the row is', () => {
    expect(jumpDirection(false, -120, 40)).toBe('above');
    expect(jumpDirection(false, 900, 40)).toBe('below');
  });
});

describe('revealScrollTop', () => {
  it('centres the row in the visible part', () => {
    // Row 600 px below the list top, 40 px tall, 400 px visible → its middle lands at 200.
    expect(revealScrollTop({ scrollTop: 100, rowTop: 600, rowHeight: 40, viewHeight: 400 })).toBe(100 + 600 - 180);
  });
  it('keeps the top of a row taller than the view', () => {
    expect(revealScrollTop({ scrollTop: 0, rowTop: 500, rowHeight: 600, viewHeight: 400 })).toBe(492);
  });
  it('never goes above the top', () => {
    expect(revealScrollTop({ scrollTop: 0, rowTop: 20, rowHeight: 40, viewHeight: 400 })).toBe(0);
  });
});

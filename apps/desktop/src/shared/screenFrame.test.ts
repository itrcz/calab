import { describe, expect, it } from 'vitest';
import { FRAME_VISUAL_BOUNDS, frameBoundsFor, parseFrameTarget } from './screenFrame';

describe('parseFrameTarget', () => {
  it('accepts a screen source and its display', () => {
    expect(parseFrameTarget({ sourceId: 'screen:0:1', displayId: '1234' })).toEqual({ sourceId: 'screen:0:1', displayId: '1234' });
  });

  it('rejects anything off-shape', () => {
    for (const bad of [null, 1, 'x', {}, { sourceId: 1, displayId: '1' }, { sourceId: 'screen:0:1' }, { sourceId: 'x'.repeat(257), displayId: '1' }, { sourceId: 's', displayId: 'x'.repeat(65) }]) {
      expect(() => parseFrameTarget(bad)).toThrow();
    }
  });
});

describe('frameBoundsFor', () => {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 } },
    { id: 7, bounds: { x: 1512, y: 0, width: 1920, height: 1080 } },
  ];

  it('a screen source → its display bounds (the frame follows the layout)', () => {
    expect(frameBoundsFor({ sourceId: 'screen:0:1', displayId: '7' }, displays, false)).toEqual({ x: 1512, y: 0, width: 1920, height: 1080 });
  });

  it('an unknown display id still resolves with a single display (Windows, issue #102)', () => {
    const only = displays.slice(0, 1);
    expect(frameBoundsFor({ sourceId: 'screen:0:1', displayId: '' }, only, false)).toEqual(only[0]?.bounds);
    // Two displays and no id: ambiguous — no frame over a wrong monitor.
    expect(frameBoundsFor({ sourceId: 'screen:0:1', displayId: '' }, displays, false)).toBeNull();
  });

  it('a window source gets no frame (its bounds are unknown, ADR-0028 §9)', () => {
    expect(frameBoundsFor({ sourceId: 'window:123:0', displayId: '1' }, displays, false)).toBeNull();
  });

  it('visual tests: a fixed hidden rectangle for the synthetic screen sources', () => {
    expect(frameBoundsFor({ sourceId: 'fake:screen:1', displayId: '1' }, [], true)).toEqual(FRAME_VISUAL_BOUNDS);
  });
});

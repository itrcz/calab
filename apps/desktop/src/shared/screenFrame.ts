import { displayBoundsFor, parseOverlayTarget, type Bounds } from './annot';

/**
 * The presenter's frame overlay (CBF-275): while my stream captures a whole screen, a thin
 * always-on-top frame marks what goes on air. Same window recipe as the annotation overlay
 * (ADR-0028): content protection keeps it out of the capture, so viewers never see it.
 */

/** What the frame covers: a whole screen source and its display (a window source gets none). */
export type FrameOverlayTarget = { sourceId: string; displayId: string };

/** Same shape and rules as the annotation overlay's target: one validator, no drift. */
export function parseFrameTarget(v: unknown): FrameOverlayTarget {
  return parseOverlayTarget(v);
}

/** The overlay's facts, for diagnostics and the e2e run (main owns the window). */
export interface FrameOverlayStatus {
  open: boolean;
  /** The window's real bounds; null when closed. */
  bounds: Bounds | null;
  /** Whether `setContentProtection(true)` was called (out of the capture, ADR-0028 §8). */
  protection: boolean;
  /** Visual tests create the window hidden at a fixed rectangle: nothing on the host's screen. */
  shown: boolean;
}

/**
 * Visual tests: the overlay is created hidden at this fixed rectangle. Real display bounds are
 * meaningless there (synthetic sources, ids that match no display), and a shown overlay would
 * draw on the machine's real screen mid-run.
 */
export const FRAME_VISUAL_BOUNDS: Bounds = { x: 8, y: 8, width: 320, height: 200 };

/**
 * Where the frame sits: a whole screen → its display's bounds (moved with the overlay on
 * `display-metrics-changed`); a window source → null (Electron does not give another app's
 * window bounds, ADR-0028 §9 — the frame is a whole-screen feature).
 */
export function frameBoundsFor(
  target: FrameOverlayTarget,
  displays: ReadonlyArray<{ id: number; bounds: Bounds }>,
  visualTest: boolean,
): Bounds | null {
  if (visualTest) return FRAME_VISUAL_BOUNDS;
  return displayBoundsFor(target, displays);
}

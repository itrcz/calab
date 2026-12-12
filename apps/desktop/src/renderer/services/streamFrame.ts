import type { FrameOverlayTarget } from '../../shared/screenFrame';
import { platform } from '../platform';
import { usePrefs } from '../stores/prefs';

/**
 * The presenter's frame overlay (CBF-275): while my stream captures a whole screen, main draws
 * a thin frame around that display (services/voice.ts calls `presentFrameOverlay` on start /
 * stop). The «Рамка при демонстрации» toggle (prefs.streamFrame, on by default) applies to a
 * running stream too: it re-syncs on every prefs change, no timers of its own.
 */

/** What is on air now (null: not streaming a whole screen → the frame is closed). */
let target: FrameOverlayTarget | null = null;
let shown = false;

function sync(): void {
  // `frameOverlay` is the desktop bridge; the web platform has no window over the OS screen.
  const want = platform.kind === 'electron' && target !== null && usePrefs.getState().streamFrame;
  if (want === shown) return;
  shown = want;
  if (want && target) void platform.frameOverlay.show(target).catch(() => undefined);
  else platform.frameOverlay.hide();
}

usePrefs.subscribe(() => sync());

/** I started (a whole-screen source) or stopped (null) streaming. */
export function presentFrameOverlay(next: FrameOverlayTarget | null): void {
  target = next;
  sync();
}

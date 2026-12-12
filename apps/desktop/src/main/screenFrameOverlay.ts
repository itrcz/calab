import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, screen } from 'electron';
import log from 'electron-log/main';
import { overlaySupported } from '../shared/annot';
import { frameBoundsFor, type FrameOverlayStatus, type FrameOverlayTarget } from '../shared/screenFrame';

/**
 * The presenter's frame overlay (CBF-275, docs/02-media.md «Рамка демонстрации»): a transparent,
 * click-through, always-on-top window exactly over the shared display, drawing a thin frame so
 * the presenter sees what goes on air. The same recipe as the annotations overlay
 * (main/annotOverlay.ts): `setContentProtection(true)` keeps it out of the capture (checked on
 * macOS 27 / Electron 44, ADR-0028 §8); Linux has no protection → no frame there.
 *
 * - Whole screens only: a window source's bounds are not available without native code
 *   (ADR-0028 §9) — the LIVE state stays in the app's own UI.
 * - Static page (renderer/frame.html): no scripts, no preload, repaints only when the geometry
 *   changes (docs/14-energy.md: no timers, no animations).
 * - Visual tests: the window is created hidden at a fixed rectangle (shared/screenFrame
 *   `FRAME_VISUAL_BOUNDS`) — the e2e run checks geometry and flags, the host's screen stays clean.
 */

const here = fileURLToPath(new URL('.', import.meta.url));
const FRAME_HTML = join(here, '../renderer/frame.html');
const VISUAL_TEST = process.env['CALABA_VISUAL_TEST'] === '1';

let overlay: { win: BrowserWindow; target: FrameOverlayTarget; protection: boolean } | null = null;

export function openFrameOverlay(target: FrameOverlayTarget): boolean {
  // In visual tests the window stays hidden, so the OS gate does not apply (deterministic e2e).
  if (!VISUAL_TEST && !overlaySupported(process.platform)) return false;
  const bounds = frameBoundsFor(target, screen.getAllDisplays(), VISUAL_TEST);
  if (!bounds) {
    log.warn('[frame] overlay: no display for the shared source', {
      platform: process.platform,
      target,
      displays: screen.getAllDisplays().map((d) => `${d.id} ${d.bounds.x},${d.bounds.y} ${d.bounds.width}x${d.bounds.height}`).join('; '),
    });
    return false;
  }
  if (overlay && !overlay.win.isDestroyed()) {
    if (overlay.target.sourceId === target.sourceId) return true;
    closeFrameOverlay();
  }
  const win = new BrowserWindow({
    ...bounds,
    show: false,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    enableLargerThanScreen: true,
    title: 'Calab screen frame',
    webPreferences: {
      // A static page: no preload, nothing to bridge.
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  // Out of the capture first, before anything is shown (as the annotation overlay, ADR-0028 §8).
  // A window that could not be protected is destroyed at once: an open overlay is always protected.
  try {
    win.setContentProtection(true);
  } catch (err) {
    log.warn('[frame] content protection failed; no overlay', err);
    win.destroy();
    return false;
  }
  const protection = true;
  win.setIgnoreMouseEvents(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  // macOS keeps a window below the menu bar unless it is set after creation.
  win.setBounds(bounds);
  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  void (devUrl ? win.loadURL(`${devUrl}/frame.html`) : win.loadFile(FRAME_HTML)).then(
    () => {
      if (win.isDestroyed()) return;
      if (VISUAL_TEST) return; // hidden: nothing on the host's screen mid-run
      win.showInactive();
      if (process.platform === 'win32') {
        // Windows: a window created on a display with another scale factor than the main one gets
        // its size scaled once more on the first show — set the bounds again (issue #102).
        win.setBounds(bounds);
        win.setAlwaysOnTop(true, 'screen-saver');
        win.moveTop();
      }
      log.info('[frame] overlay shown', { target, bounds, got: win.getBounds(), visible: win.isVisible() });
    },
    (err: unknown) => log.warn('[frame] overlay load failed', err),
  );
  const entry = { win, target, protection };
  overlay = entry;
  win.on('closed', () => {
    if (overlay === entry) overlay = null;
  });
  return true;
}

export function closeFrameOverlay(): void {
  const o = overlay;
  overlay = null;
  if (o && !o.win.isDestroyed()) o.win.destroy();
}

/** The presenter's page reloads / dies: its stream is gone, so is the frame. */
const watched = new WeakSet<Electron.WebContents>();
export function closeFrameOverlayWith(owner: Electron.WebContents): void {
  if (watched.has(owner)) return;
  watched.add(owner);
  owner.on('did-start-navigation', (d) => {
    if (d.isMainFrame && !d.isSameDocument) closeFrameOverlay();
  });
  owner.on('render-process-gone', () => closeFrameOverlay());
  owner.once('destroyed', () => closeFrameOverlay());
}

/** Screen layout changed (resolution, arrangement, unplugged): refit or close the frame. */
export function refitFrameOverlay(): void {
  const o = overlay;
  if (!o || o.win.isDestroyed()) return;
  const bounds = frameBoundsFor(o.target, screen.getAllDisplays(), VISUAL_TEST);
  if (bounds) o.win.setBounds(bounds);
  else closeFrameOverlay();
}

/** What main knows about the frame (diagnostics; the e2e run asserts on it). */
export function frameOverlayStatus(): FrameOverlayStatus {
  const o = overlay;
  if (!o || o.win.isDestroyed()) return { open: false, bounds: null, protection: false, shown: false };
  return { open: true, bounds: o.win.getBounds(), protection: o.protection, shown: o.win.isVisible() };
}

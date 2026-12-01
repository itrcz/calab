import type { CaptureFlow, CaptureSelectResult } from '../shared/ipc';

/**
 * Which screen-capture flow this machine needs (docs/02-media.md «Захват», CBF-219). Pure: no
 * Electron imports, unit-tested.
 *
 * Linux under a Wayland session captures only through xdg-desktop-portal + PipeWire. WebRTC
 * decides by the environment, not by Electron's ozone platform (so XWayland — ozone x11 inside a
 * Wayland session — goes through the portal too): `DesktopCapturer::IsRunningUnderWayland()` =
 * `XDG_SESSION_TYPE` starts with "wayland" and `WAYLAND_DISPLAY` is set; the X11 screen capturer
 * is then never created (modules/desktop_capture/desktop_capturer.cc, screen_capturer_linux.cc).
 * Electron's `desktopCapturer.getSources({ types: ['screen', 'window'] })` uses a single generic
 * PipeWire capturer there: the call opens the portal's own dialog, resolves with the one source
 * the user picked (no list, no window icons) and rejects when the dialog is dismissed
 * (shell/browser/api/electron_api_desktop_capturer.cc). Every further call opens the dialog
 * again with a new source id — so our picker (lists, thumbnails, refetch on resize) and the
 * display-media handler's re-lookup by id cannot work there.
 *
 * 'picker' — our own picker (macOS, Windows, Linux X11). 'portal' — the system's dialog.
 */
export function captureFlow(platform: NodeJS.Platform, env: Record<string, string | undefined>): CaptureFlow {
  if (platform !== 'linux') return 'picker';
  const session = env['XDG_SESSION_TYPE'] ?? '';
  return session.startsWith('wayland') && env['WAYLAND_DISPLAY'] !== undefined ? 'portal' : 'picker';
}

/** What a portal-flow precheck found (see `portalProblem`). `null` = could not tell. */
export interface PortalProbe {
  /** The PipeWire socket the capture stream needs. */
  pipewire: boolean | null;
  /** `org.freedesktop.portal.ScreenCast` is served on the session bus. */
  screenCast: boolean | null;
}

/**
 * A known-missing piece before the portal dialog is even asked for (a missing portal may leave
 * getSources pending forever: delegated source lists have no ready timeout). Unknown → try.
 */
export function portalProblem(p: PortalProbe): Exclude<CaptureSelectResult, { ok: true }> | null {
  if (p.screenCast === false) return { ok: false, reason: 'no-portal' };
  if (p.pipewire === false) return { ok: false, reason: 'no-pipewire' };
  return null;
}

/**
 * The PipeWire socket path: `PIPEWIRE_REMOTE` (a name or an absolute path) or `pipewire-0`, in
 * `PIPEWIRE_RUNTIME_DIR` / `XDG_RUNTIME_DIR` (libpipewire's lookup). Null when there is no
 * runtime dir to look in.
 */
export function pipewireSocketPath(env: Record<string, string | undefined>): string | null {
  const remote = env['PIPEWIRE_REMOTE'] || 'pipewire-0';
  if (remote.startsWith('/')) return remote;
  const dir = env['PIPEWIRE_RUNTIME_DIR'] || env['XDG_RUNTIME_DIR'];
  return dir ? `${dir.replace(/\/+$/, '')}/${remote}` : null;
}

/**
 * `gdbus call … org.freedesktop.DBus.Properties.Get org.freedesktop.portal.ScreenCast version`:
 * a reply → served; a D-Bus error saying the service / interface / property is unknown → not
 * served; anything else (gdbus missing, timeout) → null.
 */
export function screenCastFromGdbus(result: { ok: boolean; output: string }): boolean | null {
  if (result.ok) return true;
  return /ServiceUnknown|UnknownInterface|UnknownProperty|UnknownMethod|InvalidArgs|NameHasNoOwner|No such interface/i.test(result.output) ? false : null;
}

import { describe, expect, it } from 'vitest';
import { captureFlow, pipewireSocketPath, portalProblem, screenCastFromGdbus } from './captureFlow';

describe('captureFlow (CBF-219)', () => {
  const wayland = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' };

  it('macOS and Windows: our picker, whatever the environment says', () => {
    expect(captureFlow('darwin', wayland)).toBe('picker');
    expect(captureFlow('win32', wayland)).toBe('picker');
  });

  it('Linux Wayland session: the portal (WebRTC IsRunningUnderWayland)', () => {
    expect(captureFlow('linux', wayland)).toBe('portal');
    // strncmp(…, "wayland", 7): a prefix is enough.
    expect(captureFlow('linux', { ...wayland, XDG_SESSION_TYPE: 'wayland-kde' })).toBe('portal');
    // XWayland (ozone x11 inside a Wayland session) still captures through PipeWire: env decides, not ozone.
    expect(captureFlow('linux', { ...wayland, ELECTRON_OZONE_PLATFORM_HINT: 'x11', DISPLAY: ':0' })).toBe('portal');
  });

  it('Linux X11: our picker', () => {
    expect(captureFlow('linux', { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' })).toBe('picker');
    expect(captureFlow('linux', {})).toBe('picker');
    // A Wayland session type without a Wayland display (e.g. an X app started over ssh): X11.
    expect(captureFlow('linux', { XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' })).toBe('picker');
    expect(captureFlow('linux', { XDG_SESSION_TYPE: 'tty', WAYLAND_DISPLAY: 'wayland-0' })).toBe('picker');
  });
});

describe('portalProblem', () => {
  it('a known-missing portal or PipeWire is reported before the dialog', () => {
    expect(portalProblem({ pipewire: true, screenCast: false })).toEqual({ ok: false, reason: 'no-portal' });
    expect(portalProblem({ pipewire: false, screenCast: true })).toEqual({ ok: false, reason: 'no-pipewire' });
    expect(portalProblem({ pipewire: false, screenCast: false })).toEqual({ ok: false, reason: 'no-portal' });
  });

  it('present or unknown: try the dialog', () => {
    expect(portalProblem({ pipewire: true, screenCast: true })).toBeNull();
    expect(portalProblem({ pipewire: null, screenCast: null })).toBeNull();
    expect(portalProblem({ pipewire: true, screenCast: null })).toBeNull();
  });
});

describe('pipewireSocketPath', () => {
  it('libpipewire lookup: PIPEWIRE_REMOTE in PIPEWIRE_RUNTIME_DIR / XDG_RUNTIME_DIR', () => {
    expect(pipewireSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000' })).toBe('/run/user/1000/pipewire-0');
    expect(pipewireSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000/', PIPEWIRE_REMOTE: 'pw-1' })).toBe('/run/user/1000/pw-1');
    expect(pipewireSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000', PIPEWIRE_RUNTIME_DIR: '/tmp/pw' })).toBe('/tmp/pw/pipewire-0');
    expect(pipewireSocketPath({ PIPEWIRE_REMOTE: '/abs/sock' })).toBe('/abs/sock');
    expect(pipewireSocketPath({})).toBeNull();
  });
});

describe('screenCastFromGdbus', () => {
  it('a reply: served', () => {
    expect(screenCastFromGdbus({ ok: true, output: '(<uint32 5>,)\n' })).toBe(true);
  });

  it('the portal service or its ScreenCast interface is missing: not served', () => {
    expect(
      screenCastFromGdbus({ ok: false, output: 'Error: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: The name org.freedesktop.portal.Desktop was not provided by any .service files' }),
    ).toBe(false);
    expect(
      screenCastFromGdbus({ ok: false, output: 'Error: GDBus.Error:org.freedesktop.DBus.Error.InvalidArgs: No such interface “org.freedesktop.portal.ScreenCast”' }),
    ).toBe(false);
  });

  it('anything else (no session bus, timeout): unknown', () => {
    expect(screenCastFromGdbus({ ok: false, output: 'Error: Timeout was reached' })).toBeNull();
    expect(screenCastFromGdbus({ ok: false, output: '' })).toBeNull();
  });
});

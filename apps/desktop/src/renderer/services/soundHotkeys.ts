import { platform } from '../platform';
import { log } from '../lib/log';
import { builtinSound } from '../lib/builtinSounds';
import { isBuiltin } from '../lib/soundboard';
import { pruneHotkeys } from '../lib/soundHotkeys';
import { prefs, usePrefs } from '../stores/prefs';
import { findSound, useSounds } from '../stores/sounds';
import { useVoice } from '../stores/voice';
import { pressSound } from './soundboard';
import type { SoundHotkeyEntry } from '../../shared/ipc';

/**
 * Soundboard hotkeys (CBF-317, docs/02 «Звуки в комнату»): the device-local prefs
 * (soundboardHotkeys) pushed to the platform — on the desktop main matches the uiohook codes on
 * the PTT hook and sends SOUND_HOTKEY, on the web the tab's keydown is matched — and one handler
 * that plays the sound through the same press as a tile click (services/soundboard.pressSound:
 * the same POST, the same 2 s cooldown and chip). No bindings → nothing is pushed, no listener
 * does work: the budget stays flat.
 */

/** A sound's key was pressed (desktop: anywhere; web: in this tab). */
export function onSoundHotkey(soundId: string): void {
  const v = useVoice.getState();
  if (!v.roomId || v.phase !== 'connected') return; // only in a voice room
  // Typing in a field of our own window must not fire sounds (the platform/web.ts isTyping rule).
  // `hasFocus` matters on the desktop: with our window in the background the global key was
  // pressed for another app, and activeElement still holds the field focused before the blur.
  const el = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null);
  if (el && document.hasFocus() && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
  void pressSound(soundId);
}

/** Installs the push + the handler once (main.tsx). Idempotent, no timers. */
export function installSoundHotkeys(): void {
  const push = (): void => {
    const list: SoundHotkeyEntry[] = Object.entries(prefs().soundboardHotkeys).map(([soundId, b]) => ({
      soundId,
      kind: b.kind,
      code: b.code,
      mods: b.mods,
      label: b.label,
    }));
    platform.sounds.setHotkeys(list).catch((e: unknown) => log.warn('sound hotkeys push failed', e));
  };
  push();
  usePrefs.subscribe((s, prev) => {
    if (s.soundboardHotkeys !== prev.soundboardHotkeys) push();
  });
  platform.sounds.onHotkey((ev) => onSoundHotkey(ev.soundId));

  // Bindings of sounds that no longer exist go (the pruneUsage pattern). The library loads with
  // the workspace snapshot: nothing is pruned until it has (a workspace sound would look dead).
  const alive = (id: string): boolean => (isBuiltin(id) ? builtinSound(id) !== undefined : findSound(id) !== undefined);
  useSounds.subscribe((s) => {
    if (Object.keys(s.byWs).length === 0) return;
    const hotkeys = prefs().soundboardHotkeys;
    const next = pruneHotkeys(hotkeys, alive);
    if (next !== hotkeys) usePrefs.getState().setPrefs({ soundboardHotkeys: next });
  });
}

import type { WebContents } from 'electron';
import log from 'electron-log/main';
import { IPC, type SoundHotkeyEntry, type SoundHotkeyEvent } from '../shared/ipc';

/**
 * Soundboard hotkeys (CBF-317, docs/02-media.md «Звуки в комнату»): sound keys matched on the
 * same uiohook the PTT key uses — main/ptt.ts owns the (single) hook, starts it lazily and
 * forwards each key event here after its capture and the PTT gate had their look. The renderer
 * owns validation (PTT conflicts, the limit of 8, pruning); main only matches codes and pushes
 * SOUND_HOTKEY to the window that registered the list. Keyboard only: mouse buttons never
 * become sound keys (the renderer rejects them at capture).
 */

/** uiohook code → the sound it plays. */
const byCode = new Map<number, string>();
/** The windows that registered hotkeys (only the main window ever does). */
const owners = new Set<WebContents>();
/** Codes currently held: a sound fires once per press, autorepeat included. */
const pressed = new Set<number>();

export function applySoundHotkeys(owner: WebContents, list: SoundHotkeyEntry[]): void {
  byCode.clear();
  pressed.clear(); // a fresh list starts with fresh keys
  for (const e of list) {
    if (typeof e.code !== 'number') continue; // 'dom' entries are the web platform's own
    byCode.set(e.code, e.soundId);
  }
  if (list.length > 0) owners.add(owner);
  else owners.delete(owner);
  log.info('[sound-hotkeys] applied', { count: byCode.size });
}

/** Whether any keyboard codes are watched: main/ptt.ts keeps the shared hook alive only then. */
export function soundHotkeysActive(): boolean {
  return byCode.size > 0;
}

/** A key event from the shared hook (main/ptt.ts onKey, after capture and the PTT gate). */
export function onSoundKey(code: number, down: boolean): void {
  if (!byCode.has(code)) return;
  if (down) {
    if (pressed.has(code)) return; // held / autorepeat
    pressed.add(code);
    emit(byCode.get(code) as string);
  } else {
    pressed.delete(code);
  }
}

/** Sleep / screen lock: a key-up lost meanwhile must not swallow the next press (like the gate). */
export function resetSoundKeys(): void {
  pressed.clear();
}

export function clearSoundHotkeys(): void {
  byCode.clear();
  owners.clear();
  pressed.clear();
}

function emit(soundId: string): void {
  const ev: SoundHotkeyEvent = { soundId };
  for (const wc of owners) {
    if (wc.isDestroyed()) owners.delete(wc);
    else wc.send(IPC.soundHotkeyEvent, ev);
  }
}

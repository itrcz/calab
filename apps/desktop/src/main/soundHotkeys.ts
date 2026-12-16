import type { WebContents } from 'electron';
import log from 'electron-log/main';
import { IPC, type SoundChordCapture, type SoundChordProgress, type SoundHotkeyEntry, type SoundHotkeyEvent, type SoundHotkeyMod } from '../shared/ipc';
import { CAPTURE_TIMEOUT_MS } from '../shared/pttCapture';
import { KEY, keyName } from '../shared/pttKeys';
import { MOD_KEY_CODES, canonicalKeyCode, canonicalMods, chordLabel, modsFromMask, sameMods } from '../shared/soundChords';

/**
 * Soundboard hotkeys (CBF-317, docs/02-media.md «Звуки в комнату»): sound chords matched on the
 * same uiohook the PTT key uses — main/ptt.ts owns the (single) hook, starts and stops it and
 * forwards each key event here after its capture and the PTT gate had their look. A chord is the
 * key plus the exact set of modifiers (the event mask, lock bits excluded): Shift+F13 and F13 are
 * two bindings. The renderer owns validation (the modifier rule, PTT conflicts, the limit of 8,
 * pruning); main matches and pushes SOUND_HOTKEY to the window that registered the list.
 *
 * The assign UI's capture lives here too: modifiers accumulate (pushed to the renderer live),
 * the first non-modifier key completes the chord, Esc cancels, Backspace/Delete with no modifier
 * held mean «clear the binding». Mouse buttons never become sound keys — the capture ignores them.
 */

interface Watch {
  soundId: string;
  mods: SoundHotkeyMod[];
}

/** uiohook code → the chords on that key (several sounds may differ only by modifiers). */
const byCode = new Map<number, Watch[]>();
/** The windows that registered hotkeys (only the main window ever does). */
const owners = new Set<WebContents>();
/** Codes currently held: a sound fires once per press, autorepeat included. */
const pressed = new Set<number>();

export function applySoundHotkeys(owner: WebContents, list: SoundHotkeyEntry[]): void {
  byCode.clear();
  pressed.clear(); // a fresh list starts with fresh keys
  for (const e of list) {
    if (typeof e.code !== 'number') continue; // 'dom' entries are the web platform's own
    const watches = byCode.get(e.code) ?? [];
    watches.push({ soundId: e.soundId, mods: canonicalMods(e.mods) });
    byCode.set(e.code, watches);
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
export function onSoundKey(rawCode: number, down: boolean, mask: number): void {
  const code = canonicalKeyCode(rawCode); // Caps' lock-state flip is the key itself
  const watches = byCode.get(code);
  if (!watches?.length) return;
  if (down) {
    if (pressed.has(code)) return; // held / autorepeat — also a tap flip right after the HID press
    pressed.add(code);
    const mods = modsFromMask(mask); // locks and mouse bits never count
    const hit = watches.find((w) => sameMods(w.mods, mods));
    if (hit) emit(hit.soundId);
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
  cancelChordCapture(undefined, 'shutdown');
}

function emit(soundId: string): void {
  const ev: SoundHotkeyEvent = { soundId };
  for (const wc of owners) {
    if (wc.isDestroyed()) owners.delete(wc);
    else wc.send(IPC.soundHotkeyEvent, ev);
  }
}

// ---------------------------------------------------------------- chord capture (the assign UI)

interface ChordPending {
  id: number | undefined;
  owner: WebContents;
  resolve: (c: SoundChordCapture) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  /** Modifiers held right now (the live «⇧ ⌘ …» display). */
  mods: Set<SoundHotkeyMod>;
}

let chord: ChordPending | null = null;

/** The MAC look of chord labels (glyphs ⇧⌃⌥⌘) follows the platform, like the PTT key names. */
const MAC = process.platform === 'darwin';

export function chordCaptureActive(): boolean {
  return chord !== null;
}

/** Arms the capture: modifier keydowns accumulate, the next non-modifier key completes the chord. */
export function captureChord(owner: WebContents, id: number | undefined, timeoutMs = CAPTURE_TIMEOUT_MS): Promise<SoundChordCapture> {
  cancelChordCapture(undefined, 'superseded');
  return new Promise<SoundChordCapture>((resolve, reject) => {
    const p: ChordPending = { id, owner, resolve, reject, timer: null as unknown as NodeJS.Timeout, mods: new Set() };
    p.timer = setTimeout(() => {
      if (chord === p) end(new Error('timeout'));
    }, timeoutMs);
    chord = p;
  });
}

/** Disarms a pending capture (all of them with `id` undefined — sleep, shutdown, superseding). */
export function cancelChordCapture(id?: number, reason = 'cancelled'): void {
  const p = chord;
  if (!p || (id !== undefined && p.id !== id)) return;
  end(new Error(reason));
}

/**
 * A key event from the shared hook while a capture is armed. Everything is consumed: modifiers
 * accumulate (the mask of the completing key is merged in — the tap's truth), Esc cancels,
 * Backspace/Delete with no modifier mean «clear», any other key completes the chord.
 */
export function onChordKey(code: number, down: boolean, mask: number): boolean {
  const p = chord;
  if (!p) return false;
  if (down) {
    const mod = MOD_KEY_CODES.get(code);
    if (mod) {
      const before = p.mods.size;
      p.mods.add(mod); // a Set: autorepeat of a held modifier adds nothing
      if (p.mods.size !== before) progress(p); // and it changes nothing to display
      return true;
    }
    if (code === KEY.ESCAPE) {
      end(new Error('cancelled'));
      return true;
    }
    // The completing key: its mask carries the modifiers actually held, the accumulated set
    // covers a source that under-reports (the macOS tap without the HID listener). Caps Lock may
    // arrive as its lock-state flip — for a chord it is the key itself either way.
    const key = canonicalKeyCode(code);
    const mods = canonicalMods([...modsFromMask(mask), ...p.mods]);
    if ((key === 0x000e || key === 0x0e53) && mods.length === 0) end({ kind: 'remove' });
    else end({ kind: 'chord', code: key, mods, label: chordLabel(mods, keyName(key, process.platform), MAC) });
    return true;
  }
  const mod = MOD_KEY_CODES.get(code);
  if (mod && p.mods.delete(mod)) progress(p); // released while still waiting: the display follows
  return true;
}

function end(result: SoundChordCapture | Error): void {
  const p = chord;
  if (!p) return;
  chord = null;
  clearTimeout(p.timer);
  progressTo(p.owner, []); // the UI's live display resets with the capture
  if (result instanceof Error) {
    log.info(`[sound-hotkeys] capture ended: ${result.message}`);
    p.reject(result);
  } else {
    log.info('[sound-hotkeys] captured', result);
    p.resolve(result);
  }
}

function progress(p: ChordPending): void {
  progressTo(p.owner, canonicalMods([...p.mods]));
}

function progressTo(owner: WebContents, mods: SoundHotkeyMod[]): void {
  const ev: SoundChordProgress = { mods };
  if (owner.isDestroyed()) return;
  owner.send(IPC.soundHotkeysMods, ev);
}

import type { PttBinding, SoundChordCapture, SoundHotkeyBinding, SoundHotkeyMod } from '../../shared/ipc';
import { isFunctionKeyCode } from '../../shared/pttKeys';
import { SOLO_DOM_CODES, SOLO_KEY_CODES, canonicalKeyCode, canonicalMods, chordAllowed, sameMods } from '../../shared/soundChords';

/**
 * Soundboard hotkeys (CBF-317): pure logic of assigning a chord to a sound — the modifier rule,
 * the limit, conflicts with the PTT key and between sounds, pruning, what a restored storage may
 * keep, the assign overlay's rejection echo. The prefs store, the platform capture and the UI
 * live elsewhere (services/soundHotkeys.ts, features/voice/Soundboard.tsx); the chord math
 * itself is shared/soundChords.ts.
 */

/** At most this many sounds carry a hotkey on a device. */
export const SOUND_HOTKEY_MAX = 8;

/** A DOM code is an F1–F24 key. */
export function isFunctionDomCode(code: string): boolean {
  return /^(F([1-9]|1[0-9]|2[0-4]))$/.test(code);
}

/**
 * Whether a captured chord may be bound: with a modifier, or a key that never types into a field
 * alone — an F1–F24 key, Caps Lock, Insert, Print Screen or Pause (a bare letter would fire
 * while typing).
 */
export function chordIsAllowed(binding: SoundHotkeyBinding): boolean {
  const solo = binding.kind === 'key' ? isFunctionKeyCode(binding.code) || SOLO_KEY_CODES.has(canonicalKeyCode(binding.code)) : isFunctionDomCode(binding.code) || SOLO_DOM_CODES.has(binding.code);
  return chordAllowed(binding.mods, solo);
}

export type HotkeyAssignError = { kind: 'ptt' } | { kind: 'sound'; name: string } | { kind: 'limit' } | { kind: 'needMod' };

/**
 * What a finished chord capture means for a sound: a binding to validate, or «clear the binding».
 * The capture result is platform-shaped (`code` still number | string); `chordIsAllowed` decides
 * whether it may bind — a bare letter is refused with a hint, not silently dropped.
 */
export function bindingOfCapture(c: SoundChordCapture): { binding: SoundHotkeyBinding } | { remove: true } | { invalid: true } {
  if (c.kind === 'remove') return { remove: true };
  const binding: SoundHotkeyBinding =
    typeof c.code === 'number'
      ? { kind: 'key', code: canonicalKeyCode(c.code), mods: canonicalMods(c.mods), label: c.label.slice(0, 64) }
      : { kind: 'dom', code: c.code.slice(0, 64), mods: canonicalMods(c.mods), label: c.label.slice(0, 64) };
  if (!chordIsAllowed(binding)) return { invalid: true };
  return { binding };
}

/**
 * Assigns `binding` to `soundId` unless the chord is taken. The PTT gate matches its key by code
 * alone, so ANY chord on the PTT key is refused — the modifiers would not keep the gate quiet;
 * between sounds only the exact chord (code + modifiers) conflicts. A new sound past
 * SOUND_HOTKEY_MAX is refused, a replacement is not.
 */
export function assignSoundHotkey(
  hotkeys: Readonly<Record<string, SoundHotkeyBinding>>,
  soundId: string,
  binding: SoundHotkeyBinding,
  ptt: PttBinding | null,
  nameOf: (id: string) => string | undefined,
): { ok: true; hotkeys: Record<string, SoundHotkeyBinding> } | { ok: false, error: HotkeyAssignError } {
  if (!chordIsAllowed(binding)) return { ok: false, error: { kind: 'needMod' } };
  // Caps Lock's lock-state flip (the macOS tap without the HID listener) is the key itself — on
  // either side of the comparison.
  const chord_: SoundHotkeyBinding = binding.kind === 'key' ? { ...binding, code: canonicalKeyCode(binding.code) } : binding;
  const pttCode = ptt !== null && ptt.kind === 'key' ? canonicalKeyCode(ptt.code) : ptt?.code;
  if (ptt !== null && ptt.kind === chord_.kind && pttCode === chord_.code) return { ok: false, error: { kind: 'ptt' } };
  for (const [id, b] of Object.entries(hotkeys)) {
    const bCode = b.kind === 'key' ? canonicalKeyCode(b.code) : b.code;
    if (id !== soundId && b.kind === chord_.kind && bCode === chord_.code && sameMods(b.mods, chord_.mods)) {
      return { ok: false, error: { kind: 'sound', name: nameOf(id) ?? id } };
    }
  }
  if (!(soundId in hotkeys) && Object.keys(hotkeys).length >= SOUND_HOTKEY_MAX) return { ok: false, error: { kind: 'limit' } };
  return { ok: true, hotkeys: { ...hotkeys, [soundId]: chord_ } };
}

/** Clears a sound's binding; the same object when it had none. */
export function removeSoundHotkey(hotkeys: Readonly<Record<string, SoundHotkeyBinding>>, soundId: string): Record<string, SoundHotkeyBinding> {
  if (!(soundId in hotkeys)) return hotkeys;
  const out = { ...hotkeys };
  delete out[soundId];
  return out;
}

/** Drops the hotkeys of sounds that no longer exist anywhere (the pruneUsage pattern). */
export function pruneHotkeys(
  hotkeys: Readonly<Record<string, SoundHotkeyBinding>>,
  alive: (id: string) => boolean,
): Record<string, SoundHotkeyBinding> {
  const dead = Object.keys(hotkeys).filter((id) => !alive(id));
  if (dead.length === 0) return hotkeys;
  const out = { ...hotkeys };
  for (const id of dead) delete out[id];
  return out;
}

/**
 * What the persisted value must look like (stores/prefs merge): junk entries are dropped, so are
 * chords that break the assign rules (a bare non-F key, an unknown shape), duplicates (the same
 * chord twice), entries past SOUND_HOTKEY_MAX (a hand-edited storage; main refuses an oversized
 * list wholly) and any chord on the key the restored PTT binding owns — the gate wins at runtime,
 * the plaque must not lie.
 */
export function normalizeHotkeys(v: unknown, ptt: PttBinding | null = null): Record<string, SoundHotkeyBinding> {
  if (typeof v !== 'object' || v === null) return {};
  const out: Record<string, SoundHotkeyBinding> = {};
  const taken = new Set<string>();
  for (const [soundId, b] of Object.entries(v as Record<string, unknown>)) {
    if (Object.keys(out).length >= SOUND_HOTKEY_MAX) break;
    if (typeof b !== 'object' || b === null) continue;
    const r = b as Record<string, unknown>;
    let binding: SoundHotkeyBinding | null = null;
    if (r['kind'] === 'key' && typeof r['code'] === 'number' && Number.isSafeInteger(r['code']) && typeof r['label'] === 'string' && Array.isArray(r['mods'])) {
      binding = { kind: 'key', code: canonicalKeyCode(r['code']), mods: canonicalMods(r['mods'] as SoundHotkeyMod[]), label: r['label'].slice(0, 64) };
    } else if (r['kind'] === 'dom' && typeof r['code'] === 'string' && typeof r['label'] === 'string' && Array.isArray(r['mods'])) {
      binding = { kind: 'dom', code: r['code'].slice(0, 64), mods: canonicalMods(r['mods'] as SoundHotkeyMod[]), label: r['label'].slice(0, 64) };
    }
    if (!binding || !chordIsAllowed(binding)) continue;
    const pttCode = ptt !== null && ptt.kind === 'key' ? canonicalKeyCode(ptt.code) : ptt?.code; // Caps' lock-state flip is the same key
    if (ptt !== null && ptt.kind === binding.kind && pttCode === binding.code) continue; // the gate wins
    const chordKey = `${binding.kind}:${binding.code}:${binding.mods.join('+')}`;
    if (taken.has(chordKey)) continue; // one chord one sound, even from a hand-edited storage
    taken.add(chordKey);
    out[soundId] = binding;
  }
  return out;
}

// ---------------------------------------------------------------- the assign overlay's rejection echo

/** A refused key shown on the tile for a moment: which key, why it was refused. */
export interface SoundHotkeyEcho {
  key: string;
  reason: HotkeyAssignError;
}

export interface EchoDeps {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  show(echo: SoundHotkeyEcho | null): void;
}

/**
 * The rejection echo of the assign mode (owner, 16.12: a refused key looked like nothing had
 * happened): the refused key and its reason replace the prompt for ~1.8 s, then the prompt
 * returns — the capture is still armed the whole time, so the next key press answers right away.
 * Pure (no React, no window — the deps inject the timers, like the PTT capture).
 */
export class AssignEcho {
  private timer: unknown = null;

  constructor(
    private readonly deps: EchoDeps,
    private readonly ms = 1800,
  ) {}

  reject(key: string, reason: HotkeyAssignError): void {
    this.deps.clearTimer(this.timer);
    this.deps.show({ key, reason });
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      this.deps.show(null);
    }, this.ms);
  }

  /** The mode ended: the echo (if any) goes with it. */
  dispose(): void {
    this.deps.clearTimer(this.timer);
    this.timer = null;
    this.deps.show(null);
  }
}

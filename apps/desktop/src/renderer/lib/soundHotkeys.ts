import type { PttBinding, SoundChordCapture, SoundHotkeyBinding, SoundHotkeyMod } from '../../shared/ipc';
import { isFunctionKeyCode } from '../../shared/pttKeys';
import { canonicalMods, chordAllowed, sameMods } from '../../shared/soundChords';

/**
 * Soundboard hotkeys (CBF-317): pure logic of assigning a chord to a sound — the modifier rule,
 * the limit, conflicts with the PTT key and between sounds, pruning, what a restored storage may
 * keep. The prefs store, the platform capture and the UI live elsewhere (services/soundHotkeys.ts,
 * features/voice/Soundboard.tsx); the chord math itself is shared/soundChords.ts.
 */

/** At most this many sounds carry a hotkey on a device. */
export const SOUND_HOTKEY_MAX = 8;

/** A DOM code is an F1–F24 key: the only chord that may be bound without a modifier. */
export function isFunctionDomCode(code: string): boolean {
  return /^(F([1-9]|1[0-9]|2[0-4]))$/.test(code);
}

/** Whether a captured chord may be bound (a modifier or an F1–F24 key; a bare key fires while typing). */
export function chordIsAllowed(binding: SoundHotkeyBinding): boolean {
  return chordAllowed(binding.mods, binding.kind === 'key' ? isFunctionKeyCode(binding.code) : isFunctionDomCode(binding.code));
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
      ? { kind: 'key', code: c.code, mods: canonicalMods(c.mods), label: c.label.slice(0, 64) }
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
): { ok: true; hotkeys: Record<string, SoundHotkeyBinding> } | { ok: false; error: HotkeyAssignError } {
  if (!chordIsAllowed(binding)) return { ok: false, error: { kind: 'needMod' } };
  if (ptt !== null && ptt.kind === binding.kind && ptt.code === binding.code) return { ok: false, error: { kind: 'ptt' } };
  for (const [id, b] of Object.entries(hotkeys)) {
    if (id !== soundId && b.kind === binding.kind && b.code === binding.code && sameMods(b.mods, binding.mods)) {
      return { ok: false, error: { kind: 'sound', name: nameOf(id) ?? id } };
    }
  }
  if (!(soundId in hotkeys) && Object.keys(hotkeys).length >= SOUND_HOTKEY_MAX) return { ok: false, error: { kind: 'limit' } };
  return { ok: true, hotkeys: { ...hotkeys, [soundId]: binding } };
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
      binding = { kind: 'key', code: r['code'], mods: canonicalMods(r['mods'] as SoundHotkeyMod[]), label: r['label'].slice(0, 64) };
    } else if (r['kind'] === 'dom' && typeof r['code'] === 'string' && typeof r['label'] === 'string' && Array.isArray(r['mods'])) {
      binding = { kind: 'dom', code: r['code'].slice(0, 64), mods: canonicalMods(r['mods'] as SoundHotkeyMod[]), label: r['label'].slice(0, 64) };
    }
    if (!binding || !chordIsAllowed(binding)) continue;
    if (ptt !== null && ptt.kind === binding.kind && ptt.code === binding.code) continue; // the gate wins
    const chordKey = `${binding.kind}:${binding.code}:${binding.mods.join('+')}`;
    if (taken.has(chordKey)) continue; // one chord one sound, even from a hand-edited storage
    taken.add(chordKey);
    out[soundId] = binding;
  }
  return out;
}

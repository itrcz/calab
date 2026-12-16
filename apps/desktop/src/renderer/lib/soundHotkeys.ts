import type { PttBinding, SoundHotkeyBinding } from '../../shared/ipc';

/**
 * Soundboard hotkeys (CBF-317): pure logic of assigning a key to a sound — the limit, conflicts
 * with the PTT key and with other sounds, the capture result, pruning. The prefs store, the
 * platform push and the UI live elsewhere (services/soundHotkeys.ts, features/voice/Soundboard.tsx).
 */

/** At most this many sounds carry a hotkey on a device. */
export const SOUND_HOTKEY_MAX = 8;

/** uiohook Backspace / Delete (shared/pttKeys NAMES); in assign mode they clear the binding. */
const KEY_BACKSPACE = 0x000e;
const KEY_DELETE = 0x0e53;

export type HotkeyAssignError = { kind: 'ptt' } | { kind: 'sound'; name: string } | { kind: 'limit' } | { kind: 'mouse' };

/**
 * What a capture (platform.ptt.captureNext — the PTT flow reused) means for a sound: a binding,
 * a mouse button (not a sound key), or the «clear the binding» keys.
 */
export function hotkeyOf(b: PttBinding): SoundHotkeyBinding | 'mouse' | 'remove' {
  if (b.kind === 'mouse') return 'mouse';
  if (b.kind === 'key' && (b.code === KEY_BACKSPACE || b.code === KEY_DELETE)) return 'remove';
  if (b.kind === 'dom' && (b.code === 'Backspace' || b.code === 'Delete')) return 'remove';
  return b.kind === 'key' ? { kind: 'key', code: b.code, label: b.label } : { kind: 'dom', code: b.code, label: b.label };
}

/**
 * Assigns `binding` to `soundId` unless the key is taken: by the PTT key (the gate wins over a
 * sound) or by another sound; a new sound past SOUND_HOTKEY_MAX is refused, a replacement is not.
 */
export function assignSoundHotkey(
  hotkeys: Readonly<Record<string, SoundHotkeyBinding>>,
  soundId: string,
  binding: SoundHotkeyBinding,
  ptt: PttBinding | null,
  nameOf: (id: string) => string | undefined,
): { ok: true; hotkeys: Record<string, SoundHotkeyBinding> } | { ok: false; error: HotkeyAssignError } {
  if (ptt !== null && ptt.kind === binding.kind && ptt.code === binding.code) return { ok: false, error: { kind: 'ptt' } };
  for (const [id, b] of Object.entries(hotkeys)) {
    if (id !== soundId && b.kind === binding.kind && b.code === binding.code) {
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
 * duplicates and entries past SOUND_HOTKEY_MAX (a hand-edited storage) and keys the restored PTT
 * binding already owns — the storage gets the same rules the assign UI has, or main would refuse
 * the whole oversized list and no hotkey would work at all.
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
    if (r['kind'] === 'key' && typeof r['code'] === 'number' && Number.isSafeInteger(r['code']) && typeof r['label'] === 'string') {
      binding = { kind: 'key', code: r['code'], label: r['label'].slice(0, 64) };
    } else if (r['kind'] === 'dom' && typeof r['code'] === 'string' && typeof r['label'] === 'string') {
      binding = { kind: 'dom', code: r['code'].slice(0, 64), label: r['label'].slice(0, 64) };
    }
    if (!binding) continue;
    if (ptt !== null && ptt.kind === binding.kind && ptt.code === binding.code) continue; // the gate wins
    const codeKey = `${binding.kind}:${binding.code}`;
    if (taken.has(codeKey)) continue; // one key one sound, even from a hand-edited storage
    taken.add(codeKey);
    out[soundId] = binding;
  }
  return out;
}

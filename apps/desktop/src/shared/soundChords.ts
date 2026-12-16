import { SOUND_HOTKEY_MODS, type SoundHotkeyMod } from './ipc';
import { KEY } from './pttKeys';

/**
 * Sound hotkey chords (CBF-317, docs/02-media.md «Звуки в комнату»): pure math shared by main,
 * the web platform and the renderer — modifier masks, the canonical mod order, chord labels.
 * A chord is a key plus the exact set of modifiers held with it; a binding must carry at least
 * one modifier or be an F1–F24 key, or it would fire while typing.
 */

/** libuiohook virtual modifier masks (uiohook.h): left | right of each key. */
export const MASK_SHIFT = (1 << 0) | (1 << 4);
export const MASK_CTRL = (1 << 1) | (1 << 5);
export const MASK_META = (1 << 2) | (1 << 6);
export const MASK_ALT = (1 << 3) | (1 << 7);
// The remaining mask bits (mouse buttons, Num/Caps/Scroll Lock) never count as chord modifiers.

/** uiohook codes of the modifier keys themselves (either side) → the canonical mod. */
export const MOD_KEY_CODES: ReadonlyMap<number, SoundHotkeyMod> = new Map([
  [0x002a, 'Shift'],
  [0x0036, 'Shift'],
  [0x001d, 'Ctrl'],
  [0x0e1d, 'Ctrl'],
  [0x0038, 'Alt'],
  [0x0e38, 'Alt'],
  [0x0e5b, 'Meta'],
  [0x0e5c, 'Meta'],
]);

/** DOM `KeyboardEvent.code` of a modifier key (either side) → the canonical mod. */
export function domModOf(code: string): SoundHotkeyMod | null {
  if (code.startsWith('Shift')) return 'Shift';
  if (code.startsWith('Control')) return 'Ctrl';
  if (code.startsWith('Alt')) return 'Alt';
  if (code.startsWith('Meta')) return 'Meta';
  return null;
}

/** The modifiers of a uiohook event mask, in the canonical order (locks and buttons excluded). */
export function modsFromMask(mask: number): SoundHotkeyMod[] {
  const out: SoundHotkeyMod[] = [];
  if (mask & MASK_SHIFT) out.push('Shift');
  if (mask & MASK_CTRL) out.push('Ctrl');
  if (mask & MASK_ALT) out.push('Alt');
  if (mask & MASK_META) out.push('Meta');
  return out;
}

/** Canonicalises a mod list: deduped, in the SOUND_HOTKEY_MODS order. */
export function canonicalMods(mods: readonly SoundHotkeyMod[]): SoundHotkeyMod[] {
  return SOUND_HOTKEY_MODS.filter((m) => mods.includes(m));
}

/** Same modifier set (order-insensitive; everything internal is canonical anyway). */
export function sameMods(a: readonly SoundHotkeyMod[], b: readonly SoundHotkeyMod[]): boolean {
  const ca = canonicalMods(a);
  const cb = canonicalMods(b);
  return ca.length === cb.length && ca.every((m, i) => m === cb[i]);
}

/** Whether a chord may be bound: with a modifier, or a key that never types into a field alone. */
export function chordAllowed(mods: readonly SoundHotkeyMod[], soloKey: boolean): boolean {
  return mods.length > 0 || soloKey;
}

/**
 * Keys that may bind alone besides F1–F24 (owner, 16.12): they never type into a field. Caps Lock
 * is one — on macOS it needs the Input Monitoring listener to be seen at all (docs/02). Scroll
 * Lock deliberately stays out.
 */
export const SOLO_KEY_CODES: ReadonlySet<number> = new Set([KEY.CAPS_LOCK, 0x0e52 /* Insert */, 0x0e37 /* Print Screen */, 0x0e45 /* Pause */]);
export const SOLO_DOM_CODES: ReadonlySet<string> = new Set(['CapsLock', 'Insert', 'PrintScreen', 'Pause']);

/**
 * The macOS lock-state flip of Caps Lock (KEY.CAPS_LOCK_STATE, the tap without the HID listener)
 * is the same key for a sound chord: binding and matching speak KEY.CAPS_LOCK, either delivery
 * fires — the pressed-set dedupe keeps one press from double-firing.
 */
export function canonicalKeyCode(code: number): number {
  return code === KEY.CAPS_LOCK_STATE ? KEY.CAPS_LOCK : code;
}

const GLYPHS: Record<SoundHotkeyMod, string> = { Shift: '⇧', Ctrl: '⌃', Alt: '⌥', Meta: '⌘' };
const NAMES: Record<SoundHotkeyMod, string> = { Shift: 'Shift', Ctrl: 'Ctrl', Alt: 'Alt', Meta: 'Meta' };

/** The modifiers alone as a label: macOS glyphs (⇧⌃⌥⌘) or text elsewhere. */
export function modsLabel(mods: readonly SoundHotkeyMod[], mac: boolean): string {
  return canonicalMods(mods)
    .map((m) => (mac ? GLYPHS[m] : NAMES[m]))
    .join(mac ? '' : '+');
}

/** The whole chord as a label: the modifiers then the key («⇧⌘K» / «Shift+Ctrl+K»). */
export function chordLabel(mods: readonly SoundHotkeyMod[], key: string, mac: boolean): string {
  const m = modsLabel(mods, mac);
  return m ? `${m}${mac ? '' : '+'}${key}` : key;
}

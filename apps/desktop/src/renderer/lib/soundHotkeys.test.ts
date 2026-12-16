import { describe, expect, it } from 'vitest';
import type { PttBinding, SoundHotkeyBinding } from '../../shared/ipc';
import { KEY, keyName } from '../../shared/pttKeys';
import { SOUND_HOTKEY_MAX, assignSoundHotkey, hotkeyOf, normalizeHotkeys, pruneHotkeys, removeSoundHotkey } from './soundHotkeys';

/** uiohook Backspace / Delete (shared/pttKeys NAMES: 0x000e / 0x0e53). */
const BACKSPACE = 0x000e;
const DELETE = 0x0e53;

const key = (code: number, label = `K${code}`): SoundHotkeyBinding => ({ kind: 'key', code, label });
const nameOf = (id: string): string | undefined => ({ s1: 'Ба-дум-тсс', s2: 'Кряк' })[id];

describe('hotkeyOf: what a capture means for a sound', () => {
  it('keeps keyboard bindings, strips the PTT-only fields', () => {
    const b: PttBinding = { kind: 'key', code: 88, label: 'F12', mode: 'toggle', source: 'hid' };
    expect(hotkeyOf(b)).toEqual({ kind: 'key', code: 88, label: 'F12' });
    expect(hotkeyOf({ kind: 'dom', code: 'F4', label: 'F4', mode: 'hold' })).toEqual({ kind: 'dom', code: 'F4', label: 'F4' });
  });

  it('rejects mouse buttons', () => {
    expect(hotkeyOf({ kind: 'mouse', code: 4, label: 'Кнопка мыши 4 (назад)', mode: 'hold' })).toBe('mouse');
  });

  it('Backspace / Delete clear the binding instead of binding themselves', () => {
    // The codes are the shared table's (a capture labels them through keyName), pinned here.
    expect(keyName(BACKSPACE, 'darwin')).toBe('Backspace');
    expect(keyName(DELETE, 'darwin')).toBe('Delete');
    expect(hotkeyOf({ kind: 'key', code: BACKSPACE, label: 'Backspace', mode: 'hold' })).toBe('remove');
    expect(hotkeyOf({ kind: 'key', code: DELETE, label: 'Delete', mode: 'hold' })).toBe('remove');
    expect(hotkeyOf({ kind: 'dom', code: 'Backspace', label: 'Backspace', mode: 'hold' })).toBe('remove');
    expect(hotkeyOf({ kind: 'dom', code: 'Delete', label: 'Delete', mode: 'hold' })).toBe('remove');
  });
});

describe('assignSoundHotkey (CBF-317)', () => {
  it('assigns and replaces', () => {
    const one = assignSoundHotkey({}, 's1', key(88), null, nameOf);
    expect(one).toEqual({ ok: true, hotkeys: { s1: key(88) } });
    const two = assignSoundHotkey((one as { hotkeys: Record<string, SoundHotkeyBinding> }).hotkeys, 's1', key(90), null, nameOf);
    expect(two).toEqual({ ok: true, hotkeys: { s1: key(90) } });
  });

  it('refuses the PTT key (the gate wins over a sound)', () => {
    const res = assignSoundHotkey({}, 's1', key(KEY.F18), { kind: 'key', code: KEY.F18, label: 'F18', mode: 'hold' }, nameOf);
    expect(res).toEqual({ ok: false, error: { kind: 'ptt' } });
    // A dom PTT key conflicts with a dom sound key only (kinds never mix on one device).
    expect(assignSoundHotkey({}, 's1', { kind: 'dom', code: 'F4', label: 'F4' }, { kind: 'dom', code: 'F4', label: 'F4', mode: 'hold' }, nameOf)).toEqual({ ok: false, error: { kind: 'ptt' } });
    expect(assignSoundHotkey({}, 's1', { kind: 'dom', code: 'F4', label: 'F4' }, { kind: 'key', code: 88, label: 'F12', mode: 'hold' }, nameOf).ok).toBe(true);
  });

  it('refuses a key taken by another sound, naming it', () => {
    const res = assignSoundHotkey({ s2: key(88) }, 's1', key(88), null, nameOf);
    expect(res).toEqual({ ok: false, error: { kind: 'sound', name: 'Кряк' } });
    // The same sound keeps its own key (a re-assign of the same key is a no-op replacement).
    expect(assignSoundHotkey({ s1: key(88) }, 's1', key(88), null, nameOf).ok).toBe(true);
  });

  it('limits the sounds to SOUND_HOTKEY_MAX, replacements do not count', () => {
    let hotkeys: Record<string, SoundHotkeyBinding> = {};
    for (let i = 0; i < SOUND_HOTKEY_MAX; i++) {
      const r = assignSoundHotkey(hotkeys, `s${i}`, key(10 + i), null, nameOf);
      expect(r.ok).toBe(true);
      hotkeys = (r as { hotkeys: Record<string, SoundHotkeyBinding> }).hotkeys;
    }
    expect(assignSoundHotkey(hotkeys, 'new', key(99), null, nameOf)).toEqual({ ok: false, error: { kind: 'limit' } });
    const replace = assignSoundHotkey(hotkeys, 's3', key(99), null, nameOf);
    expect(replace.ok).toBe(true);
  });
});

describe('remove / prune / normalize', () => {
  it('removes only an existing binding', () => {
    const hotkeys = { s1: key(88) };
    expect(removeSoundHotkey(hotkeys, 's2')).toBe(hotkeys);
    expect(removeSoundHotkey(hotkeys, 's1')).toEqual({});
  });

  it('prunes the hotkeys of gone sounds, keeping the object when nothing died', () => {
    const hotkeys = { 'builtin:quack': key(88), s1: key(90) };
    expect(pruneHotkeys(hotkeys, () => true)).toBe(hotkeys); // nothing to drop → same reference
    expect(pruneHotkeys(hotkeys, (id) => id !== 's1')).toEqual({ 'builtin:quack': key(88) });
  });

  it('normalizeHotkeys drops junk a stale storage may hold', () => {
    expect(
      normalizeHotkeys({
        ok: { kind: 'key', code: 88, label: 'F12' },
        dom: { kind: 'dom', code: 'F4', label: 'F4' },
        mouse: { kind: 'mouse', code: 4, label: 'M4' },
        badCode: { kind: 'key', code: 'x', label: 'x' },
        noLabel: { kind: 'key', code: 90 },
        notAnObject: 5,
      }),
    ).toEqual({ ok: { kind: 'key', code: 88, label: 'F12' }, dom: { kind: 'dom', code: 'F4', label: 'F4' } });
    expect(normalizeHotkeys(undefined)).toEqual({});
  });

  it('normalizeHotkeys keeps a hand-edited storage within the assign rules', () => {
    // Past the limit: the first SOUND_HOTKEY_MAX survive (main refuses an oversized list wholly).
    const many: Record<string, SoundHotkeyBinding> = {};
    for (let i = 0; i < SOUND_HOTKEY_MAX + 3; i++) many[`s${i}`] = key(10 + i);
    expect(Object.keys(normalizeHotkeys(many))).toHaveLength(SOUND_HOTKEY_MAX);
    // One key one sound: the second sound on a code is dropped, the first keeps it.
    expect(normalizeHotkeys({ s1: key(88), s2: key(88) })).toEqual({ s1: key(88) });
    expect(normalizeHotkeys({ s1: { kind: 'dom', code: 'F4', label: 'F4' }, s2: { kind: 'dom', code: 'F4', label: 'F4' } })).toEqual({
      s1: { kind: 'dom', code: 'F4', label: 'F4' },
    });
    // The restored PTT key wins over a sound (the gate does at runtime; the plaque must not lie).
    expect(normalizeHotkeys({ s1: key(88) }, { kind: 'key', code: 88, label: 'F12', mode: 'hold' })).toEqual({});
    expect(normalizeHotkeys({ s1: key(88) }, { kind: 'dom', code: 'F4', label: 'F4', mode: 'hold' })).toEqual({ s1: key(88) });
  });
});

import { describe, expect, it } from 'vitest';
import type { PttBinding, SoundChordCapture, SoundHotkeyBinding } from '../../shared/ipc';
import { KEY } from '../../shared/pttKeys';
import { canonicalKeyCode, canonicalMods, chordAllowed, chordLabel, modsFromMask, modsLabel, sameMods } from '../../shared/soundChords';
import { AssignEcho, SOUND_HOTKEY_MAX, assignSoundHotkey, bindingOfCapture, chordIsAllowed, isFunctionDomCode, normalizeHotkeys, pruneHotkeys, removeSoundHotkey } from './soundHotkeys';

/** uiohook Backspace — the «clear the binding» key of the assign mode. */
const BACKSPACE = 0x000e;
const F12 = 88; // shared/pttKeys F_KEYS

const chord = (code: number | string, mods: string[] = [], label = 'L'): SoundHotkeyBinding =>
  (typeof code === 'number' ? { kind: 'key', code, mods, label } : { kind: 'dom', code, mods, label }) as SoundHotkeyBinding;
const nameOf = (id: string): string | undefined => ({ s1: 'Ба-дум-тсс', s2: 'Кряк' })[id];

describe('shared/soundChords: masks, order, labels', () => {
  it('reads the modifiers of a uiohook mask, canonical order, locks and buttons excluded', () => {
    // libuiohook: Shift 1<<0|1<<4, Ctrl 1<<1|1<<5, Alt 1<<3|1<<7, Meta 1<<2|1<<6.
    expect(modsFromMask((1 << 0) | (1 << 5) | (1 << 2))).toEqual(['Shift', 'Ctrl', 'Meta']);
    // Num lock (1<<13), caps lock (1<<14) and a mouse button (1<<8) never count.
    expect(modsFromMask((1 << 13) | (1 << 14) | (1 << 8))).toEqual([]);
  });

  it('canonicalises any mod order and compares sets exactly', () => {
    expect(canonicalMods(['Meta', 'Shift', 'Shift', 'Ctrl'])).toEqual(['Shift', 'Ctrl', 'Meta']);
    expect(sameMods(['Shift', 'Ctrl'], ['Ctrl', 'Shift'])).toBe(true);
    expect(sameMods(['Shift'], ['Shift', 'Ctrl'])).toBe(false); // Shift+F13 and F13 are two chords
  });

  it('labels with macOS glyphs and with text elsewhere', () => {
    expect(chordLabel(['Shift', 'Meta'], 'K', true)).toBe('⇧⌘K');
    expect(chordLabel(['Shift', 'Ctrl'], 'K', false)).toBe('Shift+Ctrl+K');
    expect(chordLabel([], 'F12', true)).toBe('F12');
    expect(modsLabel(['Ctrl', 'Alt'], false)).toBe('Ctrl+Alt');
  });

  it('the rule: a modifier, an F1–F24 key, or another key that never types (owner, 16.12)', () => {
    expect(chordAllowed(['Shift'], false)).toBe(true);
    expect(chordAllowed([], true)).toBe(true);
    expect(chordAllowed([], false)).toBe(false);
    expect(isFunctionDomCode('F1')).toBe(true);
    expect(isFunctionDomCode('F24')).toBe(true);
    expect(isFunctionDomCode('F25')).toBe(false);
    expect(isFunctionDomCode('KeyF')).toBe(false);
    // Caps Lock / Insert / Print Screen / Pause bind alone (uiohook and DOM codes); Scroll Lock
    // and the typing keys do not.
    for (const code of [KEY.CAPS_LOCK, KEY.CAPS_LOCK_STATE, 0x0e52, 0x0e37, 0x0e45]) expect(chordIsAllowed(chord(code))).toBe(true);
    expect(chordIsAllowed(chord(0x0046 /* Scroll Lock */))).toBe(false);
    for (const code of ['CapsLock', 'Insert', 'PrintScreen', 'Pause']) expect(chordIsAllowed(chord(code))).toBe(true);
    for (const code of ['ScrollLock', 'KeyC', 'Digit0', 'Space', 'Tab', 'Enter']) expect(chordIsAllowed(chord(code))).toBe(false);
  });
});

describe('bindingOfCapture: what a finished capture means', () => {
  it('a chord with modifiers or an F key becomes a binding', () => {
    const c: SoundChordCapture = { kind: 'chord', code: 37, mods: ['Shift', 'Meta'], label: '⇧⌘K' };
    expect(bindingOfCapture(c)).toEqual({ binding: { kind: 'key', code: 37, mods: ['Shift', 'Meta'], label: '⇧⌘K' } });
    expect(bindingOfCapture({ kind: 'chord', code: F12, mods: [], label: 'F12' })).toEqual({ binding: { kind: 'key', code: F12, mods: [], label: 'F12' } });
    expect(bindingOfCapture({ kind: 'chord', code: 'KeyK', mods: ['Ctrl'], label: 'Ctrl+K' })).toEqual({ binding: { kind: 'dom', code: 'KeyK', mods: ['Ctrl'], label: 'Ctrl+K' } });
  });

  it('a bare letter is refused (would fire while typing); Backspace/Delete with no modifier clear', () => {
    expect(bindingOfCapture({ kind: 'chord', code: 37, mods: [], label: 'K' })).toEqual({ invalid: true });
    expect(bindingOfCapture({ kind: 'chord', code: 'Space', mods: [], label: 'Space' })).toEqual({ invalid: true });
    expect(bindingOfCapture({ kind: 'remove' })).toEqual({ remove: true });
    // with modifiers they are chords of their own and may bind
    expect(bindingOfCapture({ kind: 'chord', code: BACKSPACE, mods: ['Meta'], label: '⌘⌫' })).toEqual({ binding: { kind: 'key', code: BACKSPACE, mods: ['Meta'], label: '⌘⌫' } });
  });
});

describe('assignSoundHotkey (CBF-317 chords)', () => {
  it('assigns and replaces', () => {
    const one = assignSoundHotkey({}, 's1', chord(37, ['Shift']), null, nameOf);
    expect(one.ok).toBe(true);
    const two = assignSoundHotkey((one as { hotkeys: Record<string, SoundHotkeyBinding> }).hotkeys, 's1', chord(38, ['Shift']), null, nameOf);
    expect(two.ok).toBe(true);
  });

  it('refuses ANY chord on the PTT key — the gate matches by code, modifiers would not save it', () => {
    const ptt: PttBinding = { kind: 'key', code: KEY.F18, label: 'F18', mode: 'hold' };
    expect(assignSoundHotkey({}, 's1', chord(KEY.F18, ['Shift']), ptt, nameOf)).toEqual({ ok: false, error: { kind: 'ptt' } });
    expect(assignSoundHotkey({}, 's1', chord(KEY.F18, []), ptt, nameOf)).toEqual({ ok: false, error: { kind: 'ptt' } });
    expect(assignSoundHotkey({}, 's1', chord('F4', ['Shift']), { kind: 'dom', code: 'F4', label: 'F4', mode: 'hold' }, nameOf)).toEqual({ ok: false, error: { kind: 'ptt' } });
  });

  it('Caps against a PTT Caps: the lock-state flip is the same key (owner, 16.12)', () => {
    // A PTT binding captured as the tap's lock-state flip (0x0F3A) refuses a sound chord on the
    // physical Caps (0x3A) and vice versa — with and without modifiers.
    const flipPtt: PttBinding = { kind: 'key', code: KEY.CAPS_LOCK_STATE, label: '⇪ Caps Lock', mode: 'toggle' };
    expect(assignSoundHotkey({}, 's1', chord(KEY.CAPS_LOCK), flipPtt, nameOf)).toEqual({ ok: false, error: { kind: 'ptt' } });
    expect(assignSoundHotkey({}, 's1', chord(KEY.CAPS_LOCK, ['Shift']), flipPtt, nameOf)).toEqual({ ok: false, error: { kind: 'ptt' } });
    const capsPtt: PttBinding = { kind: 'key', code: KEY.CAPS_LOCK, label: '⇪ Caps Lock', mode: 'hold' };
    expect(assignSoundHotkey({}, 's1', chord(KEY.CAPS_LOCK_STATE), capsPtt, nameOf)).toEqual({ ok: false, error: { kind: 'ptt' } });
    // …and the restore path drops a Caps chord the stored PTT binding owns.
    expect(normalizeHotkeys({ a: { kind: 'key', code: KEY.CAPS_LOCK, mods: [], label: '⇪ Caps Lock' } }, flipPtt)).toEqual({});
    expect(canonicalKeyCode(KEY.CAPS_LOCK_STATE)).toBe(KEY.CAPS_LOCK);
    expect(canonicalKeyCode(88)).toBe(88);
  });

  it('a chord conflicts with another sound only on the exact chord', () => {
    const hotkeys = { s2: chord(F12, ['Shift']) };
    expect(assignSoundHotkey(hotkeys, 's1', chord(F12, ['Shift']), null, nameOf)).toEqual({ ok: false, error: { kind: 'sound', name: 'Кряк' } });
    expect(assignSoundHotkey(hotkeys, 's1', chord(F12, []), null, nameOf).ok).toBe(true); // F12 alone is free
    expect(assignSoundHotkey(hotkeys, 's1', chord(F12, ['Ctrl']), null, nameOf).ok).toBe(true);
    expect(assignSoundHotkey({ s1: chord(F12, ['Shift']) }, 's1', chord(F12, ['Shift']), null, nameOf).ok).toBe(true); // re-assign of its own
  });

  it('a bare non-F key never assigns (the hint error), the limit counts sounds', () => {
    expect(assignSoundHotkey({}, 's1', chord(37, []), null, nameOf)).toEqual({ ok: false, error: { kind: 'needMod' } });
    let hotkeys: Record<string, SoundHotkeyBinding> = {};
    for (let i = 0; i < SOUND_HOTKEY_MAX; i++) {
      const r = assignSoundHotkey(hotkeys, `s${i}`, chord(90 + i, ['Shift']), null, nameOf);
      expect(r.ok).toBe(true);
      hotkeys = (r as { hotkeys: Record<string, SoundHotkeyBinding> }).hotkeys;
    }
    expect(assignSoundHotkey(hotkeys, 'new', chord(38, ['Shift']), null, nameOf)).toEqual({ ok: false, error: { kind: 'limit' } });
    expect(assignSoundHotkey(hotkeys, 's3', chord(99, ['Shift']), null, nameOf).ok).toBe(true); // a replacement is not a new sound
  });
});

describe('remove / prune / normalize', () => {
  it('removes only an existing binding', () => {
    const hotkeys = { s1: chord(88) };
    expect(removeSoundHotkey(hotkeys, 's2')).toBe(hotkeys);
    expect(removeSoundHotkey(hotkeys, 's1')).toEqual({});
  });

  it('prunes the hotkeys of gone sounds, keeping the object when nothing died', () => {
    const hotkeys = { 'builtin:quack': chord(88), s1: chord(90, ['Shift']) };
    expect(pruneHotkeys(hotkeys, () => true)).toBe(hotkeys);
    expect(pruneHotkeys(hotkeys, (id) => id !== 's1')).toEqual({ 'builtin:quack': chord(88) });
  });

  it('normalizeHotkeys applies the assign rules to a stale or hand-edited storage', () => {
    const out = normalizeHotkeys({
      ok: { kind: 'key', code: 88, mods: [], label: 'F12' }, // an F key alone: fine
      mod: { kind: 'key', code: 37, mods: ['Shift'], label: '⇧K' },
      bare: { kind: 'key', code: 38, mods: [], label: 'L' }, // would fire while typing: dropped
      dupe: { kind: 'key', code: 37, mods: ['Shift'], label: '⇧K' }, // the same chord twice: dropped
      otherMod: { kind: 'key', code: 37, mods: ['Ctrl'], label: '⌃K' }, // same key, other chord: fine
      dom: { kind: 'dom', code: 'KeyJ', mods: ['Meta'], label: '⌘J' },
      mouse: { kind: 'mouse', code: 4, label: 'M4' },
      badCode: { kind: 'key', code: 'x', mods: [], label: 'x' },
      noMods: { kind: 'key', code: 90 },
      notAnObject: 5,
    });
    expect(Object.keys(out)).toEqual(['ok', 'mod', 'otherMod', 'dom']);
    // the PTT key owns its code whatever the modifiers: dropped on restore
    const withPtt = normalizeHotkeys({ a: { kind: 'key', code: KEY.F18, mods: ['Shift'], label: '⇧F18' } }, { kind: 'key', code: KEY.F18, label: 'F18', mode: 'hold' });
    expect(withPtt).toEqual({});
    // past the limit nothing more is kept
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) many[`s${i}`] = { kind: 'key', code: 90 + i, mods: ['Shift'], label: `K${i}` };
    expect(Object.keys(normalizeHotkeys(many))).toHaveLength(SOUND_HOTKEY_MAX);
    expect(normalizeHotkeys(undefined)).toEqual({});
  });
});

describe('AssignEcho: the rejection echo of the assign overlay (owner, 16.12)', () => {
  const fakeTimers = (): { deps: Pick<import('./soundHotkeys').EchoDeps, 'setTimer' | 'clearTimer'>; fire(): void; pending(): number } => {
    const timers = new Map<number, () => void>();
    let seq = 0;
    return {
      deps: {
        setTimer: (fn: () => void): unknown => {
          const h = ++seq;
          timers.set(h, fn);
          return h;
        },
        clearTimer: (h: unknown): void => {
          timers.delete(h as number);
        },
      },
      fire(): void {
        const last = [...timers.entries()][timers.size - 1];
        if (last) {
          timers.delete(last[0]); // a one-shot timer is gone once fired
          last[1]();
        }
      },
      pending(): number {
        return timers.size;
      },
    };
  };

  it('a refusal shows the key and the reason, then the prompt returns', () => {
    const shown: Array<{ key: string; reason: unknown } | null> = [];
    const t = fakeTimers();
    const echo = new AssignEcho({ ...t.deps, show: (e) => shown.push(e) }, 1800);
    echo.reject('C', { kind: 'needMod' });
    expect(shown).toEqual([{ key: 'C', reason: { kind: 'needMod' } }]);
    t.fire(); // the ~1.8 s flash ends
    expect(shown).toEqual([{ key: 'C', reason: { kind: 'needMod' } }, null]);
  });

  it('a newer refusal replaces the flash and restarts it; dispose ends any flash', () => {
    const shown: Array<{ key: string } | null> = [];
    const t = fakeTimers();
    const echo = new AssignEcho({ ...t.deps, show: (e) => shown.push(e && { key: e.key }) }, 1800);
    echo.reject('⇪ Caps Lock', { kind: 'ptt' });
    echo.reject('⇧K', { kind: 'sound', name: 'Кряк' }); // pressed again mid-flash
    expect(shown).toEqual([{ key: '⇪ Caps Lock' }, { key: '⇧K' }]);
    expect(t.pending()).toBe(1); // the first timer was replaced, not stacked
    t.fire();
    expect(shown[shown.length - 1]).toBeNull();
    echo.reject('X', { kind: 'limit' });
    echo.dispose(); // the mode ended
    expect(t.pending()).toBe(0);
    expect(shown[shown.length - 1]).toBeNull();
  });
});

import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { applySoundHotkeys, cancelChordCapture, captureChord, chordCaptureActive, clearSoundHotkeys, onChordKey, onSoundKey, resetSoundKeys } from './soundHotkeys';
import { IPC, type SoundHotkeyMod } from '../shared/ipc';

/** A stand-in WebContents: `send` records the pushes. */
function owner(destroyed = false): { wc: WebContents; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  return { send, wc: { send, isDestroyed: () => destroyed } as unknown as WebContents };
}

const entries = (...list: Array<[number, SoundHotkeyMod[], string]>): Array<{ soundId: string; kind: 'key'; code: number; mods: SoundHotkeyMod[]; label: string }> =>
  list.map(([code, mods, soundId]) => ({ soundId, kind: 'key' as const, code, mods, label: `L${code}` }));

// libuiohook masks (shared/soundChords): Shift 1<<0, Ctrl 1<<1, Meta 1<<2, Alt 1<<3.
const M_SHIFT = 1 << 0;
const M_CTRL = 1 << 1;
const M_META = 1 << 2;
const M_ALT = 1 << 3;
const M_NUMLOCK = 1 << 13;
const M_CAPSLOCK = 1 << 14;
/** The chord labels follow the platform (glyphs on macOS, text elsewhere) — so do these tests. */
const MAC = process.platform === 'darwin';

describe('main/soundHotkeys: chord matching (CBF-317)', () => {
  it('fires on the exact chord only: other modifiers, locks and autorepeat do not fire', () => {
    const { wc, send } = owner();
    applySoundHotkeys(wc, entries([88, ['Shift', 'Meta'], 'builtin:quack'], [88, [], 'builtin:cricket'], [37, ['Ctrl'], 's1']));
    onSoundKey(88, true, M_SHIFT | M_META);
    onSoundKey(88, true, M_SHIFT | M_META); // autorepeat while held
    onSoundKey(88, true, M_SHIFT | M_META | M_NUMLOCK | M_CAPSLOCK); // locks never count → the same chord, but the key is held
    onSoundKey(88, false, 0);
    onSoundKey(88, true, M_SHIFT); // Shift alone: neither chord
    onSoundKey(88, false, 0); // (a second keydown of a held key is only autorepeat)
    onSoundKey(88, true, 0); // the bare key: the cricket
    onSoundKey(37, true, M_CTRL | M_ALT); // extra Alt: not the chord
    onSoundKey(37, false, 0); // (a second keydown of a held key is only autorepeat)
    onSoundKey(37, true, M_CTRL); // the exact one
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenNthCalledWith(1, IPC.soundHotkeyEvent, { soundId: 'builtin:quack' });
    expect(send).toHaveBeenNthCalledWith(2, IPC.soundHotkeyEvent, { soundId: 'builtin:cricket' });
    expect(send).toHaveBeenNthCalledWith(3, IPC.soundHotkeyEvent, { soundId: 's1' });
  });

  it('a lost key-up after sleep does not swallow the next press; an empty list detaches', () => {
    const { wc, send } = owner();
    applySoundHotkeys(wc, entries([88, ['Shift'], 's1']));
    onSoundKey(88, true, M_SHIFT);
    resetSoundKeys();
    onSoundKey(88, true, M_SHIFT);
    expect(send).toHaveBeenCalledTimes(2);
    applySoundHotkeys(wc, []);
    onSoundKey(88, true, M_SHIFT);
    expect(send).toHaveBeenCalledTimes(2);
    applySoundHotkeys(wc, entries([88, ['Shift'], 's1']));
    clearSoundHotkeys();
    onSoundKey(88, true, M_SHIFT);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('main/soundHotkeys: the chord capture (the assign UI)', () => {
  it('accumulates modifiers live and completes on the next key, using its mask', async () => {
    const { wc, send } = owner();
    const done = captureChord(wc, 1, 60_000);
    expect(chordCaptureActive()).toBe(true);
    // Left Shift down, Left Meta down (either side maps to the same mod), autorepeat adds nothing.
    onChordKey(0x002a, true, 0); // ShiftLeft
    onChordKey(0x002a, true, 0); // autorepeat
    onChordKey(0xe5b, true, 0); // MetaLeft
    onChordKey(37, true, M_SHIFT | M_META); // K completes the chord
    await expect(done).resolves.toEqual({ kind: 'chord', code: 37, mods: ['Shift', 'Meta'], label: MAC ? '⇧⌘K' : 'Shift+Meta+K' });
    expect(chordCaptureActive()).toBe(false);
    // The live display: the two modifiers, then the reset with the end.
    const modsEvents = send.mock.calls.filter((c) => c[0] === IPC.soundHotkeysMods).map((c) => c[1] as { mods: SoundHotkeyMod[] });
    expect(modsEvents).toEqual([{ mods: ['Shift'] }, { mods: ['Shift', 'Meta'] }, { mods: [] }]);
  });

  it('the completing mask is merged with the accumulated set (a source may under-report)', async () => {
    const { wc } = owner();
    const done = captureChord(wc, 1, 60_000);
    onChordKey(0x002a, true, 0); // Shift held…
    onChordKey(38, true, 0); // …but the final key's mask reports nothing
    await expect(done).resolves.toMatchObject({ kind: 'chord', code: 38, mods: ['Shift'] });
  });

  it('Esc cancels; a released modifier leaves the live display; everything is consumed while armed', async () => {
    const { wc, send } = owner();
    const done = captureChord(wc, 1, 60_000);
    expect(onChordKey(0x0038, true, 0)).toBe(true); // AltLeft
    expect(onChordKey(90, false, 0)).toBe(true); // an unrelated key-up is consumed too
    onChordKey(0x0038, false, 0); // released: back out of the display
    onChordKey(0x0001, true, 0); // Esc
    await expect(done).rejects.toMatchObject({ message: 'cancelled' });
    const modsEvents = send.mock.calls.filter((c) => c[0] === IPC.soundHotkeysMods).map((c) => c[1] as { mods: SoundHotkeyMod[] });
    expect(modsEvents).toEqual([{ mods: ['Alt'] }, { mods: [] }, { mods: [] }]);
  });

  it('Backspace/Delete with no modifier clear the binding; with modifiers they are chords', async () => {
    const a = owner();
    const bare = captureChord(a.wc, 1, 60_000);
    onChordKey(0x000e, true, 0); // Backspace
    await expect(bare).resolves.toEqual({ kind: 'remove' });
    const b = owner();
    const withMod = captureChord(b.wc, 2, 60_000);
    onChordKey(0x0e53, true, M_META); // Delete with ⌘ held (the mask says so)
    await expect(withMod).resolves.toMatchObject({ kind: 'chord', code: 0x0e53, mods: ['Meta'] });
  });

  it('Caps Lock completes the capture from either delivery and fires a Caps binding (owner, 16.12)', async () => {
    // The capture: the physical key (HID) and the tap's lock-state flip are the same chord.
    const a = owner();
    const fromHid = captureChord(a.wc, 1, 60_000);
    onChordKey(0x003a, true, 0); // Caps Lock, source hid or a tap that reports the key
    await expect(fromHid).resolves.toMatchObject({ kind: 'chord', code: 0x003a, mods: [] });
    const b = owner();
    const fromFlip = captureChord(b.wc, 2, 60_000);
    onChordKey(0x0f3a, true, 0); // the lock-state flip (no Input Monitoring)
    await expect(fromFlip).resolves.toMatchObject({ kind: 'chord', code: 0x003a }); // canonicalised
    // The matcher: a binding on Caps fires on either delivery, once per press.
    const { wc, send } = owner();
    applySoundHotkeys(wc, entries([0x003a, [], 'builtin:quack']));
    onSoundKey(0x003a, true, 0); // the physical press…
    onSoundKey(0x0f3a, true, 0); // …its lock-state flip right after: the same press, not a second one
    onSoundKey(0x0f3a, false, 0); // the flip back (lock off)
    onSoundKey(0x0f3a, true, 0); // the next press — through the flip alone
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(1, IPC.soundHotkeyEvent, { soundId: 'builtin:quack' });
    expect(send).toHaveBeenNthCalledWith(2, IPC.soundHotkeyEvent, { soundId: 'builtin:quack' });
  });

  it('a newer capture supersedes; cancel ends only its own; the timeout rejects', async () => {
    const a = owner();
    const first = captureChord(a.wc, 1, 60_000);
    const second = captureChord(a.wc, 2, 60_000);
    await expect(first).rejects.toMatchObject({ message: 'superseded' });
    cancelChordCapture(1); // a stale cancel from the first binder: ignored
    expect(chordCaptureActive()).toBe(true);
    cancelChordCapture(2);
    await expect(second).rejects.toMatchObject({ message: 'cancelled' });
    const timed = captureChord(a.wc, 3, 5);
    await expect(timed).rejects.toMatchObject({ message: 'timeout' });
    // Sleep / lock (main/ptt.ts resetPttGate): whatever capture is armed goes, id or not.
    const any = captureChord(a.wc, 4, 60_000);
    cancelChordCapture(undefined, 'suspended');
    await expect(any).rejects.toMatchObject({ message: 'suspended' });
  });
});
